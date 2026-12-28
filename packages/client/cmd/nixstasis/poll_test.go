package main

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/commandpolicy"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/commands"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/script"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
	"github.com/RobertDeRose/nixstasis/packages/client/scripts/mock_api/api"
)

func TestLoadLiteIcons(t *testing.T) {
	path := filepath.Join(t.TempDir(), "icon.png")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, image.NewNRGBA(image.Rect(0, 0, 128, 128))); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	cfg := config.IdentityConfig{IconPath: path, DarkIconPath: path}
	if icons := loadLiteIcons(cfg); len(icons.Default) == 0 || len(icons.Dark) == 0 {
		t.Fatal("missing configured icons")
	}
	cfg.DarkIconPath = path + ".missing"
	if icons := loadLiteIcons(cfg); len(icons.Default) == 0 || icons.Dark != nil {
		t.Fatal("a missing dark override should retain the default")
	}
	cfg.IconPath, cfg.DarkIconPath = "", path
	if icons := loadLiteIcons(cfg); icons.Default == nil || len(icons.Default) != 0 || icons.Dark != nil {
		t.Fatal("removing the default should clear both variants")
	}
}

// defaultRemoteAccessProfile is the profile reference the server sends with every remote access token.
func defaultRemoteAccessProfile() *config.RouteProfileSelection {
	return &config.RouteProfileSelection{Name: config.DefaultFRPProfileName, Version: config.DefaultFRPProfileVersion}
}

func TestPollOnceRejectsTokenWithoutProfile(t *testing.T) {
	manager := &fakeFRPController{}
	client := &fakePollClient{response: &transport.PollResponse{RemoteAccessToken: "heartbeat-token"}}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}}
	runtimeCfg := script.RuntimeConfig{}

	if err := pollOnce(context.Background(), cfg, client, &runtimeCfg, manager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), &pollState{}); err != nil {
		t.Fatal(err)
	}
	if manager.startCalls != 0 {
		t.Fatalf("a token without a route profile must not start FRP: starts=%d", manager.startCalls)
	}
}

func TestSSHAuthoritySocketPathUsesFixedTrustedPath(t *testing.T) {
	if got := sshAuthoritySocketPath(&config.Config{}); got != "/run/nixstasis/ssh-authority.sock" {
		t.Fatalf("sshAuthoritySocketPath() default = %q", got)
	}

	configured := &config.Config{Runtime: config.RuntimeConfig{SSHAuthoritySocket: "/tmp/custom.sock"}}
	if got := sshAuthoritySocketPath(configured); got != "/run/nixstasis/ssh-authority.sock" {
		t.Fatalf("sshAuthoritySocketPath() custom = %q", got)
	}
}

func TestPollInterval(t *testing.T) {
	configured := config.PollConfig{Interval: 45 * time.Second}
	enabled := config.LiteConfig{Enabled: true}
	for want, cfg := range map[time.Duration]config.Config{
		10 * time.Second: {},
		30 * time.Second: {Lite: enabled},
		45 * time.Second: {Lite: enabled, Poll: configured},
	} {
		if got := pollInterval(&cfg); got != want {
			t.Errorf("pollInterval() = %s, want %s", got, want)
		}
	}
	if got := pollInterval(&config.Config{Poll: configured}); got != 45*time.Second {
		t.Errorf("pollInterval() = %s in Full mode", got)
	}
}

