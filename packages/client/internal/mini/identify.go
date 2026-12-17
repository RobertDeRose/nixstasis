package mini

import (
	"context"
	"log/slog"
	"os/exec"
	"strings"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const (
	identifyLimit     = 10 * time.Second
	identifyRetention = 2 * time.Minute
	maxCompleted      = 128
)

// identifyHelper requires a trusted helper to arm a <=10s failsafe on start and make stop
// idempotent, including after an interrupted start or an agent crash.
func identifyHelper(path string) func(context.Context, bool) error {
	if path == "" {
		return nil
	}
	return func(ctx context.Context, on bool) error {
		ctx, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		action := "stop"
		if on {
			action = "start"
		}
		cmd := exec.CommandContext(ctx, path, action) // #nosec G204 -- absolute local path and fixed arguments.
		cmd.Env = []string{"PATH=/usr/bin:/bin"}
		return cmd.Run()
	}
}

// indicator belongs to the polling goroutine. The independent stop timer
// must finish before another start.
type indicator struct {
	run      func(context.Context, bool) error
	ack      transport.IdentifyAck
	pending  bool
	deadline time.Time
	timer    *time.Timer
	done     chan error

	completed    map[string]outcome
	blockedUntil time.Time
}

type outcome struct {
	state string
	until time.Time
}

func (l *indicator) enabled() bool { return l.run != nil }

func (l *indicator) busy() bool { return l.timer != nil || l.pending }

func (l *indicator) changed(previous transport.IdentifyAck) bool {
	return l.pending && l.ack != previous
}

// report completes an elapsed stop before advertising the light state.
func (l *indicator) report(ctx context.Context) transport.IdentifyAck {
	if l.timer != nil && !time.Now().Before(l.deadline) {
		l.stop(ctx)
	}
	return l.ack
}

// receive acknowledges the prior report only after a successful heartbeat.
func (l *indicator) receive(ctx context.Context, action *transport.IdentifyAction, requested time.Time) {
	l.pending = false
	l.apply(ctx, action, requested)
}

// prune keeps outcomes beyond the Worker's 90s pickup window, including
// across withdrawals. Only the polling goroutine accesses the map.
func (l *indicator) prune(now time.Time) {
	for id, result := range l.completed {
		if !now.Before(result.until) {
			delete(l.completed, id)
		}
	}
}

func (l *indicator) apply(ctx context.Context, action *transport.IdentifyAction, requested time.Time) {
	if l.run == nil {
		return
	}
	l.prune(time.Now())
	if action == nil || !validUUID(action.ID) || ctx.Err() != nil {
		l.stop(ctx)
		if !l.pending {
			l.ack = transport.IdentifyAck{}
		}
		return
	}
	id := strings.ToLower(action.ID)
	deadline := minDeadline(requested.Add(identifyLimit), time.UnixMilli(action.ExpiresAtMS))
	if id == l.ack.ID {
		if action.Stop || !deadline.After(time.Now()) {
			l.stop(ctx)
		} else if l.timer != nil && deadline.Before(l.deadline) && l.timer.Stop() {
			l.deadline = deadline
			l.timer.Reset(time.Until(deadline))
		}
		return
	}

	l.stop(ctx)
	if !l.begin(id, action.ExpiresAtMS) {
		return
	}
	if action.Stop || !deadline.After(time.Now()) {
		l.finish(nil)
		return
	}
	l.start(ctx, deadline)
}

// begin reuses a terminal outcome or reserves space before starting.
// When full, keep all live outcomes and fail closed for unrecorded actions.
func (l *indicator) begin(id string, expires int64) bool {
	l.ack = transport.IdentifyAck{ID: id, State: l.completed[id].state}
	l.pending = true
	if l.ack.State != "" {
		return false
	}
	now := time.Now()
	if len(l.completed) >= maxCompleted {
		l.blockedUntil = now.Add(identifyRetention)
		l.ack.State = "failed"
		return false
	}
	// Every accepted offer must expire before its outcome can age out.
	if now.Before(l.blockedUntil) || expires > now.Add(identifyRetention).UnixMilli() {
		l.ack.State = "failed"
		l.remember()
		return false
	}
	return true
}

func minDeadline(limit, expiry time.Time) time.Time {
	// Preserve a monotonic local deadline even though the Worker uses wall time.
	now := time.Now()
	return now.Add(min(limit.Sub(now), expiry.Sub(now)))
}

func (l *indicator) start(ctx context.Context, deadline time.Time) {
	startCtx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	if err := l.run(startCtx, true); err != nil {
		// The helper may have switched on before failing or timing out.
		if cleanupErr := l.run(context.WithoutCancel(ctx), false); cleanupErr != nil {
			slog.Warn("Mini identification cleanup failed", "error", cleanupErr)
		}
		l.finish(err)
		return
	}
	l.ack.State = "flashing"
	l.deadline = deadline
	done := make(chan error, 1)
	l.done = done
	l.timer = time.AfterFunc(time.Until(deadline), func() {
		done <- l.run(context.WithoutCancel(ctx), false)
	})
}

func (l *indicator) stop(ctx context.Context) {
	if l.timer == nil {
		return
	}
	if l.timer.Stop() {
		l.finish(l.run(context.WithoutCancel(ctx), false))
	} else {
		l.finish(<-l.done)
	}
}

func (l *indicator) finish(err error) {
	l.timer, l.done = nil, nil
	l.pending = true
	l.ack.State = "stopped"
	if err != nil {
		l.ack.State = "failed"
		slog.Warn("Mini identification failed", "error", err)
	}
	l.remember()
}

func (l *indicator) remember() {
	if l.completed == nil {
		l.completed = make(map[string]outcome)
	}
	l.completed[l.ack.ID] = outcome{state: l.ack.State, until: time.Now().Add(identifyRetention)}
}
