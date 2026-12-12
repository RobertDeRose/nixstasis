package transport

import (
	"fmt"
	"strings"
	"testing"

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

func TestBoundTelemetrySkipsInvalidNamesAndLimitsTotalKeys(t *testing.T) {
	reports := map[string]telemetry.Report{strings.Repeat("!", 129): {Data: 1}, "good": {Data: "ok"}}
	for i := range 8 {
		values := map[string]int{}
		for j := range 100 {
			values[fmt.Sprint(j)] = j
		}
		reports[fmt.Sprintf("large%d", i)] = telemetry.Report{Data: values}
	}
	req := PollRequest{Telemetry: telemetry.Payload{Scripts: reports}}
	req.boundTelemetry()
	if req.Telemetry.Scripts["good"].Data != "ok" {
		t.Fatal("lost healthy report after a bad name")
	}
	if _, _, ok := measureTelemetry(req, 0); !ok {
		t.Fatal("keys still exceed the limit")
	}
}