func TestInitialCommandPolicyUsesPersistedServerPolicyBeforeLocalConfig(t *testing.T) {
	store := commandpolicy.NewStore(filepath.Join(t.TempDir(), "command-policy.json"))
	if err := store.Save(commandpolicy.State{Version: "server-v1", Revision: 7, Commands: map[string]string{"safe": "/bin/echo"}}); err != nil {
		t.Fatalf("store.Save() error = %v", err)
	}
	cfg := &config.Config{Runtime: config.RuntimeConfig{ExecCommands: map[string]string{"local": "/bin/true"}}}
	commands, version, revision := initialCommandPolicy(cfg, store)
	if version != "server-v1" {
		t.Fatalf("initialCommandPolicy() version = %q", version)
	}
	if revision != 7 {
		t.Fatalf("initialCommandPolicy() revision = %d", revision)
	}
	if _, ok := commands["local"]; ok {
		t.Fatalf("initialCommandPolicy() leaked local fallback when persisted server policy exists: %+v", commands)
	}
	if commands["safe"] != "/bin/echo" {
		t.Fatalf("initialCommandPolicy() commands = %+v", commands)
	}
}

type fakePollClient struct {
	response  *transport.PollResponse
	inventory *transport.CommandInventoryEvidence
	payload   telemetry.Payload
}

type fakeFRPController struct {
	status         telemetry.ConnectionStatus
	startCalls     int
	stopCalls      int
	startedConfig  config.FRPConfig
	startedCfgPath string
	errors         []string
}

func (f *fakePollClient) Poll(_ context.Context, _ string, req transport.PollRequest) (*transport.PollResponse, error) {
	f.payload = req.Telemetry
	f.inventory = req.CommandInventory
	return f.response, nil
}

func (f *fakePollClient) SendCommandResults(_ context.Context, _ string, _ []transport.CommandResult) error {
	return nil
}

func (f *fakePollClient) FetchCommandPayload(_ context.Context, _, _ string) (*transport.CommandPayload, error) {
	return nil, nil
}

func (f *fakeFRPController) Start(configPath string, frpConfig config.FRPConfig) error {
	f.startCalls++
	f.startedConfig = frpConfig
	f.startedCfgPath = configPath
	return nil
}

func (f *fakeFRPController) Stop() error {
	f.stopCalls++
	return nil
}

func (f *fakeFRPController) GetStatus() telemetry.ConnectionStatus {
	return f.status
}

func (f *fakeFRPController) SetError(message string) {
	f.errors = append(f.errors, message)
}

func TestRuntimeFRPConfigDerivesDeviceIdentityAndPreservesOtherConfiguredValues(t *testing.T) {
	base := config.FRPConfig{
		AuthToken:     "local-token",
		Name:          "configured-name",
		ServerAddr:    "frps.internal",
		ServerPort:    7001,
		WebServerAddr: "127.0.0.2",
		WebServerPort: 7401,
		HTTPLocalAddr: "127.0.0.1:8443",
		SSHLocalPort:  2222,
	}

	got := runtimeFRPConfig(base, "11111111-2222-3333-4444-555555555555")

	wantName := "atom-11111111222233334444555555555555"
	if got.Name != wantName {
		t.Fatalf("runtimeFRPConfig() name = %q, want device-bound %q", got.Name, wantName)
	}
	if got.AuthToken != "" {
		t.Fatalf("runtimeFRPConfig() auth token = %q", got.AuthToken)
	}
	if got.ServerAddr != "frps.internal" {
		t.Fatalf("runtimeFRPConfig() server addr = %q", got.ServerAddr)
	}
	if got.ServerPort != 7001 || got.WebServerAddr != "127.0.0.2" || got.WebServerPort != 7401 || got.HTTPLocalAddr != "127.0.0.1:8443" || got.SSHLocalPort != 2222 {
		t.Fatalf("runtimeFRPConfig() did not preserve FRP settings: %+v", got)
	}
}

func TestPollResponseTokenOverridesRuntimeFRPAuthToken(t *testing.T) {
	frpConfig := runtimeFRPConfig(config.FRPConfig{AuthToken: ""}, "11111111-2222-3333-4444-555555555555")
	frpConfig.AuthToken = "heartbeat-token"

	if frpConfig.AuthToken != "heartbeat-token" {
		t.Fatalf("expected heartbeat token to become FRP auth token, got %q", frpConfig.AuthToken)
	}
}

