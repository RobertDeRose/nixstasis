package actionjob

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const id = "11111111-1111-4111-8111-111111111111"

func TestTimeoutBounds(t *testing.T) {
	status := filepath.Join(t.TempDir(), "task.json")
	for _, tt := range []struct {
		timeout time.Duration
		valid   bool
	}{
		{89 * time.Second, false},
		{90 * time.Second, true},
		{90*time.Second + time.Millisecond, false},
		{24 * time.Hour, true},
		{24*time.Hour + time.Second, false},
	} {
		cfg := Config{Status: status, Timeout: tt.timeout}
		if err := cfg.Validate(); (err == nil) != tt.valid {
			t.Errorf("timeout %v: want valid=%t, got error %v", tt.timeout, tt.valid, err)
		}
	}
}

func TestJobRecovery(t *testing.T) {
	cfg := Config{Status: filepath.Join(t.TempDir(), "task.json"), Timeout: time.Hour}
	now := time.Now()
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []Config{{Status: "job.json", Timeout: time.Hour}, {Status: cfg.Status}} {
		if bad.Validate() == nil {
			t.Fatal("invalid config accepted")
		}
	}
	job, err := cfg.Begin(id, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = cfg.Begin(id, now); err == nil {
		t.Fatal("duplicate accepted")
	}
	restored, err := cfg.Resume()
	if err != nil || restored == nil || *restored != *job {
		t.Fatal("missing saved job", err)
	}
	if got := restored.Observe(now.Add(time.Hour)); got.State != "unconfirmed" {
		t.Fatal(got)
	}
	write := func(data string) {
		t.Helper()
		if err := os.WriteFile(cfg.Status, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, data := range []string{
		`{"id":"other","state":"succeeded"}`,
		`{"id":"` + id + `","state":"failed","message":"bad\ntext"}`,
		`{"id":"` + id + `","state":"succeeded","exit_code":1}`,
		`{"id":"` + id + `","state":"succeeded","extra":"log"}`,
		strings.Repeat("x", 1025),
	} {
		write(data)
		if got := job.Observe(now); got.State != "running" {
			t.Fatal(got)
		}
	}
	write(`{"id":"` + id + `","state":"failed","message":"Upgrade failed","exit_code":100}`)
	if got := job.Observe(now.Add(2 * time.Hour)); got.State != "failed" || got.ExitCode == nil || *got.ExitCode != 100 {
		t.Fatal(got)
	}
	if err = job.Acknowledge(); err != nil {
		t.Fatal(err)
	}
	if j, err := cfg.Resume(); err != nil || j != nil {
		t.Fatal("still pending", err)
	}
}

func TestLaunchFailureStaysWithItsRequest(t *testing.T) {
	cfg := Config{Status: filepath.Join(t.TempDir(), "task.json"), Timeout: time.Hour}
	now := time.Now()
	job, err := cfg.Begin(id, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := job.RecordLaunchFailure("invalid\nmessage"); err == nil {
		t.Fatal("accepted a private diagnostic")
	}
	if err := job.RecordLaunchFailure("Launcher did not start"); err != nil {
		t.Fatal(err)
	}
	restored, err := cfg.Resume()
	if err != nil || restored == nil {
		t.Fatal("missing failed request", err)
	}
	got := restored.Observe(now.Add(2 * time.Hour))
	if got.State != "failed" || got.Message != "Launcher did not start" {
		t.Fatalf("lost failure after the job deadline: %+v", got)
	}
	if err := restored.Acknowledge(); err != nil {
		t.Fatal(err)
	}
	next, err := cfg.Begin("22222222-2222-4222-8222-222222222222", now)
	if err != nil {
		t.Fatal(err)
	}
	if err := job.RecordLaunchFailure("Old failure"); err == nil {
		t.Fatal("replaced a different request")
	}
	if saved, err := cfg.Resume(); err != nil || saved == nil || *saved != *next {
		t.Fatal("changed the next job", err)
	}
}

func TestObservePercent(t *testing.T) {
	cfg := Config{Status: filepath.Join(t.TempDir(), "task.json"), Timeout: time.Hour}
	now := time.Now()
	job, err := cfg.Begin(id, now)
	if err != nil {
		t.Fatal(err)
	}
	observe := func(state, value string) Report {
		t.Helper()
		data := fmt.Sprintf(`{"id":"%s","state":"%s","percent":%s}`, id, state, value)
		if err := os.WriteFile(cfg.Status, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
		return job.Observe(now)
	}
	for _, value := range []int{0, 53, 100} {
		got := observe("running", fmt.Sprint(value))
		if got.State != "running" || got.Percent == nil || *got.Percent != value {
			t.Fatalf("percent %d: %+v", value, got)
		}
	}
	if got := job.Observe(now.Add(time.Hour)); got.State != "unconfirmed" || got.Percent != nil {
		t.Fatal("progress extended the deadline", got)
	}
	for _, value := range []string{"-1", "101", "1.5", `"25"`, "false"} {
		if got := observe("running", value); got.Percent != nil || got.Message != "Waiting for job status" {
			t.Fatalf("invalid percent %s: %+v", value, got)
		}
	}
	for _, state := range []string{"succeeded", "failed"} {
		if got := observe(state, "100"); got.State != "running" || got.Percent != nil {
			t.Fatal("invalid terminal report", got)
		}
	}
}

func TestDirectorySyncRecovery(t *testing.T) {
	dir := t.TempDir()
	cfg := Config{Status: filepath.Join(dir, "job.json"), Timeout: time.Hour}
	failure := errors.New("directory sync failed")
	fail := func(path string) error {
		if path != dir {
			t.Fatalf("wrong directory %s", path)
		}
		return failure
	}
	job, err := cfg.begin(id, time.Now(), fail)
	if job == nil || !errors.Is(err, failure) {
		t.Fatalf("expected a failed launch with cleanup pending: %v", err)
	}
	if existing, err := cfg.Resume(); err != nil || existing == nil || existing.ID != id {
		t.Fatal("published request lost", err)
	}
	if err := job.acknowledge(fail); !errors.Is(err, failure) {
		t.Fatal("removal sync failure lost", err)
	}
	if existing, err := cfg.Resume(); err != nil || existing != nil {
		t.Fatal("request still linked", err)
	}
	if err := job.acknowledge(fail); !errors.Is(err, failure) {
		t.Fatal("sync not retried", err)
	}
	if err := job.Acknowledge(); err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.Begin(id, time.Now()); err != nil {
		t.Fatal("slot still blocked", err)
	}
}
