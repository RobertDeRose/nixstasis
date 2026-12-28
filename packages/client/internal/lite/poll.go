// Package lite handles pairing, heartbeats, Cloudflare tunnels, optional
// native and browser SSH access, and local Stary actions.
package lite

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json/v2"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/script"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/sshauth"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const (
	activeInterval = 10 * time.Second
	jobInterval    = 5 * time.Second
	// The Worker can skip recording a report, so these stay well below its
	// six-minute online window. It records polls less often than socket reports.
	connectedInterval = 5 * time.Minute
	maxPollInterval   = 3 * time.Minute
	maxActionInterval = 30 * time.Second
	heartbeatTimeout  = 5 * time.Second
	readinessTimeout  = 5 * time.Second
	probeInterval     = 250 * time.Millisecond
	maxLoss           = 30 * time.Second
)

type connector struct {
	done    <-chan struct{}
	ready   func(context.Context) bool
	traffic func(context.Context) bool
	inUse   bool
}

type heartbeatClient interface {
	LiteHeartbeat(context.Context, string, transport.LiteReport) (transport.LiteResponse, error)
}

type lease struct {
	leaseID       string
	expires       int64
	shortened     bool
	authorization transport.LiteSSHAuthorize
}

func (l lease) ssh() bool { return l.authorization.SessionRef != "" }

type session struct {
	opened <-chan connection
	socket connection // Nil while polling over HTTP.

	names   nameHandler
	actions actionRunner
	icons   transport.LiteIcons // Offered until the first successful heartbeat.

	cfg   config.LiteConfig
	start func(context.Context, config.LiteConfig, transport.CloudflareGrant) (*connector, error)

	active   lease
	last     lease // Retain retry limits independently of the reportable lease.
	access   sshAccess
	browser  terminalIdentity
	failure  string
	faulted  bool              // The Worker still shows a failure from the last report.
	starting bool              // A new connector still has time to connect.
	current  [sha256.Size]byte // Digest of the running connector's route and credentials.
	process  *connector        // Kept until stop joins the connector, even after cancellation.
	cancel   context.CancelFunc
	watchdog *time.Timer
	canceled <-chan struct{} // Cancellation can precede process exit.
}

// Run reports to the Lite API until ctx is done, over a socket when one is open
// and by polling otherwise. It returns an error if local validation, action
// loading or job recovery fails. If SSH IPC fails to start, Run logs a warning
// and continues without SSH.
func Run(ctx context.Context, cfg config.LiteConfig, idle time.Duration, client *transport.Client, id string, runtime script.RuntimeConfig, icons transport.LiteIcons) error {
	if err := validateLocal(cfg); err != nil {
		return err
	}
	jobs, err := loadActions(cfg.Actions, runtime)
	if err != nil {
		return err
	}
	s := session{actions: jobs, icons: icons, cfg: cfg, start: startConnector}
	if cfg.SSHEnabled {
		ipcCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		store := sshauth.NewStore()
		if err := sshauth.NewServer(liteSocket, store).Start(ipcCtx); err != nil {
			slog.Warn("Lite SSH unavailable", "error", err)
		} else {
			// Without an origin the client never offers browser SSH.
			if len(cfg.Zone) <= maxTerminalZone {
				s.browser.origin = dashboardOrigin(cfg, client)
			}
			s.access = sshAccess{store: store, loadHostKey: daemonHostKey, checkAuthority: authorityReady}
		}
	}
	opened := make(chan connection)
	s.opened = opened
	var link sync.WaitGroup
	defer link.Wait()
	link.Go(func() {
		keepConnected(ctx, func(ctx context.Context) (connection, error) {
			socket, err := client.OpenLiteSocket(ctx, id)
			if err != nil {
				return nil, err // Returning socket would make a non-nil connection.
			}
			return socket, nil
		}, opened)
	})
	s.poll(ctx, idle, client, id)
	return nil
}

