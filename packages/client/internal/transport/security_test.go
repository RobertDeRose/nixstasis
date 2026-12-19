package transport

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
)

func TestNewClientURLPolicy(t *testing.T) {
	for _, tc := range []struct {
		url   string
		allow bool
		ok    bool
	}{
		{"https://api.example.com", false, true},
		{"https://127.0.0.1:4000", false, true},
		{"http://127.0.0.1:4000", false, false},
		{"http://127.0.0.1:4000", true, true},
		{"http://127.1.2.3:4000", true, true},
		{"http://[::1]:4000", true, true},
		{"http://localhost:4000", true, true},
		{"http://api.example.com", true, false},
		{"http://192.168.1.1", true, false},
		{"http://0.0.0.0", true, false},
		{"http://localhost.example.com", true, false},
		{"http://127.0.0.1.example.com", true, false},
		{"ftp://localhost", true, false},
		{"//localhost:4000", true, false},
		{"https://", false, false},
		{"https://user:secret@api.example.com", false, false},
		{"https://api.example.com?api_key=secret", false, false},
		{"https://api.example.com?", false, false},
		{"https://api.example.com#fragment", false, false},
		{"https://api.example.com:bad", false, false},
	} {
		t.Run(tc.url, func(t *testing.T) {
			_, err := NewClient(config.APIConfig{URL: tc.url, AllowLoopbackHTTP: tc.allow})
			if (err == nil) != tc.ok {
				t.Fatalf("NewClient() error = %v, want valid=%v", err, tc.ok)
			}
		})
	}
}

func TestHTTPRequiresExplicitLoopbackOptIn(t *testing.T) {
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"data":{"id":"device","api_token":"runtime-token"}}`)
	}))
	defer srv.Close()
	if _, err := NewClient(config.APIConfig{URL: srv.URL}); err == nil {
		t.Fatal("default client accepted HTTP")
	}
	if requests.Load() != 0 {
		t.Fatal("rejected URL sent a request")
	}
	client, err := NewClient(config.APIConfig{URL: strings.Replace(srv.URL, "127.0.0.1", "localhost", 1), AllowLoopbackHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	tr := client.httpClient.Transport.(*http.Transport)
	if tr.Proxy != nil {
		t.Fatal("loopback HTTP must bypass environment proxies")
	}
	if _, err := tr.DialContext(context.Background(), "tcp", "192.0.2.1:80"); err == nil {
		t.Fatal("loopback dialer accepted a remote address")
	}
	if _, err := client.RegisterDeviceCredentials(context.Background(), identity.DeviceIdentity{}, "proof", "replacement"); err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 1 {
		t.Fatal("explicit loopback HTTP did not reach local server")
	}
}

func TestHTTPSCertificateVerification(t *testing.T) {
	var requests atomic.Int32
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"data":{"id":"device","api_token":"runtime-token"}}`)
	}))
	srv.Config.ErrorLog = log.New(io.Discard, "", 0)
	srv.StartTLS()
	defer srv.Close()
	for _, tc := range []struct {
		name      string
		trusted   bool
		wrongHost bool
	}{
		{name: "untrusted certificate"},
		{name: "trusted certificate", trusted: true},
		{name: "wrong hostname", trusted: true, wrongHost: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			apiURL := srv.URL
			if tc.wrongHost {
				apiURL = strings.Replace(apiURL, "127.0.0.1", "wrong.invalid", 1)
			}
			client, err := NewClient(config.APIConfig{URL: apiURL})
			if err != nil {
				t.Fatal(err)
			}
			tr := client.httpClient.Transport.(*http.Transport)
			tr.Proxy = nil
			if tc.trusted {
				roots := x509.NewCertPool()
				roots.AddCert(srv.Certificate())
				tr.TLSClientConfig = &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
			}
			if tc.wrongHost {
				tr.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
					return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
				}
			}
			defer tr.CloseIdleConnections()
			before := requests.Load()
			_, err = client.RegisterDeviceCredentials(context.Background(), identity.DeviceIdentity{}, "proof", "replacement")
			wantSuccess := tc.trusted && !tc.wrongHost
			if (err == nil) != wantSuccess {
				t.Fatalf("register error = %v, want success=%v", err, wantSuccess)
			}
			if !wantSuccess && requests.Load() != before {
				t.Fatal("credentials reached a server with an invalid certificate")
			}
		})
	}
}

// newTestAPIClient routes all origins to one in-memory server while retaining
// the production client's redirect policy.
func newTestAPIClient(t *testing.T, handler http.HandlerFunc) *Client {
	t.Helper()
	client, err := NewClient(config.APIConfig{URL: "https://example.com"})
	if err != nil {
		t.Fatal(err)
	}
	client.httpClient.Transport = httptest.NewTestServer(t, handler).Client().Transport
	return client
}

func TestResponseErrorsOmitCredentials(t *testing.T) {
	client := newTestAPIClient(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"data":{"remote_access_expires_at_ms":"private-token","ok":"private-token"}}`)
	})
	client.SetAPIKey("private-token")
	_, pollErr := client.Poll(t.Context(), "device", telemetry.Payload{}, telemetry.ConnectionStatus{})
	_, heartbeatErr := client.LiteHeartbeat(t.Context(), "device", LiteReport{})
	buttonErr := client.ButtonPressed(t.Context(), "device")
	for name, err := range map[string]error{"poll": pollErr, "heartbeat": heartbeatErr, "button": buttonErr} {
		if err == nil || errors.Is(err, ErrLiteUnavailable) || strings.Contains(err.Error(), "private-token") {
			t.Errorf("%s: expected a sanitized invalid response error, got %v", name, err)
		}
	}
}

func TestAPIRedirectsNeverForwardCredentials(t *testing.T) {
	for _, status := range []int{301, 302, 303, 307, 308} {
		for destination, location := range map[string]string{
			"same origin":    "/redirected",
			"HTTP downgrade": "http://example.com/redirected",
			"foreign HTTPS":  "https://other.example.com/redirected",
		} {
			t.Run(http.StatusText(status)+"/"+destination, func(t *testing.T) {
				client := newTestAPIClient(t, func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path == "/redirected" {
						t.Error("API client followed a redirect")
						return
					}
					w.Header().Set("Location", location)
					w.WriteHeader(status)
				})
				client.SetAPIKey("secret-runtime-token")
				_, registerErr := client.RegisterDeviceCredentials(context.Background(), identity.DeviceIdentity{}, "secret-proof", "secret-replacement")
				_, pollErr := client.Poll(context.Background(), "device", telemetry.Payload{}, telemetry.ConnectionStatus{})
				resultsErr := client.SendCommandResults(context.Background(), "device", nil)
				_, payloadErr := client.FetchCommandPayload(context.Background(), "device", "ref")
				_, heartbeatErr := client.LiteHeartbeat(t.Context(), "device", LiteReport{})
				buttonErr := client.ButtonPressed(t.Context(), "device")
				for name, err := range map[string]error{
					"register": registerErr, "poll": pollErr, "results": resultsErr,
					"payload": payloadErr, "LiteHeartbeat": heartbeatErr, "ButtonPressed": buttonErr,
				} {
					if got, ok := errors.AsType[*HTTPStatusError](err); !ok || got.StatusCode != status {
						t.Errorf("%s: expected redirect status %d, got %v", name, status, err)
						continue
					}
					if strings.Contains(err.Error(), "secret-") {
						t.Fatal("error exposed credentials")
					}
				}
			})
		}
	}
}
