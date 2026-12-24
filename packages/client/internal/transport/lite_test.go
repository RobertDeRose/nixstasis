package transport

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/actionjob"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
)

func TestLiteIconEncoding(t *testing.T) {
	for _, tt := range []struct {
		icons LiteIcons
		want  map[string]string
	}{
		{LiteIcons{}, nil},
		{LiteIcons{Default: []byte{}}, map[string]string{"icon_png": ""}},
		{LiteIcons{Default: []byte{1, 2, 3}}, map[string]string{"icon_png": "AQID"}},
		{LiteIcons{Default: []byte{1, 2, 3}, Dark: []byte{4, 5, 6}}, map[string]string{"icon_png": "AQID", "dark_icon_png": "BAUG"}},
	} {
		client := newTestAPIClient(t, func(w http.ResponseWriter, r *http.Request) {
			var fields map[string]any
			if err := json.UnmarshalRead(r.Body, &fields); err != nil {
				t.Error(err)
			}
			for _, key := range []string{"icon_png", "dark_icon_png"} {
				value, present := fields[key]
				want, expected := tt.want[key]
				if present != expected || present && value != want {
					t.Errorf("%s: got %v, want %v", key, value, want)
				}
			}
			io.WriteString(w, `{"data":{"commands":[]}}`)
		})
		client.SetAPIKey("test-token")
		if _, err := client.LiteHeartbeat(t.Context(), "device", LiteReport{Icons: tt.icons}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLiteHeartbeat(t *testing.T) {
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
			`{"capabilities":["cloudflare-web-v1"],"connection_status":{"active":true,"in_use":true},"remote_access_lease_id":"` + lease + `"}`,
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
			got, err := client.LiteHeartbeat(t.Context(), "device", LiteReport{Status: tt.status, LeaseID: tt.id, InUse: true})
			if err != nil {
				t.Fatal(err)
			}
			if tt.id == "" {
				if got.LeaseID != lease || got.Provider != "cloudflare" || got.ExpiresAtMS != 1800000000000 || got.Profile.Name != "web" || got.Profile.Version != 1 || got.Cloudflare != (CloudflareGrant{"test", "t", "fake", "web.example.test", "org", "aud"}) {
					t.Fatal("grant fields did not round trip")
				}
			} else if got != (LiteResponse{}) {
				t.Error("withdrawal returned a grant")
			}
		})
	}
}

type liteRoundTrip func(*http.Request) string

func (f liteRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) {
	defer r.Body.Close()
	return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(f(r)))}, nil
}

// liteTestClient runs Lite requests against an in-memory response handler.
func liteTestClient(handler liteRoundTrip) *Client {
	return &Client{baseURL: "https://lite.example.test", apiKey: "fake-token", httpClient: &http.Client{Transport: handler}}
}

func TestLiteHTTPStatusErrors(t *testing.T) {
	for _, code := range []int{401, 403, 429, 500, 503} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			client := newTestAPIClient(t, func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(code)
				_, _ = io.WriteString(w, r.Header.Get("Authorization")+" private-body")
			})
			client.SetAPIKey("private-token")
			_, heartbeatErr := client.LiteHeartbeat(t.Context(), "device", LiteReport{})
			buttonErr := client.ButtonPressed(t.Context(), "device")
			for name, err := range map[string]error{"heartbeat": heartbeatErr, "button": buttonErr} {
				status, ok := errors.AsType[HTTPStatusError](err)
				if !ok || int(status) != code || errors.Is(err, ErrLiteUnavailable) {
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

func TestLiteHeartbeatTransportFailures(t *testing.T) {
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
			_, err := client.Poll(t.Context(), "device", PollRequest{})
			cause := tt.fail.requestErr
			if cause == nil {
				cause = tt.fail.readErr
			}
			if _, ok := errors.AsType[*transportIOError](err); !ok || !errors.Is(err, cause) || strings.Contains(err.Error(), "private") {
				t.Fatalf("expected sanitized Full transport error with original cause, got %v", err)
			}
			_, err = client.LiteHeartbeat(t.Context(), "device", LiteReport{})
			if !errors.Is(err, ErrLiteUnavailable) || strings.Contains(err.Error(), "private") {
				t.Fatalf("expected sanitized Lite network failure, got %v", err)
			}
			if errors.Is(err, context.DeadlineExceeded) != errors.Is(cause, context.DeadlineExceeded) {
				t.Fatal("Lite lost the distinction between timeout and disconnection")
			}
		})
	}
}

