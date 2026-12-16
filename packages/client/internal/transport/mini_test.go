package transport

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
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
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "POST" || r.URL.RequestURI() != "/api/v1/devices/device/heartbeat" || r.Header.Get("Authorization") != "Bearer test-token" || r.Header.Get("Content-Type") != "application/json" {
					t.Error("unexpected request")
				}
				if body, err := io.ReadAll(r.Body); err != nil || string(body) != tt.want {
					t.Errorf("wrong heartbeat %s (%v)", body, err)
				}
				io.WriteString(w, tt.response)
			}))
			defer server.Close()
			client, err := NewClient(config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true})
			if err != nil {
				t.Fatal(err)
			}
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

func TestMiniRejectsCommandsAndMalformedResponses(t *testing.T) {
	for _, body := range []string{
		"", `{}`, `{"data":{"commands":null}}`,
		`{"data":{"commands":[{"type":"run_script"}]}}`,
		`{"data":{"commands":[],"remote_access_token":"private"}}`,
		`{"data":{"commands":[],"cloudflare":{"origin":"private"}}}`,
		`{"data":{"commands":[],"remote_access_expires_at_ms":"private"}}`,
		`{"data":{"commands":[],"commands":[]}}`,
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, body) }))
		client, err := NewClient(config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true})
		if err != nil {
			t.Fatal(err)
		}
		client.SetAPIKey("fake-token")
		_, err = client.MiniHeartbeat(context.Background(), "device", MiniReport{})
		server.Close()
		if err == nil || strings.Contains(err.Error(), "private") {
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
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if body, err := io.ReadAll(r.Body); err != nil || string(body) != want+"}" {
					t.Errorf("unexpected report %s (%v)", body, err)
				}
				io.WriteString(w, `{"data":{"commands":[],"identify":`+action+`}}`)
			}))
			defer server.Close()
			client, err := NewClient(config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true})
			if err != nil {
				t.Fatal(err)
			}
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
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			if !tt.enabled && strings.Contains(string(body), "identify") {
				t.Errorf("unconfigured device reported identify: %s", body)
			}
			io.WriteString(w, `{"data":{"commands":[],"remote_access_provider":"cloudflare","identify":`+tt.action+`}}`)
		}))
		client, err := NewClient(config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true})
		if err != nil {
			t.Fatal(err)
		}
		client.SetAPIKey("fake-token")
		report := MiniReport{IdentifyCapable: tt.enabled, Identify: IdentifyAck{ID: "ignored", State: "failed"}}
		got, err := client.MiniHeartbeat(t.Context(), "device", report)
		server.Close()
		if err != nil || got.Identify != nil || got.Provider != "cloudflare" {
			t.Errorf("unexpected result for %s: %+v, %v", tt.action, got, err)
		}
	}
}
