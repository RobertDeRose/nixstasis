package lite

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"testing/synctest"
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
	if first == nil || jobs.done != first || jobs.available() != nil {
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

func TestAsyncRequestMustBeSavedBeforeLaunch(t *testing.T) {
	const action = "start"
	cfg := actionjob.Config{Status: filepath.Join(t.TempDir(), "missing", "job.json"), Timeout: time.Hour}
	a := actionRunner{
		catalog: &transport.ActionCatalog{Revision: "initial"},
		begin:   map[string]beginJob{action: cfg.Begin},
		run:     map[string]func(context.Context) bool{action: func(context.Context) bool { return true }},
	}
	a.receive(t.Context(), &transport.ActionRequest{
		ID: testRequestID, Action: action, Revision: a.catalog.Revision,
		ExpiresAtMS: time.Now().Add(time.Minute).UnixMilli(),
	})
	if got := a.observe(); a.done != nil || got == nil || got.ID != testRequestID || got.State != "failed" {
		t.Fatalf("expected failure before launch, got %+v", got)
	}
}

func TestAsyncPersistenceConsumesGrant(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cfg := actionjob.Config{Status: filepath.Join(t.TempDir(), "job.json"), Timeout: time.Hour}
		req := &transport.ActionRequest{
			ID: testRequestID, Action: "start", Revision: "initial",
			ExpiresAtMS: time.Now().Add(30 * time.Second).UnixMilli(),
		}
		a := actionRunner{
			catalog: &transport.ActionCatalog{Revision: req.Revision},
			begin: map[string]beginJob{req.Action: func(id string, now time.Time) (*actionjob.Job, error) {
				job, err := cfg.Begin(id, now)
				time.Sleep(30 * time.Second)
				return job, err
			}},
			run: map[string]func(context.Context) bool{req.Action: func(context.Context) bool {
				t.Error("launched after grant expiry")
				return true
			}},
		}
		a.receive(t.Context(), req)
		if a.done != nil || a.job == nil || a.available() != nil {
			t.Fatal("expected a saved request awaiting failure acknowledgement")
		}
		if got := a.observe(); got == nil || got.ID != req.ID || got.State != "failed" {
			t.Fatalf("expected a pre-launch failure, got %+v", got)
		}
		a.receive(t.Context(), nil)
		if job, err := cfg.Resume(); err != nil || job != nil || a.available() == nil || a.catalog.Revision == req.Revision {
			t.Fatalf("request not retired after acknowledgement: %v", err)
		}

		// A fresh request that survives the same sync has only one second left.
		req.ID = "351831e6-08a7-49c8-94df-85da7fe4e1d6"
		req.Revision = a.catalog.Revision
		req.ExpiresAtMS = time.Now().Add(31 * time.Second).UnixMilli()
		a.run[req.Action] = func(ctx context.Context) bool {
			deadline, ok := ctx.Deadline()
			return ok && deadline.UnixMilli() == req.ExpiresAtMS
		}
		a.receive(t.Context(), req)
		if a.done == nil || !(<-a.done).Success {
			t.Fatal("launcher did not receive the remaining grant")
		}
	})
}

func TestPollShutdownDuringLaunch(t *testing.T) {
	for _, phase := range []string{"persisting", "invoked"} {
		t.Run(phase, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				entry, load := asyncActionFixture(t, 24*time.Hour)
				s := session{cfg: localConfig(), actions: load()}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				if phase == "persisting" {
					s.actions.begin[entry.ID] = func(id string, now time.Time) (*actionjob.Job, error) {
						job, err := entry.Async.Begin(id, now)
						cancel()
						return job, err
					}
				}
				// An invoked launcher may still be running when the poller exits.
				release := make(chan struct{})
				defer close(release)
				s.actions.run[entry.ID] = func(context.Context) bool {
					if phase == "persisting" {
						t.Error("launched after cancellation")
					}
					cancel()
					<-release
					return false
				}
				s.poll(ctx, time.Minute, fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
					if r.Actions == nil {
						t.Fatal("expected the initial catalog")
					}
					return transport.LiteResponse{Action: &transport.ActionRequest{
						ID: testRequestID, Action: entry.ID, Revision: r.Actions.Revision,
						ExpiresAtMS: time.Now().Add(30 * time.Second).UnixMilli(),
					}}, nil
				}), "device")
				restarted := load()
				if phase == "invoked" {
					if got := restarted.observe(); got == nil || got.State != "running" || restarted.available() != nil {
						t.Fatalf("lost a potentially running job: %+v", got)
					}
					return
				}
				assertSkippedJobRecovery(t, entry, restarted)
			})
		})
	}
}

