package durable

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"
)

// ReplacePrivate atomically replaces path with an owner-only file. If the
// directory sync fails, the new file is visible but may not survive a crash.
func ReplacePrivate(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, filepath.Base(path)+".tmp.*")
	if err != nil {
		return err
	}
	published := false
	defer func() {
		if published {
			return
		}
		if err := os.Remove(tmp.Name()); err != nil && !errors.Is(err, os.ErrNotExist) {
			slog.Warn("Could not remove temporary state file", "error", err)
		}
	}()

	if err = tmp.Chmod(0o600); err == nil {
		_, err = tmp.Write(data)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err != nil || closeErr != nil {
		return errors.Join(err, closeErr)
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	published = true
	return SyncDir(dir)
}