// dashboardOrigin returns the origin that serves the browser SSH page. It uses
// the API origin unless a separate dashboard is configured.
func dashboardOrigin(cfg config.LiteConfig, client *transport.Client) string {
	return cmp.Or(cfg.DashboardOrigin, client.APIOrigin())
}

func (s *session) poll(ctx context.Context, idle time.Duration, client heartbeatClient, id string) {
	defer s.stop()

	// Each report picks its path again, because the socket can end in between.
	report := func() { s.heartbeat(ctx, s.via(client), id) }
	for ctx.Err() == nil {
		hadJob := s.actions.job != nil
		before := s.active.leaseID
		wasTerminal := s.active.authorization.TerminalSecret != ""
		report()
		// Probe new leases immediately without delaying later polls.
		if s.active.leaseID != "" && s.active.leaseID != before {
			s.awaitReady(ctx, report)
			report()
		} else if wasTerminal && s.active.leaseID == "" && s.failure == "" && ctx.Err() == nil {
			// Publish a fresh key before a long idle interval after Stop access.
			report()
		}
		if hadJob && s.actions.job == nil {
			// Publish availability promptly after the final report and cleanup.
			continue
		}
		s.wait(ctx, idle)
	}
}

// wait returns when the next report is due.
func (s *session) wait(ctx context.Context, idle time.Duration) {
	select {
	case <-ctx.Done():
	case result := <-s.actions.done:
		s.actions.finish(result)
	case result := <-s.names.done:
		s.names.finish(result)
	case s.socket = <-s.opened:
		// Report at once to pick up anything requested while disconnected.
	case <-s.woken():
	case <-s.lost():
		s.disconnected()
	case <-time.After(s.delay(idle)):
	}
}

// delay bounds the wait for the next report. The Worker announces new work over
// a socket, so only a polling device has to look for it.
func (s *session) delay(idle time.Duration) time.Duration {
	delay := min(max(idle, time.Second), maxPollInterval)
	if s.socket != nil {
		delay = connectedInterval
	} else if s.actions.catalog != nil {
		// Allow multiple polls within the 90-second action pickup window.
		delay = min(delay, maxActionInterval)
	}
	if s.actions.job != nil || s.actions.progress != nil {
		delay = min(delay, jobInterval)
	}
	if s.active.leaseID != "" || s.failure != "" || s.faulted {
		return min(delay, activeInterval)
	}
	return delay
}

// observeUse retains a traffic sample until a successful heartbeat acknowledges
// it, but discards the observation if the connector is no longer ready.
func (s *session) observeUse(ctx context.Context, ready bool) bool {
	p := s.process
	if p == nil || p.traffic == nil {
		return false
	}
	p.inUse = ready && (p.inUse || p.traffic(ctx)) && s.running()
	return p.inUse
}

// heartbeat snapshots local access and job state before the exchange. Only a
// successful response acknowledges that snapshot and can authorize new work.
func (s *session) heartbeat(ctx context.Context, client heartbeatClient, id string) {
	s.access.hostKey = ""
	if s.cfg.SSHEnabled {
		s.access.hostKey = s.access.readHostKey()
	}
	if s.active.ssh() && s.active.authorization.HostPublicKey != s.access.hostKey {
		s.fail("SSH host key changed or unavailable")
	}
	report := transport.LiteReport{
		AcceptName: s.cfg.NameHandler != "", NameResult: s.names.report(),
		Actions: s.actions.available(), Result: s.actions.result, Progress: s.actions.observe(), Icons: s.icons,
		Status: s.status(ctx), LeaseID: s.active.leaseID, Label: s.cfg.Label, Host: s.cfg.Host,
		SSHHostKey:       s.access.hostKey,
		TerminalKey:      s.browser.offer(s.access.hostKey),
		SSHAuthorizedKey: s.active.authorization.PublicKey,
	}
	report.InUse = s.observeUse(ctx, report.Status.Active)
	requested := time.Now()
	requestCtx, cancel := context.WithTimeout(ctx, heartbeatTimeout)
	defer cancel()
	response, err := client.LiteHeartbeat(requestCtx, id, report)
	// A timed-out request must neither renew nor start SSH. Other network
	// losses leave the original watchdog armed, as for web.
	timedOut := requestCtx.Err() != nil || errors.Is(err, context.DeadlineExceeded)
	if timedOut && (s.active.ssh() || response.Profile.Name == "ssh") {
		s.fail("SSH heartbeat timed out")
		return
	}
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		slog.Warn("Lite heartbeat failed", "error", err)
		if errors.Is(err, transport.ErrLiteUnavailable) {
			// Leave the previous watchdogs armed without renewing them.
			return
		}
		s.fail("heartbeat failed")
		return
	}
	s.icons = transport.LiteIcons{}
	s.faulted = report.Status.Error != ""
	s.apply(ctx, response.LiteGrant, requested)
	s.actions.receive(ctx, response.Action)
	s.names.receive(ctx, s.cfg.NameHandler, response.Rename)
}

