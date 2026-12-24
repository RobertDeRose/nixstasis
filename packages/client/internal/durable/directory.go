// Package durable provides filesystem operations for persistent client state.
package durable

import "os"

// SyncDir persists changes to directory entries after a link, rename or removal.
func SyncDir(path string) error {
	dir, err := os.Open(path) // #nosec G304 -- caller supplies a configured state directory.
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
