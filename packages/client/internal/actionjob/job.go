// Package actionjob tracks a local background task independently of its launcher
// and transport. The launcher and job share a private, durable state directory.
package actionjob

import (
	"encoding/json/v2"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"syscall"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/durable"
)

// Config binds one local action to a status file and an observation deadline.
type Config struct {
	Status  string        `mapstructure:"status"`
	Timeout time.Duration `mapstructure:"timeout"`
}

// Report is the only data published from a job. Never forward process output.
type Report struct {
	ID       string `json:"id"`
	State    string `json:"state"`
	Message  string `json:"message,omitempty"`
	Percent  *int   `json:"percent,omitempty"` // Whole percent while running. Zero is measurable.
	ExitCode *int   `json:"exit_code,omitempty"`
}

// Job identifies an outstanding request, including across poller restarts.
type Job struct {
	ID            string `json:"id"`
	Deadline      int64  `json:"deadline"`
	LaunchFailure string `json:"launch_failure,omitempty"`
	status        string
}

var (
	publicMessage = regexp.MustCompile(`^[A-Za-z0-9 .,:()/_+-]{0,96}$`)
	requestID     = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
)

// Validate checks the JSON path and whole-second timeout. The action registry checks path uniqueness.
func (c Config) Validate() error {
	if !filepath.IsAbs(c.Status) || filepath.Clean(c.Status) != c.Status || filepath.Ext(c.Status) != ".json" ||
		c.Timeout < 90*time.Second || c.Timeout > 24*time.Hour || c.Timeout%time.Second != 0 {
		return errors.New("invalid async status path or timeout")
	}
	return nil
}

// read rejects links, devices, pipes and oversized or unrecognized fields.
func read(path string, dst any) error {
	// #nosec G304 -- Only the administrator-configured local path or its fixed sidecar.
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return errors.New("invalid action job file")
	}
	data, err := io.ReadAll(io.LimitReader(f, 1025))
	if err != nil || len(data) > 1024 {
		return errors.New("invalid action job size")
	}
	return json.Unmarshal(data, dst, json.RejectUnknownMembers(true))
}

// Resume recovers a pending job without starting it again.
func (c Config) Resume() (*Job, error) {
	j := &Job{status: c.Status}
	err := read(c.Status+".request", j)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil || !requestID.MatchString(j.ID) || j.Deadline <= 0 || !publicMessage.MatchString(j.LaunchFailure) {
		return nil, errors.New("invalid action request file")
	}
	return j, nil
}

// Begin durably publishes a request before launch. On error, do not launch.
// A non-nil job still owns the link and must be acknowledged after reporting failure.
func (c Config) Begin(id string, now time.Time) (*Job, error) {
	return c.begin(id, now, durable.SyncDir)
}

func (c Config) begin(id string, now time.Time, syncDir func(string) error) (*Job, error) {
	if !requestID.MatchString(id) {
		return nil, errors.New("invalid job ID")
	}
	j := &Job{ID: id, Deadline: now.Add(c.Timeout).UnixMilli(), status: c.Status}
	if err := j.writeRequest(os.Link); err != nil {
		return nil, err
	}
	return j, syncDir(filepath.Dir(c.Status))
}

// RecordLaunchFailure saves a known failure only when the launcher was never invoked.
func (j *Job) RecordLaunchFailure(message string) error {
	if message == "" || !publicMessage.MatchString(message) {
		return errors.New("invalid launch failure message")
	}
	failed := *j
	failed.LaunchFailure = message
	err := failed.writeRequest(func(tmp, path string) error {
		if err := j.checkRequest(path); err != nil {
			return err
		}
		return os.Rename(tmp, path)
	})
	if err != nil {
		return err
	}
	j.LaunchFailure = message
	return durable.SyncDir(filepath.Dir(j.status))
}

// checkRequest guards both replacement and removal against a different job.
func (j *Job) checkRequest(path string) error {
	var stored Job
	if err := read(path, &stored); err != nil {
		return err
	}
	if stored.ID != j.ID || stored.Deadline != j.Deadline {
		return errors.New("action request changed")
	}
	return nil
}

// writeRequest stages a synced file for exclusive creation or atomic replacement.
func (j *Job) writeRequest(publish func(string, string) error) error {
	data, err := json.Marshal(j)
	if err != nil {
		return err
	}
	dir := filepath.Dir(j.status)
	f, err := os.CreateTemp(dir, ".job-*")
	if err != nil {
		return err
	}
	defer func() {
		if removeErr := os.Remove(f.Name()); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			slog.Warn("Could not remove action request temporary file", "error", removeErr)
		}
	}()
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if err := errors.Join(err, f.Close()); err != nil {
		return err
	}
	return publish(f.Name(), j.status+".request")
}

// validFields bounds the optional public fields before the poller forwards them.
func (r Report) validFields() bool {
	return publicMessage.MatchString(r.Message) &&
		(r.Percent == nil || (r.State == "running" && *r.Percent >= 0 && *r.Percent <= 100)) &&
		(r.ExitCode == nil || (*r.ExitCode >= 0 && *r.ExitCode <= 255))
}

// Observe never treats a missing, stale or malformed status as success.
// Check for a terminal result first in case connectivity returned after expiry.
func (j *Job) Observe(now time.Time) Report {
	if j.LaunchFailure != "" {
		return Report{ID: j.ID, State: "failed", Message: j.LaunchFailure}
	}
	var r Report
	if read(j.status, &r) == nil && r.ID == j.ID && r.validFields() {
		switch r.State {
		case "succeeded":
			if r.ExitCode == nil || *r.ExitCode == 0 {
				return r
			}
		case "failed":
			return r
		case "running":
			if r.ExitCode == nil && now.UnixMilli() < j.Deadline {
				return r
			}
		}
	}
	if now.UnixMilli() >= j.Deadline {
		return Report{ID: j.ID, State: "unconfirmed"}
	}
	return Report{ID: j.ID, State: "running", Message: "Waiting for job status"}
}

// Acknowledge releases only the matching job after a successful heartbeat.
func (j *Job) Acknowledge() error {
	return j.acknowledge(durable.SyncDir)
}

func (j *Job) acknowledge(syncDir func(string) error) error {
	path := j.status + ".request"
	err := j.checkRequest(path)
	if err == nil {
		err = os.Remove(path)
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	// Retry the directory sync even when a previous attempt already unlinked the file.
	return syncDir(filepath.Dir(path))
}
