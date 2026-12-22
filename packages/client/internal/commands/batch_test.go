package commands

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"reflect"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

type fakeCommandHandler struct {
	called   bool
	commands []transport.CommandRequest
	results  []transport.CommandResult
}

func (f *fakeCommandHandler) ExecuteBatch(_ context.Context, commands []transport.CommandRequest) []transport.CommandResult {
	f.called = true
	f.commands = commands
	return f.results
}

type fakeCommandClient struct {
	fakePayloadFetcher
	posts   [][]transport.CommandResult
	sendErr error
	called  bool
	results []transport.CommandResult
}

type fakePayloadFetcher struct {
	delay       time.Duration
	inFlight    atomic.Int64
	maxInFlight atomic.Int64
}

func (f *fakeCommandClient) SendCommandResults(_ context.Context, _ string, results []transport.CommandResult) error {
	f.called = true
	f.results = results
	f.posts = append(f.posts, results)
	return f.sendErr
}

func (f *fakePayloadFetcher) FetchCommandPayload(ctx context.Context, _ string, ref string) (*transport.CommandPayload, error) {
	current := f.inFlight.Add(1)
	defer f.inFlight.Add(-1)
	for {
		maxInFlight := f.maxInFlight.Load()
		if current <= maxInFlight || f.maxInFlight.CompareAndSwap(maxInFlight, current) {
			break
		}
	}

	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(f.delay):
		return &transport.CommandPayload{Data: ref}, nil
	}
}

func TestGivenCommands_WhenHandleCommandResponses_ThenResultsSent(t *testing.T) {
	handler := &fakeCommandHandler{
		results: []transport.CommandResult{
			{CommandID: "cmd-1", Status: transport.CommandStatusOK},
		},
	}
	client := &fakeCommandClient{}
	batch := []transport.CommandRequest{{CommandID: "cmd-1", Type: "list_scripts"}}

	if err := new(BatchProcessor).ProcessBatch(context.Background(), client, handler, "device-1", batch); err != nil {
		t.Fatalf("expected no error, got %v", err)
	}
	if !handler.called {
		t.Fatalf("expected handler to be called")
	}
	if !client.called {
		t.Fatalf("expected client to be called")
	}
	if len(client.results) != 1 || client.results[0].CommandID != "cmd-1" {
		t.Fatalf("unexpected results: %+v", client.results)
	}
}

func TestGivenDeferredRunScriptCommand_WhenHandleCommandResponses_ThenHydratesBeforeExecution(t *testing.T) {
	handler := &fakeCommandHandler{
		results: []transport.CommandResult{{CommandID: "cmd-script", Status: transport.CommandStatusOK}},
	}
	client := &fakeCommandClient{}
	batch := []transport.CommandRequest{{
		CommandID:  "cmd-script",
		Type:       "run_script",
		PayloadRef: "script-payload",
	}}

	if err := new(BatchProcessor).ProcessBatch(context.Background(), client, handler, "device-1", batch); err != nil {
		t.Fatalf("expected deferred run_script handling to succeed, got %v", err)
	}
	if len(handler.commands) != 1 {
		t.Fatalf("expected one hydrated command, got %+v", handler.commands)
	}
	if handler.commands[0].PayloadRef != "script-payload" {
		t.Fatalf("payload ref = %q", handler.commands[0].PayloadRef)
	}
	if handler.commands[0].Payload == nil || handler.commands[0].Payload.Data != "script-payload" {
		t.Fatalf("expected hydrated payload, got %+v", handler.commands[0].Payload)
	}
}

func TestHydrateCommandPayloadsUsesBoundedParallelism(t *testing.T) {
	fetcher := &fakeCommandClient{fakePayloadFetcher: fakePayloadFetcher{delay: 20 * time.Millisecond}}
	cmds := make([]transport.CommandRequest, 12)
	for i := range cmds {
		cmds[i] = transport.CommandRequest{
			CommandID:  fmt.Sprintf("cmd-%d", i),
			PayloadRef: fmt.Sprintf("payload-%d", i),
		}
	}

	ready, failures := hydratePayloads(context.Background(), fetcher, "device-1", cmds)
	if len(failures) != 0 {
		t.Fatalf("expected no failures, got %+v", failures)
	}
	if len(ready) != len(cmds) {
		t.Fatalf("expected %d ready commands, got %d", len(cmds), len(ready))
	}
	if got := fetcher.maxInFlight.Load(); got < 2 || got > 8 {
		t.Fatalf("expected bounded parallel fetches between 2 and 8, got %d", got)
	}
}

func TestProcessBatchCapsBeforeFetchingAndReportsInvalidReferences(t *testing.T) {
	client := &fakeCommandClient{}
	handler := &fakeCommandHandler{}
	batch := make([]transport.CommandRequest, MaxCommandsPerPoll+1)
	for i := range batch {
		batch[i].CommandID = fmt.Sprint(i)
	}
	batch[0] = transport.CommandRequest{CommandID: "bad", PayloadRef: "bad ref"}
	batch[MaxCommandsPerPoll] = transport.CommandRequest{CommandID: "extra", PayloadRef: "extra"}
	if err := new(BatchProcessor).ProcessBatch(context.Background(), client, handler, "device", batch); err != nil {
		t.Fatal(err)
	}
	if len(handler.commands) != MaxCommandsPerPoll-1 || client.maxInFlight.Load() != 0 {
		t.Fatal("fetched an invalid or out-of-batch payload")
	}
	if len(client.results) != 1 || client.results[0].CommandID != "bad" || client.results[0].Status != transport.CommandStatusFailed {
		t.Fatalf("unexpected failures: %+v", client.results)
	}
}

