package lite

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"log/slog"
	"os/exec"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

// nameHandler keeps one local operation in flight, independent of SSH and action polling.
type nameHandler struct {
	done   <-chan transport.NameResult
	result *transport.NameResult
}

// report retains the acknowledgement through failed polls.
func (h *nameHandler) report() *transport.NameResult {
	select {
	case result := <-h.done:
		h.finish(result)
	default:
	}
	return h.result
}

func (h *nameHandler) finish(result transport.NameResult) {
	h.done = nil
	h.result = &result
	if !result.Success {
		slog.Warn("Lite display name handler failed")
	}
}

// receive runs only the configured executable. Repeated deliveries of the same
// revision return its result without running it again.
func (h *nameHandler) receive(ctx context.Context, path string, change *transport.NameChange) {
	if path == "" || h.done != nil || ctx.Err() != nil {
		return
	}
	if change == nil {
		h.result = nil
		return
	}
	if !validUUID(change.Revision) || (h.result != nil && change.Revision == h.result.Revision) {
		return
	}
	h.result = nil
	done := make(chan transport.NameResult, 1)
	h.done = done
	go func(update transport.NameChange) {
		done <- transport.NameResult{Revision: update.Revision, Success: applyName(ctx, path, update)}
	}(*change)
}

// validName mirrors Lite's 64 UTF-16 unit display limit. Only an explicit empty name resets it.
func validName(name string) bool {
	if name == "" {
		return true
	}
	if !utf8.ValidString(name) || strings.TrimSpace(name) != name {
		return false
	}
	units := 0
	visible := false
	for _, r := range name {
		units += utf16.RuneLen(r)
		if units > 64 || unicode.IsControl(r) || unicode.In(r, unicode.Bidi_Control, unicode.Zl, unicode.Zp) {
			return false
		}
		if !unicode.IsSpace(r) && !unicode.Is(unicode.Cf, r) {
			visible = true
		}
	}
	return visible
}

// applyName passes data on stdin with no inherited environment, shell or captured output.
func applyName(ctx context.Context, path string, update transport.NameChange) bool {
	if !validName(update.Name) {
		return false
	}
	data, err := json.Marshal(update)
	if err != nil {
		return false
	}
	bounded, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(bounded, path) // #nosec G204 -- absolute executable from the local configuration.
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
	cmd.Stdin = bytes.NewReader(data)
	cmd.WaitDelay = time.Second
	return cmd.Run() == nil
}