// apply renews a live connector only for the same lease and route. A replacement
// must stop the old connector before starting within the original loss window.
func (s *session) apply(ctx context.Context, grant transport.LiteGrant, requested time.Time) {
	s.failure = ""
	if grant == (transport.LiteGrant{}) {
		s.stop()
		return
	}

	if !s.validGrant(grant) {
		s.fail("invalid Lite grant")
		return
	}

	data, err := json.Marshal(grant.Cloudflare)
	if err != nil {
		s.fail("invalid Lite grant")
		return
	}
	digest := sha256.Sum256(data)
	same := grant.LeaseID == s.active.leaseID && digest == s.current
	renew := same && s.pauseForRenewal()
	next := s.boundLease(grant, renew)
	deadline := time.UnixMilli(next.expires)
	// Measure loss from dispatch, so time waiting on the API cannot buy time.
	cutoff := minDeadline(requested.Add(maxLoss), deadline)
	if ctx.Err() != nil || !cutoff.After(time.Now()) {
		s.fail("invalid or expired Lite grant")
		return
	}

	if !renew {
		// A stopped connector may retry the same grant. Keep the key offer
		// and spent tickets only while its authorization and route still match.
		if same {
			s.stopConnector()
		} else {
			s.stop()
		}
		// Waiting for the old connector to exit can consume the remaining lease.
		if ctx.Err() != nil || !cutoff.After(time.Now()) {
			s.fail("stale Lite grant")
			return
		}
	}
	s.active = next
	s.last = s.active
	if renew {
		s.process.inUse = false
		s.watchdog.Reset(time.Until(cutoff))
	} else {
		s.launch(ctx, grant.Cloudflare, digest, cutoff)
	}
	if s.active.ssh() && !s.access.authorize(s.active.authorization, cutoff, s.running) {
		s.fail("SSH authorization failed")
	}
}

// boundLease accepts an extension only on the same live connector that
// reported use. Remember a shorter ceiling even if it already expired.
func (s *session) boundLease(grant transport.LiteGrant, renew bool) lease {
	// Accept a slightly fast Worker clock without increasing local authority.
	expires := min(grant.ExpiresAtMS, time.Now().Add(maxLease).UnixMilli())
	next := lease{leaseID: grant.LeaseID, expires: expires, authorization: grant.SSHAuthorize}
	if grant.LeaseID != s.last.leaseID {
		return next
	}
	if next.expires < s.last.expires {
		s.last.expires = next.expires
		s.last.shortened = true
	}
	if !renew || !s.process.inUse || s.last.shortened || s.last.expires <= time.Now().UnixMilli() {
		return s.last
	}
	return next
}

// pauseForRenewal keeps a live connector only if its watchdog has not fired.
func (s *session) pauseForRenewal() bool {
	return s.running() && s.watchdog.Stop()
}

