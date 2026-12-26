package config

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/actionjob"
)

func TestPathsUseNixstasisDefaults(t *testing.T) {
	t.Setenv("NIXSTASIS_IDENTITY_PATH", "")
	t.Setenv("NIXSTASIS_REGISTRATION_PATH", "")
	t.Setenv("NIXSTASIS_FRPC_CONFIG_PATH", "")
	t.Setenv("NIXSTASIS_FRPC_BINARY_PATH", "")

	if got := IdentityPath(); got != "/etc/nixstasis/id" {
		t.Fatalf("IdentityPath() = %q", got)
	}
	if got := RegistrationPath(); got != "/etc/nixstasis/registration" {
		t.Fatalf("RegistrationPath() = %q", got)
	}

	if got := FRPCConfigPath(); got != "/usr/share/nixstasis/frpc.toml" {
		t.Fatalf("FRPCConfigPath() = %q", got)
	}

	if got := FRPCBinaryPath(); got != "/usr/libexec/nixstasis/frpc" {
		t.Fatalf("FRPCBinaryPath() = %q", got)
	}

	cfg, err := GetDefaultConfig()
	if err != nil {
		t.Fatalf("GetDefaultConfig() error = %v", err)
	}

	if cfg.API.URL != "https://localhost:4000" || cfg.API.AllowLoopbackHTTP {
		t.Fatalf("insecure API defaults: %+v", cfg.API)
	}

	if cfg.Scripts.Dir != "/var/lib/nixstasis/scripts" {
		t.Fatalf("scripts dir = %q", cfg.Scripts.Dir)
	}
	if cfg.Scripts.Dir != DefaultScriptsDir() {
		t.Fatalf("DefaultScriptsDir() = %q, config = %q", DefaultScriptsDir(), cfg.Scripts.Dir)
	}
}

func TestPathsCanBeOverriddenForLocalDevelopment(t *testing.T) {
	t.Setenv("NIXSTASIS_IDENTITY_PATH", "/tmp/nixstasis/id")
	t.Setenv("NIXSTASIS_REGISTRATION_PATH", "/tmp/nixstasis/registration")
	t.Setenv("NIXSTASIS_FRPC_CONFIG_PATH", "/tmp/nixstasis/frpc.toml")
	t.Setenv("NIXSTASIS_FRPC_BINARY_PATH", "/tmp/nixstasis/frpc")

	if got := IdentityPath(); got != "/tmp/nixstasis/id" {
		t.Fatalf("IdentityPath() = %q", got)
	}
	if got := RegistrationPath(); got != "/tmp/nixstasis/registration" {
		t.Fatalf("RegistrationPath() = %q", got)
	}

	if got := FRPCConfigPath(); got != "/tmp/nixstasis/frpc.toml" {
		t.Fatalf("FRPCConfigPath() = %q", got)
	}

	if got := FRPCBinaryPath(); got != "/tmp/nixstasis/frpc" {
		t.Fatalf("FRPCBinaryPath() = %q", got)
	}
}

func TestGetDefaultConfigDeclaresBoundedFRPProfiles(t *testing.T) {
	cfg, err := GetDefaultConfig()
	if err != nil {
		t.Fatalf("GetDefaultConfig() error = %v", err)
	}

	profile, ok := cfg.FRP.Profiles[DefaultFRPProfileName]
	if !ok || profile.Version != DefaultFRPProfileVersion {
		t.Fatalf("default FRP profile = %+v", profile)
	}
	if len(profile.Routes) != 3 {
		t.Fatalf("default FRP routes = %d, want 3", len(profile.Routes))
	}
	bootstrap, ok := cfg.FRP.Profiles[DeviceBootstrapProfileName]
	if !ok || len(bootstrap.Routes) != 1 || bootstrap.Routes[0].LocalAddr != "127.0.0.1:8080" ||
		bootstrap.Routes[0].HostHeaderRewrite == nil || *bootstrap.Routes[0].HostHeaderRewrite != "localhost" {
		t.Fatalf("bootstrap FRP profile = %+v", bootstrap)
	}
	if len(cfg.FRP.AllowedPluginKinds) != 1 || cfg.FRP.AllowedPluginKinds[0] != RouteKindHTTP2HTTPS {
		t.Fatalf("allowed plugin kinds = %+v", cfg.FRP.AllowedPluginKinds)
	}
}

