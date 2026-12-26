// Package transport handles network communication with the Nixstasis API.
package transport

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
)

// ErrDevicePendingApproval indicates registration succeeded but no runtime token has been issued yet.
var ErrDevicePendingApproval = errors.New("device pending approval")

// A failed Do call leaves the server's decision unknown even when the
// underlying error has no exported type, as with an HTTP/2 GOAWAY.
var errNoResponse = errors.New("request failed")

// HTTPStatusError identifies an unexpected response without exposing its body or URL.
type HTTPStatusError int

// Error reports the status without including the request URL or response body.
func (status HTTPStatusError) Error() string {
	return fmt.Sprintf("API returned non-success status: %d", status)
}

const maxAPIResponseBytes = 1 << 20

// transportIOError distinguishes request and body I/O from JSON decoding.
// Keep the cause available to errors.Is and errors.As without logging it.
type transportIOError struct {
	operation string
	cause     error
}

func (e *transportIOError) Error() string { return e.operation }
func (e *transportIOError) Unwrap() error { return e.cause }

// Client handles API requests.
type Client struct {
	baseURL    string
	httpClient *http.Client
	apiKey     string
	liteSource atomic.Pointer[liteUplink]
}

// NewClient rejects insecure API URLs before any credentials can be sent.
// HTTP is permitted only for explicitly enabled loopback development.
func NewClient(cfg config.APIConfig) (*Client, error) {
	httpClient, err := NewHTTPClient(cfg)
	if err != nil {
		return nil, err
	}
	return &Client{baseURL: strings.TrimRight(cfg.URL, "/"), httpClient: httpClient}, nil
}

// NewHTTPClient returns an HTTP client for credential-bearing API requests.
// It rejects insecure API URLs, permits HTTP only for explicitly enabled
// loopback development, and never follows redirects.
func NewHTTPClient(cfg config.APIConfig) (*http.Client, error) {
	u, err := url.Parse(cfg.URL)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return nil, errors.New("API URL must be an absolute HTTPS URL without userinfo, query, or fragment")
	}
	defaultTransport, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		return nil, errors.New("default HTTP transport must support secure API connections")
	}
	transport := defaultTransport.Clone()
	switch u.Scheme {
	case "https":
		// Use normal certificate and hostname verification, including system CAs.
	case "http":
		host := strings.ToLower(u.Hostname())
		ip, parseErr := netip.ParseAddr(host)
		if !cfg.AllowLoopbackHTTP || (host != "localhost" && (parseErr != nil || !ip.IsLoopback())) {
			return nil, errors.New("API requires HTTPS; HTTP is allowed only for loopback with api.allow_loopback_http enabled")
		}
		// Bypass environment proxies and DNS so the exception cannot send
		// plaintext credentials outside loopback, even for localhost.
		transport.Proxy = nil
		transport.DialContext = dialLoopback
	default:
		return nil, errors.New("API URL requires the HTTPS scheme")
	}
	return &http.Client{
		Timeout:   30 * time.Second,
		Transport: transport,
		// A redirect must never forward a registration body or bearer token.
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}, nil
}

func dialLoopback(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(host, "localhost") {
		host = "127.0.0.1"
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || !ip.IsLoopback() {
		return nil, errors.New("HTTP API connection must stay on loopback")
	}
	dialer := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}
	return dialer.DialContext(ctx, network, net.JoinHostPort(host, port))
}

// SetAPIKey configures the per-device API key used for runtime endpoints.
// It is called once during startup after registration completes, before the
// poll loop begins.  The single-writer lifecycle means no mutex is needed.
func (c *Client) SetAPIKey(apiKey string) {
	c.apiKey = apiKey
}

func (c *Client) doJSON(ctx context.Context, method, endpoint string, reqBody, respBody any, expectedStatuses ...int) error {
	return c.doJSONWithBearer(ctx, method, endpoint, "", reqBody, respBody, expectedStatuses...)
}

func (c *Client) doDeviceJSON(ctx context.Context, method, endpoint string, reqBody, respBody any, expectedStatuses ...int) error {
	return c.doJSONWithBearer(ctx, method, endpoint, c.apiKey, reqBody, respBody, expectedStatuses...)
}

