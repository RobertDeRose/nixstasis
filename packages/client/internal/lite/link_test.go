package lite

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/actionjob"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

type fakeSocket struct {
	fakeHeartbeat
	wake   chan struct{}
	done   chan struct{}
	err    error
	closes int
}

func newFakeSocket(answer fakeHeartbeat) *fakeSocket {
	return &fakeSocket{fakeHeartbeat: answer, wake: make(chan struct{}, 1), done: make(chan struct{})}
}

func (f *fakeSocket) Wake() <-chan struct{} { return f.wake }
func (f *fakeSocket) Done() <-chan struct{} { return f.done }
func (f *fakeSocket) Err() error            { return f.err }
func (f *fakeSocket) Close()                { f.closes++ }

func (f *fakeSocket) end(err error) {
	f.err = err
	close(f.done)
}

// link runs a poll loop with separate records of the reports over each path.
type link struct {
	s      *session
	opened chan connection
	start  time.Time

	mu           sync.Mutex
	polls, beats []time.Duration
	respond      fakeHeartbeat
}

func startLink(t *testing.T, s *session) *link {
	l := &link{s: s, opened: make(chan connection), start: time.Now()}
	s.opened = l.opened
	ctx, cancel := context.WithCancel(t.Context())
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		s.poll(ctx, 30*time.Second, l.record(&l.polls), "device")
	}()
	t.Cleanup(func() {
		cancel()
		<-finished
	})
	return l
}

func (l *link) record(times *[]time.Duration) fakeHeartbeat {
	return func(r transport.LiteReport) (transport.LiteResponse, error) {
		l.mu.Lock()
		*times = append(*times, time.Since(l.start))
		respond := l.respond
		l.mu.Unlock()
		if respond == nil {
			return transport.LiteResponse{}, nil
		}
		return respond(r)
	}
}

func (l *link) answer(respond fakeHeartbeat) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.respond = respond
}

// authorize answers every later report with the same grant.
func (l *link) authorize(grant transport.LiteGrant) {
	l.answer(func(transport.LiteReport) (transport.LiteResponse, error) {
		return transport.LiteResponse{LiteGrant: grant}, nil
	})
}

// unreachable leaves every later report without an answer.
func (l *link) unreachable() {
	l.answer(func(transport.LiteReport) (transport.LiteResponse, error) {
		return transport.LiteResponse{}, transport.ErrLiteUnavailable
	})
}

// take returns the reports so far and starts new records.
func (l *link) take() (polls, beats []time.Duration) {
	synctest.Wait()
	l.mu.Lock()
	defer l.mu.Unlock()
	polls, beats = l.polls, l.beats
	l.polls, l.beats = nil, nil
	return polls, beats
}

func (l *link) connect() *fakeSocket {
	socket := newFakeSocket(l.record(&l.beats))
	l.opened <- socket
	return socket
}

func (l *link) expect(t *testing.T, polls, beats []time.Duration) {
	t.Helper()
	if p, b := l.take(); !slices.Equal(p, polls) || !slices.Equal(b, beats) {
		t.Fatalf("polled at %v and reported over the socket at %v, want %v and %v", p, b, polls, beats)
	}
}

func TestSocketReplacesPolling(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		// Actions shorten the interval only while polling.
		l := startLink(t, &session{
			cfg: localConfig(), start: fakeConnector, actions: actionRunner{catalog: &transport.ActionCatalog{}},
		})
		time.Sleep(65 * time.Second)
		l.expect(t, []time.Duration{0, 30 * time.Second, time.Minute}, nil)

		// A new socket reports at once, then every five minutes.
		at := time.Since(l.start)
		socket := l.connect()
		time.Sleep(11 * time.Minute)
		l.expect(t, nil, []time.Duration{at, at + 5*time.Minute, at + 10*time.Minute})

		at = time.Since(l.start)
		socket.wake <- struct{}{}
		time.Sleep(time.Minute)
		l.expect(t, nil, []time.Duration{at})

		// A lost socket polls at once and falls back to the idle interval.
		at = time.Since(l.start)
		socket.end(transport.ErrLiteUnavailable)
		time.Sleep(45 * time.Second)
		l.expect(t, []time.Duration{at, at + 30*time.Second}, nil)

		at = time.Since(l.start)
		l.connect()
		time.Sleep(time.Minute)
		l.expect(t, nil, []time.Duration{at})
	})
}

