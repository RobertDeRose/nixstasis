package commands

import (
	"context"
	"sync"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

// Executor processes the commands whose payloads are ready.
type Executor interface {
	ExecuteBatch(context.Context, []transport.CommandRequest) []transport.CommandResult
}

// BatchClient fetches referenced payloads and accepts completed results.
type BatchClient interface {
	SendCommandResults(ctx context.Context, uuid string, results []transport.CommandResult) error
	FetchCommandPayload(ctx context.Context, uuid, ref string) (*transport.CommandPayload, error)
}

// BatchProcessor retains at most one result batch for a single poll loop.
type BatchProcessor struct {
	deviceID string
	pending  []transport.CommandResult
}

// HasPendingResults tells the heartbeat to pause command claims for this device.
func (p *BatchProcessor) HasPendingResults(uuid string) bool {
	return p.deviceID == uuid && len(p.pending) != 0
}

// ProcessBatch retries saved results or executes the commands from a fresh heartbeat.
// The server leaves new commands queued while a submission is pending.
func (p *BatchProcessor) ProcessBatch(ctx context.Context, client BatchClient, handler Executor, uuid string, cmds []transport.CommandRequest) error {
	if p.deviceID != uuid {
		p.deviceID, p.pending = uuid, nil
	}

	results := p.pending
	if len(results) == 0 {
		if len(cmds) == 0 {
			return nil
		}
		cmds = cmds[:min(len(cmds), MaxCommandsPerPoll)]
		ready, failures := hydratePayloads(ctx, client, uuid, cmds)
		results = append(handler.ExecuteBatch(ctx, ready), failures...)
	}

	sendCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	err := client.SendCommandResults(sendCtx, uuid, results)
	if err == nil {
		p.pending = nil
	} else if transport.RetryableResultError(err) {
		p.pending = results
	}
	return err
}

// Ready commands and failures each preserve their input order.
func hydratePayloads(ctx context.Context, fetcher BatchClient, uuid string, cmds []transport.CommandRequest) ([]transport.CommandRequest, []transport.CommandResult) {
	type payloadHydrationResult struct {
		cmd     transport.CommandRequest
		failure *transport.CommandResult
	}

	const maxConcurrentPayloadFetches = 8

	results := make([]payloadHydrationResult, len(cmds))
	jobs := make(chan int, len(cmds))
	workerCount := min(maxConcurrentPayloadFetches, len(cmds))
	var wg sync.WaitGroup

	for range workerCount {
		wg.Go(func() {
			for idx := range jobs {
				cmd := cmds[idx]
				result := payloadHydrationResult{cmd: cmd}

				if cmd.PayloadRef == "" || cmd.Payload != nil {
					results[idx] = result
					continue
				}

				if err := transport.ValidatePayloadRef(cmd.PayloadRef); err != nil {
					failure := failureResult(cmd.CommandID, "invalid_payload_ref: "+err.Error())
					result.failure = &failure
					results[idx] = result
					continue
				}

				fetchCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				payload, err := fetcher.FetchCommandPayload(fetchCtx, uuid, cmd.PayloadRef)
				cancel()
				if err != nil {
					failure := failureResult(cmd.CommandID, "payload_fetch_failed: "+err.Error())
					result.failure = &failure
					results[idx] = result
					continue
				}

				cmd.Payload = payload
				result.cmd = cmd
				results[idx] = result
			}
		})
	}

	// A failed fetch still consumes the ID. Decide this before workers
	// run so a later occurrence can never replace the first command.
	seen := make(commandIDs, len(cmds))
	for idx, cmd := range cmds {
		if failure := seen.check(cmd.CommandID); failure != nil {
			results[idx].failure = failure
			continue
		}
		jobs <- idx
	}
	close(jobs)
	wg.Wait()

	ready := make([]transport.CommandRequest, 0, len(cmds))
	failures := make([]transport.CommandResult, 0)
	for _, result := range results {
		if result.failure != nil {
			failures = append(failures, *result.failure)
			continue
		}
		ready = append(ready, result.cmd)
	}

	return ready, failures
}
