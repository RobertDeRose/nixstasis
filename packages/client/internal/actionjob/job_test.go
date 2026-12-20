package actionjob

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const id = "11111111-1111-4111-8111-111111111111"

func TestJobRecovery(t *testing.T) {
	cfg := Config{Status: filepath.Join(t.TempDir(), "task.json"), Timeout: time.Hour}
	now := time.Now()
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []Config{{Status: "job.json", Timeout: time.Hour}, {Status: cfg.Status}, {Status: cfg.Status, Timeout: 25 * time.Hour}} {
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