// doJSONWithBearer sends one JSON API request and decodes the response into
// respBody. A non-nil reqBody is marshaled as the JSON request body, and a
// non-empty bearerToken is sent in the Authorization header. The response status
// must be one of expectedStatuses. When respBody is non-nil, the body is read up
// to maxAPIResponseBytes; a larger body fails before decoding, and an empty or
// whitespace-only body leaves respBody unchanged. Transport errors omit the
// request URL.
func (c *Client) doJSONWithBearer(ctx context.Context, method, endpoint, bearerToken string, reqBody, respBody any, expectedStatuses ...int) error {
	var bodyReader io.Reader
	if reqBody != nil {
		b, err := json.Marshal(reqBody)
		if err != nil {
			return fmt.Errorf("failed to marshal request: %w", err)
		}
		bodyReader = bytes.NewBuffer(b)
	}

	req, err := http.NewRequestWithContext(ctx, method, endpoint, bodyReader)
	if err != nil {
		return fmt.Errorf("failed to create request: %w", err)
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		// Keep the request URL out of errors returned to callers.
		var urlErr *url.Error
		if errors.As(err, &urlErr) {
			err = urlErr.Err
		}
		return &transportIOError{operation: "request failed", cause: errors.Join(errNoResponse, err)}
	}
	defer func() {
		_ = resp.Body.Close()
	}()

	if !slices.Contains(expectedStatuses, resp.StatusCode) {
		return HTTPStatusError(resp.StatusCode)
	}

	if respBody == nil {
		return nil
	}

	data, err := io.ReadAll(io.LimitReader(resp.Body, maxAPIResponseBytes+1))
	if err != nil {
		return &transportIOError{operation: "failed to read response", cause: err}
	}
	if len(data) > maxAPIResponseBytes {
		return fmt.Errorf("API response body exceeded %d-byte limit", maxAPIResponseBytes)
	}
	// Empty bodies are valid; distinguish them from truncated JSON before decoding.
	if len(bytes.Trim(data, " \t\r\n")) == 0 {
		return nil
	}

	if err := json.UnmarshalRead(bytes.NewReader(data), respBody); err != nil {
		// Decoder diagnostics can quote runtime credentials from the response.
		return errors.New("failed to decode response")
	}

	return nil
}

// DeviceCredentials carries pending enrollment proof or approved runtime credentials.
type DeviceCredentials struct {
	UUID              string
	Token             string
	RegistrationToken string
}

// RegisterDeviceCredentials registers the device and returns approved runtime credentials when available.
// Callers must persist the proof (first token) before initial registration and
// the proposed replacement (second token) before an approved exchange. The optional
// third token is the Lite enrollment key.
func (c *Client) RegisterDeviceCredentials(
	ctx context.Context,
	id identity.DeviceIdentity,
	registrationTokens ...string,
) (DeviceCredentials, error) {
	endpoint := fmt.Sprintf("%s/api/v1/devices/register", c.baseURL)
	reqBody := map[string]any{
		"mac_address": id.MACAddress,
	}

	if len(registrationTokens) > 0 && registrationTokens[0] != "" {
		reqBody["registration_token"] = registrationTokens[0]
	}
	if len(registrationTokens) > 1 && registrationTokens[1] != "" {
		reqBody["replacement_token"] = registrationTokens[1]
	}
	if len(registrationTokens) > 2 && registrationTokens[2] != "" {
		reqBody["enrollment_key"] = registrationTokens[2]
	}

	if id.Name != "" {
		reqBody["product_name"] = id.Name
		reqBody["schema_definition"] = id.RegistrationSchema()
	}

	if id.IPAddress != "" || id.UUID != "" {
		metadata := map[string]any{}
		if id.IPAddress != "" {
			metadata["ip_address"] = id.IPAddress
		}
		if id.UUID != "" {
			metadata["client_uuid"] = id.UUID
		}
		reqBody["metadata"] = metadata
	}

	var response struct {
		Data struct {
			ID                string `json:"id"`
			APIToken          string `json:"api_token"`
			RegistrationToken string `json:"registration_token"`
		} `json:"data"`
	}
	if err := c.doJSON(ctx, http.MethodPost, endpoint, reqBody, &response, http.StatusCreated); err != nil {
		return DeviceCredentials{}, err
	}

	if response.Data.ID == "" {
		return DeviceCredentials{}, fmt.Errorf("API returned empty device id")
	}
	if response.Data.APIToken == "" {
		return DeviceCredentials{
			UUID:              response.Data.ID,
			RegistrationToken: response.Data.RegistrationToken,
		}, ErrDevicePendingApproval
	}

	return DeviceCredentials{UUID: response.Data.ID, Token: response.Data.APIToken}, nil
}

// PollRequest represents the body of the poll request.
type PollRequest struct {
	PauseCommands    bool                       `json:"pause_commands,omitzero"`
	Telemetry        telemetry.Payload          `json:"telemetry"`
	ConnectionStatus telemetry.ConnectionStatus `json:"connection_status"`
	CommandInventory *CommandInventoryEvidence  `json:"command_inventory,omitempty"`
	SSHHostKey       string                     `json:"ssh_host_key,omitempty"`
}

// CommandStatus represents the outcome of a server-issued command.
type CommandStatus string

const (
	// CommandStatusOK indicates a successful command execution.
	CommandStatusOK CommandStatus = "OK"
	// CommandStatusFailed indicates a failed command execution.
	CommandStatusFailed CommandStatus = "FAILED"
)

// CommandRequest represents a server-issued command returned with the poll response.
type CommandRequest struct {
	CommandID  string          `json:"command_id"`
	Type       string          `json:"type"`
	Args       []string        `json:"args,omitempty"`
	Payload    *CommandPayload `json:"payload,omitempty"`
	PayloadRef string          `json:"payload_ref,omitempty"`
	PublicKey  string          `json:"public_key,omitempty"`
}

