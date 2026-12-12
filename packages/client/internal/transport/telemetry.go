package transport

import (
	"encoding/json/v2"
	"maps"
	"slices"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/frp"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
)

// These limits mirror Nixstasis.Monitoring.TelemetryLimits. Inventory and
// the host key are validated separately from the normalized document.
const (
	maxTelemetryBytes = 65536
	maxTelemetryKeys  = 512
	maxObjectEntries  = 128
	maxKeyBytes       = 128
	maxStringBytes    = 16384
	maxArrayItems     = 256
	maxDepth          = 8
	telemetryOmitted  = "telemetry omitted because it exceeds heartbeat limits"
)

// boundTelemetry preserves the heartbeat even when an otherwise valid script
// exceeds the storage limits. Never modify a caller's map or error slice.
func (req *PollRequest) boundTelemetry() {
	reports := req.Telemetry.Scripts
	req.Telemetry.Scripts = make(map[string]telemetry.Report)
	base := func() (int, int, bool) {
		return measureTelemetry(struct {
			telemetry.Payload
			ConnectionStatus frp.ConnectionStatus `json:"connection_status"`
		}{req.Telemetry, req.ConnectionStatus}, 0)
	}
	size, keys, ok := base()
	if !ok {
		req.Telemetry.Meta.Errors = []string{telemetryOmitted}
		size, keys, ok = base()
	}
	if !ok {
		req.ConnectionStatus = frp.ConnectionStatus{Active: req.ConnectionStatus.Active, Error: telemetryOmitted}
		size, keys, ok = base()
	}
	if !ok {
		req.Telemetry = telemetry.Payload{Scripts: map[string]telemetry.Report{}, Meta: telemetry.PollMeta{Errors: []string{telemetryOmitted}}}
		return
	}

	// Measure each report once. Stable ordering makes aggregate overflow predictable.
	for _, name := range slices.Sorted(maps.Keys(reports)) {
		if len(req.Telemetry.Scripts) == maxObjectEntries {
			req.Telemetry.Meta.Errors = []string{telemetryOmitted}
			break
		}
		nameJSON, err := json.Marshal(name)
		if err != nil || len(name) > maxKeyBytes {
			req.Telemetry.Meta.Errors = []string{telemetryOmitted}
			continue
		}
		report := reports[name]
		n, k, valid := measureTelemetry(report, 2)
		overhead := len(nameJSON) + 1 // colon
		if len(req.Telemetry.Scripts) > 0 {
			overhead++
		}
		if !valid || size+overhead+n > maxTelemetryBytes || keys+1+k > maxTelemetryKeys {
			report = telemetry.Report{Data: map[string]any{"status": "error", "error": map[string]string{"message": telemetryOmitted}}}
			n, k, _ = measureTelemetry(report, 2)
		}
		if size+overhead+n > maxTelemetryBytes || keys+1+k > maxTelemetryKeys {
			req.Telemetry.Meta.Errors = []string{telemetryOmitted}
			break
		}
		size += overhead + n
		keys += 1 + k
		req.Telemetry.Scripts[name] = report
	}
	// Account for a diagnostic added after measuring the base document.
	if _, _, ok := base(); !ok {
		req.Telemetry.Scripts = map[string]telemetry.Report{}
		req.Telemetry.Meta.Errors = []string{telemetryOmitted}
	}
}

// Decode the wire representation so typed maps, nested structs, and omitted
// fields count exactly as they do in the server's JSON tree.
func measureTelemetry(value any, depth int) (size, keys int, valid bool) {
	body, err := json.Marshal(value)
	if err != nil || len(body) > maxTelemetryBytes {
		return 0, 0, false
	}
	var tree any
	if err := json.Unmarshal(body, &tree); err != nil {
		return 0, 0, false
	}
	valid = withinTelemetryLimits(tree, depth, &keys)
	return len(body), keys, valid
}

func withinTelemetryLimits(value any, depth int, keys *int) bool {
	if depth > maxDepth {
		return false
	}
	switch v := value.(type) {
	case string:
		return len(v) <= maxStringBytes
	case []any:
		if len(v) > maxArrayItems {
			return false
		}
		for _, child := range v {
			if !withinTelemetryLimits(child, depth+1, keys) {
				return false
			}
		}
	case map[string]any:
		*keys += len(v)
		if len(v) > maxObjectEntries || *keys > maxTelemetryKeys {
			return false
		}
		for key, child := range v {
			if len(key) > maxKeyBytes || !withinTelemetryLimits(child, depth+1, keys) {
				return false
			}
		}
	}
	return true
}