// TestPollOnceStartsFRPWithSelectedRouteProfile verifies that a heartbeat
// starts FRP with the server-selected route profile and records its version.
func TestPollOnceStartsFRPWithSelectedRouteProfile(t *testing.T) {
	client := &fakePollClient{response: &transport.PollResponse{
		RemoteAccessToken:   "heartbeat-token",
		RemoteAccessProfile: &config.RouteProfileSelection{Name: "bootstrap", Version: 1},
	}}
	frpManager := &fakeFRPController{}
	cfg := &config.Config{
		Identity: config.IdentityConfig{NamePrefix: "ckp"},
		Scripts:  config.ScriptsConfig{Dir: t.TempDir()},
		FRP: config.FRPConfig{
			ServerAddr: "frps.example",
			Profiles: map[string]config.FRPRouteProfile{
				"bootstrap": {
					Version: 1,
					Routes:  []config.FRPRoute{{Name: "api", Kind: config.RouteKindHTTP, LocalAddr: "127.0.0.1:8080"}},
				},
			},
		},
	}
	state := &pollState{}

	if err := pollOnce(context.Background(), cfg, client, &script.RuntimeConfig{}, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("pollOnce() error = %v", err)
	}
	if got := client.payload.Device.Identity.MACAddress; got != "02:00:00:00:00:01" {
		t.Fatalf("heartbeat MAC = %q, want %q", got, "02:00:00:00:00:01")
	}
	if got := client.payload.Device.Identity.Name; got != "ckp-020000000001" {
		t.Fatalf("heartbeat name = %q, want the configured prefix", got)
	}
	if frpManager.startCalls != 1 {
		t.Fatalf("start calls = %d, want 1", frpManager.startCalls)
	}
	if got := frpManager.startedConfig.Name; got != "atom-device1" {
		t.Fatalf("FRP name = %q, want the fixed atom- prefix", got)
	}
	if frpManager.startedConfig.SelectedProfileName != "bootstrap" || frpManager.startedConfig.SelectedProfileVersion != 1 {
		t.Fatalf("selected profile = %q/%d", frpManager.startedConfig.SelectedProfileName, frpManager.startedConfig.SelectedProfileVersion)
	}
	if state.profileKey != "bootstrap:1" {
		t.Fatalf("profile key = %q", state.profileKey)
	}
}

// TestPollOnceRestartsFRPWhenSelectedRouteProfileChanges verifies that a
// profile change restarts FRP and updates the tracked profile.
func TestPollOnceRestartsFRPWhenSelectedRouteProfileChanges(t *testing.T) {
	client := &fakePollClient{response: &transport.PollResponse{
		RemoteAccessToken:   "heartbeat-token",
		RemoteAccessProfile: &config.RouteProfileSelection{Name: "default", Version: 1},
	}}
	frpManager := &fakeFRPController{status: telemetry.ConnectionStatus{Active: true}}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}, FRP: config.FRPConfig{ServerAddr: "frps.example"}}
	state := &pollState{tokenHash: tokenHash("heartbeat-token"), profileKey: "bootstrap:1"}

	if err := pollOnce(context.Background(), cfg, client, &script.RuntimeConfig{}, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("pollOnce() error = %v", err)
	}
	if frpManager.stopCalls != 1 || frpManager.startCalls != 1 {
		t.Fatalf("FRP calls = stop %d, start %d; want one each", frpManager.stopCalls, frpManager.startCalls)
	}
	if state.profileKey != "default:1" {
		t.Fatalf("profile key = %q", state.profileKey)
	}
}

