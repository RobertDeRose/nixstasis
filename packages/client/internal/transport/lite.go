package transport

import (
	"context"
	"crypto/rand"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"regexp"
	"strings"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/actionjob"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
)

// ErrLiteUnavailable indicates a network failure without a new authorization decision.
var ErrLiteUnavailable = errors.New("no response to Lite heartbeat")

// APIOrigin returns the API's HTTPS origin as browsers serialize it, with a
// lowercase host and no default port. It returns "" for any other scheme.
func (c *Client) APIOrigin() string {
	u, err := url.Parse(c.baseURL)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return ""
	}
	return "https://" + strings.TrimSuffix(strings.ToLower(u.Host), ":443")
}

// LiteGrant authorizes one route independently of local actions.
type LiteGrant struct {
	Provider     string                       `json:"remote_access_provider"`
	LeaseID      string                       `json:"remote_access_lease_id"`
	ExpiresAtMS  int64                        `json:"remote_access_expires_at_ms"`
	Profile      config.RouteProfileSelection `json:"remote_access_profile"`
	Cloudflare   CloudflareGrant              `json:"cloudflare"`
	SSHAuthorize LiteSSHAuthorize             `json:"ssh_authorize,omitzero"`
}

// LiteSSHAuthorize binds one operator key to the lease and pinned device key.
type LiteSSHAuthorize struct {
	SessionRef     string `json:"session_ref"`
	TargetUser     string `json:"target_user"`
	PublicKey      string `json:"public_key"`
	HostPublicKey  string `json:"host_public_key"`
	TerminalSecret string `json:"terminal_secret,omitempty"`
}

// UnmarshalJSON distinguishes omission on web grants from an explicit null
// or empty object. The enclosing lease supplies the only deadline.
func (a *LiteSSHAuthorize) UnmarshalJSON(data []byte) error {
	type fields LiteSSHAuthorize
	var v fields
	if json.Unmarshal(data, &v, json.RejectUnknownMembers(true)) != nil ||
		v.SessionRef == "" || v.TargetUser == "" || v.PublicKey == "" || v.HostPublicKey == "" {
		return errors.New("invalid Lite SSH authorization")
	}
	*a = LiteSSHAuthorize(v)
	return nil
}

// CloudflareGrant carries single-tunnel credentials and the Access audience.
type CloudflareGrant struct {
	AccountID    string `json:"account_id"`
	TunnelID     string `json:"tunnel_id"`
	TunnelSecret string `json:"tunnel_secret"`
	Hostname     string `json:"hostname"`
	TeamName     string `json:"team_name"`
	AUD          string `json:"aud"`
}

// LiteIcons replaces both dashboard images together. A nil default retains the
// current pair, an empty default clears it, and a missing dark image uses the default.
type LiteIcons struct {
	Default []byte `json:"icon_png,omitzero"`
	Dark    []byte `json:"dark_icon_png,omitempty"`
}

// LiteReport contains only Lite device metadata and runtime status.
type LiteReport struct {
	AcceptName       bool
	NameResult       *NameResult
	Icons            LiteIcons
	Actions          *ActionCatalog
	Progress         *actionjob.Report
	Result           *ActionResult
	Status           telemetry.ConnectionStatus
	InUse            bool // Traffic through this lease, distinct from connector readiness.
	LeaseID          string
	Label, Host      string
	SSHHostKey       string
	TerminalKey      string
	SSHAuthorizedKey string // Candidate operator key. A heartbeat sends it only for an active lease with a host key.
}

// ActionChoice is public metadata. Paths and script content stay on the device.
type ActionChoice struct {
	Timeout int    `json:"timeout,omitzero"` // Background observation window in seconds.
	Type    string `json:"type"`
	ID      string `json:"id"`
	Label   string `json:"label"`
}

// ActionCatalog binds menu choices to a single-use revision of the local registry.
type ActionCatalog struct {
	Revision string         `json:"revision"`
	Items    []ActionChoice `json:"items"`
}

// ActionRequest can only select an advertised action. It cannot supply arguments.
type ActionRequest struct {
	ID          string `json:"id"`
	Revision    string `json:"revision"`
	Action      string `json:"action"`
	ExpiresAtMS int64  `json:"expires_at_ms"`
}

// ActionResult acknowledges a request without returning script output or errors.
type ActionResult struct {
	ID      string `json:"id"`
	Success bool   `json:"success"`
}

