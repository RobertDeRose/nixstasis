package api_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/RobertDeRose/nixstasis/packages/client/scripts/mock_api/api"
)

const base = "/api/v1/devices/unit/"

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