// TestPollOnceFailsClosedForUnknownRouteProfile verifies that an unknown
// profile stops active FRP, clears its state, and reports the rejection.
func TestPollOnceFailsClosedForUnknownRouteProfile(t *testing.T) {
	client := &fakePollClient{response: &transport.PollResponse{
		RemoteAccessToken:   "heartbeat-token",
		RemoteAccessProfile: &config.RouteProfileSelection{Name: "unknown", Version: 1},
	}}
	frpManager := &fakeFRPController{status: telemetry.ConnectionStatus{Active: true}}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}, FRP: config.FRPConfig{ServerAddr: "frps.example"}}
	state := &pollState{tokenHash: tokenHash("heartbeat-token"), profileKey: "default:1"}

	if err := pollOnce(context.Background(), cfg, client, &script.RuntimeConfig{}, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("pollOnce() error = %v", err)
	}
	if frpManager.stopCalls != 1 || frpManager.startCalls != 0 {
		t.Fatalf("FRP calls = stop %d, start %d; want stop only", frpManager.stopCalls, frpManager.startCalls)
	}
	if state.tokenHash != "" || state.profileKey != "" {
		t.Fatalf("state after rejected profile = %+v", state)
	}
	if len(frpManager.errors) != 1 || !strings.Contains(frpManager.errors[0], "unknown route profile") {
		t.Fatalf("reported profile errors = %v", frpManager.errors)
	}
}

// TestPollOnceStoresProbeAndReportsBoundedInventoryOnNextHeartbeat verifies
// that inventory follows a retained probe without changing the command allowlist.
func TestPollOnceStoresProbeAndReportsBoundedInventoryOnNextHeartbeat(t *testing.T) {
	client := &fakePollClient{response: &transport.PollResponse{CommandInventoryProbe: &transport.CommandInventoryProbe{
		CatalogVersion: "catalog-v1",
		PackageNames:   []string{"coreutils"},
		CommandProbes:  []transport.CommandProbe{{Name: "df", CommandPath: "/usr/bin/df"}},
	}}}
	frpManager := &fakeFRPController{}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}}
	runtimeCfg := script.RuntimeConfig{ExecCommandAllowlist: map[string]string{"local": "/bin/true"}}
	state := &pollState{}

	if err := pollOnce(context.Background(), cfg, client, &runtimeCfg, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("first pollOnce() error = %v", err)
	}
	if client.inventory != nil {
		t.Fatalf("first heartbeat should not report inventory without a prior probe: %#v", client.inventory)
	}
	if state.commandInventoryProbe == nil || state.commandInventoryProbe.CatalogVersion != "catalog-v1" {
		t.Fatalf("probe not retained: %#v", state.commandInventoryProbe)
	}

	client.response = &transport.PollResponse{}
	if err := pollOnce(context.Background(), cfg, client, &runtimeCfg, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("second pollOnce() error = %v", err)
	}
	if client.inventory == nil || client.inventory.ProbeCatalogVersion != "catalog-v1" || client.inventory.SchemaVersion != 1 {
		t.Fatalf("inventory not sent on second heartbeat: %#v", client.inventory)
	}
	if runtimeCfg.ExecCommandAllowlist["local"] != "/bin/true" {
		t.Fatalf("inventory reporting changed runtime allowlist: %#v", runtimeCfg.ExecCommandAllowlist)
	}
}

// TestPollOnceClearsFRPErrorAfterRemoteAccessWithdrawal verifies that
// withdrawing remote access clears an earlier route profile error.
func TestPollOnceClearsFRPErrorAfterRemoteAccessWithdrawal(t *testing.T) {
	client := &fakePollClient{response: &transport.PollResponse{
		RemoteAccessToken:   "heartbeat-token",
		RemoteAccessProfile: &config.RouteProfileSelection{Name: "unknown", Version: 1},
	}}
	frpManager := &fakeFRPController{}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}}
	state := &pollState{}

	if err := pollOnce(context.Background(), cfg, client, &script.RuntimeConfig{}, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("pollOnce() rejected-profile error = %v", err)
	}
	if len(frpManager.errors) != 1 || !strings.Contains(frpManager.errors[0], "unknown route profile") {
		t.Fatalf("reported profile errors = %v", frpManager.errors)
	}

	client.response = &transport.PollResponse{}
	if err := pollOnce(context.Background(), cfg, client, &script.RuntimeConfig{}, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("pollOnce() withdrawal error = %v", err)
	}
	if got := frpManager.errors[len(frpManager.errors)-1]; got != "" {
		t.Fatalf("FRP error after withdrawal = %q, want empty", got)
	}
}

