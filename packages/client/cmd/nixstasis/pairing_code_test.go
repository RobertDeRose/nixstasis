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
	t.Setenv("NIXSTASIS_IDENTITY_PATH", path)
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
		t.Fatal("pairing code available outside Lite mode")
	}
	cfg.Lite.Enabled = true
	const id = "11111111-1111-4111-8111-111111111111"
	for _, uuid := range []string{"", id} {
		if err := store.SaveEnrollment(identity.Enrollment{UUID: uuid, Token: proof, ReplacementToken: identity.NewToken()}); err != nil {
			t.Fatal(err)
		}
		out.Reset()
		if err := cmd.RunE(&cmd, nil); err != nil || out.String() != "66d34fba71f8\n" {
			t.Fatalf("unexpected pairing result for UUID %q: %v", uuid, err)
		}
	}
	requireNoCode := func() {
		t.Helper()
		out.Reset()
		if err := cmd.RunE(&cmd, nil); err == nil || out.Len() != 0 {
			t.Fatal("printed a code without a pending proof")
		}
	}
	if err := store.Save(identity.Credentials{UUID: id, Token: identity.NewToken()}); err != nil {
		t.Fatal(err)
	}
	requireNoCode()
	for _, invalid := range []identity.Enrollment{
		{UUID: id, Token: proof, ReplacementToken: identity.NewToken(), Retry: identity.LiteReenrollment},
		{UUID: id, Token: proof, ReplacementToken: identity.NewToken(), Retry: identity.FullRotation},
		{Token: proof, ReplacementToken: proof},
	} {
		if err := store.SaveEnrollment(invalid); err != nil {
			t.Fatal(err)
		}
		requireNoCode()
	}
}