// CommandPayload describes the payload attached to a command.
type CommandPayload struct {
	ContentType string `json:"content_type"`
	Name        string `json:"name"`
	Data        string `json:"data"`
}

// CommandResult represents the client response for a single command.
type CommandResult struct {
	CommandID string        `json:"command_id"`
	Status    CommandStatus `json:"status"`
	Output    any           `json:"output,omitempty"`
	Error     string        `json:"error,omitempty"`
}

// PollResponse represents the response from the poll endpoint.
type PollResponse struct {
	RemoteAccessToken       string                        `json:"remote_access_token"`
	RemoteAccessLeaseID     string                        `json:"remote_access_lease_id,omitempty"`
	RemoteAccessExpiresAtMS int64                         `json:"remote_access_expires_at_ms,omitempty"`
	RemoteAccessProfile     *config.RouteProfileSelection `json:"remote_access_profile,omitempty"`
	Commands                []CommandRequest              `json:"commands,omitempty"`
	CommandInventoryProbe   *CommandInventoryProbe        `json:"command_inventory_probe,omitempty"`
}

// CommandInventoryProbe describes bounded server-owned inventory evidence to collect.
type CommandInventoryProbe struct {
	CatalogVersion string         `json:"catalog_version"`
	PackageNames   []string       `json:"package_names"`
	CommandProbes  []CommandProbe `json:"command_probes"`
}

// CommandProbe identifies one command/path pair the client may inspect.
type CommandProbe struct {
	Name        string `json:"name"`
	OSFamily    string `json:"os_family,omitempty"`
	PackageName string `json:"package_name,omitempty"`
	CommandPath string `json:"command_path"`
}

// CommandInventoryEvidence is best-effort, untrusted package and command evidence.
type CommandInventoryEvidence struct {
	SchemaVersion       int                        `json:"schema_version"`
	ProbeCatalogVersion string                     `json:"probe_catalog_version"`
	ObservedAt          time.Time                  `json:"observed_at"`
	Architecture        string                     `json:"architecture"`
	PackageManager      string                     `json:"package_manager"`
	OSRelease           map[string]string          `json:"os_release"`
	Packages            map[string]PackageEvidence `json:"packages"`
	Commands            map[string]CommandEvidence `json:"commands"`
}

// PackageEvidence reports whether a probed package appears installed.
type PackageEvidence struct {
	Installed bool `json:"installed"`
}

// CommandEvidence reports an observed absolute executable path for a probed command.
type CommandEvidence struct {
	Path string `json:"path"`
}

// Poll sends a bounded heartbeat with optional inventory and SSH host key evidence.
func (c *Client) Poll(ctx context.Context, uuid string, reqBody PollRequest) (*PollResponse, error) {
	endpoint := c.baseURL + fmt.Sprintf("/api/v1/devices/%s/heartbeat", uuid)
	reqBody.boundTelemetry()

	var response struct {
		Data PollResponse `json:"data"`
	}
	if err := c.doDeviceJSON(ctx, http.MethodPost, endpoint, reqBody, &response, http.StatusOK, http.StatusAccepted); err != nil {
		return nil, err
	}

	return &response.Data, nil
}

// CommandResultsRequest represents the body sent when returning command results.
type CommandResultsRequest struct {
	Results []CommandResult `json:"results"`
}

// RetryableResultError reports whether an unchanged batch can be resubmitted
// after an interrupted request or a temporary HTTP failure.
func RetryableResultError(err error) bool {
	if status, ok := errors.AsType[HTTPStatusError](err); ok {
		switch status {
		case http.StatusRequestTimeout, http.StatusTooManyRequests, http.StatusInternalServerError,
			http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			return true
		}
		return false
	}
	var networkError net.Error
	return errors.Is(err, errNoResponse) || errors.As(err, &networkError) ||
		errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}

// SendCommandResults posts aggregated command results to the API.
func (c *Client) SendCommandResults(ctx context.Context, uuid string, results []CommandResult) error {
	endpoint := c.baseURL + fmt.Sprintf("/api/v1/devices/%s/command_results", uuid)
	reqBody := CommandResultsRequest{Results: results}

	return c.doDeviceJSON(ctx, http.MethodPost, endpoint, reqBody, nil, http.StatusOK, http.StatusAccepted)
}

var payloadRefPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]*$`)

// ValidatePayloadRef checks that a payload reference is safe for URL interpolation.
func ValidatePayloadRef(ref string) error {
	if ref == "" {
		return fmt.Errorf("empty payload ref")
	}
	if !payloadRefPattern.MatchString(ref) {
		return fmt.Errorf("invalid payload ref %q", ref)
	}
	return nil
}

// FetchCommandPayload retrieves a payload by reference.
func (c *Client) FetchCommandPayload(ctx context.Context, uuid, ref string) (*CommandPayload, error) {
	endpoint := c.baseURL + fmt.Sprintf("/api/v1/devices/%s/command_payloads/%s", uuid, ref)

	var payload CommandPayload
	if err := c.doDeviceJSON(ctx, http.MethodGet, endpoint, nil, &payload, http.StatusOK); err != nil {
		return nil, err
	}

	return &payload, nil
}
