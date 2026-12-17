// Package mini handles pairing, heartbeats, Cloudflare tunnels, optional
// native SSH authorization, local Stary actions and the identification light.
package mini

import (
	"context"
	"crypto/sha256"
	"encoding/json/v2"
	"errors"
	"log/slog"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/script"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/sshauth"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const (
	activeInterval      = 10 * time.Second
	maxIdleInterval     = 5 * time.Minute
	maxIdentifyInterval = 30 * time.Second
	heartbeatTimeout    = 5 * time.Second
	readinessTimeout    = 5 * time.Second
	probeInterval       = 250 * time.Millisecond
	maxLoss             = 30 * time.Second
)

type connector struct {
	done  <-chan struct{}
	ready func(context.Context) bool
}

type heartbeatClient interface {
	MiniHeartbeat(context.Context, string, transport.MiniReport) (transport.MiniResponse, error)
}

type lease struct {
	leaseID       string
	expires       int64
	authorization transport.MiniSSHAuthorize
}

func (l lease) ssh() bool { return l.authorization.SessionRef != "" }

type session struct {
	actions actionRunner
	light   indicator
	cfg     config.MiniConfig
	start   func(context.Context, config.MiniConfig, transport.CloudflareGrant) (*connector, error)

	active   lease
	last     lease // Retain retry limits independently of the reportable lease.
	access   sshAccess
	failure  string
	current  [sha256.Size]byte // Digest of the running connector's route and credentials.
	process  *connector        // Kept until stop joins the connector, even after cancellation.
	cancel   context.CancelFunc
	watchdog *time.Timer
	canceled <-chan struct{} // Cancellation can precede process exit.
}

// Run polls the Mini API until ctx is done. Only invalid local configuration
// returns an error. If SSH IPC startup fails, Run logs a warning and continues
// without SSH. Connector deadlines remain independent of heartbeat requests.
func Run(ctx context.Context, cfg config.MiniConfig, idle time.Duration, client *transport.Client, id string, runtime script.RuntimeConfig) error {
	if err := validateLocal(cfg); err != nil {
		return err
	}
	jobs, err := loadActions(cfg.Actions, runtime)
	if err != nil {
		return err
	}
	s := session{actions: jobs, cfg: cfg, start: startConnector, light: indicator{run: identifyHelper(cfg.IdentifyPath)}}
	if cfg.SSHEnabled {
		ipcCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		store := sshauth.NewStore()
		if err := sshauth.NewServer(miniSocket, store).Start(ipcCtx); err != nil {
			slog.Warn("Mini SSH unavailable", "error", err)
		} else {
			s.access = sshAccess{store: store, loadHostKey: daemonHostKey, checkAuthority: authorityReady}
		}
	}
	s.poll(ctx, idle, client, id)
	return nil
}

func (s *session) poll(ctx context.Context, idle time.Duration, client heartbeatClient, id string) {
	defer s.light.stop(ctx)
	defer s.stop()

	for ctx.Err() == nil {
		before, ack := s.active.leaseID, s.light.ack
		s.heartbeat(ctx, client, id)
		// Bound immediate follow-ups to one per cycle. While flashing the
		// regular fast poll also probes readiness without a five-second wait.
		newLease := s.active.leaseID != "" && s.active.leaseID != before
		if newLease || s.light.changed(ack) {
			if newLease && !s.light.busy() {
				s.awaitReady(ctx)
			}
			s.heartbeat(ctx, client, id)
		}
		select {
		case <-ctx.Done():
			return
		case result := <-s.actions.done:
			s.actions.finish(result)
		case err := <-s.light.done:
			s.light.finish(err)
		case <-time.After(s.delay(idle)):
		}
	}
}

func (s *session) delay(idle time.Duration) time.Duration {
	if s.light.busy() {
		return time.Second
	}
	delay := min(max(idle, time.Second), maxIdleInterval)
	// Allow multiple polls within the 90-second light and action pickup windows.
	if s.light.enabled() || s.actions.catalog != nil {
		delay = min(delay, maxIdentifyInterval)
	}
	if s.active.leaseID != "" || s.failure != "" {
		return min(delay, activeInterval)
	}
	return delay
}

func (s *session) heartbeat(ctx context.Context, client heartbeatClient, id string) {
	s.access.hostKey = ""
	if s.cfg.SSHEnabled {
		s.access.hostKey = s.access.readHostKey()
	}
	if s.active.ssh() && s.active.authorization.HostPublicKey != s.access.hostKey {
		s.fail("SSH host key changed or unavailable")
	}
	report := transport.MiniReport{
		Actions: s.actions.catalog, Result: s.actions.result,
		Status: s.status(ctx), LeaseID: s.active.leaseID, Label: s.cfg.Label, Host: s.cfg.Host,
		IdentifyCapable: s.light.enabled(), Identify: s.light.report(ctx), SSHHostKey: s.access.hostKey,
		SSHAuthorizedKey: s.active.authorization.PublicKey,
	}
	requested := time.Now()
	requestCtx, cancel := context.WithTimeout(ctx, heartbeatTimeout)
	defer cancel()
	response, err := client.MiniHeartbeat(requestCtx, id, report)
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
		slog.Warn("Mini heartbeat failed", "error", err)
		if errors.Is(err, transport.ErrMiniUnavailable) {
			// Leave the previous watchdogs armed without renewing them.
			return
		}
		s.fail("heartbeat failed")
		s.light.stop(ctx)
		return
	}
	s.apply(ctx, response.MiniGrant, requested)
	s.light.receive(ctx, response.Identify, requested)
	s.actions.receive(ctx, response.Action)
}