// NameChange requests a display name override. An empty name clears the override.
type NameChange struct {
	Revision string `json:"revision"`
	Name     string `json:"name"`
}

// NameResult acknowledges one revision without sending the handler output.
type NameResult struct {
	Revision string `json:"revision"`
	Success  bool   `json:"success"`
}

// LiteResponse contains independent route, name and local action decisions.
type LiteResponse struct {
	Rename *NameChange
	LiteGrant
	Action *ActionRequest
}

// validLiteDevice checks for a bearer token and a path-safe device ID.
func (c *Client) validLiteDevice(id string) bool {
	return c.apiKey != "" && payloadRefPattern.MatchString(id)
}

// liteRequestError preserves only the numeric HTTP status in Lite diagnostics.
func liteRequestError(message string, err error) error {
	if status, ok := errors.AsType[HTTPStatusError](err); ok {
		return fmt.Errorf("%s: %w", message, status)
	}
	return errors.New(message)
}

// liteUplink describes the client end of the Lite connection, before NAT.
type liteUplink struct {
	IP        string `json:"ip"`
	Interface string `json:"interface,omitempty"`
}

var liteInterfaceLabel = regexp.MustCompile(`^[\w.+-]{1,15}$`)

// uplinkFrom pairs a connection's source IP with its current owner. It returns
// nil for an address that says nothing about the device's network.
func uplinkFrom(addr net.Addr) *liteUplink {
	source, ok := addr.(*net.TCPAddr)
	if !ok || source == nil || !source.IP.IsGlobalUnicast() {
		return nil
	}
	label := identity.UplinkInterface(source.IP)
	if !liteInterfaceLabel.MatchString(label) || label == "." || label == ".." {
		label = ""
	}
	return &liteUplink{IP: source.IP.String(), Interface: label}
}

// rememberLiteSource handles reused connections. The HTTP body is already
// encoded, so the next poll reports the address.
func (c *Client) rememberLiteSource(info httptrace.GotConnInfo) {
	c.liteSource.Store(uplinkFrom(info.Conn.LocalAddr()))
}

// liteBody is the heartbeat wire format over HTTP and over the socket.
type liteBody struct {
	Actions          *ActionCatalog    `json:"actions,omitempty"`
	Result           *ActionResult     `json:"action_result,omitempty"`
	Progress         *actionjob.Report `json:"action_progress,omitempty"`
	Capabilities     []string          `json:"capabilities"`
	Status           liteStatus        `json:"connection_status"`
	LeaseID          string            `json:"remote_access_lease_id,omitempty"`
	SSHHostKey       string            `json:"ssh_host_key,omitempty"`
	TerminalKey      string            `json:"terminal_key,omitempty"`
	SSHAuthorizedKey string            `json:"ssh_authorized_key,omitempty"`
	LiteIcons
	Label      string      `json:"label,omitempty"`
	Host       string      `json:"host,omitempty"`
	Uplink     *liteUplink `json:"uplink,omitempty"`
	NameResult *NameResult `json:"name_result,omitempty"`
}

type liteStatus struct {
	Active bool   `json:"active"`
	InUse  bool   `json:"in_use,omitzero"`
	Error  string `json:"error,omitempty"`
}

// newLiteBody advertises only the capabilities that the report supports.
func newLiteBody(report LiteReport, uplink *liteUplink) liteBody {
	body := liteBody{
		Capabilities: []string{"cloudflare-web-v1"}, LeaseID: report.LeaseID,
		Label: report.Label, Host: report.Host, LiteIcons: report.Icons, Uplink: uplink,
	}
	body.Status.Active, body.Status.Error = report.Status.Active, report.Status.Error
	body.Status.InUse = report.InUse && report.Status.Active && report.LeaseID != ""
	if report.SSHHostKey != "" {
		body.Capabilities = append(body.Capabilities, "cloudflare-ssh-v1")
		body.SSHHostKey = report.SSHHostKey
		if report.TerminalKey != "" {
			body.Capabilities = append(body.Capabilities, "browser-ssh-v1")
			body.TerminalKey = report.TerminalKey
		}
		if report.Status.Active && report.LeaseID != "" {
			body.SSHAuthorizedKey = report.SSHAuthorizedKey
		}
	}
	if report.AcceptName {
		body.Capabilities = append(body.Capabilities, "display-name-v1")
		body.NameResult = report.NameResult
	}
	if report.Actions != nil || report.Progress != nil || report.Result != nil {
		body.Capabilities = append(body.Capabilities, "actions-v1")
		body.Actions, body.Result, body.Progress = report.Actions, report.Result, report.Progress
	}
	return body
}

