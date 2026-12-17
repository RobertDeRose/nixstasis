package mini

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/sshauth"
)

func TestDaemonHostKeyFrom(t *testing.T) {
	const (
		configPath = "/etc/ssh/nixstasis-mini-sshd.conf"
		raw        = "/usr/sbin/sshd\x00-D\x00-e\x00-f\x00" + configPath + "\x00"
		title      = "sshd: /usr/sbin/sshd -D -e -f " + configPath + " [listener] 0 of 10-100 startups\x00\x00"
		comm       = "/proc/42/comm"
		status     = "/proc/42/status"
		cmdline    = "/proc/42/cmdline"
	)
	for _, tt := range []struct {
		name, file, value string
		want              bool
	}{
		{"argv", cmdline, raw, true},
		{"listener", cmdline, title, true},
		{"stale PID", daemonPID, "43\n", false},
		{"zero PID", daemonPID, "0", false},
		{"invalid PID", daemonPID, "../42", false},
		{"wrong name", comm, "sshd-session\n", false},
		{"no UID", status, "Name:\tsshd\n", false},
		{"nonroot", status, "Uid:\t1000\t1000\t1000\t1000\n", false},
		{"effective UID", status, "Uid:\t0\t1000\t0\t0\n", false},
		{"truncated UID", status, "Uid:\t0\n", false},
		{"main daemon", cmdline, "/usr/sbin/sshd\x00-D\x00", false},
		{"alternate config", cmdline, strings.Replace(raw, configPath, "/etc/ssh/sshd_config", 1), false},
		{"extra option", cmdline, raw + "-p\x0022\x00", false},
		{"lookalike config", cmdline, strings.Replace(title, configPath, configPath+".bak", 1), false},
		{"child", cmdline, strings.Replace(title, "[listener]", "[priv]", 1), false},
		{"extra title arg", cmdline, title + "-oOption", false},
		{"invalid key", daemonKey, "ssh-ed25519 invalid", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			files := map[string]string{
				daemonPID: "42\n", configPath: "", daemonKey: hostKey + " comment\n",
				comm: "sshd\n", status: "Name:\tsshd\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\n", cmdline: raw,
			}
			files[tt.file] = tt.value
			for file, data := range files {
				path := filepath.Join(root, file)
				if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			key, err := daemonHostKeyFrom(root)
			if !tt.want {
				if err == nil || key != "" {
					t.Fatal("advertised unavailable SSH")
				}
				return
			}
			if err != nil || key != hostKey {
				t.Fatalf("missing host key: %v", err)
			}
			for _, file := range []string{daemonPID, daemonKey, configPath, comm, status, cmdline, "/proc/42"} {
				path := filepath.Join(root, file)
				if err := os.Rename(path, path+".real"); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Base(path)+".real", path); err != nil {
					t.Fatal(err)
				}
				if key, err := daemonHostKeyFrom(root); err == nil || key != "" {
					t.Errorf("followed symlink for %s", file)
				}
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(path+".real", path); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

func TestAuthorityReadyAt(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	socket := filepath.Join(t.TempDir(), "a")
	store := sshauth.NewStore()
	if authorityReadyAt(ctx, socket, operatorKey) {
		t.Fatal("accepted missing authority")
	}
	if err := sshauth.NewServer(socket, store).Start(ctx); err != nil {
		var op *net.OpError
		if runtime.GOOS == "darwin" && errors.As(err, &op) && op.Op == "listen" && errors.Is(err, syscall.EPERM) {
			t.Skip("macOS sandbox denied Unix socket bind")
		}
		t.Fatal(err)
	}
	if _, err := store.Add(operatorKey, sshauth.TargetUser, "", otherLease, time.Minute); err != nil {
		t.Fatal(err)
	}
	if !authorityReadyAt(ctx, socket, operatorKey) || authorityReadyAt(ctx, socket, otherKey) {
		t.Fatal("incorrect operator authorization")
	}
	if err := os.Symlink(socket, socket+"2"); err != nil {
		t.Fatal(err)
	}
	if authorityReadyAt(ctx, socket+"2", operatorKey) {
		t.Fatal("followed socket symlink")
	}
	store.RevokeAll()
	if authorityReadyAt(ctx, socket, operatorKey) {
		t.Fatal("accepted revoked key")
	}
}