func TestSkippedLauncherReleasesJobAfterAcknowledgement(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		entry, load := asyncActionFixture(t, 24*time.Hour)
		s := session{cfg: localConfig(), actions: load()}
		initial := s.actions.catalog.Revision
		job, err := entry.Async.Begin(testRequestID, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		s.actions.job = job

		// Model a launcher scheduled only after the last millisecond of the grant.
		ctx, cancel := context.WithTimeout(t.Context(), time.Millisecond)
		defer cancel()
		<-ctx.Done()
		s.actions.launch(ctx, job.ID, time.Now(), func(context.Context) bool {
			t.Error("expired launcher was invoked")
			return false
		})
		if s.actions.available() != nil || s.actions.catalog.Revision == initial {
			t.Fatal("expected a new revision withheld until acknowledgement")
		}
		// Lose the first report, then reload from disk before the Worker acknowledges it.
		var first actionjob.Report
		s.heartbeat(t.Context(), fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
			if r.Progress == nil || r.Progress.ID != job.ID || r.Progress.State != "failed" {
				t.Fatalf("expected failure before launch, got %+v", r.Progress)
			}
			first = *r.Progress
			return transport.LiteResponse{}, transport.ErrLiteUnavailable
		}), "device")
		if restored := assertSkippedJobRecovery(t, entry, load()); restored != first {
			t.Fatalf("report changed across restart: %+v", restored)
		}
	})
}

func assertSkippedJobRecovery(t *testing.T, entry config.LiteAction, actions actionRunner) actionjob.Report {
	t.Helper()
	s := session{cfg: localConfig(), actions: actions}
	var restored actionjob.Report
	s.heartbeat(t.Context(), fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
		if r.Actions != nil || r.Progress == nil || r.Progress.ID != testRequestID || r.Progress.State != "failed" {
			t.Fatalf("expected only the saved failure after restart, got %+v", r.Progress)
		}
		restored = *r.Progress
		return transport.LiteResponse{}, nil
	}), "device")
	a := &s.actions
	if saved, err := entry.Async.Resume(); err != nil || saved != nil || a.available() == nil {
		t.Fatalf("skipped request survived acknowledgement: %v", err)
	}
	a.receive(t.Context(), &transport.ActionRequest{
		ID: "351831e6-08a7-49c8-94df-85da7fe4e1d6", Action: entry.ID, Revision: a.catalog.Revision,
		ExpiresAtMS: time.Now().Add(30 * time.Second).UnixMilli(),
	})
	if a.done == nil || !(<-a.done).Success {
		t.Fatal("next job could not start")
	}
	return restored
}

