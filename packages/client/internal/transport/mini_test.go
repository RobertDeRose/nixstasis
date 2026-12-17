package transport

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
)

func TestMiniHeartbeat(t *testing.T) {
	const lease = "11111111-1111-4111-8111-111111111111"
	for _, tt := range []struct {
		name               string
		status             telemetry.ConnectionStatus
		id, want, response string
	}{
		{
			"pickup",
			telemetry.ConnectionStatus{ConnectionString: "private", PID: 55},
			"",
			`{"capabilities":["cloudflare-web-v1"],"connection_status":{"active":false}}`,
			`{"data":{"commands":[],"remote_access_provider":"cloudflare","remote_access_lease_id":"` + lease + `","remote_access_expires_at_ms":1800000000000,"remote_access_profile":{"name":"web","version":1},"cloudflare":{"account_id":"test","tunnel_id":"t","tunnel_secret":"fake","hostname":"web.example.test","team_name":"org","aud":"aud"}}}`,
		},
		{
			"ready",
			telemetry.ConnectionStatus{Active: true},
			lease,
			`{"capabilities":["cloudflare-web-v1"],"connection_status":{"active":true},"remote_access_lease_id":"` + lease + `"}`,
			`{"data":{"commands":[]}}`,
		},
		{
			"failed",
			telemetry.ConnectionStatus{Error: "not ready"},
			lease,
			`{"capabilities":["cloudflare-web-v1"],"connection_status":{"active":false,"error":"not ready"},"remote_access_lease_id":"` + lease + `"}`,
			`{"data":{"commands":[]}}`,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			client := newTestAPIClient(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "POST" || r.URL.RequestURI() != "/api/v1/devices/device/heartbeat" || r.Header.Get("Authorization") != "Bearer test-token" || r.Header.Get("Content-Type") != "application/json" {
					t.Error("unexpected request")
				}
				if body, err := io.ReadAll(r.Body); err != nil || string(body) != tt.want {
					t.Errorf("wrong heartbeat %s (%v)", body, err)
				}
				io.WriteString(w, tt.response)
			})
			client.SetAPIKey("test-token")
			got, err := client.MiniHeartbeat(t.Context(), "device", MiniReport{Status: tt.status, LeaseID: tt.id})
			if err != nil {
				t.Fatal(err)
			}
			if tt.id == "" {
				if got.LeaseID != lease || got.Provider != "cloudflare" || got.ExpiresAtMS != 1800000000000 || got.Profile.Name != "web" || got.Profile.Version != 1 || got.Cloudflare != (CloudflareGrant{"test", "t", "fake", "web.example.test", "org", "aud"}) {
					t.Fatal("grant fields did not round trip")
				}
			} else if got != (MiniResponse{}) {
				t.Error("withdrawal returned a grant")
			}
		})
	}
}

type miniRoundTrip func(*http.Request) string

func (f miniRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) {
	defer r.Body.Close()
	return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(f(r)))}, nil
}

// miniTestClient runs Mini requests against an in-memory response handler.
func miniTestClient(handler miniRoundTrip) *Client {
	return &Client{baseURL: "https://mini.example.test", apiKey: "fake-token", httpClient: &http.Client{Transport: handler}}
}

func TestMiniHTTPStatusErrors(t *testing.T) {
	for _, code := range []int{401, 403, 429, 500, 503} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			client := newTestAPIClient(t, func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(code)
				_, _ = io.WriteString(w, r.Header.Get("Authorization")+" private-body")
			})
			client.SetAPIKey("private-token")
			_, heartbeatErr := client.MiniHeartbeat(t.Context(), "device", MiniReport{})
			buttonErr := client.ButtonPressed(t.Context(), "device")
			for name, err := range map[string]error{"heartbeat": heartbeatErr, "button": buttonErr} {
				status, ok := errors.AsType[*HTTPStatusError](err)
				if !ok || status.StatusCode != code || errors.Is(err, ErrMiniUnavailable) {
					t.Fatalf("%s: expected HTTP status %d, got %v", name, code, err)
				}
				if !strings.Contains(err.Error(), strconv.Itoa(code)) || strings.Contains(err.Error(), "private") {
					t.Errorf("%s: expected a sanitized status message, got %v", name, err)
				}
			}
		})
	}
}

// failingTransport interrupts the request or the response body before decoding.
type failingTransport struct {
	requestErr error
	readErr    error
}

func (f failingTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	defer r.Body.Close()
	if f.requestErr != nil {
		return nil, f.requestErr
	}
	body := io.MultiReader(strings.NewReader(`{"private":`), iotest.ErrReader(f.readErr))
	return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(body)}, nil
}

