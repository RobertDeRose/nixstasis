package mini

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const identifyID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

func TestIdentifyLocalHelper(t *testing.T) {
	cfg := localConfig()
	cfg.IdentifyPath = "identify"
	if validateLocal(cfg) == nil || identifyHelper("") != nil {
		t.Fatal("allowed PATH lookup or unconfigured helper")
	}
	path := filepath.Join(t.TempDir(), "local helper")
	cfg.IdentifyPath = path
	if err := validateLocal(cfg); err != nil {
		t.Fatal(err)
	}
	const script = `#!/bin/sh
[ "$#" = 1 ] || exit 1
printf '%s\n' "$1" >> "$0.log"
`
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	l := indicator{run: identifyHelper(path)}
	a := transport.IdentifyAction{ID: identifyID, ExpiresAtMS: time.Now().Add(time.Minute).UnixMilli()}
	l.apply(t.Context(), &a, time.Now())
	defer l.stop(t.Context())
	if l.ack.State != "flashing" {
		t.Fatal("helper did not start")
	}
	a.Stop = true
	l.apply(t.Context(), &a, time.Now())
	l.apply(t.Context(), &a, time.Now())
	if got, err := os.ReadFile(path + ".log"); err != nil || string(got) != "start\nstop\n" || l.ack.State != "stopped" {
		t.Fatalf("unexpected helper calls %q (%v), ack %+v", got, err, l.ack)
	}
}

func TestIdentifyDeadline(t *testing.T) {
	for _, cutoff := range []time.Duration{3 * time.Second, 10 * time.Second} {
		t.Run(cutoff.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				requested := time.Now()
				var calls []bool
				l := indicator{run: func(_ context.Context, on bool) error {
					calls = append(calls, on)
					if !on && time.Since(requested) != cutoff {
						t.Errorf("stop at %v, want %v", time.Since(requested), cutoff)
					}
					return nil
				}}
				defer l.stop(t.Context())
				a := transport.IdentifyAction{ID: identifyID, ExpiresAtMS: requested.Add(90 * time.Second).UnixMilli()}
				time.Sleep(time.Second)
				l.apply(t.Context(), &a, requested)
				if cutoff < identifyLimit {
					a.ExpiresAtMS = requested.Add(cutoff).UnixMilli()
					l.apply(t.Context(), &a, time.Now())
				}
				a.ID = strings.ToUpper(a.ID)
				a.ExpiresAtMS = requested.Add(90 * time.Second).UnixMilli()
				l.apply(t.Context(), &a, time.Now())
				// No polling until well after the deadline.
				time.Sleep(time.Minute)
				synctest.Wait()
				if !slices.Equal(calls, []bool{true, false}) {
					t.Fatalf("cutoff without polling: %v", calls)
				}
				l.finish(<-l.done)
				l.apply(t.Context(), &a, time.Now())
				if len(calls) != 2 || l.ack.State != "stopped" {
					t.Fatal("repeat restarted expired action")
				}
			})
		})
	}
}

func TestIdentifyWithdrawalAndFailure(t *testing.T) {
	for _, tt := range []struct {
		name                string
		followup            *transport.IdentifyAction
		failStart, failStop bool
		want                string
	}{
		{"withdraw", nil, false, false, "stopped"},
		{"invalid", &transport.IdentifyAction{ID: "invalid"}, false, false, "stopped"},
		{"expired", &transport.IdentifyAction{ID: identifyID, ExpiresAtMS: 1}, false, false, "stopped"},
		{"start failure", nil, true, false, "failed"},
		{"stop failure", nil, false, true, "failed"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var calls []bool
			l := indicator{run: func(_ context.Context, on bool) error {
				calls = append(calls, on)
				if (on && tt.failStart) || (!on && tt.failStop) {
					return errors.New("helper failure")
				}
				return nil
			}}
			defer l.stop(t.Context())
			a := transport.IdentifyAction{ID: identifyID, ExpiresAtMS: time.Now().Add(time.Minute).UnixMilli()}
			l.apply(t.Context(), &a, time.Now())
			if !tt.failStart {
				l.pending = false
				l.apply(t.Context(), tt.followup, time.Now())
			}
			l.apply(t.Context(), &a, time.Now())
			// A delayed retry after a successful report and withdrawal must
			// reproduce the outcome, including helper failure.
			l.pending = false
			l.apply(t.Context(), nil, time.Now())
			if l.ack != (transport.IdentifyAck{}) {
				t.Fatal("retained acknowledged status after withdrawal")
			}
			l.apply(t.Context(), &a, time.Now())
			if !slices.Equal(calls, []bool{true, false}) || !l.pending || l.ack.State != tt.want {
				t.Fatalf("calls %v, ack %+v", calls, l.ack)
			}
		})
	}
}

