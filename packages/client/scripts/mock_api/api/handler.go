// Package api implements the mock device API for the CLI and client tests.
package api

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json/v2"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

type deviceState struct {
	lastTelemetry   map[string]any
	lastPollAt      time.Time
	lastCmdResults  []transport.CommandResult
	pendingCommands []transport.CommandRequest
	payloads        map[string]transport.CommandPayload
}

// Config controls device registration, remote access and result submission.
type Config struct {
	RemoteAccessToken string
	AllowUnknownIDs   bool
	// RejectResults returns true to send HTTP 503 before storing a submission.
	RejectResults func(id string, results []transport.CommandResult) bool
}

type server struct {
	mu      sync.Mutex
	devices map[string]*deviceState
	config  Config
}

// NewHandler serves an isolated in-memory device API.
func NewHandler(config Config) http.Handler {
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

	writeJSON(w, http.StatusOK, map[string]any{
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

	writeJSON(w, http.StatusCreated, map[string]any{"data": map[string]string{"id": id}})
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
	case rest == "command_payloads":
		s.handleCommandPayloadRoot(w, r, id)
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
		writeError(w, http.StatusBadRequest, "invalid json", err)
		return
	}

	s.mu.Lock()
	state := s.devices[id]
	if state == nil {
		if !s.config.AllowUnknownIDs {
			s.mu.Unlock()
			writeError(w, http.StatusNotFound, "unknown device", nil)
			return
		}
		state = &deviceState{}
		s.devices[id] = state
	}

	state.lastTelemetry = body
	state.lastPollAt = time.Now()
	var commands []transport.CommandRequest
	if body["pause_commands"] != true {
		commands = state.pendingCommands
		state.pendingCommands = nil
	}
	s.mu.Unlock()

	log.Printf("poll: device=%s commands=%d", strconv.Quote(id), len(commands))

	writeJSON(w, http.StatusOK, map[string]any{
		"data": map[string]any{
			"remote_access_token": s.config.RemoteAccessToken,
			"commands":            commands,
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
		writeError(w, http.StatusBadRequest, "invalid json", err)
		return
	}

	if reject := s.config.RejectResults; reject != nil && reject(id, req.Results) {
		writeError(w, http.StatusServiceUnavailable, "could not record command results", nil)
		return
	}

	s.mu.Lock()
	state := s.ensureDevice(id)
	state.lastCmdResults = req.Results
	s.mu.Unlock()

	log.Printf("command_results: device=%s results=%d", strconv.Quote(id), len(req.Results))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *server) handleCommandResultsGet(w http.ResponseWriter, _ *http.Request, id string) {
	s.mu.Lock()
	state := s.devices[id]
	s.mu.Unlock()
	if state == nil {
		writeError(w, http.StatusNotFound, "unknown device", nil)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"results": state.lastCmdResults,
	})
}

func (s *server) handleQueueCommands(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}

	var payload any
	if err := json.UnmarshalRead(r.Body, &payload); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json", err)
		return
	}

	commands, err := parseCommands(payload)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid commands payload", err)
		return
	}

	s.mu.Lock()
	state := s.ensureDevice(id)
	state.pendingCommands = append(state.pendingCommands, commands...)
	s.mu.Unlock()

	log.Printf("queued commands: device=%s count=%d", strconv.Quote(id), len(commands))
	writeJSON(w, http.StatusAccepted, map[string]any{"queued": len(commands)})
}

func (s *server) handleCommandPayload(w http.ResponseWriter, r *http.Request, id, ref string) {
	if ref == "" {
		http.NotFound(w, r)
		return
	}

	switch r.Method {
	case http.MethodGet:
		s.mu.Lock()
		state := s.devices[id]
		s.mu.Unlock()
		if state == nil || state.payloads == nil {
			writeError(w, http.StatusNotFound, "payload not found", nil)
			return
		}
		payload, ok := state.payloads[ref]
		if !ok {
			writeError(w, http.StatusNotFound, "payload not found", nil)
			return
		}
		writeJSON(w, http.StatusOK, payload)
	case http.MethodPost:
		var payload transport.CommandPayload
		if err := json.UnmarshalRead(r.Body, &payload); err != nil {
			writeError(w, http.StatusBadRequest, "invalid json", err)
			return
		}
		if payload.ContentType == "" || payload.Name == "" {
			writeError(w, http.StatusBadRequest, "content_type and name required", nil)
			return
		}

		s.mu.Lock()
		state := s.ensureDevice(id)
		if state.payloads == nil {
			state.payloads = make(map[string]transport.CommandPayload)
		}
		state.payloads[ref] = payload
		s.mu.Unlock()

		writeJSON(w, http.StatusAccepted, map[string]any{"stored": ref})
	default:
		http.NotFound(w, r)
	}
}

func (s *server) handleCommandPayloadRoot(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}

	var payload transport.CommandPayload
	if err := json.UnmarshalRead(r.Body, &payload); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json", err)
		return
	}
	if payload.ContentType == "" || payload.Name == "" {
		writeError(w, http.StatusBadRequest, "content_type and name required", nil)
		return
	}

	ref := "payload-" + randomID()
	s.mu.Lock()
	state := s.ensureDevice(id)
	if state.payloads == nil {
		state.payloads = make(map[string]transport.CommandPayload)
	}
	state.payloads[ref] = payload
	s.mu.Unlock()

	writeJSON(w, http.StatusAccepted, map[string]any{"ref": ref})
}

func (s *server) handleTelemetry(w http.ResponseWriter, _ *http.Request, id string) {
	s.mu.Lock()
	state := s.devices[id]
	s.mu.Unlock()
	if state == nil {
		writeError(w, http.StatusNotFound, "unknown device", nil)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"last_poll_at": state.lastPollAt,
		"telemetry":    state.lastTelemetry,
	})
}

func (s *server) ensureDevice(id string) *deviceState {
	state := s.devices[id]
	if state == nil {
		state = &deviceState{payloads: make(map[string]transport.CommandPayload)}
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
		var commands []transport.CommandRequest
		for _, item := range v {
			itemMap, ok := item.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("command entry must be object")
			}
			cmd, err := decodeCommand(itemMap)
			if err != nil {
				return nil, err
			}
			commands = append(commands, cmd)
		}
		return commands, nil
	default:
		return nil, fmt.Errorf("unexpected payload type")
	}
}

func decodeCommand(raw map[string]any) (transport.CommandRequest, error) {
	commandID, ok := raw["command_id"].(string)
	if !ok || commandID == "" {
		return transport.CommandRequest{}, fmt.Errorf("command_id required")
	}
	typ, ok := raw["type"].(string)
	if !ok || typ == "" {
		return transport.CommandRequest{}, fmt.Errorf("type required")
	}
	payload, err := parseCommandPayload(raw["payload"])
	if err != nil {
		return transport.CommandRequest{}, err
	}
	payloadRef, ok := raw["payload_ref"].(string)
	if !ok {
		payloadRef = ""
	}
	args := parseCommandArgs(raw["args"])

	return transport.CommandRequest{
		CommandID:  commandID,
		Type:       typ,
		Args:       args,
		Payload:    payload,
		PayloadRef: payloadRef,
	}, nil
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
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("device-%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.MarshalWrite(w, body); err != nil {
		log.Printf("mock api write error: %v", err)
	}
}

func writeError(w http.ResponseWriter, status int, message string, err error) {
	payload := map[string]any{"error": message}
	if err != nil {
		payload["detail"] = err.Error()
	}
	writeJSON(w, status, payload)
}
