// Package api implements the mock device API for the CLI and client tests.
package api

import (
	"crypto/rand"
	"encoding/json/v2"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/commands"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

// The server mutex protects device state. Polls and result posts replace
// their values, so readers can encode a snapshot after releasing the lock.
type deviceState struct {
	lastTelemetry   map[string]any
	lastPollAt      time.Time
	lastCmdResults  []transport.CommandResult
	pendingCommands []transport.CommandRequest
	payloads        map[string]transport.CommandPayload
}

// Config controls one mock API instance.
type Config struct {
	// Logger receives request summaries and write errors. A nil logger disables logging.
	Logger            *slog.Logger
	RemoteAccessToken string
	AllowUnknownIDs   bool
	// ResultStatus selects the response before storage. Only 200 and 202 accept results.
	ResultStatus func(id string, results []transport.CommandResult) int
}

type server struct {
	mu      sync.Mutex
	devices map[string]*deviceState
	config  Config
}

// NewHandler serves an isolated in-memory device API.
func NewHandler(config Config) http.Handler {
	if config.Logger == nil {
		config.Logger = slog.New(slog.DiscardHandler)
	}
	srv := &server{devices: make(map[string]*deviceState), config: config}
	mux := http.NewServeMux()
	mux.HandleFunc("/", srv.handleRoot)
	mux.HandleFunc("/api/v1/devices/register", srv.handleRegister)
	mux.HandleFunc("/api/v1/devices/", srv.handleDeviceRoutes)

	return mux
}

func (s *server) handleRoot(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}

	s.writeJSON(w, http.StatusOK, map[string]any{
		"endpoints": []string{
			"POST /api/v1/devices/register",
			"POST /api/v1/devices/{id}/heartbeat",
			"POST /api/v1/devices/{id}/command_results",
			"POST /api/v1/devices/{id}/commands",
			"POST /api/v1/devices/{id}/command_payloads",
			"POST /api/v1/devices/{id}/command_payloads/{ref}",
			"GET  /api/v1/devices/{id}/command_payloads/{ref}",
			"GET  /api/v1/devices/{id}/telemetry",
			"GET  /api/v1/devices/{id}/command_results",
		},
	})
}

func (s *server) handleRegister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}

	id := randomID()
	s.mu.Lock()
	s.devices[id] = &deviceState{}
	s.mu.Unlock()

	s.writeJSON(w, http.StatusCreated, map[string]any{
		"data": map[string]string{"id": id, "api_token": identity.NewToken()},
	})
}

func (s *server) handleDeviceRoutes(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/api/v1/devices/")
	if path == "" || path == r.URL.Path {
		http.NotFound(w, r)
		return
	}

	parts := strings.SplitN(path, "/", 2)
	id := parts[0]
	rest := ""
	if len(parts) == 2 {
		rest = parts[1]
	}

	switch {
	case rest == "heartbeat":
		s.handlePoll(w, r, id)
	case rest == "command_results":
		s.handleCommandResults(w, r, id)
	case rest == "commands":
		s.handleQueueCommands(w, r, id)
	case rest == "telemetry":
		s.handleTelemetry(w, r, id)
	case rest == "command_payloads" && r.Method == http.MethodPost:
		s.uploadCommandPayload(w, r, id, "")
	case strings.HasPrefix(rest, "command_payloads/"):
		ref := strings.TrimPrefix(rest, "command_payloads/")
		s.handleCommandPayload(w, r, id, ref)
	default:
		http.NotFound(w, r)
	}
}