func TestLiteRejectsCommandsAndMalformedResponses(t *testing.T) {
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
		client := liteTestClient(func(*http.Request) string { return body })
		_, err := client.LiteHeartbeat(t.Context(), "device", LiteReport{})
		if err == nil || errors.Is(err, ErrLiteUnavailable) || strings.Contains(err.Error(), "private") {
			t.Errorf("unexpected result for %s: %v", body, err)
		}
	}
}

func TestLiteSSHHeartbeat(t *testing.T) {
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
		client := liteTestClient(func(r *http.Request) string {
			if body, err := io.ReadAll(r.Body); err != nil || string(body) != tt.want {
				t.Errorf("wrong SSH heartbeat %s (%v)", body, err)
			}
			return `{"data":{"commands":[],"remote_access_profile":{"name":"ssh","version":1}` + id +
				`,"ssh_authorize":{"session_ref":"` + lease + `","target_user":"nixstasis-support","public_key":"` + operator + `","host_public_key":"` + host + `"}}}`
		})
		got, err := client.LiteHeartbeat(t.Context(), "device", LiteReport{
			Status: telemetry.ConnectionStatus{Active: tt.active}, LeaseID: tt.lease, SSHHostKey: tt.hostKey, SSHAuthorizedKey: operator,
		})
		want := LiteSSHAuthorize{SessionRef: lease, TargetUser: "nixstasis-support", PublicKey: operator, HostPublicKey: host}
		if err != nil || got.LeaseID != lease || got.Profile.Name != "ssh" || got.SSHAuthorize != want {
			t.Fatalf("SSH authorization did not round trip: %v", err)
		}
	}
}

func TestLiteActionWireContract(t *testing.T) {
	for _, extra := range []string{"", `,"script":"anything"`, `,"args":[]`} {
		client := liteTestClient(func(req *http.Request) string {
			b, err := io.ReadAll(req.Body)
			if err != nil || !strings.Contains(string(b), `"actions-v1"`) || !strings.Contains(string(b), `"type":"quick"`) || !strings.Contains(string(b), `"action_result":{"id":"prior","success":false}`) {
				t.Fatalf("missing catalog or result: %s", b)
			}
			return `{"data":{"commands":[],"action":{"id":"job","revision":"test","action":"run","expires_at_ms":123` + extra + `}}}`
		})
		resp, err := client.LiteHeartbeat(t.Context(), "device", LiteReport{Actions: &ActionCatalog{Revision: "test", Items: []ActionChoice{{ID: "run", Label: "Flash LEDs", Type: "quick"}}}, Result: &ActionResult{ID: "prior"}})
		if err != nil || (resp.Action != nil) != (extra == "") {
			t.Fatalf("action with extra %q: %+v %v", extra, resp.Action, err)
		}
	}
}

