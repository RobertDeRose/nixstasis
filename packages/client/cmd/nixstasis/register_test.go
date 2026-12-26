package main

import (
	"context"
	"encoding/json/v2"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

// TestSuccessfulRegistrationRetainsRuntimeCredentials verifies that enrollment
// saves the exchanged device UUID and runtime token. A separate enrollment-proof
// file is removed, but a shared proof/identity path must retain the new credentials.
// The test uses a local server and a saved MAC, so it does not depend on host interfaces.
func TestSuccessfulRegistrationRetainsRuntimeCredentials(t *testing.T) {
	const uuid = "550e8400-e29b-41d4-a716-446655440000"
	for _, name := range []string{"separate paths", "shared path", "lexical alias"} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			identityPath := filepath.Join(dir, "id")
			registrationPath := filepath.Join(dir, "registration")
			switch name {
			case "shared path":
				registrationPath = identityPath
			case "lexical alias":
				// Keep the distinct spelling; filepath.Join would clean it.
				registrationPath = dir + "/./id"
			}
			t.Setenv("NIXSTASIS_IDENTITY_PATH", identityPath)
			t.Setenv("NIXSTASIS_REGISTRATION_PATH", registrationPath)
			if err := identity.NewStore(registrationPath).SaveEnrollment(identity.Enrollment{Token: identity.NewToken(), MACAddress: firstMAC}); err != nil {
				t.Fatal(err)
			}

			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				if err := json.UnmarshalRead(r.Body, &body); err != nil {
					t.Error(err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				schema, _ := body["schema_definition"].(map[string]any)
				if want := "door-020000000001"; body["product_name"] != want || schema["product"] != want {
					t.Errorf("product_name = %v, schema product = %v, want %q", body["product_name"], schema["product"], want)
				}
				if _, sent := body["enrollment_key"]; sent {
					t.Error("sent an enrollment key that was not configured")
				}
				token, ok := body["replacement_token"].(string)
				if !ok || token == "" {
					t.Error("missing prepared runtime token")
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				payload := map[string]string{"id": uuid, "api_token": token}
				w.WriteHeader(http.StatusCreated)
				if err := json.MarshalWrite(w, map[string]any{"data": payload}); err != nil {
					t.Error(err)
				}
			}))
			defer server.Close()
			cfg := &config.Config{
				API:      config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true},
				Identity: config.IdentityConfig{NamePrefix: "door"},
			}
			if err := runRegister(cfg); err != nil {
				t.Fatal(err)
			}
			credentials, err := identity.NewStore(identityPath).Load()
			if err != nil {
				t.Fatalf("runtime identity was removed: %v", err)
			}
			if credentials.MACAddress != firstMAC {
				t.Fatalf("saved MAC = %q, want %q", credentials.MACAddress, firstMAC)
			}
			if credentials.UUID != uuid || len(credentials.Token) != 43 {
				t.Fatal("runtime credentials were not persisted")
			}
			if name == "separate paths" {
				if _, err := os.Stat(registrationPath); !os.IsNotExist(err) {
					t.Fatalf("registration proof was not removed: %v", err)
				}
			}
		})
	}
}

// TestPrepareRegistrationPrefersRecoveryCredentials verifies that recovery
// credentials supersede a stale runtime token and gain a replacement token.
func TestPrepareRegistrationPrefersRecoveryCredentials(t *testing.T) {
	const uuid = "550e8400-e29b-41d4-a716-446655440000"
	dir := t.TempDir()
	runtimeStore := identity.NewStore(filepath.Join(dir, "id"))
	recoveryStore := identity.NewStore(filepath.Join(dir, "registration"))
	if err := runtimeStore.Save(identity.Credentials{UUID: uuid, Token: "stale-token"}); err != nil {
		t.Fatal(err)
	}
	// A failed runtime save leaves the approved token in the retry store.
	if err := recoveryStore.Save(identity.Credentials{UUID: uuid, Token: "current-token"}); err != nil {
		t.Fatal(err)
	}
	enrollment, err := prepareRegistration(runtimeStore, recoveryStore, false, detectMAC(firstMAC))
	if err != nil {
		t.Fatal(err)
	}
	if enrollment.Token != "current-token" {
		t.Fatalf("selected proof %q, want recovery token", enrollment.Token)
	}
	if enrollment.ReplacementToken == "" {
		t.Fatal("replacement token not prepared")
	}
}

