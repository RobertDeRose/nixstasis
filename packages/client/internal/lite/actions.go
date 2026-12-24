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

type beginJob func(string, time.Time) (*actionjob.Job, error)

// Only an invoked launcher could have started a service before reporting failure.
type launchResult struct {
	transport.ActionResult
	invoked bool
}

// actionRunner belongs to the poll loop. Its worker receives only immutable
// local code. Tracked jobs report public status separately from launcher success.
type actionRunner struct {
	catalog  *transport.ActionCatalog
	run      map[string]func(context.Context) bool
	done     <-chan launchResult
	result   *transport.ActionResult
	begin    map[string]beginJob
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
	jobs.begin = make(map[string]beginJob)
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
	expiry := time.UnixMilli(req.ExpiresAtMS)
	left := time.Until(expiry)
	if run == nil || left <= 0 || left > 90*time.Second {
		return
	}
	if begin := a.begin[req.Action]; begin != nil {
		var err error
		a.job, err = begin(req.ID, time.Now())
		if err != nil {
			slog.Warn("Cannot persist action request", "error", err)
			a.failBeforeLaunch(req.ID, "Cannot record request")
			return
		}
		// Syncing the request can consume the entire delivery window.
		if !time.Now().Before(expiry) {
			a.failBeforeLaunch(req.ID, "Request expired before launch")
			return
		}
	}
	done := make(chan launchResult, 1)
	a.done = done
	runCtx, cancel := context.WithDeadline(ctx, minDeadline(time.Now().Add(5*time.Second), expiry))
	go func() {
		defer cancel()
		done <- launchAction(runCtx, req.ID, run)
	}()
}

func launchAction(ctx context.Context, id string, run func(context.Context) bool) launchResult {
	result := launchResult{ActionResult: transport.ActionResult{ID: id}}
	// The deadline can pass before the goroutine or its cancellation timer runs.
	deadline, ok := ctx.Deadline()
	if ctx.Err() != nil || (ok && !time.Now().Before(deadline)) {
		return result
	}
	result.invoked = true
	result.Success = run(ctx) && ctx.Err() == nil
	return result
}

// failBeforeLaunch retains any saved job until the Worker acknowledges the failure.
func (a *actionRunner) failBeforeLaunch(id, message string) {
	if a.job != nil {
		if err := a.job.RecordLaunchFailure(message); err != nil {
			slog.Warn("Cannot persist launch failure", "id", id, "error", err)
		}
	}
	a.progress = &actionjob.Report{ID: id, State: "failed", Message: message}
	a.catalog = &transport.ActionCatalog{Revision: rand.Text(), Items: a.catalog.Items}
}

// finish rotates the revision before the next heartbeat, including on failure.
func (a *actionRunner) finish(result launchResult) {
	a.done = nil
	switch {
	case a.job == nil:
		a.result = &result.ActionResult
	case !result.invoked:
		a.failBeforeLaunch(result.ID, "Launcher did not start")
		return
	case !result.Success:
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
		a.begin[entry.ID] = cfg.Begin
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
