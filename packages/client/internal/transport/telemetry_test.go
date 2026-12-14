package transport

import (
	"encoding/json/v2"
	"fmt"
	"strings"
	"testing"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/script"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
)

func TestBoundTelemetryRetainsHealthyReports(t *testing.T) {
	valid := strings.Repeat("é", 8192)
	reports := map[string]telemetry.Report{
		"good":     {Data: valid},
		"oversize": {Data: valid + "!"},
		"array":    {Data: make([]int, 257)},
		"deep":     {Data: [][][][][][]int{{{{{{1}}}}}}},
		"key":      {Data: map[string]int{strings.Repeat("k", 129): 1}},
	}
	req := PollRequest{Telemetry: telemetry.Payload{Scripts: reports}, SSHHostKey: "key"}
	req.boundTelemetry()
	if req.Telemetry.Scripts["good"].Data != valid || req.SSHHostKey != "key" {
		t.Fatal("lost valid data")
	}
	for _, name := range []string{"oversize", "array", "deep", "key"} {
		data, ok := req.Telemetry.Scripts[name].Data.(map[string]any)
		if !ok || data["status"] != "error" {
			t.Errorf("%s missing error report", name)
		}
	}
	if reports["oversize"].Data != valid+"!" {
		t.Fatal("mutated input map")
	}
}

func TestBoundTelemetryBudgetsEscapedKeysAndValues(t *testing.T) {
	fits := strings.Repeat("x", maxStringBytes-3) + "\x00"
	output := map[string]any{"a\x00b": fits, "a\\u0000b": "literal"}
	reports := map[string]telemetry.Report{
		"fits":    {Data: output},
		"value":   {Data: fits + "!"},
		"key":     {Data: map[string]int{strings.Repeat("a", maxKeyBytes-5) + "\x00": 1}},
		"sibling": {Data: map[string]int{"\x00": 1, strings.Repeat("\\", maxKeyBytes/2+1): 2}},
	}
	req := PollRequest{Telemetry: telemetry.Payload{Scripts: reports}}
	req.boundTelemetry()
	if data, ok := req.Telemetry.Scripts["fits"].Data.(map[string]any); !ok || data["a\x00b"] != fits {
		t.Fatal("lost the valid report")
	}
	for _, name := range []string{"value", "key", "sibling"} {
		if data, ok := req.Telemetry.Scripts[name].Data.(map[string]any); !ok || data["status"] != "error" {
			t.Errorf("expected a diagnostic for %s", name)
		}
	}
}

func TestTelemetryBudgetIncludesEncodedKeyExpansion(t *testing.T) {
	object := map[string]int{"\x00": 1, "\\": 2}
	body, err := json.Marshal(object)
	if err != nil {
		t.Fatal(err)
	}
	size, _, ok := measureTelemetry(object, 0)
	if !ok || size != len(body)+3 {
		t.Fatalf("got size %d (valid %t), want %d", size, ok, len(body)+3)
	}
}

func TestBoundTelemetryAggregate(t *testing.T) {
	req := PollRequest{}
	req.Telemetry.Scripts = map[string]telemetry.Report{}
	for i := range 6 {
		req.Telemetry.Scripts[fmt.Sprint(i)] = telemetry.Report{Data: strings.Repeat("x", 16000)}
	}
	req.Telemetry.Meta.Errors = []string{strings.Repeat("y", 16385)}
	req.ConnectionStatus.Error = strings.Repeat("z", 16385)
	req.boundTelemetry()
	if len(req.Telemetry.Meta.Errors) != 1 || req.Telemetry.Meta.Errors[0] != telemetryOmitted || req.ConnectionStatus.Error != telemetryOmitted {
		t.Fatal("oversized errors survived")
	}
	if _, ok := req.Telemetry.Scripts["0"].Data.(string); !ok {
		t.Fatal("lost first report")
	}
	if _, ok := req.Telemetry.Scripts["5"].Data.(string); ok {
		t.Fatal("aggregate limit not enforced")
	}
	if _, _, ok := measureTelemetry(req, 0); !ok {
		t.Fatal("heartbeat still too large")
	}
}

func TestBoundTelemetrySkipsInvalidNames(t *testing.T) {
	reports := map[string]telemetry.Report{strings.Repeat("!", 129): {Data: 1}, "a\x00b": {Data: 2}, "good": {Data: "ok"}}
	req := PollRequest{Telemetry: telemetry.Payload{Scripts: reports}}
	req.boundTelemetry()
	if req.Telemetry.Scripts["good"].Data != "ok" {
		t.Fatal("lost healthy report after a bad name")
	}
	if len(req.Telemetry.Scripts) != 1 || len(req.Telemetry.Meta.Errors) != 1 {
		t.Fatal("expected the invalid name to be omitted with a notice")
	}
}

func TestBoundTelemetryBudgetsServerExponentEncoding(t *testing.T) {
	runtime := script.NewRuntime(script.RuntimeConfig{})
	output, err := runtime.Execute(t.Context(), "samples.stary", "def main():\n    return {\"samples\": [[1e-7] * 240 for i in range(20)]}\n")
	if err != nil {
		t.Fatal(err)
	}
	report := script.ToReport(script.ScriptResult{Output: output, Status: script.StatusSuccess, ValidationStatus: script.ValidationValid})
	req := PollRequest{Telemetry: telemetry.Payload{Scripts: map[string]telemetry.Report{"a": report, "b": report}}}
	req.boundTelemetry()
	if req.Telemetry.Scripts["a"].Data.(map[string]any)["output"] == nil || req.Telemetry.Scripts["b"].Data.(map[string]any)["status"] != "error" {
		t.Fatal("expected one retained report and one diagnostic")
	}
	body, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	if len(strings.ReplaceAll(string(body), "1e-7", "1.0e-7")) > maxTelemetryBytes {
		t.Fatal("server encoding would exceed budget")
	}
}

