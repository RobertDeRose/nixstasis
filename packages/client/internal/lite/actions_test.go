package lite

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/actionjob"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/script"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

func TestLocalActions(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "check.stary")
	file := []byte("---\nname: test\nschema: {type: object, required: [ok]}\n---\ndef main():\n    return {\"ok\": True}\n")
	if err := os.WriteFile(path, file, 0o600); err != nil {
		t.Fatal(err)
	}
	item := config.LiteAction{ID: "test", Label: "Run test", Script: path}
	runtime := script.RuntimeConfig{}
	off, err := loadActions(nil, runtime)
	if err != nil || off.catalog != nil {
		t.Fatal("must opt in")
	}
	for _, bad := range [][]config.LiteAction{
		{item, item},
		{{ID: "one", Label: "One", Type: "quick", Script: path}, {ID: "two", Label: "Two", Type: "quick", Script: path}},
		{{ID: "one", Label: "One", Type: "other", Script: path}},
		{{ID: "test", Label: "test", Script: "relative.stary"}},
		{{ID: "bad/id", Label: "test", Script: path}},
		{{ID: "test", Label: "test", Script: path + ".missing.stary"}},
	} {
		if _, err := loadActions(bad, runtime); err == nil {
			t.Error("invalid registry accepted")
		}
	}
	jobs, err := loadActions([]config.LiteAction{item}, runtime)
	if err != nil {
		t.Fatal(err)
	}
	if jobs.catalog.Items[0].Type != "menu" {
		t.Fatal("unspecified type should be a menu action")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	req := transport.ActionRequest{Action: item.ID, Revision: jobs.catalog.Revision, ID: "11111111-1111-4111-8111-111111111111", ExpiresAtMS: time.Now().Add(time.Minute).UnixMilli()}
	for _, edit := range []func(*transport.ActionRequest){
		func(r *transport.ActionRequest) { r.Action = "unlisted" },
		func(r *transport.ActionRequest) { r.Revision = "old" },
		func(r *transport.ActionRequest) { r.ID = "invalid" },
		func(r *transport.ActionRequest) { r.ExpiresAtMS = 0 },
		func(r *transport.ActionRequest) { r.ExpiresAtMS += 100000 },
	} {
		bad := req
		edit(&bad)
		jobs.receive(t.Context(), &bad)
		if jobs.done != nil {
			t.Fatal("unapproved action")
		}
	}
	jobs.receive(t.Context(), &req)
	first := jobs.done
	jobs.receive(t.Context(), &req)
	if first == nil || jobs.done != first {
		t.Fatal("job lost or repeated")
	}
	jobs.finish(<-first)
	if jobs.result.ID != req.ID || !jobs.result.Success || jobs.catalog.Revision == req.Revision {
		t.Fatalf("wrong outcome %+v", jobs.result)
	}
	jobs.receive(t.Context(), &req)
	if jobs.done != nil || jobs.result != nil {
		t.Fatal("replayed a completed request")
	}
	jobs.run[item.ID] = func(context.Context) bool { return false }
	req.Revision = jobs.catalog.Revision
	jobs.receive(t.Context(), &req)
	jobs.finish(<-jobs.done)
	if jobs.result.Success {
		t.Fatal("lost failure")
	}
}

func TestActionHeartbeatRunsStaryWithLocalPolicy(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "host")
	path := filepath.Join(dir, "read.stary")
	if err := os.WriteFile(file, []byte("local"), 0o600); err != nil {
		t.Fatal(err)
	}
	source := "---\nname: check\nschema: {type: object, required: [hostname]}\n---\ndef main():\n    return {\"hostname\": read_file(" + strconv.Quote(file) + ")}\n"
	if err := os.WriteFile(path, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, allowed := range []bool{false, true} {
		runtime := script.RuntimeConfig{}
		if allowed {
			runtime.ReadFileAllowlist = []string{file}
		}
		jobs, err := loadActions([]config.LiteAction{{ID: "read", Label: "Check hostname", Script: path}}, runtime)
		if err != nil {
			t.Fatal(err)
		}
		s := session{cfg: localConfig(), actions: jobs}
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		count := 0
		s.poll(ctx, time.Minute, fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
			count++
			if r.Actions == nil || r.Actions.Items[0].ID != "read" {
				t.Fatal("missing registration")
			}
			if count == 1 {
				return transport.LiteResponse{Action: &transport.ActionRequest{ID: testRequestID, Action: "read", Revision: r.Actions.Revision, ExpiresAtMS: time.Now().Add(30 * time.Second).UnixMilli()}}, nil
			}
			cancel()
			if r.Result == nil || r.Result.ID != testRequestID || r.Result.Success != allowed || r.Actions.Revision == jobs.catalog.Revision {
				t.Fatalf("wrong action outcome: %+v", r.Result)
			}
			return transport.LiteResponse{}, nil
		}), "device")
		cancel()
		if count != 2 {
			t.Fatal("expected result heartbeat without waiting for idle poll")
		}
	}
}

