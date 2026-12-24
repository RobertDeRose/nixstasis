package durable

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReplacePrivate(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	path := filepath.Join(dir, "saved")
	if err := ReplacePrivate(path, []byte("first")); err != nil {
		t.Fatal(err)
	}
	old, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := ReplacePrivate(path, []byte("second")); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if os.SameFile(old, info) || info.Mode().Perm() != 0o600 {
		t.Fatal("expected a new owner-only file")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "second" {
		t.Fatalf("replacement content %q, error %v", data, err)
	}
}

func TestFailedReplacementCleansUp(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "existing")
	if err := os.Mkdir(target, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := ReplacePrivate(target, []byte("new")); err == nil {
		t.Fatal("replaced a directory")
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 1 || !files[0].IsDir() {
		t.Fatalf("expected only original directory, got %v, error %v", files, err)
	}
}