func (s *session) launch(ctx context.Context, cf transport.CloudflareGrant, digest [sha256.Size]byte, cutoff time.Time) {
	// The watchdog always fires at the earlier of lease expiry and heartbeat
	// loss. A fixed context deadline would kill an extended SSH stream.
	runCtx, cancel := context.WithCancel(ctx)
	s.watchdog = time.AfterFunc(time.Until(cutoff), cancel)
	s.cancel, s.canceled = cancel, runCtx.Done()
	cfg := s.cfg
	if s.active.authorization.TerminalSecret != "" {
		origin, err := s.browser.listen(runCtx, cf.Hostname, s.active.authorization)
		if err != nil {
			s.fail("terminal unavailable")
			return
		}
		cfg.Origin = origin
	} else if s.active.ssh() {
		cfg.Origin = sshOrigin
	}
	process, err := s.start(runCtx, cfg, cf)
	if err != nil {
		s.fail("cloudflared start failed")
		slog.Warn(s.failure, "error", err)
		return
	}
	if s.active.authorization.TerminalSecret != "" {
		// Only authenticated SSH shells count as use, never page loads or probes.
		process.traffic = s.browser.connected
		go func() {
			select {
			case <-process.done:
				cancel()
			case <-runCtx.Done():
			}
		}()
	}
	s.process, s.current = process, digest
	if s.active.ssh() {
		s.access.watch(runCtx, process.done)
	}
}

func (s *session) running() bool {
	if s.process == nil {
		return false
	}
	select {
	case <-s.process.done:
		return false
	case <-s.canceled:
		return false
	default:
		return true
	}
}

func (s *session) status(ctx context.Context) telemetry.ConnectionStatus {
	switch {
	case s.process == nil:
		return telemetry.ConnectionStatus{Error: s.failure}
	case !s.running():
		return telemetry.ConnectionStatus{Error: "cloudflared stopped"}
	// Both probes can block while the connector exits or its watchdog fires.
	case !s.process.ready(ctx) || !s.running() || s.active.expires <= time.Now().UnixMilli():
		if s.starting {
			return telemetry.ConnectionStatus{} // Not a failure yet.
		}
		return telemetry.ConnectionStatus{Error: "cloudflared not ready"}
	case s.active.ssh() && (!s.access.authorized(ctx, s.active.authorization) || !s.running()):
		return telemetry.ConnectionStatus{Error: "SSH authorization unavailable"}
	default:
		return telemetry.ConnectionStatus{Active: true}
	}
}

// awaitReady gives a new connector time to connect. It calls report when the
// Worker asks for one or the socket ends, which can withdraw the lease.
func (s *session) awaitReady(ctx context.Context, report func()) {
	ctx, cancel := context.WithTimeout(ctx, readinessTimeout)
	defer cancel()
	s.starting = true
	defer func() { s.starting = false }()
	for s.running() && !s.process.ready(ctx) {
		select {
		case <-ctx.Done():
			return
		case <-s.process.done:
			return
		case <-s.lost():
			s.disconnected()
			if s.running() {
				report()
			}
		case <-s.woken():
			report()
		case <-time.After(probeInterval):
		}
	}
}

func (s *session) fail(reason string) {
	s.stop()
	s.failure = reason
}

func (s *session) stop() {
	s.stopConnector()
	if s.active.authorization.TerminalSecret != "" {
		s.browser.reset()
	}
	s.active = lease{}
}

// stopConnector waits for SSH revocation and process exit before a replacement
// can reuse the local authorization store or route.
func (s *session) stopConnector() {
	if s.cancel != nil {
		s.watchdog.Stop()
		s.cancel()
		if s.access.revoked != nil {
			<-s.access.revoked
			s.access.revoked = nil
		}
		if s.process != nil {
			<-s.process.done
		}
	}
	s.process, s.cancel, s.watchdog, s.canceled = nil, nil, nil, nil
	s.current = [sha256.Size]byte{}
}

func minDeadline(limit, expiry time.Time) time.Time {
	// Preserve a monotonic local deadline even though the Worker uses wall time.
	now := time.Now()
	return now.Add(min(limit.Sub(now), expiry.Sub(now)))
}
