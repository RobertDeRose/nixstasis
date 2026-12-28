// Package config handles configuration loading from files and environment variables.
package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/spf13/viper"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/actionjob"
)

const (
	defaultConfigRoot         = "/etc/nixstasis"
	defaultUserConfig         = "$HOME/.config/nixstasis"
	defaultScriptsDir         = "/var/lib/nixstasis/scripts"
	defaultFRPCBinary         = "/usr/libexec/nixstasis/frpc"
	defaultFRPCConfig         = "/usr/share/nixstasis/frpc.toml"
	defaultSSHAuthoritySocket = "/run/nixstasis/ssh-authority.sock"
	defaultCommandPolicyPath  = "/etc/nixstasis/command-policy.json"
	defaultNamePrefix         = "atom"
)

// namePrefix keeps the prefix, a hyphen and the MAC within the 64 characters the Lite Worker accepts.
var namePrefix = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$`)

// Config holds the top-level configuration structure.
type Config struct {
	API      APIConfig      `mapstructure:"api"`
	Identity IdentityConfig `mapstructure:"identity"`
	Poll     PollConfig     `mapstructure:"poll"`
	Lite     LiteConfig     `mapstructure:"lite"`
	Scripts  ScriptsConfig  `mapstructure:"scripts"`
	FRP      FRPConfig      `mapstructure:"frp"`
	Runtime  RuntimeConfig  `mapstructure:"runtime"`
	Log      LogConfig      `mapstructure:"log"`
}

// APIConfig holds configuration for the Nixstasis API.
type APIConfig struct {
	URL               string `mapstructure:"url"`
	AllowLoopbackHTTP bool   `mapstructure:"allow_loopback_http"`
}

// IdentityConfig holds configuration for device identity detection.
type IdentityConfig struct {
	// IconPath optionally supplies a local 128 by 128 PNG for the device dashboard.
	IconPath string `mapstructure:"icon_path"`
	// DarkIconPath optionally replaces IconPath on dark dashboards.
	DarkIconPath string `mapstructure:"dark_icon_path"`
	// Interface names the network interface whose MAC identifies the device.
	// Empty detects the interface that routes to api.url, retrying with backoff.
	Interface string `mapstructure:"interface"`
	// NamePrefix starts the reported device name, <prefix>-<mac>. It does not affect Full remote access names.
	// It must match [a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}.
	NamePrefix string `mapstructure:"-"` // Load reads name_prefix with resolveNamePrefix.
}

// PollConfig holds configuration for the polling loop.
type PollConfig struct {
	// Interval is zero when unset. A Lite device uses it only without a socket.
	Interval time.Duration `mapstructure:"interval"`
}

// LiteAction registers a named local Stary action on the Lite dashboard.
type LiteAction struct {
	Async *actionjob.Config `mapstructure:"async"` // Optional durable background status.
	Type  string            `mapstructure:"type"`  // Optional "quick" button or "menu" entry (default).
	ID    string            `mapstructure:"id"`    // Stable lowercase slug, up to 32 characters.
	Label string            `mapstructure:"label"` // Short human-readable menu entry.
	// Script must be an absolute .stary path. Keep actions outside periodic
	// discovery directories to avoid scheduling them in Full mode.
	Script string `mapstructure:"script"`
}

// LiteWebRoute pins an exact web path to a second loopback listener.
type LiteWebRoute struct {
	Path   string `mapstructure:"path"`
	Origin string `mapstructure:"origin"`
	// ServerName selects the certificate name for HTTPS without changing the dial address.
	ServerName string `mapstructure:"server_name"`
}

// LiteConfig pins local web, SSH and action policy and optional display metadata.
type LiteConfig struct {
	// NameHandler optionally names a local executable that reads a display name update on stdin.
	NameHandler string `mapstructure:"name_handler"`
	// Actions are advertised only by the Lite heartbeat. Empty disables custom actions.
	Actions []LiteAction `mapstructure:"actions"`
	// Enabled selects the Lite polling loop.
	Enabled bool `mapstructure:"enabled"`
	// SSHEnabled opts into the dedicated loopback SSH service.
	SSHEnabled bool `mapstructure:"ssh_enabled"`
	// DashboardOrigin is the browser SSH dashboard's https:// origin, a lowercase DNS name without a port.
	// Empty uses the API origin.
	DashboardOrigin string `mapstructure:"dashboard_origin"`
	// TeamName is the Cloudflare Access team slug, a single lowercase DNS label.
	TeamName string `mapstructure:"team_name"`
	// Zone is a lowercase DNS suffix of at least two labels without a trailing dot.
	// Allow at most 212 bytes for web and native SSH, or 211 for browser SSH.
	Zone string `mapstructure:"zone"`
	// Origin is an HTTP(S) URL with a literal loopback IP, explicit nonzero port and no path, query or fragment.
	Origin string `mapstructure:"origin"`
	// ServerName verifies the default HTTPS origin without changing the web lease's Host header.
	ServerName string `mapstructure:"server_name"`
	// WebRoutes apply to web sessions only, before the default origin.
	WebRoutes []LiteWebRoute `mapstructure:"web_routes"`
	// CloudflaredPath is the absolute path to the cloudflared executable.
	CloudflaredPath string `mapstructure:"cloudflared_path"`
	// EnrollmentKeyPath optionally names a private local file with the key that approves this device.
	// Without the file, an administrator needs the pairing code.
	EnrollmentKeyPath string `mapstructure:"enrollment_key_path"`
	// Label is optional display text. The Worker stores null unless it matches [a-zA-Z0-9][a-zA-Z0-9_. -]{0,47}.
	Label string `mapstructure:"label"`
	// Host is an optional display name. The Worker stores null unless it matches [a-zA-Z0-9][a-zA-Z0-9.-]{0,126}.
	Host string `mapstructure:"host"`
}

// ScriptsConfig holds configuration for script discovery and execution.
type ScriptsConfig struct {
	Dir string `mapstructure:"dir"`
}

// FRPConfig holds configuration for FRP tunnel connectivity.
type FRPConfig struct {
	AuthToken              string                     `mapstructure:"auth_token"`
	Name                   string                     `mapstructure:"-"`
	ServerAddr             string                     `mapstructure:"server_addr"`
	ServerPort             int                        `mapstructure:"server_port"`
	WebServerAddr          string                     `mapstructure:"web_server_addr"`
	WebServerPort          int                        `mapstructure:"web_server_port"`
	HTTPLocalAddr          string                     `mapstructure:"http_local_addr"`
	SSHLocalPort           int                        `mapstructure:"ssh_local_port"`
	AllowedPluginKinds     []string                   `mapstructure:"allowed_plugin_kinds"`
	Profiles               map[string]FRPRouteProfile `mapstructure:"profiles"`
	SelectedProfileName    string                     `mapstructure:"-"`
	SelectedProfileVersion int                        `mapstructure:"-"`
}

// RuntimeConfig holds opt-in script command capabilities.
type RuntimeConfig struct {
	MQTTBroker          string                `mapstructure:"mqtt_broker"`
	ExecCommands        map[string]string     `mapstructure:"exec_commands"`
	ExecCommandArgs     map[string][][]string `mapstructure:"exec_command_args"`
	ReadFiles           []string              `mapstructure:"read_files"`
	ExecWorkDir         string                `mapstructure:"exec_work_dir"`
	ExecEnv             []string              `mapstructure:"exec_env"`
	MQTTPublishTopics   []string              `mapstructure:"mqtt_publish_topics"`
	MQTTSubscribeTopics []string              `mapstructure:"mqtt_subscribe_topics"`
	SSHAuthoritySocket  string                `mapstructure:"ssh_authority_socket"`
}

// LogConfig holds configuration for logging.
type LogConfig struct {
	Level  string `mapstructure:"level"`
	Format string `mapstructure:"format"` // json or text
}

// setDefaults creates a fresh Viper instance with defaults for every
// configuration section, including automatic identity interface detection.
// resolveNamePrefix supplies the default for identity.name_prefix.
func setDefaults() *viper.Viper {
	v := viper.New()

	// Defaults
	v.SetDefault("api.url", "https://localhost:4000")
	v.SetDefault("api.allow_loopback_http", false)
	v.SetDefault("identity.interface", "")
	v.SetDefault("identity.icon_path", "")
	v.SetDefault("identity.dark_icon_path", "")
	v.SetDefault("poll.interval", 0) // Each mode has its own default.
	v.SetDefault("lite.enabled", false)
	v.SetDefault("lite.ssh_enabled", false)
	v.SetDefault("lite.dashboard_origin", "")
	v.SetDefault("lite.name_handler", "")
	v.SetDefault("lite.enrollment_key_path", "")
	v.SetDefault("lite.label", "")
	v.SetDefault("lite.host", "")
	v.SetDefault("lite.team_name", "")
	v.SetDefault("lite.zone", "")
	v.SetDefault("lite.origin", "")
	v.SetDefault("lite.server_name", "")
	v.SetDefault("lite.cloudflared_path", "/usr/bin/cloudflared")
	v.SetDefault("scripts.dir", defaultScriptsDir)
	v.SetDefault("frp.auth_token", "")
	v.SetDefault("frp.server_addr", "nixstasis.example.com")
	v.SetDefault("frp.server_port", 7000)
	v.SetDefault("frp.web_server_addr", "127.0.0.1")
	v.SetDefault("frp.web_server_port", 7400)
	v.SetDefault("frp.http_local_addr", "127.0.0.1:443")
	v.SetDefault("frp.ssh_local_port", 22)
	v.SetDefault("runtime.exec_work_dir", "/")
	v.SetDefault("runtime.ssh_authority_socket", defaultSSHAuthoritySocket)
	v.SetDefault("log.level", "info")
	v.SetDefault("log.format", "text")

	return v
}

// GetDefaultConfig returns a Config struct populated with default values.
func GetDefaultConfig() (*Config, error) {
	v := setDefaults()

	var cfg Config
	if err := v.Unmarshal(&cfg); err != nil {
		return nil, fmt.Errorf("failed to unmarshal default config: %w", err)
	}
	cfg.Identity.NamePrefix = defaultNamePrefix

	NormalizeFRPConfig(&cfg.FRP)
	return &cfg, nil
}

// Load reads configuration from file and environment variables.
func Load() (*Config, error) {
	v := setDefaults()

	// Config File
	v.SetConfigName("config")
	v.SetConfigType("yaml")
	if configFile := os.Getenv("NIXSTASIS_CONFIG_FILE"); configFile != "" {
		v.SetConfigFile(configFile)
	}
	v.AddConfigPath(defaultConfigRoot)
	v.AddConfigPath(defaultUserConfig)
	v.AddConfigPath(".")

	// Environment Variables
	v.SetEnvPrefix("nixstasis")
	v.SetEnvKeyReplacer(strings.NewReplacer(".", "_"))
	v.AutomaticEnv()

	if err := v.ReadInConfig(); err != nil {
		// It's okay if config file doesn't exist, we have defaults
		var configFileNotFoundError viper.ConfigFileNotFoundError
		if !errors.As(err, &configFileNotFoundError) {
			return nil, err
		}
	}
	if err := openEmptySections(v); err != nil {
		return nil, err
	}

	var cfg Config
	if err := v.Unmarshal(&cfg); err != nil {
		return nil, err
	}
	prefix, err := resolveNamePrefix(v)
	if err != nil {
		return nil, err
	}
	cfg.Identity.NamePrefix = prefix

	NormalizeFRPConfig(&cfg.FRP)
	return &cfg, nil
}

// openEmptySections makes a section with nothing under it behave as if it were omitted.
// YAML reads such a section as null, and Viper then uses its defaults without checking the environment.
func openEmptySections(v *viper.Viper) error {
	sections := map[string]any{}
	for _, key := range v.AllKeys() {
		// AllKeys lists single settings, so a key that returns a map is an empty section with defaults.
		if _, ok := v.Get(key).(map[string]any); ok {
			sections[key] = map[string]any{}
		}
	}
	return v.MergeConfigMap(sections)
}

// resolveNamePrefix returns the prefix from the environment, the config file or the default, in that order.
// A Viper default would hide a blank YAML value, and Unmarshal would turn 0012 into "10".
func resolveNamePrefix(v *viper.Viper) (string, error) {
	const key = "identity.name_prefix"
	value := v.Get(key)
	if value == nil && !slices.Contains(v.AllKeys(), key) {
		return defaultNamePrefix, nil
	}
	prefix, ok := value.(string)
	if !ok {
		return "", fmt.Errorf("%s must be text: quote numbers, booleans and dates, or omit it to use the default", key)
	}
	if !namePrefix.MatchString(prefix) {
		return "", fmt.Errorf("%s %q must match %s", key, prefix, namePrefix)
	}
	return prefix, nil
}

// IdentityPath returns the canonical identity file path.
func IdentityPath() string {
	if path := os.Getenv("NIXSTASIS_IDENTITY_PATH"); path != "" {
		return path
	}

	return filepath.Join(defaultConfigRoot, "id")
}

// RegistrationPath returns the owner-only enrollment and credential-recovery state.
func RegistrationPath() string {
	if path := os.Getenv("NIXSTASIS_REGISTRATION_PATH"); path != "" {
		return path
	}

	return filepath.Join(defaultConfigRoot, "registration")
}

// FRPCConfigPath returns the canonical frpc config path.
func FRPCConfigPath() string {
	if path := os.Getenv("NIXSTASIS_FRPC_CONFIG_PATH"); path != "" {
		return path
	}

	return defaultFRPCConfig
}

// FRPCBinaryPath returns the canonical bundled frpc path.
func FRPCBinaryPath() string {
	if path := os.Getenv("NIXSTASIS_FRPC_BINARY_PATH"); path != "" {
		return path
	}

	return defaultFRPCBinary
}

// DefaultScriptsDir returns the canonical scripts directory.
func DefaultScriptsDir() string {
	return defaultScriptsDir
}

// CommandPolicyPath returns the canonical persisted server-command-policy path.
func CommandPolicyPath() string {
	if path := os.Getenv("NIXSTASIS_COMMAND_POLICY_PATH"); path != "" {
		return path
	}

	return defaultCommandPolicyPath
}
