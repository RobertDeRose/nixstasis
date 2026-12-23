package lite

import (
	"encoding/json/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

func TestDisplayNamePolicy(t *testing.T) {
	if err := validateLocal(config.LiteConfig{NameHandler: "relative"}); err == nil || !strings.Contains(err.Error(), "name_handler") {
		t.Fatal("relative name handler accepted")
	}
	for _, s := range []string{" A", "a\nb", "a\x00b", "a\u202eb", "\u200b", strings.Repeat("🚪", 33)} {
		if validName(s) {
			t.Errorf("accepted %q", s)
		}
	}
	for _, s := range []string{"", "R&D – Door 1", strings.Repeat("🚪", 32)} {
		if !validName(s) {
			t.Errorf("rejected %q", s)
		}
	}
}

func TestNameHandlerDelivery(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "apply")
	if err := os.WriteFile(path, []byte(`#!/bin/sh
test "$#" = 0 || exit 2
test -z "$PRIVATE_TEST_VALUE" || exit 3
cat >> "$0.received"
`), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PRIVATE_TEST_VALUE", "do not inherit")
	s := session{}
	change := transport.NameChange{Revision: testRequestID, Name: "R&D ' $(exit 1) – West"}
	deliver := fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
		if r.AcceptName != (s.cfg.NameHandler != "") {
			t.Fatal("capability did not follow local opt-in")
		}
		return transport.LiteResponse{Rename: &change}, nil
	})
	ctx := t.Context()
	s.heartbeat(ctx, deliver, "board")
	if s.names.done != nil {
		t.Fatal("unsolicited rename started a handler")
	}
	s.cfg.NameHandler = path
	s.heartbeat(ctx, deliver, "board")
	s.heartbeat(ctx, deliver, "board")
	deadline := time.Now().Add(3 * time.Second)
	for s.names.report() == nil && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if r := s.names.report(); r == nil || !r.Success || r.Revision != change.Revision {
		t.Fatalf("unexpected outcome %+v", r)
	}
	s.heartbeat(ctx, deliver, "board")
	if s.names.done != nil {
		t.Fatal("replayed a completed revision")
	}
	data, err := os.ReadFile(path + ".received")
	var got transport.NameChange
	if err != nil || json.Unmarshal(data, &got) != nil || got != change {
		t.Fatalf("handler received %q, %v", data, err)
	}
	s.heartbeat(ctx, fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
		if r.NameResult == nil || !r.NameResult.Success {
			t.Fatal("missing acknowledgement")
		}
		return transport.LiteResponse{}, transport.ErrLiteUnavailable
	}), "board")
	if s.names.report() == nil {
		t.Fatal("lost acknowledgement on network failure")
	}
	s.heartbeat(ctx, fakeHeartbeat(func(transport.LiteReport) (transport.LiteResponse, error) { return transport.LiteResponse{}, nil }), "board")
	if s.names.report() != nil {
		t.Fatal("acknowledgement was not cleared")
	}
}

func TestNameHandlerErrors(t *testing.T) {
	h := nameHandler{}
	h.receive(t.Context(), "/bin/false", &transport.NameChange{Revision: testRequestID})
	select {
	case r := <-h.done:
		if r.Success || r.Revision != testRequestID {
			t.Fatal("wrong failure acknowledgement")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("missing result")
	}
	if applyName(t.Context(), "/bin/true", transport.NameChange{Name: "\n"}) {
		t.Fatal("malformed name passed to a handler")
	}
}
