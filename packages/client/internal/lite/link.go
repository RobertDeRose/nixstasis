package lite

import (
	"context"
	"errors"
	"log/slog"
	"math/rand/v2"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const (
	reconnectSpread  = 30 * time.Second
	maxReconnect     = 10 * time.Minute
	stableConnection = time.Minute
)

// connection is an open socket to the Worker. It carries heartbeats and
// signals when the Worker has work. It never renews authorization by itself.
type connection interface {
	heartbeatClient
	Wake() <-chan struct{}
	Done() <-chan struct{}
	Err() error
	Close()
}

type dialer func(context.Context) (connection, error)

// keepConnected hands the poll loop one socket at a time until ctx is done.
// It never touches session state, so a slow handshake cannot delay a renewal.
func keepConnected(ctx context.Context, dial dialer, opened chan<- connection) {
	for failures := 0; ctx.Err() == nil; failures++ {
		socket, err := dial(ctx)
		if err == nil {
			since := time.Now()
			serve(ctx, socket, opened)
			if time.Since(since) >= stableConnection {
				failures = 0
			}
		} else if ctx.Err() == nil {
			slog.Warn("Lite connection failed, polling instead", "error", err)
		}
		select {
		case <-ctx.Done():
		case <-time.After(reconnectDelay(failures)):
		}
	}
}

// serve offers an open socket to the poll loop and waits for it to end.
func serve(ctx context.Context, socket connection, opened chan<- connection) {
	defer socket.Close()
	select {
	case opened <- socket:
	case <-ctx.Done():
		return
	}
	select {
	case <-socket.Done():
		slog.Info("Lite connection ended", "reason", socket.Err())
	case <-ctx.Done():
	}
}

// reconnectDelay picks a random wait from a range that doubles with each
// failure. Devices disconnected together must not all return together.
func reconnectDelay(failures int) time.Duration {
	spread := min(reconnectSpread<<min(failures, 5), maxReconnect)
	return time.Second + rand.N(spread) // #nosec G404 -- jitter does not require cryptographic randomness.
}

// via selects the open socket for a report and HTTP otherwise.
func (s *session) via(client heartbeatClient) heartbeatClient {
	if s.socket != nil {
		return s.socket
	}
	return client
}

// woken returns nil without a socket, which blocks a select case forever.
func (s *session) woken() <-chan struct{} {
	if s.socket == nil {
		return nil
	}
	return s.socket.Wake()
}

// lost returns nil without a socket, which blocks a select case forever.
func (s *session) lost() <-chan struct{} {
	if s.socket == nil {
		return nil
	}
	return s.socket.Done()
}

// disconnected returns to polling. A lost connection leaves the loss watchdog
// armed, like any other network failure. A refusal ends access at once.
func (s *session) disconnected() {
	err := s.socket.Err()
	s.socket = nil
	if !errors.Is(err, transport.ErrLiteUnavailable) {
		s.fail("device refused")
	}
}