func TestMiniHeartbeatTransportFailures(t *testing.T) {
	for _, tt := range []struct {
		name string
		fail failingTransport
	}{
		{"request EOF", failingTransport{requestErr: io.EOF}},
		{"request timeout", failingTransport{requestErr: context.DeadlineExceeded}},
		{"connection loss", failingTransport{requestErr: &net.OpError{Op: "dial", Err: errors.New("private")}}},
		{"read EOF", failingTransport{readErr: fmt.Errorf("private: %w", io.EOF)}},
		{"closed pipe", failingTransport{readErr: io.ErrClosedPipe}},
		{"short body", failingTransport{readErr: io.ErrUnexpectedEOF}},
		{"read timeout", failingTransport{readErr: context.DeadlineExceeded}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			client := &Client{baseURL: "https://private.example.test", apiKey: "private-token", httpClient: &http.Client{Transport: tt.fail}}
			_, err := client.Poll(t.Context(), "device", telemetry.Payload{}, telemetry.ConnectionStatus{})
			cause := tt.fail.requestErr
			if cause == nil {
				cause = tt.fail.readErr
			}
			if _, ok := errors.AsType[*transportIOError](err); !ok || !errors.Is(err, cause) || strings.Contains(err.Error(), "private") {
				t.Fatalf("expected sanitized Full transport error with original cause, got %v", err)
			}
			_, err = client.MiniHeartbeat(t.Context(), "device", MiniReport{})
			if !errors.Is(err, ErrMiniUnavailable) || strings.Contains(err.Error(), "private") {
				t.Fatalf("expected sanitized Mini network failure, got %v", err)
			}
			if errors.Is(err, context.DeadlineExceeded) != errors.Is(cause, context.DeadlineExceeded) {
				t.Fatal("Mini lost the distinction between timeout and disconnection")
			}
		})
	}
}

func TestMiniRejectsCommandsAndMalformedResponses(t *testing.T) {
	for _, body := range []string{
		"", `{"private":`, `{}`, `{"data":{}}`, `{"data":{"commands":null}}`,
		`{"data":{"commands":[{"type":"run_script"}]}}`,
		`{"data":{"commands":[],"remote_access_token":"private"}}`,
		`{"data":{"commands":[],"cloudflare":{"origin":"private"}}}`,
		`{"data":{"commands":[],"remote_access_expires_at_ms":"private"}}`,
		`{"data":{"commands":[],"commands":[]}}`,
		`{"data":{"commands":[],"ssh_authorize":null}}`,
		`{"data":{"commands":[],"ssh_authorize":{}}}`,
		`{"data":{"commands":[],"ssh_authorize":{"session_ref":"s","target_user":"u","public_key":"p","host_public_key":"h","ttl_seconds":30}}}`,
		`{"data":{"commands":[],"ssh_authorize":{"session_ref":"s","target_user":"u","public_key":"p","host_public_key":"h","private_key":"private"}}}`,
		`{"data":{"commands":[],"ssh_authorize":{"session_ref":"s","target_user":"u","public_key":"p","host_public_key":null}}}`,
	} {
		client := miniTestClient(func(*http.Request) string { return body })
		_, err := client.MiniHeartbeat(t.Context(), "device", MiniReport{})
		if err == nil || errors.Is(err, ErrMiniUnavailable) || strings.Contains(err.Error(), "private") {
			t.Errorf("unexpected result for %s: %v", body, err)
		}
	}
}

func TestMiniIdentification(t *testing.T) {
	const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	const action = `{"id":"` + id + `","expires_at_ms":1800000000000,"stop":false}`
	const base = `{"capabilities":["cloudflare-web-v1","identify-v1"],"connection_status":{"active":false},"label":"Front panel","host":"box.local"`
	report := MiniReport{IdentifyCapable: true, Label: "Front panel", Host: "box.local"}
	for _, state := range []string{"", "flashing", "failed", "stopped"} {
		t.Run("state-"+state, func(t *testing.T) {
			want := base
			if state != "" {
				report.Identify = IdentifyAck{ID: id, State: state}
				want += `,"identify":{"id":"` + id + `","state":"` + state + `"}`
			}
			client := newTestAPIClient(t, func(w http.ResponseWriter, r *http.Request) {
				if body, err := io.ReadAll(r.Body); err != nil || string(body) != want+"}" {
					t.Errorf("unexpected report %s (%v)", body, err)
				}
				io.WriteString(w, `{"data":{"commands":[],"identify":`+action+`}}`)
			})
			client.SetAPIKey("fake-token")
			got, err := client.MiniHeartbeat(t.Context(), "device", report)
			if err != nil || got.MiniGrant != (MiniGrant{}) || got.Identify == nil ||
				*got.Identify != (IdentifyAction{ID: id, ExpiresAtMS: 1800000000000}) {
				t.Fatalf("unexpected identification response %+v (%v)", got, err)
			}
		})
	}
}