func TestWakeDuringReportIsNotLost(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := startLink(t, &session{cfg: localConfig(), start: fakeConnector})
		synctest.Wait()
		l.answer(func(transport.LiteReport) (transport.LiteResponse, error) {
			time.Sleep(time.Second)
			return transport.LiteResponse{}, nil
		})
		at := time.Since(l.start)
		socket := l.connect()
		time.Sleep(500 * time.Millisecond)
		socket.wake <- struct{}{}
		time.Sleep(time.Minute)
		l.expect(t, []time.Duration{0}, []time.Duration{at, at + time.Second})
	})
}

func TestSocketCarriesLease(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := startLink(t, &session{cfg: localConfig(), start: fakeConnector})
		socket := l.connect()
		l.take()
		grant := webGrant()
		grant.ExpiresAtMS = time.Now().Add(time.Hour).UnixMilli()
		l.authorize(grant)
		at := time.Since(l.start)
		socket.wake <- struct{}{}
		time.Sleep(25 * time.Second)
		synctest.Wait()
		if !l.s.running() {
			t.Fatal("wake did not start access")
		}
		// The second report confirms readiness. Renewals follow every ten seconds.
		l.expect(t, nil, []time.Duration{at, at, at + 10*time.Second, at + 20*time.Second})

		// Losing the socket must not interrupt access while HTTP still authorizes it.
		process := l.s.process
		socket.end(transport.ErrLiteUnavailable)
		time.Sleep(2 * time.Minute)
		synctest.Wait()
		if polls, _ := l.take(); l.s.process != process || !l.s.running() || len(polls) != 13 {
			t.Fatalf("access changed after %d polls", len(polls))
		}
	})
}

func TestRefusalStopsAccessAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := startLink(t, &session{cfg: localConfig(), start: fakeConnector})
		socket := l.connect()
		grant := webGrant()
		l.authorize(grant)
		socket.wake <- struct{}{}
		time.Sleep(time.Second)
		synctest.Wait()
		process := l.s.process
		if process == nil {
			t.Fatal("missing connector")
		}
		// Even an unreachable API must not delay the withdrawal.
		l.unreachable()
		start := time.Now()
		socket.end(transport.HTTPStatusError(403))
		<-process.done
		if elapsed := time.Since(start); elapsed != 0 {
			t.Errorf("access ended after %v", elapsed)
		}
	})
}

func TestRefusalInterruptsReadinessCheck(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &session{cfg: localConfig()}
		s.start = func(ctx context.Context, _ config.LiteConfig, _ transport.CloudflareGrant) (*connector, error) {
			return &connector{done: ctx.Done(), ready: func(context.Context) bool { return false }}, nil
		}
		l := startLink(t, s)
		socket := l.connect()
		grant := webGrant()
		l.answer(func(transport.LiteReport) (transport.LiteResponse, error) {
			select {
			case <-socket.done:
				return transport.LiteResponse{}, socket.err
			default:
				return transport.LiteResponse{LiteGrant: grant}, nil
			}
		})
		socket.wake <- struct{}{}
		time.Sleep(time.Second)
		synctest.Wait()
		process := s.process
		start := time.Now()
		socket.end(transport.HTTPStatusError(403))
		<-process.done
		if elapsed := time.Since(start); elapsed != 0 {
			t.Errorf("access ended after %v", elapsed)
		}
	})
}