// TestPollOnceStartsFRPWithRemoteAccessToken verifies that FRP starts with
// the server-issued token and records its hash instead of using the local token.
func TestPollOnceStartsFRPWithRemoteAccessToken(t *testing.T) {
	client := &fakePollClient{response: &transport.PollResponse{RemoteAccessProfile: defaultRemoteAccessProfile(), RemoteAccessToken: "heartbeat-token"}}
	frpManager := &fakeFRPController{}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}, FRP: config.FRPConfig{AuthToken: "local-token", ServerAddr: "frps.example"}}
	runtimeCfg := script.RuntimeConfig{}

	state := &pollState{}
	if err := pollOnce(context.Background(), cfg, client, &runtimeCfg, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("pollOnce() error = %v", err)
	}

	if frpManager.startCalls != 1 {
		t.Fatalf("expected one start call, got %d", frpManager.startCalls)
	}
	if frpManager.stopCalls != 0 {
		t.Fatalf("expected no stop calls, got %d", frpManager.stopCalls)
	}
	if frpManager.startedConfig.AuthToken != "heartbeat-token" {
		t.Fatalf("started auth token = %q", frpManager.startedConfig.AuthToken)
	}
	if frpManager.startedConfig.AuthToken == "local-token" {
		t.Fatalf("local auth token leaked into started FRP config")
	}
	if state.tokenHash == "" {
		t.Fatalf("expected active token hash to be tracked")
	}
}

// TestPollOnceStopsFRPWhenRemoteAccessTokenAbsent verifies that a heartbeat
// without a token stops active FRP and clears its tracked state.
func TestPollOnceStopsFRPWhenRemoteAccessTokenAbsent(t *testing.T) {
	client := &fakePollClient{response: &transport.PollResponse{}}
	frpManager := &fakeFRPController{status: telemetry.ConnectionStatus{Active: true}}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}}

	runtimeCfg := script.RuntimeConfig{}

	state := &pollState{tokenHash: tokenHash("previous-token"), profileKey: "default:1"}
	if err := pollOnce(context.Background(), cfg, client, &runtimeCfg, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("pollOnce() error = %v", err)
	}

	if frpManager.stopCalls != 1 {
		t.Fatalf("expected one stop call, got %d", frpManager.stopCalls)
	}
	if frpManager.startCalls != 0 {
		t.Fatalf("expected no start calls, got %d", frpManager.startCalls)
	}
	if state.tokenHash != "" || state.profileKey != "" {
		t.Fatalf("expected active remote access state to be cleared: %+v", state)
	}
}

// TestPollOnceDoesNothingWhenTokenAbsentAndFRPInactive verifies that a
// heartbeat without a token clears stale state without starting or stopping FRP.
func TestPollOnceDoesNothingWhenTokenAbsentAndFRPInactive(t *testing.T) {
	client := &fakePollClient{response: &transport.PollResponse{}}
	frpManager := &fakeFRPController{}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}}

	runtimeCfg := script.RuntimeConfig{}

	state := &pollState{tokenHash: tokenHash("previous-token")}
	if err := pollOnce(context.Background(), cfg, client, &runtimeCfg, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("pollOnce() error = %v", err)
	}

	if frpManager.startCalls != 0 || frpManager.stopCalls != 0 {
		t.Fatalf("expected no FRP calls, got start=%d stop=%d", frpManager.startCalls, frpManager.stopCalls)
	}
	if state.tokenHash != "" {
		t.Fatalf("expected active token hash to be cleared")
	}
}