func (s *session) apply(ctx context.Context, grant transport.MiniGrant, requested time.Time) {
	s.failure = ""
	if grant == (transport.MiniGrant{}) {
		s.stop()
		return
	}

	if !s.validGrant(grant) {
		s.fail("invalid Mini grant")
		return
	}

	// Keep the retry ceiling independent of the active credentials. Even an
	// already expired shortening must prevent a later retry from restoring access.
	if grant.LeaseID == s.last.leaseID {
		grant.ExpiresAtMS = min(grant.ExpiresAtMS, s.last.expires)
		s.last.expires = grant.ExpiresAtMS
	}
	deadline := time.UnixMilli(grant.ExpiresAtMS)
	// Measure loss from dispatch, so time waiting on the API cannot buy time.
	cutoff := minDeadline(requested.Add(maxLoss), deadline)
	if ctx.Err() != nil || !cutoff.After(time.Now()) {
		s.fail("invalid or expired Mini grant")
		return
	}

	// Compare all route and credential fields without retaining the secret.
	data, err := json.Marshal(grant.Cloudflare)
	if err != nil {
		s.fail("invalid Mini grant")
		return
	}
	digest := sha256.Sum256(data)
	renew := s.pauseForRenewal(grant.LeaseID, digest)
	if !renew {
		s.stop()
		// Waiting for the old connector to exit can consume the remaining lease.
		if ctx.Err() != nil || !cutoff.After(time.Now()) {
			s.failure = "stale Mini grant"
			return
		}
	}
	s.active = lease{leaseID: grant.LeaseID, expires: grant.ExpiresAtMS, authorization: grant.SSHAuthorize}
	s.last = s.active
	if renew {
		s.watchdog.Reset(time.Until(cutoff))
	} else {
		s.launch(ctx, grant.Cloudflare, digest, deadline, cutoff)
	}
	if s.active.ssh() && !s.access.authorize(s.active.authorization, cutoff, s.running) {
		s.fail("SSH authorization failed")
	}
}

// pauseForRenewal stops the watchdog only for the same live connector.
// If the timer already fired, the caller must replace the connector.
func (s *session) pauseForRenewal(id string, digest [sha256.Size]byte) bool {
	return id == s.active.leaseID && digest == s.current && s.running() && s.watchdog.Stop()
}

func (s *session) launch(ctx context.Context, cf transport.CloudflareGrant, digest [sha256.Size]byte, deadline, cutoff time.Time) {
	runCtx, cancel := context.WithDeadline(ctx, deadline)
	s.watchdog = time.AfterFunc(time.Until(cutoff), cancel)
	s.cancel, s.canceled = cancel, runCtx.Done()
	cfg := s.cfg
	if s.active.ssh() {
		cfg.Origin = sshOrigin
	}
	process, err := s.start(runCtx, cfg, cf)
	if err != nil {
		s.fail("cloudflared start failed")
		slog.Warn(s.failure, "error", err)
		return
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
		return telemetry.ConnectionStatus{Error: "cloudflared not ready"}
	case s.active.ssh() && (!s.access.authorized(ctx, s.active.authorization) || !s.running()):
		return telemetry.ConnectionStatus{Error: "SSH authorization unavailable"}
	default:
		return telemetry.ConnectionStatus{Active: true}
	}
}

func (s *session) awaitReady(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, readinessTimeout)
	defer cancel()
	for s.running() && !s.process.ready(ctx) {
		select {
		case <-ctx.Done():
			return
		case <-s.process.done:
			return
		case <-time.After(probeInterval):
		}
	}
}

func (s *session) fail(reason string) {
	s.stop()
	s.failure = reason
}

func (s *session) stop() {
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
	s.active = lease{}
	s.current = [sha256.Size]byte{}
}