// Losing the socket must not end a new connector's time to connect.
func TestLostSocketDuringReadinessCheck(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &session{cfg: localConfig()}
		s.start = func(ctx context.Context, _ config.LiteConfig, _ transport.CloudflareGrant) (*connector, error) {
			connected := time.Now().Add(3 * time.Second)
			return &connector{done: ctx.Done(), ready: func(context.Context) bool { return !time.Now().Before(connected) }}, nil
		}
		l := startLink(t, s)
		socket := l.connect()
		grant := webGrant()
		l.authorize(grant)
		socket.wake <- struct{}{}
		start := time.Now()
		time.Sleep(time.Second)
		synctest.Wait()
		process := s.process
		l.take()

		var ready []time.Duration
		l.answer(func(r transport.LiteReport) (transport.LiteResponse, error) {
			if r.Status.Error != "" {
				t.Errorf("reported %q during startup", r.Status.Error)
			}
			if r.Status.Active {
				ready = append(ready, time.Since(start))
			}
			return transport.LiteResponse{LiteGrant: grant}, nil
		})
		socket.end(transport.ErrLiteUnavailable)
		time.Sleep(4 * time.Second)
		if polls, beats := l.take(); len(polls) != 2 || len(beats) != 0 || s.process != process {
			t.Errorf("polled at %v and reported over the lost socket at %v", polls, beats)
		}
		if !slices.Equal(ready, []time.Duration{3 * time.Second}) {
			t.Errorf("reported readiness after %v", ready)
		}
	})
}

// An open socket and its wakes must not extend access without an answered report.
func TestOpenSocketDoesNotRenewAccess(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := startLink(t, &session{cfg: localConfig(), start: fakeConnector})
		socket := l.connect()
		grant := webGrant()
		l.authorize(grant)
		socket.wake <- struct{}{}
		synctest.Wait()
		process, start := l.s.process, time.Now()
		l.unreachable()
		for range 7 {
			time.Sleep(4 * time.Second)
			socket.wake <- struct{}{}
		}
		<-process.done
		if elapsed := time.Since(start); elapsed != maxLoss {
			t.Errorf("access lasted %v without authorization", elapsed)
		}
	})
}

// A malformed reply must end access at once, as it does over HTTP.
func TestBrokenProtocolStopsAccessAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := startLink(t, &session{cfg: localConfig(), start: fakeConnector})
		socket := l.connect()
		l.authorize(webGrant())
		socket.wake <- struct{}{}
		synctest.Wait()
		process, start := l.s.process, time.Now()
		l.answer(func(transport.LiteReport) (transport.LiteResponse, error) {
			return transport.LiteResponse{}, errors.New("invalid Lite message")
		})
		socket.wake <- struct{}{}
		<-process.done
		if elapsed := time.Since(start); elapsed != 0 {
			t.Errorf("access ended after %v", elapsed)
		}
	})
}

func TestWakeInterruptsReadinessCheck(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &session{cfg: localConfig()}
		s.start = func(ctx context.Context, _ config.LiteConfig, _ transport.CloudflareGrant) (*connector, error) {
			return &connector{done: ctx.Done(), ready: func(context.Context) bool { return false }}, nil
		}
		l := startLink(t, s)
		socket := l.connect()
		l.authorize(webGrant())
		socket.wake <- struct{}{}
		time.Sleep(time.Second)
		synctest.Wait()
		process, start := s.process, time.Now()
		l.answer(func(r transport.LiteReport) (transport.LiteResponse, error) {
			if r.LeaseID != "" && r.Status.Error != "" {
				t.Errorf("reported %q during startup", r.Status.Error)
			}
			return transport.LiteResponse{}, nil // The operator stopped access.
		})
		socket.wake <- struct{}{}
		<-process.done
		if elapsed := time.Since(start); elapsed > probeInterval {
			t.Errorf("access ended after %v", elapsed)
		}
	})
}

func TestRecoveryIsReportedPromptly(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := startLink(t, &session{cfg: localConfig(), start: fakeConnector})
		l.connect().wake <- struct{}{}
		time.Sleep(time.Minute)
		l.take()
		var faults []string
		failing := true
		at := time.Since(l.start)
		l.answer(func(r transport.LiteReport) (transport.LiteResponse, error) {
			if failing {
				failing = false
				return transport.LiteResponse{}, transport.HTTPStatusError(503)
			}
			faults = append(faults, r.Status.Error)
			return transport.LiteResponse{}, nil
		})
		l.s.socket.(*fakeSocket).wake <- struct{}{}
		time.Sleep(time.Minute)
		l.expect(t, nil, []time.Duration{at, at + 10*time.Second, at + 20*time.Second})
		if !slices.Equal(faults, []string{"heartbeat failed", ""}) {
			t.Errorf("reported %q", faults)
		}
	})
}

