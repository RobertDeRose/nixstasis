package mini

import (
	"encoding/base64"
	"encoding/json/v2"
	"errors"
	"net/netip"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/sshauth"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const maxSSHLease = 10 * time.Minute // Worker limit for native SSH grants.

var (
	label    = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	uuid     = regexp.MustCompile(`(?i)^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$`)
	account  = regexp.MustCompile(`(?i)^[0-9a-f]{32}$`)
	audience = regexp.MustCompile(`(?i)^[0-9a-f]{64}$`)
)

// Mini accepts nonzero provider UUIDs without the version and variant
// restrictions used for persisted device identities.
func validUUID(s string) bool {
	return uuid.MatchString(s) && s != "00000000-0000-0000-0000-000000000000"
}

func validateLocal(cfg config.MiniConfig) error {
	if cfg.IdentifyPath != "" && !filepath.IsAbs(cfg.IdentifyPath) {
		return errors.New("mini.identify_path must be absolute")
	}
	if !filepath.IsAbs(cfg.CloudflaredPath) {
		return errors.New("mini.cloudflared_path must be absolute")
	}
	if !label.MatchString(cfg.TeamName) {
		return errors.New("mini.team_name must be an Access team slug")
	}
	zone := strings.Split(cfg.Zone, ".")
	if len(zone) < 2 || len(cfg.Zone) > 251 {
		return errors.New("mini.zone must be a DNS zone")
	}
	for _, part := range zone {
		if !label.MatchString(part) {
			return errors.New("invalid mini.zone label")
		}
	}
	if !validOrigin(cfg.Origin) {
		return errors.New("mini.origin must be an HTTP(S) loopback IP and port")
	}
	return nil
}

func validOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || origin != u.Scheme+"://"+u.Host {
		return false
	}
	addr, err := netip.ParseAddrPort(u.Host)
	return err == nil && addr.Port() != 0 && addr.Addr().IsLoopback() && addr.Addr().Zone() == ""
}

func (s *session) validGrant(grant transport.MiniGrant) bool {
	if !validRoute(s.cfg, grant) {
		return false
	}
	// A lease cannot change profiles, host pins or operator keys on retry.
	if grant.LeaseID == s.last.leaseID && grant.SSHAuthorize != s.last.authorization {
		return false
	}
	a := grant.SSHAuthorize
	switch grant.Profile.Name {
	case "web":
		return a == (transport.MiniSSHAuthorize{}) && !strings.HasPrefix(grant.Cloudflare.Hostname, "ssh-")
	case "ssh":
		// The daemon or host key may have changed since the heartbeat was sent.
		return grant.Cloudflare.Hostname == "ssh-"+grant.LeaseID+"."+s.cfg.Zone &&
			grant.ExpiresAtMS <= time.Now().Add(maxSSHLease).UnixMilli() &&
			a.SessionRef == grant.LeaseID && a.TargetUser == sshauth.TargetUser &&
			canonicalEd25519(a.PublicKey) && a.PublicKey != a.HostPublicKey && a.HostPublicKey != "" &&
			a.HostPublicKey == s.access.hostKey && a.HostPublicKey == s.access.readHostKey()
	default:
		return false
	}
}

func validRoute(cfg config.MiniConfig, grant transport.MiniGrant) bool {
	if grant.Provider != "cloudflare" || !validUUID(grant.LeaseID) || grant.LeaseID != strings.ToLower(grant.LeaseID) ||
		grant.Profile.Version != 1 {
		return false
	}
	cf := grant.Cloudflare
	host, zone, ok := strings.Cut(cf.Hostname, ".")
	if !ok || !label.MatchString(host) || zone != cfg.Zone || len(cf.Hostname) > 253 || cf.TeamName != cfg.TeamName {
		return false
	}
	secret, err := base64.StdEncoding.Strict().DecodeString(cf.TunnelSecret)
	return err == nil && len(secret) == 32 && len(cf.TunnelSecret) == 44 &&
		validUUID(cf.TunnelID) && account.MatchString(cf.AccountID) && audience.MatchString(cf.AUD)
}

// ingress encodes only the pinned rules as JSON, a subset of YAML.
func ingress(cfg config.MiniConfig, cf transport.CloudflareGrant) ([]byte, error) {
	return json.Marshal(map[string]any{ // #nosec G101 -- credentials-file names an inherited descriptor.
		"tunnel":           cf.TunnelID,
		"credentials-file": "/proc/self/fd/4",
		"warp-routing":     map[string]bool{"enabled": false},
		"ingress": []map[string]any{
			{
				"hostname": cf.Hostname,
				"service":  cfg.Origin,
				"originRequest": map[string]any{"access": map[string]any{
					"required": true,
					"teamName": cfg.TeamName,
					"audTag":   []string{cf.AUD},
				}},
			},
			{"service": "http_status:404"},
		},
	})
}
