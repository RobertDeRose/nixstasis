package mini

import (
	"context"
	"crypto/sha256"
	"encoding/json/v2"
	"errors"
	"log/slog"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/sshauth"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const (
	activeInterval = 10 * time.Second
	maxLoss        = 30 * time.Second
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

type session struct {
	light indicator
	cfg   config.MiniConfig
	start func(context.Context, config.MiniConfig, transport.CloudflareGrant) (*connector, error)

	lease
	last     lease // Retain retry limits independently of the reportable lease.
	failure  string
	current  [sha256.Size]byte
	process  *connector
	cancel   context.CancelFunc
	watchdog *time.Timer
	canceled <-chan struct{}

	store          *sshauth.Store
	loadHostKey    func() (string, error)
	checkAuthority func(context.Context, string) bool
	hostKey        string
	revoked        <-chan struct{}
}

// Run polls only the Mini API. Connector lifetime is independent of any
// individual request, including a stalled heartbeat or readiness probe.
func Run(ctx context.Context, cfg config.MiniConfig, idle time.Duration, client *transport.Client, id string) error {
	if err := validateLocal(cfg); err != nil {
		return err
	}
	s := session{cfg: cfg, start: startConnector, light: indicator{run: identifyHelper(cfg.IdentifyPath)}}
	if cfg.SSHEnabled {
		ipcCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		store := sshauth.NewStore()
		if err := sshauth.NewServer(miniSocket, store).Start(ipcCtx); err != nil {
			slog.Warn("Mini SSH unavailable", "error", err)
		} else {
			s.store, s.loadHostKey, s.checkAuthority = store, daemonHostKey, authorityReady
		}
	}
	s.poll(ctx, idle, client, id)
	return nil
}

func (s *session) poll(ctx context.Context, idle time.Duration, client heartbeatClient, id string) {
	defer s.light.stop(ctx)
	defer s.stop()

	for ctx.Err() == nil {
		before, ack := s.leaseID, s.light.ack
		s.heartbeat(ctx, client, id)
		// Bound immediate follow-ups to one per cycle. While flashing the
		// regular fast poll also probes readiness without a five-second wait.
		newLease := s.leaseID != "" && s.leaseID != before
		if newLease || s.light.changed(ack) {
			if newLease && !s.light.busy() {
				s.awaitReady(ctx)
			}
			s.heartbeat(ctx, client, id)
		}
		select {
		case <-ctx.Done():
			return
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
	delay := min(max(idle, time.Second), 5*time.Minute)
	// Identification requests expire after 90 seconds. Leave time for retries.
	if s.light.enabled() {
		delay = min(delay, 30*time.Second)
	}
	if s.leaseID != "" || s.failure != "" {
		return min(delay, activeInterval)
	}
	return delay
}

func (s *session) heartbeat(ctx context.Context, client heartbeatClient, id string) {
	s.hostKey = s.readHostKey()
	if s.authorization.SessionRef != "" && s.authorization.HostPublicKey != s.hostKey {
		s.stop()
		s.failure = "SSH host key changed or unavailable"
	}
	report := transport.MiniReport{
		Status: s.status(ctx), LeaseID: s.leaseID, Label: s.cfg.Label, Host: s.cfg.Host,
		IdentifyCapable: s.light.enabled(), Identify: s.light.report(ctx), SSHHostKey: s.hostKey,
	}
	if report.Status.Active {
		report.SSHAuthorizedKey = s.authorization.PublicKey
	}
	requested := time.Now()
	requestCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	response, err := client.MiniHeartbeat(requestCtx, id, report)
	// A timed-out request must neither renew nor start SSH. Other network
	// losses leave the original watchdog armed, as for web.
	timedOut := requestCtx.Err() != nil || errors.Is(err, context.DeadlineExceeded)
	if timedOut && (s.authorization.SessionRef != "" || response.Profile.Name == "ssh") {
		s.stop()
		s.failure = "SSH heartbeat timed out"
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
		s.stop()
		s.light.stop(ctx)
		s.failure = "heartbeat failed"
		return
	}
	s.apply(ctx, response.MiniGrant, requested)
	s.light.receive(ctx, response.Identify, requested)
}

func (s *session) apply(ctx context.Context, grant transport.MiniGrant, requested time.Time) {
	s.failure = ""
	if grant == (transport.MiniGrant{}) {
		s.stop()
		return
	}

	if !s.validGrant(grant) {
		s.stop()
		s.failure = "invalid Mini grant"
		return
	}

	// Compare all route and credential fields without retaining the secret.
	data, err := json.Marshal(grant.Cloudflare)
	// Keep the retry ceiling independent of the active credentials. Even an
	// already expired shortening must prevent a later retry from restoring access.
	if err == nil && grant.LeaseID == s.last.leaseID {
		grant.ExpiresAtMS = min(grant.ExpiresAtMS, s.last.expires)
		s.last.expires = grant.ExpiresAtMS
	}
	deadline := time.UnixMilli(grant.ExpiresAtMS)
	// Measure loss from dispatch, so time waiting on the API cannot buy time.
	cutoff := minDeadline(requested.Add(maxLoss), deadline)
	if err != nil || ctx.Err() != nil || !cutoff.After(time.Now()) {
		s.stop()
		s.failure = "invalid or expired Mini grant"
		return
	}
	digest := sha256.Sum256(data)
	renew := grant.LeaseID == s.leaseID && digest == s.current && s.running() && s.watchdog.Stop()
	if !renew {
		s.stop()
		if ctx.Err() != nil || !cutoff.After(time.Now()) {
			s.failure = "stale Mini grant"
			return
		}
	}
	s.lease = lease{leaseID: grant.LeaseID, expires: grant.ExpiresAtMS, authorization: grant.SSHAuthorize}
	s.last = s.lease
	if renew {
		s.watchdog.Reset(time.Until(cutoff))
		s.authorizeSSH(cutoff)
		return
	}

	s.launch(ctx, grant.Cloudflare, digest, deadline, cutoff)
}

func (s *session) launch(ctx context.Context, cf transport.CloudflareGrant, digest [sha256.Size]byte, deadline, cutoff time.Time) {
	runCtx, cancel := context.WithDeadline(ctx, deadline)
	s.watchdog = time.AfterFunc(time.Until(cutoff), cancel)
	s.cancel, s.canceled = cancel, runCtx.Done()
	cfg := s.cfg
	if s.authorization.SessionRef != "" {
		cfg.Origin = sshOrigin
	}
	process, err := s.start(runCtx, cfg, cf)
	if err != nil {
		s.stop()
		s.failure = "cloudflared start failed"
		slog.Warn(s.failure, "error", err)
		return
	}
	s.process, s.current = process, digest
	if s.authorization.SessionRef != "" {
		s.watchSSH(runCtx)
		s.authorizeSSH(cutoff)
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
	case !s.process.ready(ctx) || !s.running() || s.expires <= time.Now().UnixMilli():
		return telemetry.ConnectionStatus{Error: "cloudflared not ready"}
	case s.authorization.SessionRef != "" && (s.checkAuthority == nil ||
		!s.checkAuthority(ctx, s.authorization.PublicKey) || !s.authorized() || !s.running()):
		return telemetry.ConnectionStatus{Error: "SSH authorization unavailable"}
	default:
		return telemetry.ConnectionStatus{Active: true}
	}
}

func (s *session) awaitReady(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for s.running() && !s.process.ready(ctx) {
		select {
		case <-ctx.Done():
			return
		case <-s.process.done:
			return
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func (s *session) stop() {
	if s.cancel != nil {
		s.watchdog.Stop()
		s.cancel()
		if s.revoked != nil {
			<-s.revoked
			s.revoked = nil
		}
		if s.process != nil {
			<-s.process.done
		}
	}
	s.process, s.cancel, s.watchdog, s.canceled = nil, nil, nil, nil
	s.lease = lease{}
	s.current = [sha256.Size]byte{}
}
