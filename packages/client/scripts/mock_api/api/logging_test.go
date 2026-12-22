package api_test

import (
	"bytes"
	"log"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/logging"
	"github.com/RobertDeRose/nixstasis/packages/client/scripts/mock_api/api"
)

func TestHandlerLoggingIsIsolated(t *testing.T) {
	originalLogger := slog.Default()
	var process bytes.Buffer
	original := log.Writer()
	log.SetOutput(&process)
	t.Cleanup(func() { log.SetOutput(original) })

	var output bytes.Buffer
	verbose := api.NewHandler(api.Config{AllowUnknownIDs: true, Logger: logging.New(&output, "info", "json")})
	quiet := api.NewHandler(api.Config{AllowUnknownIDs: true})
	for id, h := range map[string]http.Handler{"verbose": verbose, "quiet": quiet} {
		req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/devices/"+id+"/heartbeat", strings.NewReader("{}"))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("heartbeat: HTTP %d", w.Code)
		}
	}
	if !strings.Contains(output.String(), `"device":"verbose"`) || strings.Contains(output.String(), "quiet") {
		t.Fatalf("unexpected handler log: %s", output.String())
	}
	if slog.Default() != originalLogger {
		t.Fatal("the mock replaced the default logger")
	}
	if process.Len() != 0 {
		t.Fatalf("mock used the process logger: %s", process.String())
	}
}