func TestLoadReadsClientOwnedFRPProfiles(t *testing.T) {
	configFile := filepath.Join(t.TempDir(), "client.yaml")
	contents := `frp:
  name: "ignored"
  server_addr: "frps.example"
  profiles:
    device-bootstrap:
      version: 1
      routes:
        - name: "provisioning"
          kind: "http"
          local_addr: "127.0.0.1:8080"
          host_header_rewrite: "localhost"
`
	if err := os.WriteFile(configFile, []byte(contents), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	t.Setenv("NIXSTASIS_CONFIG_FILE", configFile)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if cfg.FRP.Name != "" {
		t.Fatal("the runtime device name must come from the registered UUID")
	}
	profile, ok := cfg.FRP.Profiles["device-bootstrap"]
	if !ok || len(profile.Routes) != 1 || profile.Routes[0].LocalAddr != "127.0.0.1:8080" ||
		profile.Routes[0].HostHeaderRewrite == nil || *profile.Routes[0].HostHeaderRewrite != "localhost" {
		t.Fatalf("loaded profiles = %+v", cfg.FRP.Profiles)
	}
}

func TestLoadLoopbackHTTPOptIn(t *testing.T) {
	configFile := filepath.Join(t.TempDir(), "client.yaml")
	if err := os.WriteFile(configFile, []byte("api:\n  url: http://127.0.0.1:4000\n  allow_loopback_http: true\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NIXSTASIS_CONFIG_FILE", configFile)
	t.Setenv("NIXSTASIS_API_URL", "")
	t.Setenv("NIXSTASIS_API_ALLOW_LOOPBACK_HTTP", "")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.API.AllowLoopbackHTTP {
		t.Fatal("YAML loopback opt-in was not loaded")
	}
	t.Setenv("NIXSTASIS_API_ALLOW_LOOPBACK_HTTP", "false")
	cfg, err = Load()
	if err != nil || cfg.API.AllowLoopbackHTTP {
		t.Fatalf("environment override failed: config=%+v, error=%v", cfg, err)
	}
	t.Setenv("NIXSTASIS_API_ALLOW_LOOPBACK_HTTP", "true")
	cfg, err = Load()
	if err != nil || !cfg.API.AllowLoopbackHTTP {
		t.Fatalf("environment opt-in failed: config=%+v, error=%v", cfg, err)
	}
}

func TestLoadCanUseExplicitConfigFile(t *testing.T) {
	configFile := filepath.Join(t.TempDir(), "client.yaml")
	if err := os.WriteFile(configFile, []byte("api:\n  url: https://nixstasis.localhost\n"), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	t.Setenv("NIXSTASIS_CONFIG_FILE", configFile)
	t.Setenv("NIXSTASIS_API_URL", "")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}

	if cfg.API.URL != "https://nixstasis.localhost" {
		t.Fatalf("api url = %q", cfg.API.URL)
	}
}

func TestLoadReadsLocalScriptArgumentAndFileCapabilities(t *testing.T) {
	configFile := filepath.Join(t.TempDir(), "client.yaml")
	contents := `runtime:
  exec_commands:
    uname: /usr/bin/uname
  exec_command_args:
    /usr/bin/uname:
      - ["-srmo"]
  read_files:
    - /proc/loadavg
`
	if err := os.WriteFile(configFile, []byte(contents), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	t.Setenv("NIXSTASIS_CONFIG_FILE", configFile)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if got := cfg.Runtime.ExecCommandArgs["/usr/bin/uname"]; len(got) != 1 || len(got[0]) != 1 || got[0][0] != "-srmo" {
		t.Fatalf("exec command args = %#v", got)
	}
	if len(cfg.Runtime.ReadFiles) != 1 || cfg.Runtime.ReadFiles[0] != "/proc/loadavg" {
		t.Fatalf("read files = %#v", cfg.Runtime.ReadFiles)
	}
}

func TestLiteOptIn(t *testing.T) {
	cfg, err := GetDefaultConfig()
	if err != nil || cfg.Lite.Enabled || cfg.Lite.SSHEnabled || len(cfg.Lite.Actions) != 0 || cfg.Lite.NameHandler != "" || cfg.Lite.EnrollmentKeyPath != "" || cfg.Lite.Label != "" || cfg.Lite.Host != "" || cfg.Identity.IconPath != "" || cfg.Identity.DarkIconPath != "" {
		t.Fatalf("Lite must default off: %v", err)
	}
	file := filepath.Join(t.TempDir(), "config.yaml")
	const settings = `identity:
  icon_path: /etc/nixstasis/reader.png
  dark_icon_path: /etc/nixstasis/reader-dark.png
lite:
  enabled: true
  ssh_enabled: true
  dashboard_origin: https://console.example.test
  actions:
    - {id: test, label: Run test, script: /opt/test.stary, async: {status: /var/lib/nixstasis/test.json, timeout: 1h}}
    - {id: flash-leds, label: Flash LEDs, type: quick, script: /opt/flash.stary}
  name_handler: /opt/name
  enrollment_key_path: /etc/nixstasis/enrollment-key
  label: Front panel
  host: box.local
  team_name: example
  zone: example.test
  origin: https://127.0.0.1:8443
  server_name: proxy.example.test
  web_routes:
    - {path: /events, origin: "https://127.0.0.1:443", server_name: unit.example.test}
`
	if err := os.WriteFile(file, []byte(settings), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NIXSTASIS_CONFIG_FILE", file)
	t.Setenv("NIXSTASIS_LITE_CLOUDFLARED_PATH", "/opt/cloudflared")
	cfg, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Identity.IconPath != "/etc/nixstasis/reader.png" {
		t.Errorf("identity.icon_path = %q", cfg.Identity.IconPath)
	}
	if cfg.Identity.DarkIconPath != "/etc/nixstasis/reader-dark.png" {
		t.Errorf("identity.dark_icon_path = %q", cfg.Identity.DarkIconPath)
	}
	want := LiteConfig{
		DashboardOrigin:   "https://console.example.test",
		NameHandler:       "/opt/name",
		EnrollmentKeyPath: "/etc/nixstasis/enrollment-key",
		Actions:           []LiteAction{{ID: "test", Label: "Run test", Script: "/opt/test.stary", Async: &actionjob.Config{Status: "/var/lib/nixstasis/test.json", Timeout: time.Hour}}, {ID: "flash-leds", Label: "Flash LEDs", Type: "quick", Script: "/opt/flash.stary"}},
		Enabled:           true, SSHEnabled: true, TeamName: "example", Zone: "example.test",
		Origin: "https://127.0.0.1:8443", ServerName: "proxy.example.test",
		WebRoutes:       []LiteWebRoute{{Path: "/events", Origin: "https://127.0.0.1:443", ServerName: "unit.example.test"}},
		CloudflaredPath: "/opt/cloudflared", Label: "Front panel", Host: "box.local",
	}
	if !reflect.DeepEqual(cfg.Lite, want) {
		t.Errorf("Lite config = %+v", cfg.Lite)
	}
}

// TestLoadEmptySections checks that a section with nothing under it behaves as if it were omitted.
func TestLoadEmptySections(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	t.Setenv("NIXSTASIS_CONFIG_FILE", path)
	load := func(content string) (*Config, error) {
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return Load()
	}
	const empty = "api:\n  # url: https://file.example\nidentity:\nlite: null\nlog: {}\nfrp:\n  server_port: 7001\n"

	for _, name := range []string{"API_URL", "IDENTITY_INTERFACE", "IDENTITY_NAME_PREFIX", "LITE_ENABLED", "LITE_CLOUDFLARED_PATH", "LOG_LEVEL", "FRP_SERVER_ADDR", "FRP_SERVER_PORT"} {
		t.Setenv("NIXSTASIS_"+name, "")
	}
	cfg, err := load(empty)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.API.URL != "https://localhost:4000" || cfg.Lite.CloudflaredPath != "/usr/bin/cloudflared" || cfg.Log.Level != "info" || cfg.FRP.ServerPort != 7001 {
		t.Errorf("defaults below empty sections = %+v", cfg)
	}

	t.Setenv("NIXSTASIS_API_URL", "https://env.example")
	t.Setenv("NIXSTASIS_IDENTITY_INTERFACE", "eth9")
	t.Setenv("NIXSTASIS_LITE_ENABLED", "true")
	t.Setenv("NIXSTASIS_LOG_LEVEL", "debug")
	t.Setenv("NIXSTASIS_FRP_SERVER_ADDR", "frps.env.example")
	cfg, err = load(empty)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.API.URL != "https://env.example" || cfg.Identity.Interface != "eth9" || !cfg.Lite.Enabled || cfg.Log.Level != "debug" || cfg.FRP.ServerAddr != "frps.env.example" || cfg.FRP.ServerPort != 7001 {
		t.Errorf("environment below empty sections = %+v", cfg)
	}

	if _, err := load("api: https://file.example\n"); err == nil {
		t.Error("Load accepted text in place of the api section")
	}
}

// TestLoadNamePrefix checks the default, the order of sources and values that Load must reject.
func TestLoadNamePrefix(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	t.Setenv("NIXSTASIS_CONFIG_FILE", path)
	t.Setenv("NIXSTASIS_IDENTITY_NAME_PREFIX", "")
	load := func(content string) (string, error) {
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, err := Load()
		if err != nil {
			return "", err
		}
		return cfg.Identity.NamePrefix, nil
	}

	longest := strings.Repeat("a", 32)
	for content, want := range map[string]string{
		"identity: {interface: eth0}":              "atom",
		"identity: {name_prefix: ckp}":             "ckp",
		`identity: {name_prefix: "0012"}`:          "0012",
		`identity.name_prefix: "0012"`:             "0012",
		"identity: {name_prefix: " + longest + "}": longest,
	} {
		if got, err := load(content); err != nil || got != want {
			t.Errorf("Load(%q) prefix = %q, %v; want %q", content, got, err, want)
		}
	}
	for _, prefix := range []string{"", "-ckp", "front door", "ckp/1", "ckp\\n", longest + "a"} {
		if _, err := load(`identity: {name_prefix: "` + prefix + `"}`); err == nil || !strings.Contains(err.Error(), "identity.name_prefix") {
			t.Errorf("Load accepted name prefix %q: %v", prefix, err)
		}
	}
	for _, value := range []string{"0012", "+123", "1.10", "true", "2026-12-26", "[ckp]", "null", ""} {
		for _, key := range []string{"identity:\n  name_prefix: ", "identity.name_prefix: "} {
			if got, err := load(key + value); err == nil || !strings.Contains(err.Error(), "identity.name_prefix must be text") {
				t.Errorf("Load(%q) prefix = %q, %v; want an error", key+value, got, err)
			}
		}
	}

	// The environment takes precedence over the file and is always text.
	t.Setenv("NIXSTASIS_IDENTITY_NAME_PREFIX", "0012")
	for _, content := range []string{"", "identity:", "identity: {name_prefix: 12}", "identity: {name_prefix: null}"} {
		if got, err := load(content); err != nil || got != "0012" {
			t.Errorf("Load(%q) with environment prefix 0012 = %q, %v", content, got, err)
		}
	}
	t.Setenv("NIXSTASIS_IDENTITY_NAME_PREFIX", "front door")
	if _, err := load("identity: {name_prefix: ckp}"); err == nil || !strings.Contains(err.Error(), "identity.name_prefix") {
		t.Errorf("Load accepted an invalid environment name prefix: %v", err)
	}
}
