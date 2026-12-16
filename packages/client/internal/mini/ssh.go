package mini

import (
	"context"
	"errors"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/sshauth"
)

const (
	miniSocket = "/run/nixstasis/mini-ssh-authority.sock"
	sshOrigin  = "ssh://127.0.0.1:2222"
)

// The dedicated daemon writes its PID only after binding the loopback
// listener. Check the process too, since a crash can leave a stale file.
func daemonHostKey() (string, error) {
	data, err := os.ReadFile("/run/nixstasis-mini-sshd.pid")
	if err != nil {
		return "", err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 0 {
		return "", errors.New("invalid Mini sshd PID")
	}
	// #nosec G304 -- the PID is an integer from sshd's root-owned PID file.
	name, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/comm")
	if err != nil || strings.TrimSpace(string(name)) != "sshd" {
		return "", errors.New("dedicated Mini sshd is not running")
	}
	return sshauth.LoadHostPublicKey()
}

// Check the same IPC lookup that AuthorizedKeysCommand uses before reporting ready.
func authorityReady(ctx context.Context, key string) bool {
	kind, blob, _ := strings.Cut(key, " ")
	resp, err := sshauth.Query(ctx, miniSocket, sshauth.QueryRequest{
		User: sshauth.TargetUser, KeyType: kind, KeyBlob: blob,
	})
	return err == nil && resp.Authorized && resp.KeyType == kind && resp.KeyBlob == blob
}

func canonicalEd25519(line string) bool {
	key, err := sshauth.ParseAuthorizedKeyLine(line)
	return err == nil && key.Type == "ssh-ed25519" && key.Line == line
}

func (s *session) readHostKey() string {
	if !s.cfg.SSHEnabled || s.store == nil || s.loadHostKey == nil {
		return ""
	}
	key, err := s.loadHostKey()
	if err != nil || !canonicalEd25519(key) {
		return ""
	}
	return key
}

// Revoke independently of polling, even if the agent is blocked in a probe
// or heartbeat. stop joins this goroutine before another lease can add a key.
func (s *session) watchSSH(ctx context.Context) {
	revoked := make(chan struct{})
	s.revoked = revoked
	store, done := s.store, s.process.done
	go func() {
		defer close(revoked)
		select {
		case <-done:
		case <-ctx.Done():
		}
		store.RevokeAll()
	}()
}

func (s *session) authorizeSSH(cutoff time.Time) {
	a := s.authorization
	if a.SessionRef == "" {
		return
	}
	if s.running() {
		_, err := s.store.Add(a.PublicKey, a.TargetUser, "", a.SessionRef, time.Until(cutoff))
		if err == nil && s.running() && time.Now().Before(cutoff) {
			return
		}
		// The connector watcher may have revoked concurrently with Add.
		s.store.RevokeAll()
	}
	s.stop()
	s.failure = "SSH authorization failed"
}

func (s *session) authorized() bool {
	a := s.authorization
	kind, blob, _ := strings.Cut(a.PublicKey, " ")
	key, ok := s.store.Authorize(a.TargetUser, kind, blob)
	return ok && key.Line == a.PublicKey && a.SessionRef == s.leaseID && a.HostPublicKey == s.hostKey
}
