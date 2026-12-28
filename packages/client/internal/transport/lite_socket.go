package transport

import (
	"context"
	"crypto/tls"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	liteHandshakeTimeout = 10 * time.Second
	// The Worker's runtime answers protocol pings without waking or billing its object.
	litePingInterval = 30 * time.Second
	liteSilenceLimit = 75 * time.Second
	// liteCloseStatus is added to an HTTP error status to form a WebSocket close code.
	liteCloseStatus = 4000
)

var errLiteMessage = errors.New("invalid Lite message")

// LiteSocket carries Lite heartbeats over one connection, one at a time. The
// Worker also uses it to ask for a heartbeat. An open socket authorizes nothing.
type LiteSocket struct {
	conn *websocket.Conn
	wake chan struct{}
	done chan struct{}
	err  error // Set before done closes.

	mu    sync.Mutex
	reply chan<- jsontext.Value // Receives the reply to the current heartbeat, if any.
}

// OpenLiteSocket connects with the runtime credential under the same URL and
// certificate policy as other API requests. It supports HTTP and SOCKS5 proxies.
// ctx limits only the handshake. The caller must close the socket.
func (c *Client) OpenLiteSocket(ctx context.Context, id string) (*LiteSocket, error) {
	if !c.validLiteDevice(id) {
		return nil, errors.New("invalid Lite device credentials")
	}
	shared, ok := c.httpClient.Transport.(*http.Transport)
	if !ok {
		return nil, errors.New("unsupported transport for a Lite socket")
	}
	endpoint, err := url.Parse(c.baseURL)
	if err != nil {
		return nil, errors.New("invalid Lite API URL")
	}
	endpoint = endpoint.JoinPath("api/v1/devices", id, "socket")
	endpoint.Scheme = map[string]string{"https": "wss", "http": "ws"}[endpoint.Scheme]
	policy := shared.Clone()
	secure := policy.TLSClientConfig
	if secure == nil {
		secure = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	// The shared transport also offers HTTP/2, which cannot carry this upgrade.
	secure.NextProtos = []string{"http/1.1"}
	dialer := websocket.Dialer{
		Proxy: policy.Proxy, NetDialContext: policy.DialContext, TLSClientConfig: secure,
		HandshakeTimeout: liteHandshakeTimeout,
	}
	conn, response, err := dialer.DialContext(ctx, endpoint.String(), http.Header{"Authorization": {"Bearer " + c.apiKey}})
	if response != nil {
		defer func() { _ = response.Body.Close() }()
	}
	if err != nil {
		if response != nil && errors.Is(err, websocket.ErrBadHandshake) {
			return nil, liteRequestError("Lite connection refused", HTTPStatusError(response.StatusCode))
		}
		return nil, ErrLiteUnavailable
	}
	s := &LiteSocket{conn: conn, wake: make(chan struct{}, 1), done: make(chan struct{})}
	conn.SetReadLimit(maxAPIResponseBytes)
	conn.SetPongHandler(func(string) error { return s.heard() })
	go s.read()
	go s.ping()
	return s, nil
}

// Wake receives a value when the Worker asks for a heartbeat. Requests that
// arrive before the poller reads one are combined.
func (s *LiteSocket) Wake() <-chan struct{} { return s.wake }

// Done is closed when the connection ends.
func (s *LiteSocket) Done() <-chan struct{} { return s.done }

// Err reports why the connection ended, after Done is closed. It matches
// ErrLiteUnavailable unless the Worker refused the device or broke the protocol.
func (s *LiteSocket) Err() error { return s.err }

// Close ends the connection. It is safe to call more than once.
func (s *LiteSocket) Close() { hangUp(s.conn) }

// hangUp drops the connection without a closing handshake, which a dead peer
// could delay. An error here means that the connection has already ended. The
// linter lets only an io.Closer drop it.
func hangUp(conn io.Closer) { _ = conn.Close() }

// LiteHeartbeat sends one report and waits for its reply. The connection ends on
// a timeout, so a late reply can never be taken for the answer to a later report.
func (s *LiteSocket) LiteHeartbeat(ctx context.Context, _ string, report LiteReport) (LiteResponse, error) {
	body, err := json.Marshal(newLiteBody(report, uplinkFrom(s.conn.NetConn().LocalAddr())))
	if err != nil {
		return LiteResponse{}, errors.New("failed to encode Lite heartbeat")
	}
	reply := make(chan jsontext.Value, 1)
	s.mu.Lock()
	s.reply = reply
	s.mu.Unlock()
	deadline, _ := ctx.Deadline() // Without one, the zero time means no limit.
	err = s.conn.SetWriteDeadline(deadline)
	if err == nil {
		err = s.conn.WriteMessage(websocket.TextMessage, body)
	}
	if err == nil {
		select {
		case raw := <-reply:
			return decodeLiteReply(raw, report)
		case <-s.done:
		case <-ctx.Done():
		}
	}
	s.Close()
	<-s.done
	if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
		return LiteResponse{}, errors.Join(ErrLiteUnavailable, context.DeadlineExceeded)
	}
	return LiteResponse{}, s.err
}

// decodeLiteReply separates a failed report from the body of a successful heartbeat.
func decodeLiteReply(raw jsontext.Value, report LiteReport) (LiteResponse, error) {
	var failed struct {
		Status int `json:"status"`
	}
	if json.Unmarshal(raw, &failed) == nil && failed.Status != 0 {
		return LiteResponse{}, liteRequestError("failed Lite heartbeat", HTTPStatusError(failed.Status))
	}
	return decodeLiteHeartbeat(raw, report)
}

// heard allows the peer another silent period.
func (s *LiteSocket) heard() error {
	return s.conn.SetReadDeadline(time.Now().Add(liteSilenceLimit))
}

func (s *LiteSocket) read() {
	err := s.heard()
	for err == nil {
		err = s.receive()
	}
	s.Close()
	s.err = endReason(err)
	close(s.done)
}

// endReason separates a lost connection from an answer that must end access,
// as heartbeatError does for HTTP.
func endReason(err error) error {
	if errors.Is(err, errLiteMessage) || errors.Is(err, websocket.ErrReadLimit) {
		return errLiteMessage
	}
	if closed, ok := errors.AsType[*websocket.CloseError](err); ok {
		if status := closed.Code - liteCloseStatus; status >= 400 && status < 600 {
			return liteRequestError("Lite connection refused", HTTPStatusError(status))
		}
	}
	return ErrLiteUnavailable
}

// receive handles one message. An error ends the connection.
func (s *LiteSocket) receive() error {
	kind, data, err := s.conn.ReadMessage()
	if err != nil {
		return err
	}
	if kind != websocket.TextMessage {
		return errLiteMessage
	}
	var message struct {
		Wake bool `json:"wake"`
	}
	if json.Unmarshal(data, &message) != nil {
		return errLiteMessage
	}
	if message.Wake {
		// A wake stands alone. With other members it could hide a reply.
		if json.Unmarshal(data, &message, json.RejectUnknownMembers(true)) != nil {
			return errLiteMessage
		}
		select {
		case s.wake <- struct{}{}:
		default:
		}
		return s.heard()
	}
	s.mu.Lock()
	reply := s.reply
	s.reply = nil
	s.mu.Unlock()
	if reply == nil {
		return errLiteMessage // No report is waiting for this reply.
	}
	reply <- data
	return s.heard()
}

func (s *LiteSocket) ping() {
	ticker := time.NewTicker(litePingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-s.done:
			return
		case <-ticker.C:
			if s.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)) != nil {
				s.Close()
				return
			}
		}
	}
}