func (s *server) handlePoll(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}

	body := make(map[string]any)
	if err := json.UnmarshalRead(r.Body, &body); err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid json", err)
		return
	}

	s.mu.Lock()
	state := s.devices[id]
	if state == nil {
		if !s.config.AllowUnknownIDs {
			s.mu.Unlock()
			s.writeError(w, http.StatusNotFound, "unknown device", nil)
			return
		}
		state = &deviceState{}
		s.devices[id] = state
	}

	state.lastTelemetry = body
	state.lastPollAt = time.Now()
	var batch []transport.CommandRequest
	if body["pause_commands"] != true {
		n := min(len(state.pendingCommands), commands.MaxCommandsPerPoll)
		batch = state.pendingCommands[:n]
		state.pendingCommands = state.pendingCommands[n:]
		if len(state.pendingCommands) == 0 {
			state.pendingCommands = nil
		}
	}
	s.mu.Unlock()

	s.config.Logger.Info("poll", "device", id, "commands", len(batch))

	s.writeJSON(w, http.StatusOK, map[string]any{
		"data": map[string]any{
			"remote_access_token": s.config.RemoteAccessToken,
			"commands":            batch,
		},
	})
}

func (s *server) handleCommandResults(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		if r.Method == http.MethodGet {
			s.handleCommandResultsGet(w, r, id)
			return
		}
		http.NotFound(w, r)
		return
	}

	var req transport.CommandResultsRequest
	if err := json.UnmarshalRead(r.Body, &req); err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid json", err)
		return
	}

	status := http.StatusOK
	if s.config.ResultStatus != nil {
		status = s.config.ResultStatus(id, req.Results)
	}
	if status != http.StatusOK && status != http.StatusAccepted {
		s.writeError(w, status, "could not record command results", nil)
		return
	}

	s.mu.Lock()
	state := s.ensureDevice(id)
	state.lastCmdResults = req.Results
	s.mu.Unlock()

	s.config.Logger.Info("command_results", "device", id, "results", len(req.Results))
	s.writeJSON(w, status, map[string]any{"ok": true})
}

func (s *server) handleCommandResultsGet(w http.ResponseWriter, _ *http.Request, id string) {
	s.mu.Lock()
	state := s.devices[id]
	if state == nil {
		s.mu.Unlock()
		s.writeError(w, http.StatusNotFound, "unknown device", nil)
		return
	}
	results := state.lastCmdResults
	s.mu.Unlock()

	s.writeJSON(w, http.StatusOK, map[string]any{"results": results})
}

func (s *server) handleQueueCommands(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}

	var payload any
	if err := json.UnmarshalRead(r.Body, &payload); err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid json", err)
		return
	}

	batch, err := parseCommands(payload)
	if err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid commands payload", err)
		return
	}

	s.mu.Lock()
	state := s.ensureDevice(id)
	state.pendingCommands = append(state.pendingCommands, batch...)
	s.mu.Unlock()

	s.config.Logger.Info("queued commands", "device", id, "count", len(batch))
	s.writeJSON(w, http.StatusAccepted, map[string]any{"queued": len(batch)})
}

func (s *server) handleCommandPayload(w http.ResponseWriter, r *http.Request, id, ref string) {
	if ref == "" {
		http.NotFound(w, r)
		return
	}

	switch r.Method {
	case http.MethodGet:
		var payload transport.CommandPayload
		var ok bool
		s.mu.Lock()
		if state := s.devices[id]; state != nil {
			payload, ok = state.payloads[ref]
		}
		s.mu.Unlock()
		if !ok {
			s.writeError(w, http.StatusNotFound, "payload not found", nil)
			return
		}
		s.writeJSON(w, http.StatusOK, payload)
	case http.MethodPost:
		s.uploadCommandPayload(w, r, id, ref)
	default:
		http.NotFound(w, r)
	}
}

func (s *server) uploadCommandPayload(w http.ResponseWriter, r *http.Request, id, ref string) {
	var payload transport.CommandPayload
	if err := json.UnmarshalRead(r.Body, &payload); err != nil {
		s.writeError(w, http.StatusBadRequest, "invalid json", err)
		return
	}
	if payload.ContentType == "" || payload.Name == "" {
		s.writeError(w, http.StatusBadRequest, "content_type and name required", nil)
		return
	}

	responseKey := "stored"
	if ref == "" {
		ref = "payload-" + randomID()
		responseKey = "ref"
	}
	s.mu.Lock()
	state := s.ensureDevice(id)
	if state.payloads == nil {
		state.payloads = make(map[string]transport.CommandPayload)
	}
	state.payloads[ref] = payload
	s.mu.Unlock()

	s.writeJSON(w, http.StatusAccepted, map[string]any{responseKey: ref})
}