// TestPrepareRegistrationPersistsCredentialsBeforeFirstRequest verifies that
// enrollment secrets and the MAC remain unchanged across a process restart.
func TestPrepareRegistrationPersistsCredentialsBeforeFirstRequest(t *testing.T) {
	dir := t.TempDir()
	runtimeStore := identity.NewStore(filepath.Join(dir, "id"))
	recoveryStore := identity.NewStore(filepath.Join(dir, "registration"))
	first, err := prepareRegistration(runtimeStore, recoveryStore, false, detectMAC(firstMAC))
	if err != nil {
		t.Fatal(err)
	}
	if first.MACAddress != firstMAC {
		t.Fatalf("prepared MAC = %q; want %q", first.MACAddress, firstMAC)
	}
	if first.UUID != "" || len(first.Token) != 43 || len(first.ReplacementToken) != 43 || first.Token == first.ReplacementToken {
		t.Fatal("initial credentials were not prepared correctly")
	}
	// A restart before receiving any response must use exactly the same secrets
	// and MAC, even when detection would now select another interface.
	retry, err := prepareRegistration(runtimeStore, identity.NewStore(filepath.Join(dir, "registration")), false, detectMAC(otherMAC))
	if err != nil {
		t.Fatal(err)
	}
	if retry != first {
		t.Fatal("credentials changed after restart")
	}
}

// TestRegistrationRetryAfterLostExchangeResponse verifies that a retry
// recovers runtime credentials using the same durably prepared tokens.
func TestRegistrationRetryAfterLostExchangeResponse(t *testing.T) {
	const uuid = "550e8400-e29b-41d4-a716-446655440000"
	dir := t.TempDir()
	runtimeStore := identity.NewStore(filepath.Join(dir, "id"))
	recoveryStore := identity.NewStore(filepath.Join(dir, "registration"))
	first, err := prepareRegistration(runtimeStore, recoveryStore, false, detectMAC(firstMAC))
	if err != nil {
		t.Fatal(err)
	}
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		var payload map[string]any
		if err := json.UnmarshalRead(r.Body, &payload); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if payload["registration_token"] != first.Token || payload["replacement_token"] != first.ReplacementToken {
			t.Error("retry changed the durably prepared credentials")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusCreated)
		if requests == 1 {
			// The exchange committed, but no decodable body reached the client.
			return
		}
		data, _ := json.Marshal(map[string]any{"data": map[string]string{"id": uuid, "api_token": first.ReplacementToken}})
		_, _ = w.Write(data)
	}))
	defer server.Close()
	client, err := transport.NewClient(config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	device := identity.DeviceIdentity{MACAddress: "02:00:00:10:00:01", Name: "retry-device"}
	if _, err := client.RegisterDeviceCredentials(context.Background(), device, first.Token, first.ReplacementToken); err == nil {
		t.Fatal("expected a lost-response error")
	}
	retry, err := prepareRegistration(runtimeStore, recoveryStore, false, detectMAC(firstMAC))
	if err != nil {
		t.Fatal(err)
	}
	credentials, err := client.RegisterDeviceCredentials(context.Background(), device, retry.Token, retry.ReplacementToken)
	if err != nil {
		t.Fatal(err)
	}
	if credentials.UUID != uuid || credentials.Token != first.ReplacementToken {
		t.Fatal("retry did not recover committed runtime credentials")
	}
}

