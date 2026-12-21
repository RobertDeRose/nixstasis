package lite

import (
	"context"
	"crypto/rand"
	"fmt"
	"log/slog"
	"path/filepath"
	"regexp"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/actionjob"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/script"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

var (
	actionID    = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	actionLabel = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,47}$`)
)

// actionRunner belongs to the poll loop. Its worker receives only immutable
// local code. Tracked jobs report public status separately from launcher success.
type actionRunner struct {
	catalog  *transport.ActionCatalog
	run      map[string]func(context.Context) bool
	done     <-chan transport.ActionResult
	result   *transport.ActionResult
	async    map[string]actionjob.Config
	job      *actionjob.Job
	progress *actionjob.Report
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
	jobs.async = make(map[string]actionjob.Config)
	paths := map[string]bool{}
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
		choice := transport.ActionChoice{ID: entry.ID, Label: entry.Label, Type: entry.Type}
		if err := jobs.registerJob(entry, &choice, paths); err != nil {
			return actionRunner{}, err
		}
		jobs.catalog.Items = append(jobs.catalog.Items, choice)
		labels[entry.Label] = true
	}
	return jobs, nil
}

// available withholds the catalog until both launch and durable cleanup finish.
func (a *actionRunner) available() *transport.ActionCatalog {
	if a.job != nil || a.done != nil {
		return nil
	}
	return a.catalog
}

// receive retires the acknowledged result and consumes a single-use selection.
// The poller stays responsive to access revocation during a run.
func (a *actionRunner) receive(ctx context.Context, req *transport.ActionRequest) {
	catalog := a.available()
	a.acknowledge()
	if req == nil || catalog == nil || req.Revision != catalog.Revision ||
		!validUUID(req.ID) || ctx.Err() != nil {
		return
	}
	run := a.run[req.Action]
	left := time.Until(time.UnixMilli(req.ExpiresAtMS))
	if run == nil || left <= 0 || left > 90*time.Second {
		return
	}
	if cfg, ok := a.async[req.Action]; ok {
		var err error
		a.job, err = cfg.Begin(req.ID, time.Now())
		if err != nil {
			slog.Warn("Cannot persist action request", "error", err)
			a.progress = &actionjob.Report{ID: req.ID, State: "failed", Message: "Cannot record request"}
			a.catalog = &transport.ActionCatalog{Revision: rand.Text(), Items: a.catalog.Items}
			return
		}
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
	if a.job == nil {
		a.result = &result
	} else if !result.Success {
		// The launcher may have started the job before failing. Only a matching
		// status or the persisted deadline can release the device slot.
		slog.Warn("Action launcher failed, waiting for job status", "id", result.ID)
	}
	a.catalog = &transport.ActionCatalog{Revision: rand.Text(), Items: a.catalog.Items}
}

// observe publishes only the configured job and retains the final report until acknowledged.
func (a *actionRunner) observe() *actionjob.Report {
	if a.job != nil && a.done == nil && (a.progress == nil || a.progress.State == "running") {
		report := a.job.Observe(time.Now())
		a.progress = &report
	}
	return a.progress
}

// registerJob resumes an outstanding request before advertising a fresh catalog.
func (a *actionRunner) registerJob(entry config.LiteAction, choice *transport.ActionChoice, paths map[string]bool) error {
	if cfg := entry.Async; cfg != nil {
		if cfg.Validate() != nil || paths[cfg.Status] {
			return fmt.Errorf("invalid or duplicate async status for %s", entry.ID)
		}
		paths[cfg.Status] = true
		a.async[entry.ID] = *cfg
		choice.Timeout = int(cfg.Timeout / time.Second)
		job, err := cfg.Resume()
		if err != nil || (job != nil && a.job != nil) {
			return fmt.Errorf("cannot recover async action %s", entry.ID)
		}
		if job != nil {
			a.job = job
		}
	}
	return nil
}

// acknowledge keeps the device slot locked until delivery of a terminal result.
func (a *actionRunner) acknowledge() {
	a.result = nil
	if a.progress != nil && a.progress.State != "running" {
		if a.job != nil {
			if err := a.job.Acknowledge(); err != nil {
				slog.Warn("Cannot release action request", "error", err)
				return
			}
		}
		a.job = nil
		a.progress = nil
	}
}