func TestFailedFetchConsumesCommandID(t *testing.T) {
	client := &fakeCommandClient{}
	handler := &fakeCommandHandler{}
	batch := []transport.CommandRequest{
		{CommandID: "repeat", PayloadRef: "invalid ref"},
		{CommandID: "repeat", Type: "list_scripts"},
		{CommandID: "repeat", PayloadRef: "another"},
	}
	if err := new(BatchProcessor).ProcessBatch(t.Context(), client, handler, "device", batch); err != nil {
		t.Fatal(err)
	}
	if len(handler.commands) != 0 || client.maxInFlight.Load() != 0 || len(client.results) != 3 {
		t.Fatalf("duplicate reached fetch or execution: %+v", client.results)
	}
	for _, result := range client.results[1:] {
		if result.Error != "duplicate_command_id" {
			t.Errorf("unexpected duplicate result: %+v", result)
		}
	}
}

func TestProcessBatchRetriesInterruptedSubmissions(t *testing.T) {
	for _, cause := range []error{transport.HTTPStatusError(http.StatusServiceUnavailable), context.DeadlineExceeded, io.ErrUnexpectedEOF, &net.OpError{Op: "write", Err: syscall.ECONNRESET}} {
		var processor BatchProcessor
		client := &fakeCommandClient{sendErr: fmt.Errorf("submit: %w", cause)}
		handler := &fakeCommandHandler{results: []transport.CommandResult{{CommandID: "first", Status: transport.CommandStatusOK}}}
		batch := []transport.CommandRequest{{CommandID: "first"}, {CommandID: "second", PayloadRef: "invalid ref"}}
		if err := processor.ProcessBatch(t.Context(), client, handler, "device", batch); !errors.Is(err, cause) {
			t.Fatalf("got %v, want %v", err, cause)
		}
		client.sendErr = nil
		handler.called = false
		for range 2 {
			if err := processor.ProcessBatch(t.Context(), client, handler, "device", nil); err != nil {
				t.Fatal(err)
			}
		}
		if handler.called || len(client.posts) != 2 || len(client.posts[0]) != 2 || !reflect.DeepEqual(client.posts[0], client.posts[1]) {
			t.Errorf("after %v: reran = %t, posts = %+v", cause, handler.called, client.posts)
		}
	}
}

func TestProcessBatchReleasesSavedResultsOnTerminalRejection(t *testing.T) {
	var processor BatchProcessor
	client := &fakeCommandClient{sendErr: transport.HTTPStatusError(http.StatusServiceUnavailable)}
	handler := &fakeCommandHandler{results: []transport.CommandResult{{CommandID: "first"}}}
	process := func(cmds ...transport.CommandRequest) error {
		return processor.ProcessBatch(t.Context(), client, handler, "device", cmds)
	}
	if err := process(transport.CommandRequest{CommandID: "first"}); err == nil || !processor.HasPendingResults("device") {
		t.Fatalf("first submission was not retained: %v", err)
	}

	client.sendErr = transport.HTTPStatusError(http.StatusRequestEntityTooLarge)
	handler.called = false
	if err := process(); !errors.Is(err, client.sendErr) || handler.called || processor.HasPendingResults("device") {
		t.Fatalf("retry error = %v, executed = %t, still pending = %t", err, handler.called, processor.HasPendingResults("device"))
	}

	client.sendErr = nil
	handler.results = []transport.CommandResult{{CommandID: "next"}}
	if err := process(transport.CommandRequest{CommandID: "next"}); err != nil || !handler.called || client.results[0].CommandID != "next" {
		t.Fatalf("next command blocked: %v, results = %+v", err, client.results)
	}
}

func TestProcessBatchDoesNotRetryOtherErrorsOrSwitchDevices(t *testing.T) {
	for _, tc := range []struct {
		err        error
		nextDevice string
	}{
		{errors.New("permanent failure"), "device"},
		{context.Canceled, "device"},
		{transport.HTTPStatusError(http.StatusServiceUnavailable), "other"},
	} {
		var processor BatchProcessor
		client := &fakeCommandClient{sendErr: tc.err}
		handler := &fakeCommandHandler{results: []transport.CommandResult{{CommandID: "c1"}}}
		err := processor.ProcessBatch(t.Context(), client, handler, "device", []transport.CommandRequest{{CommandID: "c1"}})
		if !errors.Is(err, tc.err) {
			t.Fatalf("got %v, want %v", err, tc.err)
		}
		if err := processor.ProcessBatch(t.Context(), client, handler, tc.nextDevice, nil); err != nil || len(client.posts) != 1 {
			t.Fatalf("unexpected retry on %s: %v, posts = %+v", tc.nextDevice, err, client.posts)
		}
	}
}
