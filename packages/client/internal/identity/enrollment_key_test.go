package identity

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestLoadEnrollmentKey(t *testing.T) {
	const key = "correct-horse-battery-staple"
	path := filepath.Join(t.TempDir(), "enrollment-key")
	for _, missing := range []string{"", path} {
		if got, err := LoadEnrollmentKey(missing); got != "" || err != nil {
			t.Errorf("LoadEnrollmentKey(%q) = %q, %v; want no key", missing, got, err)
		}
	}
	if _, err := LoadEnrollmentKey("enrollment-key"); err == nil {
		t.Error("accepted a relative path")
	}
	if _, err := LoadEnrollmentKey(filepath.Dir(path)); err == nil {
		t.Error("accepted a directory")
	}
	pipe := filepath.Join(t.TempDir(), "pipe")
	if err := syscall.Mkfifo(pipe, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadEnrollmentKey(pipe); err == nil || !strings.Contains(err.Error(), "regular file") {
		t.Errorf("named pipe: %v; want a regular file error", err)
	}

	longest := strings.Repeat("k", 128)
	for _, tt := range []struct {
		content, want string
		mode          os.FileMode
	}{
		{content: key, want: key, mode: 0o600},
		{content: key + "\n", want: key, mode: 0o640},
		{content: longest + "\r\n", want: longest, mode: 0o600},
		{content: key, mode: 0o644},
		{content: "", mode: 0o600},
		{content: "too-short", mode: 0o600},
		{content: longest + "k", mode: 0o600},
		{content: "two words are not a key", mode: 0o600},
		{content: key + "\n" + key, mode: 0o600},
		{content: key + strings.Repeat("\n", maxEnrollmentKeyBytes) + key, mode: 0o600},
	} {
		if err := os.WriteFile(path, []byte(tt.content), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, tt.mode); err != nil {
			t.Fatal(err)
		}
		got, err := LoadEnrollmentKey(path)
		if got != tt.want || (err == nil) != (tt.want != "") {
			t.Errorf("LoadEnrollmentKey(%q, %o) = %q, %v; want %q", tt.content, tt.mode, got, err, tt.want)
		}
		if err != nil && tt.content != "" && strings.Contains(err.Error(), tt.content) {
			t.Errorf("error quotes the key: %v", err)
		}
	}
}