func TestSocketDelay(t *testing.T) {
	for name, tt := range map[string]struct {
		change func(*session)
		want   time.Duration
	}{
		"idle":            {func(*session) {}, 5 * time.Minute},
		"actions":         {func(s *session) { s.actions.catalog = &transport.ActionCatalog{} }, 5 * time.Minute},
		"lease":           {func(s *session) { s.active.leaseID = "web" }, 10 * time.Second},
		"failure":         {func(s *session) { s.failure = "heartbeat failed" }, 10 * time.Second},
		"shown failure":   {func(s *session) { s.faulted = true }, 10 * time.Second},
		"tracked job":     {func(s *session) { s.actions.job = &actionjob.Job{} }, 5 * time.Second},
		"unsent progress": {func(s *session) { s.actions.progress = &actionjob.Report{} }, 5 * time.Second},
	} {
		s := session{socket: newFakeSocket(nil)}
		tt.change(&s)
		if got := s.delay(time.Second); got != tt.want {
			t.Errorf("%s: got %v, want %v", name, got, tt.want)
		}
	}
}

func TestNameResultIsReportedAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &session{cfg: localConfig(), start: fakeConnector}
		s.cfg.NameHandler = "/unused"
		done := make(chan transport.NameResult, 1)
		s.names.done = done
		l := startLink(t, s)
		l.connect()
		time.Sleep(time.Minute)
		l.take()
		var acknowledged *transport.NameResult
		l.answer(func(r transport.LiteReport) (transport.LiteResponse, error) {
			acknowledged = r.NameResult
			return transport.LiteResponse{}, nil
		})
		at := time.Since(l.start)
		done <- transport.NameResult{Revision: testRequestID, Success: true}
		l.expect(t, nil, []time.Duration{at})
		if acknowledged == nil || acknowledged.Revision != testRequestID {
			t.Errorf("got %+v", acknowledged)
		}
	})
}

func TestKeepConnectedBacksOff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		opened := make(chan connection)
		dials := make(chan connection) // Nil refuses the attempt.
		finished := make(chan struct{})
		go func() {
			defer close(finished)
			keepConnected(ctx, func(context.Context) (connection, error) {
				socket := <-dials
				if socket == nil {
					return nil, errors.New("refused")
				}
				return socket, nil
			}, opened)
		}()
		// attempt answers the next dial and checks how long it took to come.
		attempt := func(socket connection, limit time.Duration) {
			t.Helper()
			start := time.Now()
			dials <- socket
			if wait := time.Since(start); wait < time.Second || wait >= time.Second+limit {
				t.Errorf("waited %v, want up to %v", wait, limit)
			}
		}
		dials <- nil
		for _, limit := range []time.Duration{
			30 * time.Second, time.Minute, 2 * time.Minute, 4 * time.Minute, 8 * time.Minute, 10 * time.Minute, 10 * time.Minute,
		} {
			attempt(nil, limit)
		}

		// A connection that ends early still counts as a failure.
		brief, stable, last := newFakeSocket(nil), newFakeSocket(nil), newFakeSocket(nil)
		attempt(brief, 10*time.Minute)
		<-opened
		time.Sleep(stableConnection - time.Second)
		brief.end(transport.ErrLiteUnavailable)
		attempt(stable, 10*time.Minute)
		<-opened
		time.Sleep(stableConnection)
		stable.end(transport.ErrLiteUnavailable)
		attempt(last, 30*time.Second)
		<-opened
		cancel()
		<-finished
		for _, socket := range []*fakeSocket{brief, stable, last} {
			if socket.closes != 1 {
				t.Errorf("closed a socket %d times", socket.closes)
			}
		}
	})
}