func TestIdentifyRefusesStaleOrInvalidStart(t *testing.T) {
	now := time.Now()
	future := now.Add(time.Minute).UnixMilli()
	for _, tt := range []struct {
		id        string
		expiry    int64
		requested time.Time
	}{
		{"bad", future, now},
		{"00000000-0000-0000-0000-000000000000", future, now},
		{identifyID, now.UnixMilli(), now},
		{identifyID, now.Add(time.Hour).UnixMilli(), now},
		{identifyID, future, now.Add(-10 * time.Second)},
	} {
		l := indicator{run: func(context.Context, bool) error {
			t.Error("unexpected helper call")
			return nil
		}}
		l.apply(t.Context(), &transport.IdentifyAction{ID: tt.id, ExpiresAtMS: tt.expiry}, tt.requested)
		l.stop(t.Context())
	}
}

type fakeHeartbeat func(transport.MiniReport) (transport.MiniResponse, error)

func (f fakeHeartbeat) MiniHeartbeat(_ context.Context, _ string, r transport.MiniReport) (transport.MiniResponse, error) {
	return f(r)
}

func TestIdentifyPollingAndShutdown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var calls []bool
		s := session{cfg: localConfig(), start: fakeConnector}
		s.cfg.Label, s.cfg.Host = "Test", "display.local"
		s.light.run = func(ctx context.Context, on bool) error {
			if ctx.Err() != nil {
				t.Error("helper inherited canceled context")
			}
			calls = append(calls, on)
			return nil
		}
		start := time.Now()
		g := webGrant()
		action := transport.IdentifyAction{ID: identifyID, ExpiresAtMS: start.Add(time.Minute).UnixMilli()}
		var count int
		client := fakeHeartbeat(func(report transport.MiniReport) (transport.MiniResponse, error) {
			count++
			if !report.IdentifyCapable || report.Label != "Test" || report.Host != "display.local" {
				t.Fatalf("bad report %+v", report)
			}
			switch count {
			case 1:
				if report.Identify != (transport.IdentifyAck{}) {
					t.Fatal("unsolicited ack")
				}
				return transport.MiniResponse{Identify: &action, MiniGrant: g}, nil
			case 2:
				if time.Since(start) != 0 || !report.Status.Active || report.Identify != (transport.IdentifyAck{ID: identifyID, State: "flashing"}) {
					t.Fatalf("missing immediate ack %+v", report)
				}
				return transport.MiniResponse{Identify: &action}, nil
			case 3:
				if time.Since(start) != time.Second || report.Status.Active || report.Identify.State != "flashing" {
					t.Fatalf("light did not outlive web withdrawal: %+v", report)
				}
				return transport.MiniResponse{}, nil
			case 4:
				if time.Since(start) != time.Second || report.Identify.State != "stopped" {
					t.Fatalf("missing withdrawal ack %+v", report)
				}
				action.ID = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee"
				return transport.MiniResponse{Identify: &action}, nil
			default:
				cancel()
				return transport.MiniResponse{}, context.Canceled
			}
		})
		s.poll(ctx, time.Hour, client, "device")
		if !slices.Equal(calls, []bool{true, false, true, false}) {
			t.Fatalf("unexpected calls after shutdown %v", calls)
		}
	})
}