func TestMiniIdentificationIsOptionalAndStrict(t *testing.T) {
	const fields = `"id":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","expires_at_ms":1800000000000`
	for _, tt := range []struct {
		enabled bool
		action  string
	}{
		{false, `{` + fields + `,"stop":false}`},
		{true, `null`},
		{true, `{` + fields + `}`},
		{true, `{` + fields + `,"stop":null}`},
		{true, `{` + fields + `,"stop":"false"}`},
		{true, `{` + fields + `,"stop":false,"args":["arbitrary"]}`},
	} {
		client := newTestAPIClient(t, func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			if !tt.enabled && strings.Contains(string(body), "identify") {
				t.Errorf("unconfigured device reported identify: %s", body)
			}
			io.WriteString(w, `{"data":{"commands":[],"remote_access_provider":"cloudflare","identify":`+tt.action+`}}`)
		})
		client.SetAPIKey("fake-token")
		report := MiniReport{IdentifyCapable: tt.enabled, Identify: IdentifyAck{ID: "ignored", State: "failed"}}
		got, err := client.MiniHeartbeat(t.Context(), "device", report)
		if err != nil || got.Identify != nil || got.Provider != "cloudflare" {
			t.Errorf("unexpected result for %s: %+v, %v", tt.action, got, err)
		}
	}
}

func TestMiniSSHHeartbeat(t *testing.T) {
	const (
		lease    = "11111111-1111-4111-8111-111111111111"
		host     = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB"
		operator = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC"
		base     = `{"capabilities":["cloudflare-web-v1","cloudflare-ssh-v1"],"connection_status":{"active":`
		id       = `,"remote_access_lease_id":"` + lease + `"`
		pin      = `,"ssh_host_key":"` + host + `"`
		ack      = `,"ssh_authorized_key":"` + operator + `"`
	)
	for _, tt := range []struct {
		active               bool
		lease, hostKey, want string
	}{
		{false, "", host, base + `false}` + pin + `}`},
		{false, lease, host, base + `false}` + id + pin + `}`},
		{true, "", host, base + `true}` + pin + `}`},
		{true, lease, "", `{"capabilities":["cloudflare-web-v1"],"connection_status":{"active":true}` + id + `}`},
		{true, lease, host, base + `true}` + id + pin + ack + `}`},
	} {
		client := miniTestClient(func(r *http.Request) string {
			if body, err := io.ReadAll(r.Body); err != nil || string(body) != tt.want {
				t.Errorf("wrong SSH heartbeat %s (%v)", body, err)
			}
			return `{"data":{"commands":[],"remote_access_profile":{"name":"ssh","version":1}` + id +
				`,"ssh_authorize":{"session_ref":"` + lease + `","target_user":"nixstasis-support","public_key":"` + operator + `","host_public_key":"` + host + `"}}}`
		})
		got, err := client.MiniHeartbeat(t.Context(), "device", MiniReport{
			Status: telemetry.ConnectionStatus{Active: tt.active}, LeaseID: tt.lease, SSHHostKey: tt.hostKey, SSHAuthorizedKey: operator,
		})
		want := MiniSSHAuthorize{SessionRef: lease, TargetUser: "nixstasis-support", PublicKey: operator, HostPublicKey: host}
		if err != nil || got.LeaseID != lease || got.Profile.Name != "ssh" || got.SSHAuthorize != want {
			t.Fatalf("SSH authorization did not round trip: %v", err)
		}
	}
}

func TestMiniActionWireContract(t *testing.T) {
	for _, extra := range []string{"", `,"script":"anything"`, `,"args":[]`} {
		client := miniTestClient(func(req *http.Request) string {
			b, err := io.ReadAll(req.Body)
			if err != nil || !strings.Contains(string(b), `"actions-v1"`) || !strings.Contains(string(b), `"action_result":{"id":"prior","success":false}`) {
				t.Fatalf("missing catalog or result: %s", b)
			}
			return `{"data":{"commands":[],"action":{"id":"job","revision":"test","action":"run","expires_at_ms":123` + extra + `}}}`
		})
		resp, err := client.MiniHeartbeat(t.Context(), "device", MiniReport{Actions: &ActionCatalog{Revision: "test"}, Result: &ActionResult{ID: "prior"}})
		if err != nil || (resp.Action != nil) != (extra == "") {
			t.Fatalf("action with extra %q: %+v %v", extra, resp.Action, err)
		}
	}
}