// LiteHeartbeat sends lease-scoped health and optional action results over HTTP.
// Never return decoder errors containing credential material.
func (c *Client) LiteHeartbeat(ctx context.Context, id string, report LiteReport) (LiteResponse, error) {
	if !c.validLiteDevice(id) {
		return LiteResponse{}, errors.New("invalid Lite device credentials")
	}
	body := newLiteBody(report, c.liteSource.Swap(nil))
	var raw jsontext.Value
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{GotConn: c.rememberLiteSource})
	endpoint := c.baseURL + "/api/v1/devices/" + id + "/heartbeat"
	if err := c.doDeviceJSON(ctx, http.MethodPost, endpoint, body, &raw, http.StatusOK, http.StatusAccepted); err != nil {
		c.liteSource.Store(nil)
		return LiteResponse{}, heartbeatError(err)
	}
	return decodeLiteHeartbeat(raw, report)
}

// heartbeatError preserves transport failures for the local loss watchdog.
func heartbeatError(err error) error {
	if failure, ok := errors.AsType[*transportIOError](err); ok {
		// Expose timeouts separately so SSH can withdraw immediately even when
		// the transport times out before the polling context.
		if timeout, ok := errors.AsType[net.Error](failure); ok && timeout.Timeout() {
			return errors.Join(ErrLiteUnavailable, context.DeadlineExceeded)
		}
		return ErrLiteUnavailable
	}
	return liteRequestError("failed Lite heartbeat", err)
}

// decodeLiteHeartbeat keeps optional actions and renames independent of route validation.
func decodeLiteHeartbeat(raw jsontext.Value, report LiteReport) (LiteResponse, error) {
	var response struct {
		Data struct {
			LiteGrant
			Action   jsontext.Value   `json:"action"`
			Rename   jsontext.Value   `json:"rename"`
			Commands []jsontext.Value `json:"commands"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &response, json.RejectUnknownMembers(true)); err != nil ||
		response.Data.Commands == nil || len(response.Data.Commands) != 0 {
		return LiteResponse{}, errors.New("invalid Lite heartbeat response")
	}
	result := LiteResponse{LiteGrant: response.Data.LiteGrant}
	if report.AcceptName && len(response.Data.Rename) > 0 {
		// A missing or null name must never be interpreted as a reset.
		var change struct {
			Revision string  `json:"revision"`
			Name     *string `json:"name"`
		}
		if err := json.Unmarshal(response.Data.Rename, &change, json.RejectUnknownMembers(true)); err == nil && change.Name != nil {
			result.Rename = &NameChange{Revision: change.Revision, Name: *change.Name}
		}
	}
	if report.Actions != nil && len(response.Data.Action) > 0 {
		var req ActionRequest
		if err := json.Unmarshal(response.Data.Action, &req, json.RejectUnknownMembers(true)); err == nil && req.Revision == report.Actions.Revision {
			result.Action = &req
		}
	}
	return result, nil
}

// ButtonPressed reports a fresh UUIDv4 for one local press without queuing or retrying.
func (c *Client) ButtonPressed(ctx context.Context, id string) error {
	if !c.validLiteDevice(id) {
		return errors.New("invalid Lite device credentials")
	}
	var event [16]byte
	_, _ = rand.Read(event[:])
	event[6] = event[6]&0x0f | 0x40
	event[8] = event[8]&0x3f | 0x80
	eventID := fmt.Sprintf("%x-%x-%x-%x-%x", event[:4], event[4:6], event[6:8], event[8:10], event[10:])
	body := map[string]string{"event_id": eventID}
	var response struct {
		Data struct {
			OK bool `json:"ok"`
		} `json:"data"`
	}
	endpoint := c.baseURL + "/api/v1/devices/" + id + "/button"
	if err := c.doDeviceJSON(ctx, http.MethodPost, endpoint, body, &response, http.StatusOK); err != nil || !response.Data.OK {
		return liteRequestError("button press was not acknowledged", err)
	}
	return nil
}
