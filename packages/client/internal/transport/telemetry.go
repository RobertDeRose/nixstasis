package transport

import (
	"encoding/json/v2"
	"maps"
	"math"
	"slices"
	"strings"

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
	size, keys, ok := req.fitEnvelope()
	if !ok || req.fitReports(reports, size, keys) {
		return
	}

	// Budget the omission notice before choosing the final prefix.
	req.Telemetry.Meta.Errors = []string{telemetryOmitted}
	clear(req.Telemetry.Scripts)
	if size, keys, ok := req.fitEnvelope(); ok {
		req.fitReports(reports, size, keys)
	}
}

// fitEnvelope bounds the normalized document before scripts are added.
func (req *PollRequest) fitEnvelope() (size, keys int, ok bool) {
	base := func() (int, int, bool) {
		return measureTelemetry(struct {
			telemetry.Payload
			ConnectionStatus frp.ConnectionStatus `json:"connection_status"`
		}{req.Telemetry, req.ConnectionStatus}, 0)
	}
	size, keys, ok = base()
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
		size, keys, ok = base()
	}
	return size, keys, ok
}

// fitReports visits names in a stable order and reports whether every script
// could be represented, either by its output or by a per-script diagnostic.
func (req *PollRequest) fitReports(reports map[string]telemetry.Report, size, keys int) bool {
	complete := true
	for _, name := range slices.Sorted(maps.Keys(reports)) {
		if len(req.Telemetry.Scripts) == maxObjectEntries {
			return false
		}
		nameJSON, err := json.Marshal(name)
		if err != nil || len(name) > maxKeyBytes || strings.ContainsRune(name, '\x00') {
			complete = false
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
			return false
		}
		size += overhead + n
		keys += 1 + k
		req.Telemetry.Scripts[name] = report
	}
	return complete
}

// Decode the wire representation to count the fields actually sent. Budget
// for the server's re-encoding of floating-point numbers before persistence.
func measureTelemetry(value any, depth int) (size, keys int, valid bool) {
	body, err := json.Marshal(value)
	if err != nil || len(body) > maxTelemetryBytes {
		return 0, 0, false
	}
	var tree any
	if err := json.Unmarshal(body, &tree); err != nil {
		return 0, 0, false
	}
	size = len(body)
	valid = withinTelemetryLimits(tree, depth, &keys, &size)
	return size, keys, valid && size <= maxTelemetryBytes
}

func withinTelemetryLimits(value any, depth int, keys, size *int) bool {
	if depth > maxDepth {
		return false
	}
	switch v := value.(type) {
	case float64:
		*size += serverNumberPadding(v)
	case string:
		// Storage replaces each NUL byte with the three-byte U+FFFD.
		return len(v)+2*strings.Count(v, "\x00") <= maxStringBytes
	case []any:
		if len(v) > maxArrayItems {
			return false
		}
		for _, child := range v {
			if !withinTelemetryLimits(child, depth+1, keys, size) {
				return false
			}
		}
	case map[string]any:
		*keys += len(v)
		if len(v) > maxObjectEntries || *keys > maxTelemetryKeys {
			return false
		}
		if !keysFitStorage(v, size) {
			return false
		}
		for _, child := range v {
			if !withinTelemetryLimits(child, depth+1, keys, size) {
				return false
			}
		}
	}
	return true
}

// StorageJSON escapes NUL and doubles backslashes in every key of an
// affected object. JSON already encodes NUL as six bytes on the wire.
func keysFitStorage(object map[string]any, size *int) bool {
	escape := false
	for key := range object {
		if len(key) > maxKeyBytes {
			return false
		}
		escape = escape || strings.ContainsRune(key, '\x00')
	}
	if escape {
		for key := range object {
			nuls, slashes := strings.Count(key, "\x00"), strings.Count(key, "\\")
			if len(key)+5*nuls+slashes > maxKeyBytes {
				return false
			}
			*size += nuls + 2*slashes
		}
	}
	return true
}

// Go uses exponent notation outside this range. Jason can add a decimal
// point and a zero to the mantissa, e.g. 1e-7 becomes 1.0e-7.
func serverNumberPadding(value float64) int {
	magnitude := math.Abs(value)
	if magnitude != 0 && (magnitude < 1e-6 || magnitude >= 1e21) {
		return 2
	}
	return 0
}
