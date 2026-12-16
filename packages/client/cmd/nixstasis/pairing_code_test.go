package main

import (
	"bytes"
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
)

func TestPairingCode(t *testing.T) {
	path := filepath.Join(t.TempDir(), "registration")
	t.Setenv("NIXSTASIS_REGISTRATION_PATH", path)
	cfg := &config.Config{}
	cmd := *pairingCodeCmd
	cmd.SetContext(context.WithValue(context.Background(), configContextKey{}, cfg))
	var out bytes.Buffer
	cmd.SetOut(&out)
	proof := strings.Repeat("a", 43)
	store := identity.NewStore(path)
	if err := store.SaveEnrollment(identity.Enrollment{Token: proof, ReplacementToken: identity.NewToken()}); err != nil {
		t.Fatal(err)
	}
	if err := cmd.RunE(&cmd, nil); err == nil || out.Len() != 0 {
		t.Fatal("pairing code available outside Mini mode")
	}
	cfg.Mini.Enabled = true
	if err := cmd.RunE(&cmd, nil); err != nil {
		t.Fatal(err)
	}
	if out.String() != "66d34fba71f8\n" {
		t.Fatal("unexpected pairing code")
	}
}
