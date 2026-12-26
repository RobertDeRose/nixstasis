package identity

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

// maxEnrollmentKeyBytes bounds the key file, leaving room for line endings after the longest key.
const maxEnrollmentKeyBytes = 256

// enrollmentKeyPattern matches the keys that the Lite Worker accepts.
var enrollmentKeyPattern = regexp.MustCompile(`^[\x21-\x7e]{16,128}$`)

// LoadEnrollmentKey reads the secret that Lite administrators use to approve this device.
// It returns an empty key if path is empty or the file is missing, so enrollment falls back
// to the pairing code. Errors never quote the file content.
func LoadEnrollmentKey(path string) (string, error) {
	if path == "" {
		return "", nil
	}
	if !filepath.IsAbs(path) {
		return "", errors.New("enrollment key needs an absolute path")
	}
	// Without O_NONBLOCK, opening a named pipe would wait for a writer before the type check.
	// #nosec G304 -- only the local administrator supplies this path.
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("open enrollment key: %w", err)
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return "", fmt.Errorf("stat enrollment key: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("enrollment key must be a regular file")
	}
	if info.Mode().Perm()&0o007 != 0 {
		return "", errors.New("enrollment key must not be accessible to other users")
	}
	data, err := io.ReadAll(io.LimitReader(file, maxEnrollmentKeyBytes+1))
	if err != nil {
		return "", fmt.Errorf("read enrollment key: %w", err)
	}
	key := strings.TrimRight(string(data), "\r\n")
	if len(data) > maxEnrollmentKeyBytes || !enrollmentKeyPattern.MatchString(key) {
		return "", errors.New("enrollment key must be 16 to 128 printable ASCII characters without spaces")
	}
	return key, nil
}