// TestPrepareRegistrationDoesNotOverwriteUnreadableRecoveryState verifies
// that malformed enrollment data is preserved and stops registration.
func TestPrepareRegistrationDoesNotOverwriteUnreadableRecoveryState(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "registration")
	if err := os.WriteFile(path, []byte("interrupted-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := prepareRegistration(identity.NewStore(filepath.Join(dir, "id")), identity.NewStore(path), false, detectMAC(firstMAC))
	if err == nil {
		t.Fatal("expected invalid recovery state to stop registration")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "interrupted-json" {
		t.Fatal("invalid recovery state was replaced with an unusable new proof")
	}
}

// TestPrepareRegistrationRejectsInvalidStatePath verifies that an unusable
// enrollment storage path prevents registration.
func TestPrepareRegistrationRejectsInvalidStatePath(t *testing.T) {
	dir := t.TempDir()
	parent := filepath.Join(dir, "not-a-directory")
	if err := os.WriteFile(parent, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := prepareRegistration(identity.NewStore(filepath.Join(dir, "id")), identity.NewStore(filepath.Join(parent, "registration")), false, detectMAC(firstMAC))
	if err == nil {
		t.Fatal("expected invalid registration state path to stop registration")
	}
}

const (
	firstMAC = "02:00:00:00:00:01"
	otherMAC = "02:00:00:00:00:02"
)

// detectMAC mirrors identity.ResolveMAC without a configured interface: a saved
// MAC wins, otherwise detection returns mac.
func detectMAC(mac string) func(saved string) (string, error) {
	return func(saved string) (string, error) {
		if saved != "" {
			return saved, nil
		}
		return mac, nil
	}
}

// TestPrepareRegistrationReusesRuntimeIdentityMAC verifies that
// re-registration retains the saved MAC when route detection would choose another.
func TestPrepareRegistrationReusesRuntimeIdentityMAC(t *testing.T) {
	const uuid = "550e8400-e29b-41d4-a716-446655440000"
	dir := t.TempDir()
	runtimeStore := identity.NewStore(filepath.Join(dir, "id"))
	if err := runtimeStore.Save(identity.Credentials{UUID: uuid, Token: "runtime-token", MACAddress: firstMAC}); err != nil {
		t.Fatal(err)
	}
	enrollment, err := prepareRegistration(runtimeStore, identity.NewStore(filepath.Join(dir, "registration")), false, detectMAC(otherMAC))
	if err != nil {
		t.Fatal(err)
	}
	if enrollment.MACAddress != firstMAC {
		t.Fatalf("re-registration MAC = %q; want registered %q", enrollment.MACAddress, firstMAC)
	}
}

// TestLiteRegistrationRetryAfterSaveFailure checks the persisted pair across
// an interrupted identity write, a restart and explicit re-registration. The first
// attempt starts from the configuration, so it also checks that the key file is sent.
func TestLiteRegistrationRetryAfterSaveFailure(t *testing.T) {
	const uuid = "550e8400-e29b-41d4-a716-446655440000"
	const key = "enrollment-key-example"
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "enrollment-key")
	if err := os.WriteFile(keyPath, []byte(key+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "id")
	retry := filepath.Join(dir, "registration")
	t.Setenv("NIXSTASIS_IDENTITY_PATH", path)
	t.Setenv("NIXSTASIS_REGISTRATION_PATH", retry)
	runtimeStore := identity.NewStore(path)
	recoveryStore := identity.NewStore(retry)
	pair, err := prepareRegistration(runtimeStore, recoveryStore, true, detectMAC(firstMAC))
	if err != nil {
		t.Fatal(err)
	}
	// A directory at the destination prevents atomic replacement even as root.
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.UnmarshalRead(r.Body, &body); err != nil {
			t.Error(err)
		}
		if body["registration_token"] != pair.Token || body["replacement_token"] != pair.ReplacementToken {
			t.Error("Lite changed the approved pair")
		}
		if body["enrollment_key"] != key || body["product_name"] != "door-020000000001" {
			t.Errorf("enrollment_key = %v, product_name = %v", body["enrollment_key"], body["product_name"])
		}
		w.WriteHeader(http.StatusCreated)
		if err := json.MarshalWrite(w, map[string]any{"data": map[string]string{"id": uuid, "api_token": pair.ReplacementToken}}); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	cfg := &config.Config{
		API:      config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true},
		Identity: config.IdentityConfig{NamePrefix: "door"},
		Lite:     config.LiteConfig{Enabled: true, EnrollmentKeyPath: keyPath},
	}
	if err := runRegister(cfg); err == nil || !strings.Contains(err.Error(), "failed to save credentials") {
		t.Fatalf("expected identity save failure, got %v", err)
	}
	saved, err := recoveryStore.LoadEnrollment()
	if err != nil || saved != pair {
		t.Fatal("failed identity write discarded the originally approved pair")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	client, err := transport.NewClient(cfg.API)
	if err != nil {
		t.Fatal(err)
	}
	if err := runRegisterWithClient(client, true, "door", key, detectMAC(otherMAC)); err != nil {
		t.Fatal(err)
	}
	got, err := runtimeStore.Load()
	if err != nil || got.UUID != uuid || got.Token != pair.ReplacementToken || got.MACAddress != firstMAC {
		t.Fatal("failed to recover the committed Lite identity")
	}
	repeat, err := prepareRegistration(runtimeStore, recoveryStore, true, detectMAC(otherMAC))
	if err != nil || repeat.Token == got.Token || repeat.ReplacementToken != got.Token {
		t.Fatal("Lite attempted to rotate the approved credential")
	}
}

// TestLiteRegistrationRejectsChangedMAC prevents saved Lite credentials
// from being presented on a different configured interface.
func TestLiteRegistrationRejectsChangedMAC(t *testing.T) {
	for _, pending := range []bool{false, true} {
		dir := t.TempDir()
		runtimeStore := identity.NewStore(filepath.Join(dir, "id"))
		retryStore := identity.NewStore(filepath.Join(dir, "registration"))
		if pending {
			if _, err := prepareRegistration(runtimeStore, retryStore, true, detectMAC(firstMAC)); err != nil {
				t.Fatal(err)
			}
		} else if err := runtimeStore.Save(identity.Credentials{UUID: "550e8400-e29b-41d4-a716-446655440000", Token: identity.NewToken(), MACAddress: firstMAC}); err != nil {
			t.Fatal(err)
		}
		_, err := prepareRegistration(runtimeStore, retryStore, true, func(string) (string, error) { return otherMAC, nil })
		if err == nil {
			t.Fatal("reused saved Lite credentials for a different MAC")
		}
	}
}

func TestReenrollmentKeepsRuntimeIdentity(t *testing.T) {
	for _, mode := range []identity.RetryMode{identity.FullRotation, identity.LiteReenrollment} {
		lite := mode == identity.LiteReenrollment
		for _, name := range []string{"id", "./id", "registration"} {
			t.Run(string(mode)+"/"+name, func(t *testing.T) {
				dir := t.TempDir()
				store := identity.NewStore(dir + "/id")
				retry := identity.NewStore(dir + "/" + name)
				approved := identity.Credentials{UUID: "550e8400-e29b-41d4-a716-446655440000", Token: identity.NewToken(), MACAddress: firstMAC}
				if err := store.Save(approved); err != nil {
					t.Fatal(err)
				}
				pair, err := prepareRegistration(store, retry, lite, detectMAC(firstMAC))
				if err != nil || pair.Retry != mode || pair.Token == pair.ReplacementToken {
					t.Fatalf("invalid retry proposal: %v", err)
				}
				if lite && pair.ReplacementToken != approved.Token {
					t.Fatal("Lite replaced the approved proposal")
				}
				if !lite && pair.Token != approved.Token {
					t.Fatal("Full replaced the current credential before exchange")
				}
				if _, err := prepareRegistration(store, retry, !lite, detectMAC(firstMAC)); err == nil {
					t.Fatal("reused credentials in the wrong mode")
				}
				if got, err := store.Load(); err != nil || got != approved {
					t.Fatalf("lost runtime identity during retry: %v", err)
				}
				if got, err := prepareRegistration(store, retry, lite, detectMAC(firstMAC)); err != nil || got != pair {
					t.Fatalf("restart lost proposal: %v", err)
				}
				approved.Token = pair.ReplacementToken
				if err := store.Save(approved); err != nil {
					t.Fatal(err)
				}
				if err := removeRegistrationProof(dir+"/id", dir+"/"+name); err != nil {
					t.Fatal(err)
				}
				if got, err := store.LoadEnrollment(); err != nil || got.Retry != "" || got.Token != approved.Token || got.ReplacementToken != "" {
					t.Fatalf("final save retained retry state: %v", err)
				}
			})
		}
	}
}