func TestMiniIdleDelay(t *testing.T) {
	var s session
	for input, want := range map[time.Duration]time.Duration{
		time.Millisecond: time.Second,
		time.Second:      time.Second,
		90 * time.Second: 90 * time.Second,
		5 * time.Minute:  5 * time.Minute,
		time.Hour:        5 * time.Minute,
	} {
		if got := s.delay(input); got != want {
			t.Errorf("idle %v: got %v, want %v", input, got, want)
		}
	}
	s.light.run = identifyHelper("/unused")
	if s.delay(time.Hour) != 30*time.Second {
		t.Error("idle polling can miss an identification request")
	}
	s.active.leaseID = "web"
	if s.delay(time.Hour) != 10*time.Second {
		t.Error("web refresh interval changed")
	}
}

func TestIdentifyHelperTimeout(t *testing.T) {
	path := filepath.Join(t.TempDir(), "slow")
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexec sleep 10\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := identifyHelper(path)(ctx, true); err == nil || ctx.Err() != nil {
		t.Fatalf("expected helper timeout before parent timeout, got %v (%v)", err, ctx.Err())
	}
}

func TestIdentifyCutoffDuringHeartbeat(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		s := session{cfg: localConfig(), start: fakeConnector}
		start := time.Now()
		var calls []bool
		s.light.run = func(_ context.Context, on bool) error {
			calls = append(calls, on)
			if !on && time.Since(start) != 2*time.Second {
				t.Errorf("missed expiry during heartbeat at %v", time.Since(start))
			}
			return nil
		}
		action := transport.IdentifyAction{ID: identifyID, ExpiresAtMS: start.Add(2 * time.Second).UnixMilli()}
		var count int
		client := fakeHeartbeat(func(report transport.MiniReport) (transport.MiniResponse, error) {
			count++
			switch count {
			case 1:
				return transport.MiniResponse{Identify: &action}, nil
			case 2:
				time.Sleep(4 * time.Second)
				return transport.MiniResponse{}, transport.ErrMiniUnavailable
			default:
				if time.Since(start) != 4*time.Second || report.Identify.State != "stopped" {
					t.Fatalf("missing immediate stop report after stalled request: %+v", report)
				}
				cancel()
				return transport.MiniResponse{}, context.Canceled
			}
		})
		s.poll(ctx, time.Minute, client, "device")
		if !slices.Equal(calls, []bool{true, false}) {
			t.Fatalf("unexpected calls %v", calls)
		}
	})
}

func TestIdentifyHistoryBounds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		starts := 0
		l := indicator{run: func(_ context.Context, on bool) error {
			if on {
				starts++
			}
			return nil
		}}
		defer l.stop(t.Context())
		send := func(id string, stop bool) {
			l.apply(t.Context(), &transport.IdentifyAction{
				ID: id, Stop: stop, ExpiresAtMS: time.Now().Add(identifyLimit).UnixMilli(),
			}, time.Now())
		}
		send(identifyID, false)
		send(identifyID, true)
		for i := 1; i < maxCompleted; i++ {
			send(fmt.Sprintf("%08x-bbbb-4ccc-8ddd-eeeeeeeeeeee", i), true)
		}
		time.Sleep(90 * time.Second)
		send(otherLease, false)
		if l.ack.State != "failed" || len(l.completed) != maxCompleted {
			t.Fatal("overflow failed to preserve live outcomes")
		}
		send(strings.ToUpper(identifyID), false)
		if l.ack.State != "stopped" || starts != 1 {
			t.Fatal("overflow replayed a completed action")
		}
		time.Sleep(identifyRetention - 90*time.Second)
		l.apply(t.Context(), nil, time.Now())
		if len(l.completed) != 0 {
			t.Fatal("expired outcomes retained")
		}
		send(otherLease, false)
		if starts != 1 {
			t.Fatal("unrecorded action restarted after cache expiry")
		}
		time.Sleep(identifyRetention)
		send("cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee", false)
		if starts != 2 {
			t.Fatal("new action blocked after replay window")
		}
	})
}
