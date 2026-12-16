package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"sync/atomic"
	"testing"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
)

func TestButtonPressed(t *testing.T) {
	const device = "11111111-1111-4111-8111-111111111111"
	path := filepath.Join(t.TempDir(), "id")
	t.Setenv("NIXSTASIS_IDENTITY_PATH", path)
	store := identity.NewStore(path)
	cmd := *buttonPressedCmd
	cfg := &config.Config{}
	cmd.SetContext(context.WithValue(t.Context(), configContextKey{}, cfg))
	if cmd.Args(&cmd, []string{"event-id"}) == nil {
		t.Fatal("accepted user-supplied event ID")
	}
	if err := store.SaveUUID(device); err != nil {
		t.Fatal(err)
	}
	cfg.Mini.Enabled = true
	if err := cmd.RunE(&cmd, nil); err == nil {
		t.Fatal("accepted missing token")
	}
	if err := store.Save(identity.Credentials{UUID: device, Token: "test-token"}); err != nil {
		t.Fatal(err)
	}
	event := regexp.MustCompile(`^\{"event_id":"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}"\}$`)
	seen := make(map[string]bool)
	for _, tt := range []struct {
		status int
		body   string
		ok     bool
	}{
		{200, `{"data":{"ok":true}}`, true},
		{202, `{"data":{"ok":true}}`, false},
		{200, `{"data":{"ok":false}}`, false},
		{200, `{"ok":true}`, false},
		{200, "", false},
		{500, "", false},
	} {
		var calls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			if r.Method != http.MethodPost || r.URL.RequestURI() != "/api/v1/devices/"+device+"/button" ||
				r.Header.Get("Authorization") != "Bearer test-token" || r.Header.Get("Content-Type") != "application/json" {
				t.Error("unexpected button request")
			}
			body, err := io.ReadAll(r.Body)
			if err != nil || !event.Match(body) || seen[string(body)] {
				t.Errorf("expected a fresh event UUIDv4, got %s (%v)", body, err)
			}
			seen[string(body)] = true
			w.WriteHeader(tt.status)
			io.WriteString(w, tt.body)
		}))
		cfg.API = config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true}
		cfg.Mini.Enabled = false
		if err := cmd.RunE(&cmd, nil); err == nil || calls.Load() != 0 {
			t.Fatal("button press available outside Mini mode")
		}
		cfg.Mini.Enabled = true
		err := cmd.RunE(&cmd, nil)
		server.Close()
		if (err == nil) != tt.ok || calls.Load() != 1 {
			t.Fatalf("response %d %q: %v (%d calls)", tt.status, tt.body, err, calls.Load())
		}
	}
}