// TestPollOnceKeepsActiveFRPWhenTokenPresent verifies that unchanged remote
// access credentials leave an active FRP session running.
func TestPollOnceKeepsActiveFRPWhenTokenPresent(t *testing.T) {
	client := &fakePollClient{response: &transport.PollResponse{RemoteAccessProfile: defaultRemoteAccessProfile(), RemoteAccessToken: "heartbeat-token"}}
	frpManager := &fakeFRPController{status: telemetry.ConnectionStatus{Active: true}}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}, FRP: config.FRPConfig{AuthToken: "local-token"}}

	runtimeCfg := script.RuntimeConfig{}

	state := &pollState{tokenHash: tokenHash("heartbeat-token"), profileKey: "default:1"}
	if err := pollOnce(context.Background(), cfg, client, &runtimeCfg, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("pollOnce() error = %v", err)
	}

	if frpManager.startCalls != 0 || frpManager.stopCalls != 0 {
		t.Fatalf("expected no FRP calls, got start=%d stop=%d", frpManager.startCalls, frpManager.stopCalls)
	}
}

// TestPollOnceKeepsActiveFRPWhenShortLivedCredentialChanges verifies that
// rotating a signed token alone does not restart an active FRP session.
func TestPollOnceKeepsActiveFRPWhenShortLivedCredentialChanges(t *testing.T) {
	client := &fakePollClient{response: &transport.PollResponse{RemoteAccessProfile: defaultRemoteAccessProfile(), RemoteAccessToken: "new-token"}}
	frpManager := &fakeFRPController{status: telemetry.ConnectionStatus{Active: true}}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}, FRP: config.FRPConfig{AuthToken: "local-token"}}

	runtimeCfg := script.RuntimeConfig{}
	state := &pollState{tokenHash: tokenHash("old-token"), profileKey: "default:1"}

	if err := pollOnce(context.Background(), cfg, client, &runtimeCfg, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("pollOnce() error = %v", err)
	}

	if frpManager.stopCalls != 0 || frpManager.startCalls != 0 {
		t.Fatalf("short-lived credential rotation must not churn an active FRP session: start=%d stop=%d", frpManager.startCalls, frpManager.stopCalls)
	}
}

// TestPollOnceRestartsOnLeaseChangeEvenWithSameProfileAndLaterExpiry verifies
// that a new lease restarts FRP once while later signature changes leave it running.
func TestPollOnceRestartsOnLeaseChangeEvenWithSameProfileAndLaterExpiry(t *testing.T) {
	manager := &fakeFRPController{}
	client := &fakePollClient{}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}}
	state := &pollState{}
	runtimeCfg := script.RuntimeConfig{}
	for index, lease := range []string{"lease-a", "lease-b", "lease-b"} {
		response := &transport.PollResponse{}
		body := fmt.Sprintf(`{"remote_access_token":"token-%d","remote_access_profile":{"name":"default","version":1},"remote_access_lease_id":%q,"remote_access_expires_at_ms":%d}`, index, lease, time.Now().Add(time.Duration(index+1)*time.Hour).UnixMilli())
		if err := json.Unmarshal([]byte(body), response); err != nil {
			t.Fatal(err)
		}
		client.response = response
		manager.status.Active = index > 0
		if err := pollOnce(context.Background(), cfg, client, &runtimeCfg, manager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
			t.Fatal(err)
		}
	}
	if manager.startCalls != 2 || manager.stopCalls != 1 {
		t.Fatalf("lease replacement must restart once; signature changes must not churn: starts=%d stops=%d", manager.startCalls, manager.stopCalls)
	}
}

