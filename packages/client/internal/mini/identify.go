package mini

import (
	"context"
	"log/slog"
	"os/exec"
	"strings"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const identifyLimit = 10 * time.Second

// The trusted helper must arm its own <=10s failsafe on start and make stop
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

// Only the polling goroutine updates state. The timer independently runs stop
// even during a blocked request and must finish before another start.
type indicator struct {
	run      func(context.Context, bool) error
	ack      transport.IdentifyAck
	pending  bool
	deadline time.Time
	timer    *time.Timer
	done     chan error

	// Preserve terminal outcomes across withdrawal and intervening actions.
	completed map[string]string
}

func (l *indicator) apply(ctx context.Context, action *transport.IdentifyAction, requested time.Time) {
	if l.run == nil {
		return
	}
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
	l.ack = transport.IdentifyAck{ID: id, State: l.completed[id]}
	l.pending = true
	if l.ack.State != "" {
		return
	}
	if action.Stop || !deadline.After(time.Now()) {
		l.finish(nil)
		return
	}
	l.start(ctx, deadline)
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
			slog.Warn("Mini identification cleanup failed")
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
		slog.Warn("Mini identification failed")
	}
	if l.completed == nil {
		l.completed = make(map[string]string)
	}
	l.completed[l.ack.ID] = l.ack.State
}