func TestLiteHeartbeatProgress(t *testing.T) {
	for _, percent := range []*int{nil, new(0), new(42)} {
		client := liteTestClient(func(req *http.Request) string {
			var body struct {
				Capabilities []string       `json:"capabilities"`
				Actions      *ActionCatalog `json:"actions"`
				Progress     map[string]any `json:"action_progress"`
			}
			if err := json.UnmarshalRead(req.Body, &body); err != nil {
				t.Fatal(err)
			}
			if !slices.Contains(body.Capabilities, "actions-v1") || body.Actions != nil {
				t.Fatal("progress must retain the capability without offering new work")
			}
			value, sent := body.Progress["percent"]
			if body.Progress["state"] != "running" || sent != (percent != nil) || (sent && value != float64(*percent)) {
				t.Fatalf("unexpected progress: %v", body.Progress)
			}
			return `{"data":{"commands":[]}}`
		})
		_, err := client.LiteHeartbeat(t.Context(), "device", LiteReport{
			Progress: &actionjob.Report{ID: "job", State: "running", Percent: percent},
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

type liteSocket struct {
	net.Conn
	addr *net.TCPAddr
}

func (c liteSocket) LocalAddr() net.Addr { return c.addr }

func TestLiteHeartbeatUsesLastSocket(t *testing.T) {
	var source, want string
	client := liteTestClient(func(r *http.Request) string {
		trace := httptrace.ContextClientTrace(r.Context())
		if trace == nil || trace.GotConn == nil {
			t.Fatal("no socket observation")
		}
		trace.GotConn(httptrace.GotConnInfo{Conn: liteSocket{addr: &net.TCPAddr{IP: net.ParseIP(source)}}, Reused: true})
		var body struct {
			Uplink *liteUplink `json:"uplink"`
		}
		if err := json.UnmarshalRead(r.Body, &body); err != nil {
			t.Fatal(err)
		}
		if (want == "") != (body.Uplink == nil) || body.Uplink != nil && body.Uplink.IP != want {
			t.Errorf("uplink = %+v, want %q", body.Uplink, want)
		}
		return `{"data":{"commands":[]}}`
	})
	for _, step := range []struct{ local, previous string }{
		{"192.0.2.45", ""}, {"2001:db8::7", "192.0.2.45"}, {"127.0.0.1", "2001:db8::7"}, {"169.254.23.5", ""}, {"::1", ""},
	} {
		source, want = step.local, step.previous
		if _, err := client.LiteHeartbeat(t.Context(), "device", LiteReport{}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLiteHeartbeatSnapshotsSocketAddress(t *testing.T) {
	client := &Client{}
	addr := &net.TCPAddr{IP: net.ParseIP("172.20.30.15")}
	client.rememberLiteSource(httptrace.GotConnInfo{Conn: liteSocket{addr: addr}})
	addr.IP = net.ParseIP("172.20.30.20")
	if got := client.liteSource.Load(); got == nil || got.IP != "172.20.30.15" {
		t.Fatalf("observation changed: %+v", got)
	}
	if !liteInterfaceLabel.MatchString("wan+1") || liteInterfaceLabel.MatchString("bad name") {
		t.Fatal("unexpected interface label format")
	}
}

func TestLiteNameExchange(t *testing.T) {
	const id = "8c353d65-c351-4e6a-9a6f-16ac9dd89d9c"
	for _, enabled := range []bool{false, true} {
		client := liteTestClient(func(req *http.Request) string {
			var body struct {
				Features []string    `json:"capabilities"`
				Ack      *NameResult `json:"name_result"`
			}
			if err := json.UnmarshalRead(req.Body, &body); err != nil {
				t.Fatal(err)
			}
			if slices.Contains(body.Features, "display-name-v1") != enabled || (body.Ack != nil) != enabled || enabled && (body.Ack.Success || body.Ack.Revision != id) {
				t.Fatalf("bad capability or acknowledgement %+v", body)
			}
			return `{"data":{"commands":[],"rename":{"revision":"` + id + `","name":""}}}`
		})
		reply, err := client.LiteHeartbeat(t.Context(), "board", LiteReport{AcceptName: enabled, NameResult: &NameResult{Revision: id}})
		if err != nil || (reply.Rename != nil) != enabled || enabled && (reply.Rename.Name != "" || reply.Rename.Revision != id) {
			t.Fatalf("reset = %+v, %v", reply.Rename, err)
		}
	}
	for _, payload := range []string{`{}`, `{"revision":"r"}`, `{"revision":"r","name":null}`, `{"name":"ok","executable":"tool"}`, `42`} {
		response, err := decodeLiteHeartbeat([]byte(`{"data":{"commands":[],"rename":`+payload+`}}`), LiteReport{AcceptName: true})
		if err != nil || response.Rename != nil {
			t.Fatalf("malformed optional rename affected heartbeat: %+v, %v", response.Rename, err)
		}
	}
}