// TestPollOnceRefreshesCredentialBeforeExpiryWithoutHeartbeatChurn verifies
// that FRP restarts for near expiry or shortened validity, not a routine extension.
func TestPollOnceRefreshesCredentialBeforeExpiryWithoutHeartbeatChurn(t *testing.T) {
	for _, test := range []struct {
		name         string
		storedExpiry int64
		newExpiry    int64
		wantRestart  bool
	}{
		{"same validity", time.Now().Add(time.Hour).UnixMilli(), time.Now().Add(time.Hour).UnixMilli(), false},
		{"extension while still valid", time.Now().Add(time.Hour).UnixMilli(), time.Now().Add(2 * time.Hour).UnixMilli(), false},
		{"renew before expiry", time.Now().Add(10 * time.Second).UnixMilli(), time.Now().Add(time.Hour).UnixMilli(), true},
		{"shortened validity", time.Now().Add(time.Hour).UnixMilli(), time.Now().Add(time.Minute).UnixMilli(), true},
	} {
		t.Run(test.name, func(t *testing.T) {
			client := &fakePollClient{response: &transport.PollResponse{RemoteAccessProfile: defaultRemoteAccessProfile(), RemoteAccessToken: "new-token", RemoteAccessExpiresAtMS: test.newExpiry}}
			manager := &fakeFRPController{status: telemetry.ConnectionStatus{Active: true}}
			cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}}
			state := &pollState{tokenHash: tokenHash("old-token"), profileKey: "default:1", expiresAtMS: test.storedExpiry}
			runtimeCfg := script.RuntimeConfig{}
			if err := pollOnce(context.Background(), cfg, client, &runtimeCfg, manager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
				t.Fatal(err)
			}
			if (manager.startCalls == 1 && manager.stopCalls == 1) != test.wantRestart {
				t.Fatalf("restart = start:%d stop:%d, want %v", manager.startCalls, manager.stopCalls, test.wantRestart)
			}
			if test.wantRestart && state.expiresAtMS != test.newExpiry {
				t.Fatalf("stored expiry = %d", state.expiresAtMS)
			}
		})
	}
}

// TestPollOnceRestartsActiveFRPWhenTokenStateUnknown verifies that an active
// session restarts with the heartbeat credentials when its tracked state is missing.
func TestPollOnceRestartsActiveFRPWhenTokenStateUnknown(t *testing.T) {
	client := &fakePollClient{response: &transport.PollResponse{RemoteAccessProfile: defaultRemoteAccessProfile(), RemoteAccessToken: "heartbeat-token"}}
	frpManager := &fakeFRPController{status: telemetry.ConnectionStatus{Active: true}}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}, FRP: config.FRPConfig{AuthToken: "local-token"}}

	runtimeCfg := script.RuntimeConfig{}
	state := &pollState{}

	if err := pollOnce(context.Background(), cfg, client, &runtimeCfg, frpManager, &fakeCommandHandler{}, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
		t.Fatalf("pollOnce() error = %v", err)
	}

	if frpManager.stopCalls != 1 {
		t.Fatalf("expected one stop call, got %d", frpManager.stopCalls)
	}
	if frpManager.startCalls != 1 {
		t.Fatalf("expected one start call, got %d", frpManager.startCalls)
	}
	if frpManager.startedConfig.AuthToken != "heartbeat-token" {
		t.Fatalf("started auth token = %q", frpManager.startedConfig.AuthToken)
	}
	if state.tokenHash != tokenHash("heartbeat-token") {
		t.Fatalf("expected active token hash to be updated")
	}
}

func TestRuntimeFRPConfigFallsBackToGeneratedDeviceIDNameOnly(t *testing.T) {
	base := config.FRPConfig{}
	uuid := "11111111-2222-3333-4444-555555555555"

	got := runtimeFRPConfig(base, uuid)
	want := "atom-11111111222233334444555555555555"

	if got.Name != want {
		t.Fatalf("runtimeFRPConfig() name = %q, want %q", got.Name, want)
	}
	if got.AuthToken != "" {
		t.Fatalf("runtimeFRPConfig() should not default auth token, got %q", got.AuthToken)
	}
	// Viper supplies the server address at config load time.
	if got.ServerAddr != "" {
		t.Fatalf("runtimeFRPConfig() should not default server addr, got %q", got.ServerAddr)
	}
}

