package lite

import (
	"encoding/base64"
	"encoding/json/v2"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/sshauth"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const (
	maxLease     = 65 * time.Minute // One hour plus the Worker renewal buffer.
	maxClockSkew = 5 * time.Second

	// A zone must leave room for its longest lease hostname, <prefix>-<lease UUID>.<zone>.
	maxDNSName      = 253
	maxZone         = maxDNSName - len("web-00000000-0000-0000-0000-000000000000.") // Also fits ssh-.
	maxTerminalZone = maxDNSName - len("term-00000000-0000-0000-0000-000000000000.")
)

var (
	zoneSuffix = regexp.MustCompile(`\.[a-z]{2,63}$`)
	webPath    = regexp.MustCompile(`^/[A-Za-z0-9_./-]+$`)
	label      = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	uuid       = regexp.MustCompile(`(?i)^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$`)
	account    = regexp.MustCompile(`(?i)^[0-9a-f]{32}$`)
	audience   = regexp.MustCompile(`(?i)^[0-9a-f]{64}$`)
)

// validUUID accepts nonzero provider UUIDs without the version and variant
// restrictions used for persisted device identities.
func validUUID(s string) bool {
	return uuid.MatchString(s) && s != "00000000-0000-0000-0000-000000000000"
}

func validateLocal(cfg config.LiteConfig) error {
	if cfg.NameHandler != "" && !filepath.IsAbs(cfg.NameHandler) {
		return errors.New("lite.name_handler must be absolute")
	}
	if !filepath.IsAbs(cfg.CloudflaredPath) {
		return errors.New("lite.cloudflared_path must be absolute")
	}
	if cfg.DashboardOrigin != "" {
		host, ok := strings.CutPrefix(cfg.DashboardOrigin, "https://")
		if !ok || !validDNSName(host) {
			return errors.New("lite.dashboard_origin must be https:// followed by a lowercase DNS name")
		}
	}
	if !label.MatchString(cfg.TeamName) {
		return errors.New("lite.team_name must be an Access team slug")
	}
	if len(cfg.Zone) > maxZone || !validDNSName(cfg.Zone) || !zoneSuffix.MatchString(cfg.Zone) {
		return fmt.Errorf("lite.zone must be a lowercase DNS zone of at most %d bytes with an alphabetic suffix", maxZone)
	}
	if err := validateWebOrigin("lite", cfg.Origin, cfg.ServerName); err != nil {
		return err
	}
	return validateWebRoutes(cfg.WebRoutes)
}

// validateWebOrigin keeps the dial address on loopback even when TLS uses a DNS name.
func validateWebOrigin(field, origin, serverName string) error {
	if !validOrigin(origin) {
		return errors.New(field + ".origin must be an HTTP(S) loopback IP and port")
	}
	if serverName != "" && (!strings.HasPrefix(origin, "https://") || !validDNSName(serverName)) {
		return errors.New(field + ".server_name requires HTTPS and a DNS name")
	}
	return nil
}

func validateWebRoutes(routes []config.LiteWebRoute) error {
	seen := make(map[string]bool)
	for _, route := range routes {
		if !webPath.MatchString(route.Path) || path.Clean(route.Path) != route.Path || seen[route.Path] {
			return errors.New("lite.web_routes requires distinct, exact non-root paths")
		}
		seen[route.Path] = true
		if err := validateWebOrigin("lite.web_routes", route.Origin, route.ServerName); err != nil {
			return err
		}
	}
	return nil
}

// validDNSName reports whether name is a lowercase DNS name of at least two
// labels and not a literal IP address.
func validDNSName(name string) bool {
	if len(name) > maxDNSName || !strings.Contains(name, ".") {
		return false
	}
	if _, err := netip.ParseAddr(name); err == nil {
		return false
	}
	for part := range strings.SplitSeq(name, ".") {
		if !label.MatchString(part) {
			return false
		}
	}
	return true
}

func validOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || origin != u.Scheme+"://"+u.Host {
		return false
	}
	addr, err := netip.ParseAddrPort(u.Host)
	return err == nil && addr.Port() != 0 && addr.Addr().IsLoopback() && addr.Addr().Zone() == ""
}

