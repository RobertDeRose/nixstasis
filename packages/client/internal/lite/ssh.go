package lite

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/sshauth"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

// Keep the listener, PID and argv in sync with nixstasis-lite-sshd.conf
// and nixstasis-lite-sshd.service, and the socket with lite-ssh-authorized-keys.
const (
	liteSocket   = "/run/nixstasis/lite-ssh-authority.sock"
	sshOrigin    = "ssh://127.0.0.1:2222"
	daemonPID    = "/run/nixstasis-lite-sshd.pid"
	daemonConfig = "/etc/ssh/nixstasis-lite-sshd.conf"
	daemonKey    = "/etc/ssh/ssh_host_ed25519_key.pub"
	daemonArgs   = "/usr/sbin/sshd\x00-D\x00-e\x00-f\x00" + daemonConfig
)

// daemonHostKey reports the host key only while the dedicated listener is running.
func daemonHostKey() (string, error) {
	return daemonHostKeyFrom("/")
}

var listenerStats = regexp.MustCompile(`^( \d+ of \d+-\d+ startups)?$`)

// dedicatedListener accepts the unit's exact argv and OpenSSH's Linux
// setproctitle form. A session child or an extra option must fail closed.
func dedicatedListener(cmdline string) bool {
	if cmdline == daemonArgs+"\x00" {
		return true
	}
	title := "sshd: " + strings.ReplaceAll(daemonArgs, "\x00", " ") + " [listener]"
	stats, ok := strings.CutPrefix(strings.TrimRight(cmdline, "\x00"), title)
	return ok && listenerStats.MatchString(stats)
}

func rootDaemon(status string) bool {
	for line := range strings.Lines(status) {
		if ids, ok := strings.CutPrefix(line, "Uid:"); ok {
			return strings.Join(strings.Fields(ids), " ") == "0 0 0 0"
		}
	}
	return false
}

// daemonHostKeyFrom uses fixed paths below root. Pin the proc directory
// during inspection so a recycled PID cannot mix two processes' attributes.
func daemonHostKeyFrom(root string) (string, error) {
	for _, path := range []string{daemonPID, daemonConfig, daemonKey} {
		info, err := os.Lstat(filepath.Join(root, path))
		if err != nil || !info.Mode().IsRegular() {
			return "", errors.New("missing or unsafe Lite sshd file")
		}
	}
	// #nosec G304 -- production uses the fixed sshd PID path under /run.
	data, err := os.ReadFile(filepath.Join(root, daemonPID))
	if err != nil {
		return "", err
	}
	pid := strings.TrimSuffix(string(data), "\n")
	n, err := strconv.Atoi(pid)
	if err != nil || n <= 0 || strconv.Itoa(n) != pid {
		return "", errors.New("invalid Lite sshd PID")
	}
	dir := filepath.Join(root, "proc", strconv.Itoa(n))
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return "", errors.New("missing Lite sshd process")
	}
	proc, err := os.OpenRoot(dir)
	if err != nil {
		return "", err
	}
	running := isLiteDaemon(proc)
	if err := proc.Close(); err != nil || !running {
		return "", errors.New("dedicated Lite sshd is not running")
	}
	return sshauth.LoadHostPublicKeyFrom(filepath.Join(root, daemonKey))
}

func isLiteDaemon(proc *os.Root) bool {
	for _, file := range []string{"comm", "status", "cmdline"} {
		info, err := proc.Lstat(file)
		if err != nil || !info.Mode().IsRegular() {
			return false
		}
	}
	name, err := proc.ReadFile("comm")
	if err != nil || strings.TrimSuffix(string(name), "\n") != "sshd" {
		return false
	}
	status, err := proc.ReadFile("status")
	if err != nil || !rootDaemon(string(status)) {
		return false
	}
	cmdline, err := proc.ReadFile("cmdline")
	return err == nil && dedicatedListener(string(cmdline))
}

// authorityReady checks the same IPC lookup that AuthorizedKeysCommand uses.
func authorityReady(ctx context.Context, key string) bool {
	return authorityReadyAt(ctx, liteSocket, key)
}

func authorityReadyAt(ctx context.Context, socket, key string) bool {
	info, err := os.Lstat(socket)
	if err != nil || info.Mode().Type() != os.ModeSocket {
		return false
	}
	kind, blob, _ := strings.Cut(key, " ")
	resp, err := sshauth.Query(ctx, socket, sshauth.QueryRequest{
		User: sshauth.TargetUser, KeyType: kind, KeyBlob: blob,
	})
	return err == nil && resp.Authorized && resp.KeyType == kind && resp.KeyBlob == blob
}

func canonicalEd25519(line string) bool {
	key, err := sshauth.ParseAuthorizedKeyLine(line)
	return err == nil && key.Type == "ssh-ed25519" && key.Line == line
}

type sshAccess struct {
	store          *sshauth.Store
	loadHostKey    func() (string, error)
	checkAuthority func(context.Context, string) bool
	hostKey        string          // Key advertised at heartbeat dispatch.
	revoked        <-chan struct{} // Closed after the watcher removes this connector's keys.
}

func (s *sshAccess) readHostKey() string {
	if s.store == nil || s.loadHostKey == nil {
		return ""
	}
	key, err := s.loadHostKey()
	if err != nil || !canonicalEd25519(key) {
		return ""
	}
	return key
}

// watch revokes independently of polling, even if the agent is blocked in a probe
// or heartbeat. stop joins this goroutine before another lease can add a key.
func (s *sshAccess) watch(ctx context.Context, done <-chan struct{}) {
	revoked := make(chan struct{})
	s.revoked = revoked
	store := s.store
	go func() {
		defer close(revoked)
		select {
		case <-done:
		case <-ctx.Done():
		}
		store.RevokeAll()
	}()
}

func (s *sshAccess) authorize(a transport.LiteSSHAuthorize, cutoff time.Time, running func() bool) bool {
	if !running() {
		return false
	}
	_, err := s.store.Add(a.PublicKey, a.TargetUser, "", a.SessionRef, time.Until(cutoff))
	if err == nil && running() && time.Now().Before(cutoff) {
		return true
	}
	// The connector watcher may have revoked concurrently with Add.
	s.store.RevokeAll()
	return false
}

func (s *sshAccess) authorized(ctx context.Context, a transport.LiteSSHAuthorize) bool {
	if s.checkAuthority == nil || !s.checkAuthority(ctx, a.PublicKey) {
		return false
	}
	kind, blob, _ := strings.Cut(a.PublicKey, " ")
	key, ok := s.store.Authorize(a.TargetUser, kind, blob)
	return ok && key.Line == a.PublicKey
}