func TestMockHeartbeatPreservesOverflowInOrder(t *testing.T) {
	server := httptest.NewServer(api.NewHandler(api.Config{}))
	defer server.Close()
	client, err := transport.NewClient(config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	for i := range commands.MaxCommandsPerPoll + 1 {
		queueMockCommand(t, server, fmt.Sprint(i))
	}
	next := 0
	for _, step := range []struct {
		pause bool
		want  int
	}{{true, 0}, {false, commands.MaxCommandsPerPoll}, {false, 1}, {false, 0}} {
		response, err := client.Poll(t.Context(), "device-1", transport.PollRequest{PauseCommands: step.pause})
		if err != nil {
			t.Fatal(err)
		}
		if len(response.Commands) != step.want {
			t.Fatalf("got %d commands, want %d", len(response.Commands), step.want)
		}
		for _, cmd := range response.Commands {
			if cmd.CommandID != fmt.Sprint(next) {
				t.Fatalf("got command %s, want %d", cmd.CommandID, next)
			}
			next++
		}
	}
}

func queueMockCommand(t *testing.T, server *httptest.Server, id string) {
	t.Helper()
	body, err := json.Marshal(transport.CommandRequest{CommandID: id, Type: "list_scripts"})
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, server.URL+"/api/v1/devices/device-1/commands", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("queue command: HTTP %d", resp.StatusCode)
	}
}

func TestPollPausesNewCommandsUntilResultsAreAccepted(t *testing.T) {
	t.Run("503", func(t *testing.T) { testPollRetry(t, false) })
	t.Run("connection lost", func(t *testing.T) { testPollRetry(t, true) })
}

func testPollRetry(t *testing.T, disconnect bool) {
	var mu sync.Mutex
	var posts [][]transport.CommandResult
	server := httptest.NewServer(api.NewHandler(api.Config{
		ResultStatus: func(id string, results []transport.CommandResult) int {
			if id != "device-1" {
				t.Errorf("unexpected device %s", id)
			}
			mu.Lock()
			defer mu.Unlock()
			posts = append(posts, results)
			if disconnect && len(posts) == 1 {
				panic(http.ErrAbortHandler)
			}
			if len(posts) <= 2 {
				return http.StatusServiceUnavailable
			}
			return http.StatusAccepted
		},
	}))
	defer server.Close()
	queueMockCommand(t, server, "c1")

	client, err := transport.NewClient(config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	client.SetAPIKey("runtime-token")
	state := &pollState{}
	cfg := &config.Config{Scripts: config.ScriptsConfig{Dir: t.TempDir()}}
	handler := &fakeCommandHandler{}
	poll := func() {
		t.Helper()
		if err := pollOnce(t.Context(), cfg, client, &script.RuntimeConfig{}, &fakeFRPController{}, handler, "device-1", "02:00:00:00:00:01", time.Now(), state); err != nil {
			t.Fatal(err)
		}
	}

	poll()
	queueMockCommand(t, server, "c2")
	poll()
	poll()
	if handler.calls != 1 {
		t.Fatalf("executions before recovery = %d, want 1", handler.calls)
	}
	poll()
	poll()
	mu.Lock()
	defer mu.Unlock()
	first := []transport.CommandResult{{CommandID: "c1", Status: transport.CommandStatusOK, Output: "run 1"}}
	second := []transport.CommandResult{{CommandID: "c2", Status: transport.CommandStatusOK, Output: "run 2"}}
	if handler.calls != 2 || !reflect.DeepEqual(posts, [][]transport.CommandResult{first, first, first, second}) {
		t.Fatalf("executions = %d, posts = %+v", handler.calls, posts)
	}
}

type fakeCommandHandler struct{ calls int }

func (f *fakeCommandHandler) ExecuteBatch(_ context.Context, cmds []transport.CommandRequest) []transport.CommandResult {
	f.calls++
	results := make([]transport.CommandResult, 0, len(cmds))
	for _, cmd := range cmds {
		results = append(results, transport.CommandResult{CommandID: cmd.CommandID, Status: transport.CommandStatusOK, Output: fmt.Sprintf("run %d", f.calls)})
	}
	return results
}