func TestQuickActionUsesLocalStaryPolicy(t *testing.T) {
	dir := t.TempDir()
	helper := filepath.Join(dir, "indicator")
	path := filepath.Join(dir, "pulse.stary")
	const source = "---\nname: pulse\nschema: {type: object, required: [requested]}\n---\ndef main():\n    exec_cmd(\"indicator\", [\"start\"])\n    return {\"requested\": True}\n"
	if err := os.WriteFile(path, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(helper, []byte("#!/bin/sh\nprintf '%s\\n' \"$1\" >> \"$0.log\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	entries := []config.LiteAction{
		{ID: "pulse", Label: "Flash LEDs", Type: "quick", Script: path},
		{ID: "other", Label: "Other action", Type: "menu", Script: path},
	}
	runtime := script.RuntimeConfig{ExecCommandAllowlist: map[string]string{"indicator": helper}}
	for _, allowed := range []bool{false, true} {
		if allowed {
			runtime.ExecArgumentAllowlist = map[string][][]string{helper: {{"start"}}}
		}
		jobs, err := loadActions(entries, runtime)
		if err != nil {
			t.Fatal(err)
		}
		if c := jobs.catalog.Items[0]; c.Type != "quick" || c.ID != "pulse" || c.Label != "Flash LEDs" {
			t.Fatalf("unexpected public choice: %+v", c)
		}
		req := transport.ActionRequest{ID: testRequestID, Revision: jobs.catalog.Revision, Action: "pulse", ExpiresAtMS: time.Now().Add(20 * time.Second).UnixMilli()}
		jobs.receive(t.Context(), &req)
		if jobs.done == nil {
			t.Fatal("registered action not dispatched")
		}
		jobs.finish(<-jobs.done)
		if jobs.result.Success != allowed {
			t.Fatalf("unexpected result with arguments allowed=%v", allowed)
		}
		jobs.receive(t.Context(), &req)
		if jobs.done != nil {
			t.Fatal("replayed action")
		}
	}
	if got, err := os.ReadFile(helper + ".log"); err != nil || string(got) != "start\n" {
		t.Fatalf("expected one local request, got %q (%v)", got, err)
	}
}

func TestAsyncRecovery(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "job.stary")
	status := filepath.Join(dir, "job.json")
	if err := os.WriteFile(path, []byte("---\nname: test\nschema: {type: object}\n---\ndef main():\n    return {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	entry := config.LiteAction{ID: "job", Label: "Start job", Script: path, Async: &actionjob.Config{Status: status, Timeout: time.Hour}}
	load := func() actionRunner {
		t.Helper()
		a, err := loadActions([]config.LiteAction{entry}, script.RuntimeConfig{})
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	a := load()
	if a.catalog.Items[0].Timeout != 3600 {
		t.Fatal("missing timeout")
	}
	req := &transport.ActionRequest{ID: testRequestID, Revision: a.catalog.Revision, Action: entry.ID, ExpiresAtMS: time.Now().Add(time.Minute).UnixMilli()}
	a.receive(t.Context(), req)
	if a.done == nil {
		t.Fatal("launcher not started")
	}
	a.finish(<-a.done)
	if a.result != nil || a.observe().State != "running" {
		t.Fatal("launcher mistaken for completion")
	}
	a = load()
	req.Revision = a.catalog.Revision
	a.receive(t.Context(), req)
	if a.done != nil || a.observe().ID != req.ID {
		t.Fatal("replayed after restart")
	}
	if err := os.WriteFile(status, []byte(`{"id":"`+req.ID+`","state":"succeeded","message":"Done","exit_code":0}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if a.observe().State != "succeeded" || a.observe().Message != "Done" {
		t.Fatal("lost final report")
	}
	a.receive(t.Context(), nil)
	if a.observe() != nil || load().job != nil {
		t.Fatal("acknowledged report not retired")
	}
}