func TestFailedLauncherKeepsRunningJob(t *testing.T) {
	dir := t.TempDir()
	helper := filepath.Join(dir, "helper")
	path := filepath.Join(dir, "launch.stary")
	status := filepath.Join(dir, "status.json")
	write := "#!/bin/sh\necho '{\"id\":\"" + testRequestID + "\",\"state\":\"running\",\"percent\":34}' > status.json\n"
	if err := os.WriteFile(helper, []byte(write), 0o700); err != nil {
		t.Fatal(err)
	}
	// The helper starts before output validation rejects the missing field.
	source := "---\nname: start\nschema: {type: object, required: [accepted]}\n---\ndef main():\n    exec_cmd(\"start\")\n    return {}\n"
	if err := os.WriteFile(path, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := actionjob.Config{Status: status, Timeout: time.Hour}
	entry := config.LiteAction{ID: "start", Label: "Start", Script: path, Async: &cfg}
	a, err := loadActions([]config.LiteAction{entry}, script.RuntimeConfig{
		ExecWorkDir: dir, ExecCommandAllowlist: map[string]string{"start": helper},
	})
	if err != nil {
		t.Fatal(err)
	}
	req := transport.ActionRequest{
		ID: testRequestID, Action: entry.ID, Revision: a.catalog.Revision,
		ExpiresAtMS: time.Now().Add(time.Minute).UnixMilli(),
	}
	a.receive(t.Context(), &req)
	if a.done == nil {
		t.Fatal("launcher not started")
	}
	result := <-a.done
	if result.Success {
		t.Fatal("expected output validation failure")
	}
	a.finish(result)
	if got := a.observe(); got == nil || got.State != "running" || got.Percent == nil || *got.Percent != 34 {
		t.Fatalf("lost job status: %+v", got)
	}
	req.ID, req.Revision = "351831e6-08a7-49c8-94df-85da7fe4e1d6", a.catalog.Revision
	a.receive(t.Context(), &req)
	restored, err := cfg.Resume()
	if err != nil || restored == nil || a.done != nil || restored.Observe(time.Now()).ID != testRequestID {
		t.Fatalf("running job released or replaced: %v", err)
	}
}

func asyncActionFixture(t *testing.T, timeout time.Duration) (config.LiteAction, func() actionRunner) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "job.stary")
	status := filepath.Join(dir, "job.json")
	if err := os.WriteFile(path, []byte("---\nname: test\nschema: {type: object}\n---\ndef main():\n    return {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	entry := config.LiteAction{ID: "job", Label: "Start job", Script: path, Async: &actionjob.Config{Status: status, Timeout: timeout}}
	return entry, func() actionRunner {
		t.Helper()
		a, err := loadActions([]config.LiteAction{entry}, script.RuntimeConfig{})
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
}

func TestAsyncRecovery(t *testing.T) {
	entry, load := asyncActionFixture(t, time.Hour)
	status := entry.Async.Status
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
	if a.available() != nil {
		t.Fatal("advertised a slot before acknowledgement")
	}
	// A different owner's request must survive cleanup and keep the slot closed.
	request := status + ".request"
	if err := os.Rename(request, request+".saved"); err != nil {
		t.Fatal(err)
	}
	other, err := entry.Async.Begin("351831e6-08a7-49c8-94df-85da7fe4e1d6", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	a.receive(t.Context(), nil)
	if a.available() != nil || a.observe().State != "succeeded" || load().job.ID != other.ID {
		t.Fatal("released a mismatched request or lost the final report")
	}
	if err := os.Rename(request+".saved", request); err != nil {
		t.Fatal(err)
	}
	a.receive(t.Context(), nil)
	if a.available() == nil || a.observe() != nil || load().job != nil {
		t.Fatal("acknowledged report not retired")
	}
}

func TestHeartbeatWaitsForJobCleanup(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "jobs")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := actionjob.Config{Status: filepath.Join(dir, "task.json"), Timeout: time.Hour}
	job, err := cfg.Begin(testRequestID, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	final := &actionjob.Report{ID: testRequestID, State: "succeeded"}
	s := session{cfg: localConfig(), actions: actionRunner{job: job, progress: final, catalog: &transport.ActionCatalog{Revision: "next"}}}
	feedback := fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
		if r.Progress != final || r.Actions != nil {
			t.Fatal("expected only the outstanding final report")
		}
		return transport.LiteResponse{}, nil
	})
	// Simulate temporary loss of the state directory during acknowledgement.
	if err := os.Rename(dir, dir+".offline"); err != nil {
		t.Fatal(err)
	}
	s.heartbeat(t.Context(), feedback, "device")
	if err := os.Rename(dir+".offline", dir); err != nil {
		t.Fatal(err)
	}
	s.heartbeat(t.Context(), feedback, "device")
	s.heartbeat(t.Context(), fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
		if r.Progress != nil || r.Actions == nil || r.Actions.Revision != "next" {
			t.Fatal("catalog not restored after cleanup")
		}
		return transport.LiteResponse{}, nil
	}), "device")
}
