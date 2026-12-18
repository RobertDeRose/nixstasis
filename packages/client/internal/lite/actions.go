package lite

import (
	"context"
	"crypto/rand"
	"fmt"
	"path/filepath"
	"regexp"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/script"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

var (
	actionID    = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	actionLabel = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,47}$`)
)

// actionRunner belongs to the poll loop. Its worker receives only immutable
// local code and reports a boolean so output and diagnostics stay on the device.
type actionRunner struct {
	catalog *transport.ActionCatalog
	run     map[string]func(context.Context) bool
	done    <-chan transport.ActionResult
	result  *transport.ActionResult
}

// validAction checks the public fields and the local script path before opening the file.
func validAction(entry config.LiteAction) bool {
	return actionID.MatchString(entry.ID) && actionLabel.MatchString(entry.Label) &&
		filepath.IsAbs(entry.Script) && filepath.Ext(entry.Script) == ".stary"
}

// loadActions snapshots only configured files. Changing a script requires a
// restart, which also invalidates any selection from the previous process.
func loadActions(entries []config.LiteAction, runtime script.RuntimeConfig) (actionRunner, error) {
	var jobs actionRunner
	if len(entries) == 0 {
		return jobs, nil
	}
	if len(entries) > 12 {
		return jobs, fmt.Errorf("lite.actions allows at most 12 actions")
	}
	jobs.run = make(map[string]func(context.Context) bool)
	jobs.catalog = &transport.ActionCatalog{Revision: rand.Text()}
	labels := map[string]bool{}
	quick := false
	for _, entry := range entries {
		if !validAction(entry) || jobs.run[entry.ID] != nil || labels[entry.Label] {
			return actionRunner{}, fmt.Errorf("invalid or duplicate lite.actions entry %q", entry.ID)
		}
		switch entry.Type {
		case "", "menu":
			entry.Type = "menu"
		case "quick":
			if quick {
				return actionRunner{}, fmt.Errorf("lite.actions supports only one quick button")
			}
			quick = true
		default:
			return actionRunner{}, fmt.Errorf("invalid lite.actions type for %q", entry.ID)
		}
		fm, body, err := script.ParseStaryFile(entry.Script)
		if err != nil {
			return actionRunner{}, fmt.Errorf("load action %s: %w", entry.ID, err)
		}
		schema, err := script.CompileSchema(fm.Schema)
		if err != nil {
			return actionRunner{}, fmt.Errorf("validate action %s: %w", entry.ID, err)
		}
		jobs.run[entry.ID] = func(ctx context.Context) bool {
			rt := script.NewRuntime(runtime)
			out, err := rt.Execute(ctx, entry.Script, body)
			closeErr := rt.Close()
			return err == nil && closeErr == nil && script.ValidateOutput(schema, out) == nil
		}
		jobs.catalog.Items = append(jobs.catalog.Items, transport.ActionChoice{ID: entry.ID, Label: entry.Label, Type: entry.Type})
		labels[entry.Label] = true
	}
	return jobs, nil
}

// receive retires the acknowledged result and consumes a single-use selection.
// The poller stays responsive to access revocation during a run.
func (a *actionRunner) receive(ctx context.Context, req *transport.ActionRequest) {
	a.result = nil
	if req == nil || a.catalog == nil || a.done != nil || req.Revision != a.catalog.Revision ||
		!validUUID(req.ID) || ctx.Err() != nil {
		return
	}
	run := a.run[req.Action]
	left := time.Until(time.UnixMilli(req.ExpiresAtMS))
	if run == nil || left <= 0 || left > 90*time.Second {
		return
	}
	done := make(chan transport.ActionResult, 1)
	a.done = done
	runCtx, cancel := context.WithTimeout(ctx, min(left, 5*time.Second))
	go func() {
		defer cancel()
		done <- transport.ActionResult{ID: req.ID, Success: run(runCtx) && runCtx.Err() == nil}
	}()
}

// finish rotates the revision before the next heartbeat, including on failure.
func (a *actionRunner) finish(result transport.ActionResult) {
	a.done = nil
	a.result = &result
	a.catalog = &transport.ActionCatalog{Revision: rand.Text(), Items: a.catalog.Items}
}
