package commands

import (
	"context"
	"errors"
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

// BatchProcessor keeps unacknowledged results between successive polls for one device.
// Its zero value is ready for use by a single poll loop.
type BatchProcessor struct {
	deviceID string
	pending  [][]transport.CommandResult
}

// ProcessBatch executes new commands and retries at most one older submission.
// Each batch keeps its own request size and timeout, even after a prolonged outage.
func (p *BatchProcessor) ProcessBatch(ctx context.Context, client BatchClient, handler Executor, uuid string, cmds []transport.CommandRequest) error {
	if p.deviceID != uuid {
		p.deviceID = uuid
		p.pending = nil
	}

	retry := len(p.pending) > 0
	var err error
	if len(cmds) > 0 {
		cmds = cmds[:min(len(cmds), MaxCommandsPerPoll)]
		ready, failures := hydratePayloads(ctx, client, uuid, cmds)
		results := append(handler.ExecuteBatch(ctx, ready), failures...)
		err = sendResults(ctx, client, uuid, results)
		if errors.Is(err, transport.ErrServiceUnavailable) {
			p.pending = append(p.pending, results)
		}
	}
	if !retry {
		return err
	}

	// Rotate failed retries so one bad batch cannot starve newer results.
	oldest := p.pending[0]
	p.pending[0] = nil
	p.pending = p.pending[1:]
	retryErr := sendResults(ctx, client, uuid, oldest)
	if retryErr != nil {
		p.pending = append(p.pending, oldest)
	}
	return errors.Join(err, retryErr)
}

func sendResults(ctx context.Context, client BatchClient, uuid string, results []transport.CommandResult) error {
	sendCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return client.SendCommandResults(sendCtx, uuid, results)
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
