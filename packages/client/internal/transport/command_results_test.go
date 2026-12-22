package transport_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
	"github.com/RobertDeRose/nixstasis/packages/client/scripts/mock_api/api"
)

func TestCommandResultHTTPRetries(t *testing.T) {
	for _, tc := range []struct {
		status int
		retry  bool
	}{
		{http.StatusOK, false},
		{http.StatusAccepted, false},
		{http.StatusBadRequest, false},
		{http.StatusRequestEntityTooLarge, false},
		{http.StatusRequestTimeout, true},
		{http.StatusTooManyRequests, true},
		{http.StatusInternalServerError, true},
		{http.StatusBadGateway, true},
		{http.StatusServiceUnavailable, true},
		{http.StatusGatewayTimeout, true},
	} {
		t.Run(http.StatusText(tc.status), func(t *testing.T) {
			server := httptest.NewServer(api.NewHandler(api.Config{
				ResultStatus: func(string, []transport.CommandResult) int { return tc.status },
			}))
			defer server.Close()
			client, err := transport.NewClient(config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true})
			if err != nil {
				t.Fatal(err)
			}
			results := []transport.CommandResult{{CommandID: "c1", Status: transport.CommandStatusOK}}
			err = client.SendCommandResults(t.Context(), "device", results)
			var want error
			if tc.status != http.StatusOK && tc.status != http.StatusAccepted {
				want = transport.HTTPStatusError(tc.status)
			}
			if !errors.Is(err, want) || transport.RetryableResultError(err) != tc.retry {
				t.Fatalf("got %v, want %v with retry = %t", err, want, tc.retry)
			}
		})
	}
}
