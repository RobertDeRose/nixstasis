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

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
)

// ErrMiniUnavailable indicates a network failure without a new authorization decision.
var ErrMiniUnavailable = errors.New("no response to Mini heartbeat")

// MiniGrant authorizes one route independently of identification.
type MiniGrant struct {
	Provider     string                       `json:"remote_access_provider"`
	LeaseID      string                       `json:"remote_access_lease_id"`
	ExpiresAtMS  int64                        `json:"remote_access_expires_at_ms"`
	Profile      config.RouteProfileSelection `json:"remote_access_profile"`
	Cloudflare   CloudflareGrant              `json:"cloudflare"`
	SSHAuthorize MiniSSHAuthorize             `json:"ssh_authorize,omitzero"`
}

// MiniSSHAuthorize binds one operator key to the lease and pinned device key.
type MiniSSHAuthorize struct {
	SessionRef    string `json:"session_ref"`
	TargetUser    string `json:"target_user"`
	PublicKey     string `json:"public_key"`
	HostPublicKey string `json:"host_public_key"`
}

// UnmarshalJSON distinguishes omission on web grants from an explicit null
// or empty object. The enclosing lease supplies the only deadline.
func (a *MiniSSHAuthorize) UnmarshalJSON(data []byte) error {
	type fields MiniSSHAuthorize
	var v fields
	if json.Unmarshal(data, &v, json.RejectUnknownMembers(true)) != nil ||
		v.SessionRef == "" || v.TargetUser == "" || v.PublicKey == "" || v.HostPublicKey == "" {
		return errors.New("invalid Mini SSH authorization")
	}
	*a = MiniSSHAuthorize(v)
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

// MiniReport contains only Mini device metadata and runtime status.
type MiniReport struct {
	Actions          *ActionCatalog
	Result           *ActionResult
	Status           telemetry.ConnectionStatus
	LeaseID          string
	Label, Host      string
	SSHHostKey       string
	SSHAuthorizedKey string // Candidate operator key. MiniHeartbeat sends it only for an active lease with a host key.
	IdentifyCapable  bool
	Identify         IdentifyAck
}

// IdentifyAck reports the outcome of a locally approved identification action.
type IdentifyAck struct {
	ID    string `json:"id"`
	State string `json:"state"`
}

// IdentifyAction holds the only fields the Worker can specify for the light.
type IdentifyAction struct {
	ID          string `json:"id"`
	ExpiresAtMS int64  `json:"expires_at_ms"`
	Stop        bool   `json:"stop"`
}

// ActionChoice is public metadata. Paths and script content stay on the device.
type ActionChoice struct {
	ID    string `json:"id"`
	Label string `json:"label"`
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

// MiniResponse contains independent route, identification and local action decisions.
type MiniResponse struct {
	MiniGrant
	Identify *IdentifyAction
	Action   *ActionRequest
}

// validMiniDevice checks for a bearer token and a path-safe device ID.
func (c *Client) validMiniDevice(id string) bool {
	return c.apiKey != "" && payloadRefPattern.MatchString(id)
}

// miniRequestError preserves only the numeric HTTP status in Mini diagnostics.
func miniRequestError(message string, err error) error {
	if status, ok := errors.AsType[*HTTPStatusError](err); ok {
		return fmt.Errorf("%s: %w", message, status)
	}
	return errors.New(message)
}

// MiniHeartbeat sends lease-scoped health and optional identification status.
// Never return decoder errors containing credential material.
func (c *Client) MiniHeartbeat(ctx context.Context, id string, report MiniReport) (MiniResponse, error) {
	if !c.validMiniDevice(id) {
		return MiniResponse{}, errors.New("invalid Mini device credentials")
	}
	body := struct {
		Actions      *ActionCatalog `json:"actions,omitempty"`
		Result       *ActionResult  `json:"action_result,omitempty"`
		Capabilities []string       `json:"capabilities"`
		Status       struct {
			Active bool   `json:"active"`
			Error  string `json:"error,omitempty"`
		} `json:"connection_status"`
		LeaseID          string      `json:"remote_access_lease_id,omitempty"`
		SSHHostKey       string      `json:"ssh_host_key,omitempty"`
		SSHAuthorizedKey string      `json:"ssh_authorized_key,omitempty"`
		Label            string      `json:"label,omitempty"`
		Host             string      `json:"host,omitempty"`
		Identify         IdentifyAck `json:"identify,omitzero"`
	}{
		Capabilities: []string{"cloudflare-web-v1"}, LeaseID: report.LeaseID,
		Label: report.Label, Host: report.Host,
	}
	body.Status.Active, body.Status.Error = report.Status.Active, report.Status.Error
	if report.SSHHostKey != "" {
		body.Capabilities = append(body.Capabilities, "cloudflare-ssh-v1")
		body.SSHHostKey = report.SSHHostKey
		if report.Status.Active && report.LeaseID != "" {
			body.SSHAuthorizedKey = report.SSHAuthorizedKey
		}
	}
	if report.Actions != nil {
		body.Capabilities = append(body.Capabilities, "actions-v1")
		body.Actions, body.Result = report.Actions, report.Result
	}
	if report.IdentifyCapable {
		body.Capabilities = append(body.Capabilities, "identify-v1")
		body.Identify = report.Identify
	}

	var raw jsontext.Value
	endpoint := c.baseURL + "/api/v1/devices/" + id + "/heartbeat"
	if err := c.doDeviceJSON(ctx, http.MethodPost, endpoint, body, &raw, http.StatusOK, http.StatusAccepted); err != nil {
		if failure, ok := errors.AsType[*transportIOError](err); ok {
			// Expose timeouts separately so SSH can withdraw immediately even when
			// the transport times out before the polling context.
			if timeout, ok := errors.AsType[net.Error](failure); ok && timeout.Timeout() {
				return MiniResponse{}, errors.Join(ErrMiniUnavailable, context.DeadlineExceeded)
			}
			return MiniResponse{}, ErrMiniUnavailable
		}
		return MiniResponse{}, miniRequestError("failed Mini heartbeat", err)
	}
	return decodeMiniHeartbeat(raw, report)
}

// decodeMiniHeartbeat keeps optional actions independent of route validation.
func decodeMiniHeartbeat(raw jsontext.Value, report MiniReport) (MiniResponse, error) {
	var response struct {
		Data struct {
			MiniGrant
			Action   jsontext.Value   `json:"action"`
			Commands []jsontext.Value `json:"commands"`
			Identify jsontext.Value   `json:"identify"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &response, json.RejectUnknownMembers(true)); err != nil ||
		response.Data.Commands == nil || len(response.Data.Commands) != 0 {
		return MiniResponse{}, errors.New("invalid Mini heartbeat response")
	}
	result := MiniResponse{MiniGrant: response.Data.MiniGrant}
	if report.Actions != nil && len(response.Data.Action) > 0 {
		var req ActionRequest
		if err := json.Unmarshal(response.Data.Action, &req, json.RejectUnknownMembers(true)); err == nil && req.Revision == report.Actions.Revision {
			result.Action = &req
		}
	}
	if report.IdentifyCapable && len(response.Data.Identify) > 0 {
		result.Identify = decodeIdentify(response.Data.Identify)
	}
	return result, nil
}

// decodeIdentify withdraws only the light for malformed identification.
// Missing or null stop must never default to a start instruction.
func decodeIdentify(raw jsontext.Value) *IdentifyAction {
	var action struct {
		ID          string `json:"id"`
		ExpiresAtMS int64  `json:"expires_at_ms"`
		Stop        *bool  `json:"stop"`
	}
	if json.Unmarshal(raw, &action, json.RejectUnknownMembers(true)) != nil || action.Stop == nil {
		return nil
	}
	return &IdentifyAction{ID: action.ID, ExpiresAtMS: action.ExpiresAtMS, Stop: *action.Stop}
}

// ButtonPressed reports a fresh UUIDv4 for one local press without queuing or retrying.
func (c *Client) ButtonPressed(ctx context.Context, id string) error {
	if !c.validMiniDevice(id) {
		return errors.New("invalid Mini device credentials")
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
		return miniRequestError("button press was not acknowledged", err)
	}
	return nil
}
