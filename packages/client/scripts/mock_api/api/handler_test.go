package api_test

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
	"github.com/RobertDeRose/nixstasis/packages/client/scripts/mock_api/api"
)

const base = "/api/v1/devices/unit/"

func mockClient(t *testing.T) (http.Handler, *transport.Client) {
	t.Helper()
	handler := api.NewHandler(api.Config{})
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client, err := transport.NewClient(config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true})
	if err != nil {
		t.Fatal(err)
	}

	return handler, client
}

func TestRegistrationCredentialsCanBeStoredAndUsedForPolling(t *testing.T) {
	_, client := mockClient(t)
	id := identity.DeviceIdentity{MACAddress: "AA:BB:CC:11:22:33"}
	registered, err := client.RegisterDeviceCredentials(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	store := identity.NewStore(filepath.Join(t.TempDir(), "device.json"))
	if err := store.Save(identity.Credentials{UUID: registered.UUID, Token: registered.Token, MACAddress: id.MACAddress}); err != nil {
		t.Fatal(err)
	}
	saved, err := store.Load()
	if err != nil {
		t.Fatal(err)
	}
	if saved.Token == "" || saved.Token != registered.Token {
		t.Fatal("missing or changed runtime token")
	}
	client.SetAPIKey(saved.Token)
	if _, err := client.Poll(t.Context(), saved.UUID, transport.PollRequest{}); err != nil {
		t.Fatal(err)
	}
}

func TestHeartbeatPreservesQueuedSSHPublicKeys(t *testing.T) {
	h, client := mockClient(t)
	const command = `{"command_id":"one","type":"ssh_authorize","public_key":"ssh-ed25519 example"}`
	for _, body := range []string{command, "[" + command + "]", `{"commands":[` + command + `]}`} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequestWithContext(t.Context(), http.MethodPost, base+"commands", strings.NewReader(body)))
		if w.Code != http.StatusAccepted {
			t.Fatalf("queue: HTTP %d", w.Code)
		}

		poll, err := client.Poll(t.Context(), "unit", transport.PollRequest{})
		if err != nil {
			t.Fatal(err)
		}
		if len(poll.Commands) != 1 || poll.Commands[0].PublicKey != "ssh-ed25519 example" {
			t.Fatalf("unexpected commands: %+v", poll.Commands)
		}
	}
}

func TestConcurrentDeviceReads(t *testing.T) {
	const payload = `{"content_type":"text/plain","name":"script","data":"sample"}`
	for _, tc := range []struct{ name, read, write, body, want string }{
		{"results", "command_results", "command_results", `{"results":[{"command_id":"example","status":"OK"}]}`, `"command_id":"example"`},
		{"telemetry", "telemetry", "heartbeat", `{"pause_commands":true,"telemetry":{"sample":42}}`, `"sample":42`},
		{"payload", "command_payloads/a", "command_payloads/a", payload, `"data":"sample"`},
		{"upload", "command_payloads/a", "command_payloads", payload, `"data":"sample"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := api.NewHandler(api.Config{AllowUnknownIDs: true})
			send := func(method, path, body string) {
				w := httptest.NewRecorder()
				h.ServeHTTP(w, httptest.NewRequestWithContext(t.Context(), method, base+path, strings.NewReader(body)))
				if w.Code != http.StatusOK && w.Code != http.StatusAccepted {
					t.Errorf("%s %s: HTTP %d", method, path, w.Code)
				} else if method == http.MethodGet && !strings.Contains(w.Body.String(), tc.want) {
					t.Errorf("unexpected %s response: %s", path, w.Body.String())
				}
			}
			seed := tc.write
			if tc.write == "command_payloads" {
				seed = tc.read
			}
			send(http.MethodPost, seed, tc.body)

			var wg sync.WaitGroup
			wg.Go(func() {
				for range 32 {
					send(http.MethodPost, tc.write, tc.body)
				}
			})
			for range 32 {
				send(http.MethodGet, tc.read, "")
			}
			wg.Wait()
		})
	}
}
