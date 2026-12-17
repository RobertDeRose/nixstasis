// Package config handles configuration loading from files and environment variables.
package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/spf13/viper"
)

const (
	defaultConfigRoot         = "/etc/nixstasis"
	defaultUserConfig         = "$HOME/.config/nixstasis"
	defaultScriptsDir         = "/var/lib/nixstasis/scripts"
	defaultFRPCBinary         = "/usr/libexec/nixstasis/frpc"
	defaultFRPCConfig         = "/usr/share/nixstasis/frpc.toml"
	defaultSSHAuthoritySocket = "/run/nixstasis/ssh-authority.sock"
	defaultCommandPolicyPath  = "/etc/nixstasis/command-policy.json"
)

// Config holds the top-level configuration structure.
type Config struct {
	API      APIConfig      `mapstructure:"api"`
	Identity IdentityConfig `mapstructure:"identity"`
	Poll     PollConfig     `mapstructure:"poll"`
	Mini     MiniConfig     `mapstructure:"mini"`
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
	// Interface names the network interface whose MAC identifies the device.
	// Empty detects the interface that routes to api.url, retrying with backoff.
	Interface string `mapstructure:"interface"`
}

// PollConfig holds configuration for the polling loop.
type PollConfig struct {
	Interval time.Duration `mapstructure:"interval"`
}

// MiniAction is an opt-in operator action backed by one local Stary file.
type MiniAction struct {
	ID     string `mapstructure:"id"`     // Stable lowercase slug, up to 32 characters.
	Label  string `mapstructure:"label"`  // Short human-readable menu entry.
	Script string `mapstructure:"script"` // Absolute path outside the periodic script directory.
}

// MiniConfig pins local web, SSH and identification policy and optional display metadata.
type MiniConfig struct {
	// Actions are advertised only by the Mini heartbeat. Empty disables custom actions.
	Actions []MiniAction `mapstructure:"actions"`
	// Enabled selects the Mini polling loop.
	Enabled bool `mapstructure:"enabled"`
	// SSHEnabled opts into the dedicated loopback SSH service.
	SSHEnabled bool `mapstructure:"ssh_enabled"`
	// TeamName is the Cloudflare Access team slug, a single lowercase DNS label.
	TeamName string `mapstructure:"team_name"`
	// Zone is a lowercase DNS suffix of at least two labels, up to 251 bytes without a trailing dot.
	Zone string `mapstructure:"zone"`
	// Origin is an HTTP(S) URL with a literal loopback IP, explicit nonzero port and no path, query or fragment.
	Origin string `mapstructure:"origin"`
	// CloudflaredPath is the absolute path to the cloudflared executable.
	CloudflaredPath string `mapstructure:"cloudflared_path"`
	// IdentifyPath is the absolute path to the start/stop helper. Empty disables identification.
	IdentifyPath string `mapstructure:"identify_path"`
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
	Name                   string                     `mapstructure:"name"`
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
func setDefaults() *viper.Viper {
	v := viper.New()

	// Defaults
	v.SetDefault("api.url", "https://localhost:4000")
	v.SetDefault("api.allow_loopback_http", false)
	v.SetDefault("identity.interface", "")
	v.SetDefault("poll.interval", 10*time.Second)
	v.SetDefault("mini.enabled", false)
	v.SetDefault("mini.ssh_enabled", false)
	v.SetDefault("mini.identify_path", "")
	v.SetDefault("mini.label", "")
	v.SetDefault("mini.host", "")
	v.SetDefault("mini.team_name", "")
	v.SetDefault("mini.zone", "")
	v.SetDefault("mini.origin", "")
	v.SetDefault("mini.cloudflared_path", "/usr/bin/cloudflared")
	v.SetDefault("scripts.dir", defaultScriptsDir)
	v.SetDefault("frp.auth_token", "")
	v.SetDefault("frp.name", "")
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

	var cfg Config
	if err := v.Unmarshal(&cfg); err != nil {
		return nil, err
	}

	NormalizeFRPConfig(&cfg.FRP)
	return &cfg, nil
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