func (s *session) validGrant(grant transport.LiteGrant) bool {
	if !validRoute(s.cfg, grant) || grant.ExpiresAtMS > time.Now().Add(maxLease+maxClockSkew).UnixMilli() {
		return false
	}
	// A lease cannot change profiles, host pins or operator keys on retry.
	if grant.LeaseID == s.last.leaseID && grant.SSHAuthorize != s.last.authorization {
		return false
	}
	a := grant.SSHAuthorize
	switch grant.Profile.Name {
	case "web":
		return a == (transport.LiteSSHAuthorize{}) && grant.Cloudflare.Hostname == "web-"+grant.LeaseID+"."+s.cfg.Zone
	case "ssh":
		return s.validSSHGrant(grant)
	default:
		return false
	}
}

// validSSHGrant rechecks the listener and its pin after heartbeat dispatch.
func (s *session) validSSHGrant(grant transport.LiteGrant) bool {
	a := grant.SSHAuthorize
	prefix := "ssh-"
	if a.TerminalSecret != "" {
		if !s.browser.matches(a) {
			return false
		}
		prefix = "term-"
	} else if a.PublicKey == s.browser.public {
		return false
	}
	return grant.Cloudflare.Hostname == prefix+grant.LeaseID+"."+s.cfg.Zone &&
		a.SessionRef == grant.LeaseID && a.TargetUser == sshauth.TargetUser &&
		canonicalEd25519(a.PublicKey) && a.PublicKey != a.HostPublicKey && a.HostPublicKey != "" &&
		a.HostPublicKey == s.access.hostKey && a.HostPublicKey == s.access.readHostKey()
}

func validRoute(cfg config.LiteConfig, grant transport.LiteGrant) bool {
	if grant.Provider != "cloudflare" || !validUUID(grant.LeaseID) || grant.LeaseID != strings.ToLower(grant.LeaseID) ||
		grant.Profile.Version != 1 {
		return false
	}
	cf := grant.Cloudflare
	host, zone, ok := strings.Cut(cf.Hostname, ".")
	if !ok || !label.MatchString(host) || zone != cfg.Zone || len(cf.Hostname) > maxDNSName || cf.TeamName != cfg.TeamName {
		return false
	}
	secret, err := base64.StdEncoding.Strict().DecodeString(cf.TunnelSecret)
	return err == nil && len(secret) == 32 && len(cf.TunnelSecret) == 44 &&
		validUUID(cf.TunnelID) && account.MatchString(cf.AccountID) && audience.MatchString(cf.AUD)
}

// ingress encodes only the pinned rules as JSON, a subset of YAML.
func ingress(cfg config.LiteConfig, cf transport.CloudflareGrant) ([]byte, error) {
	// Every origin must verify the same Access audience, including WebSocket upgrades.
	access := map[string]any{"required": true, "teamName": cf.TeamName, "audTag": []string{cf.AUD}}
	originRequest := func(serverName string) map[string]any {
		request := map[string]any{"access": access}
		if serverName != "" {
			request["originServerName"] = serverName
		}
		return request
	}
	rules := make([]map[string]any, 0, len(cfg.WebRoutes)+2)
	var serverName string
	if strings.HasPrefix(cf.Hostname, "web-") {
		serverName = cfg.ServerName
		for _, route := range cfg.WebRoutes {
			rules = append(rules, map[string]any{
				"hostname": cf.Hostname, "path": "^" + regexp.QuoteMeta(route.Path) + "$",
				"service": route.Origin, "originRequest": originRequest(route.ServerName),
			})
		}
	}
	rules = append(rules,
		map[string]any{"hostname": cf.Hostname, "service": cfg.Origin, "originRequest": originRequest(serverName)},
		map[string]any{"service": "http_status:404"},
	)
	return json.Marshal(map[string]any{ // #nosec G101 -- credentials-file names an inherited descriptor.
		"tunnel":           cf.TunnelID,
		"credentials-file": "/proc/self/fd/4",
		"warp-routing":     map[string]bool{"enabled": false},
		"ingress":          rules,
	})
}