func (s *server) handleTelemetry(w http.ResponseWriter, _ *http.Request, id string) {
	s.mu.Lock()
	state := s.devices[id]
	if state == nil {
		s.mu.Unlock()
		s.writeError(w, http.StatusNotFound, "unknown device", nil)
		return
	}

	lastPollAt, telemetry := state.lastPollAt, state.lastTelemetry
	s.mu.Unlock()

	s.writeJSON(w, http.StatusOK, map[string]any{
		"last_poll_at": lastPollAt,
		"telemetry":    telemetry,
	})
}

func (s *server) ensureDevice(id string) *deviceState {
	state := s.devices[id]
	if state == nil {
		state = &deviceState{}
		s.devices[id] = state
	}
	return state
}

func parseCommands(payload any) ([]transport.CommandRequest, error) {
	switch v := payload.(type) {
	case map[string]any:
		if raw, ok := v["commands"]; ok {
			return parseCommands(raw)
		}
		cmd, err := decodeCommand(v)
		if err != nil {
			return nil, err
		}
		return []transport.CommandRequest{cmd}, nil
	case []any:
		batch := make([]transport.CommandRequest, 0, len(v))
		for _, item := range v {
			itemMap, ok := item.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("command entry must be object")
			}
			cmd, err := decodeCommand(itemMap)
			if err != nil {
				return nil, err
			}
			batch = append(batch, cmd)
		}
		return batch, nil
	default:
		return nil, fmt.Errorf("unexpected payload type")
	}
}

func decodeCommand(raw map[string]any) (transport.CommandRequest, error) {
	commandID := commandString(raw["command_id"])
	if commandID == "" {
		return transport.CommandRequest{}, fmt.Errorf("command_id required")
	}
	typ := commandString(raw["type"])
	if typ == "" {
		return transport.CommandRequest{}, fmt.Errorf("type required")
	}
	payload, err := parseCommandPayload(raw["payload"])
	if err != nil {
		return transport.CommandRequest{}, err
	}

	return transport.CommandRequest{
		CommandID:  commandID,
		Type:       typ,
		Args:       parseCommandArgs(raw["args"]),
		PublicKey:  commandString(raw["public_key"]),
		Payload:    payload,
		PayloadRef: commandString(raw["payload_ref"]),
	}, nil
}

func commandString(raw any) string {
	if value, ok := raw.(string); ok {
		return value
	}
	return ""
}

func parseCommandPayload(raw any) (*transport.CommandPayload, error) {
	if raw == nil {
		return nil, nil
	}
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, fmt.Errorf("payload marshal: %w", err)
	}
	var decoded transport.CommandPayload
	if err := json.Unmarshal(b, &decoded); err != nil {
		return nil, fmt.Errorf("payload decode: %w", err)
	}
	if decoded.ContentType == "" && decoded.Name == "" && decoded.Data == "" {
		return nil, nil
	}
	return &decoded, nil
}

func parseCommandArgs(raw any) []string {
	list, ok := raw.([]any)
	if !ok {
		return nil
	}
	args := make([]string, 0, len(list))
	for _, item := range list {
		if str, ok := item.(string); ok {
			args = append(args, str)
		}
	}
	return args
}

func randomID() string {
	// The client identity store accepts canonical UUIDs, including version 4.
	var id [16]byte
	_, _ = rand.Read(id[:])
	id[6] = (id[6] & 0x0f) | 0x40
	id[8] = (id[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

func (s *server) writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.MarshalWrite(w, body); err != nil {
		s.config.Logger.Error("mock API write error", "error", err)
	}
}

func (s *server) writeError(w http.ResponseWriter, status int, message string, err error) {
	payload := map[string]any{"error": message}
	if err != nil {
		payload["detail"] = err.Error()
	}
	s.writeJSON(w, status, payload)
}