func TestBoundTelemetryReservesSpaceForOmission(t *testing.T) {
	reports := map[string]telemetry.Report{}
	for name, n := range map[string]int{"a": 16384, "b": 16384, "c": 16384, "d": 15716} {
		reports[name] = script.ToReport(script.ScriptResult{Status: script.StatusSuccess, ValidationStatus: script.ValidationValid, Output: map[string]any{"text": strings.Repeat("x", n)}})
	}
	reports["e"] = script.ToReport(script.ScriptResult{Status: script.StatusSuccess, ValidationStatus: script.ValidationValid, Output: map[string]any{"temperature": 19}})
	req := PollRequest{Telemetry: telemetry.Payload{Scripts: reports}}
	req.boundTelemetry()
	if len(req.Telemetry.Meta.Errors) != 1 || req.Telemetry.Meta.Errors[0] != telemetryOmitted {
		t.Fatal("missing omission notice")
	}
	for _, name := range []string{"a", "b", "c"} {
		if req.Telemetry.Scripts[name].Data.(map[string]any)["output"] == nil {
			t.Fatalf("lost healthy report %s", name)
		}
	}
}

func TestBoundTelemetryOversizedIdentity(t *testing.T) {
	req := PollRequest{}
	req.Telemetry.Device.Identity.MACAddress = strings.Repeat("a", maxStringBytes+1)
	req.Telemetry.Scripts = map[string]telemetry.Report{"good": {Data: "ok"}}
	req.boundTelemetry()
	if req.Telemetry.Scripts["good"].Data != "ok" {
		t.Fatal("lost a healthy report when replacing oversized device metadata")
	}
	if req.Telemetry.Device.Identity.MACAddress != "" {
		t.Fatal("oversized identity survived the fallback")
	}
	if len(req.Telemetry.Meta.Errors) != 1 || req.Telemetry.Meta.Errors[0] != telemetryOmitted {
		t.Fatal("expected an omission notice in place of the oversized identity")
	}
}

func TestBoundTelemetryFullEnvelope(t *testing.T) {
	req := PollRequest{}
	req.Telemetry.Scripts = map[string]telemetry.Report{}
	id := &req.Telemetry.Device.Identity
	id.Name = strings.Repeat("a", maxStringBytes)
	id.IPAddress, id.MACAddress = id.Name, id.Name
	size, _, _ := req.fitEnvelope()
	id.UUID = strings.Repeat("b", maxTelemetryBytes-size)
	req.Telemetry.Scripts["extra"] = telemetry.Report{Data: "ok"}
	req.boundTelemetry()
	if req.Telemetry.Scripts["extra"].Data != "ok" {
		t.Fatal("lost the report when reserving space for the omission notice")
	}
	body, err := json.Marshal(req)
	if err != nil || len(body) >= maxTelemetryBytes || len(req.Telemetry.Meta.Errors) != 1 {
		t.Fatalf("omission notice overflowed the envelope (%d bytes, %v)", len(body), err)
	}
}

func TestBoundTelemetryKeyCount(t *testing.T) {
	req := PollRequest{}
	req.Telemetry.Scripts = map[string]telemetry.Report{}
	_, keys, _ := req.fitEnvelope()
	// Each report has a name and a data field in addition to its output.
	remaining := maxTelemetryKeys - keys - 2*4
	var fields map[string]int
	for i := range 4 {
		fields = map[string]int{}
		for j := range min(remaining, maxObjectEntries) {
			fields[fmt.Sprint(j)] = j
		}
		req.Telemetry.Scripts[fmt.Sprint(i)] = telemetry.Report{Data: fields}
		remaining -= len(fields)
	}
	req.boundTelemetry()
	if _, ok := req.Telemetry.Scripts["3"].Data.(map[string]int); !ok {
		t.Fatal("dropped a report at the key limit")
	}
	fields["extra"] = 1
	req.boundTelemetry()
	if _, ok := req.Telemetry.Scripts["3"].Data.(map[string]int); ok {
		t.Fatal("kept a report beyond the key limit")
	}
}

func TestBoundTelemetryReportCount(t *testing.T) {
	reports := map[string]telemetry.Report{}
	for i := range maxObjectEntries + 1 {
		reports[fmt.Sprintf("%03d", i)] = telemetry.Report{Data: 1}
		if i+1 < maxObjectEntries {
			continue
		}
		req := PollRequest{Telemetry: telemetry.Payload{Scripts: reports}}
		req.boundTelemetry()
		if len(req.Telemetry.Scripts) != maxObjectEntries || len(req.Telemetry.Meta.Errors) != i+1-maxObjectEntries {
			t.Fatalf("%d reports produced %d retained and %d errors", i+1, len(req.Telemetry.Scripts), len(req.Telemetry.Meta.Errors))
		}
	}
}
