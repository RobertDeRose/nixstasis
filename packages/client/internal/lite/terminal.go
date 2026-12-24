package lite

import (
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/v2"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const (
	terminalFrameLimit  = 32 << 10
	terminalIdleTimeout = 75 * time.Second
)

// terminalIdentity keeps one in-memory SSH key offer until the lease ends.
// Neither the Worker nor the browser handles the private key.
type terminalIdentity struct {
	origin, public string
	signer         ssh.Signer
	claims         *terminalClaims
}

func (b *terminalIdentity) reset() { *b = terminalIdentity{origin: b.origin} }

func (b *terminalIdentity) offer(host string) string {
	if b.origin == "" || host == "" {
		return ""
	}
	if b.signer == nil {
		_, key, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return ""
		}
		signer, err := ssh.NewSignerFromKey(key)
		if err != nil {
			return ""
		}
		b.signer = signer
		b.public = strings.TrimSpace(string(ssh.MarshalAuthorizedKey(signer.PublicKey())))
	}
	return b.public
}

func (b *terminalIdentity) matches(a transport.LiteSSHAuthorize) bool {
	_, err := hex.DecodeString(a.TerminalSecret)
	return b.signer != nil && b.public == a.PublicKey && len(a.TerminalSecret) == 64 && err == nil
}

func (b *terminalIdentity) connected(context.Context) bool {
	return b.claims != nil && b.claims.active.Load()
}

type terminalBridge struct {
	ctx                         context.Context
	origin, host, lease, secret string
	config                      *ssh.ClientConfig
	*terminalClaims
}

// The shell slot and replay guard outlive individual connector processes.
type terminalClaims struct {
	claimed   atomic.Bool // Reserve the single tab during SSH setup and teardown.
	active    atomic.Bool // Only a working shell may renew the lease.
	mu        sync.Mutex
	lastIssue int64
}

func (b *terminalIdentity) listen(ctx context.Context, host string, a transport.LiteSSHAuthorize) (string, error) {
	if !b.matches(a) {
		return "", errors.New("invalid terminal identity")
	}
	pin, _, _, _, err := ssh.ParseAuthorizedKey([]byte(a.HostPublicKey))
	if err != nil {
		return "", err
	}
	cfg := &ssh.ClientConfig{User: a.TargetUser, Auth: []ssh.AuthMethod{ssh.PublicKeys(b.signer)}, HostKeyCallback: ssh.FixedHostKey(pin), HostKeyAlgorithms: []string{ssh.KeyAlgoED25519}}
	if b.claims == nil {
		b.claims = &terminalClaims{}
	}
	bridge := &terminalBridge{terminalClaims: b.claims, ctx: ctx, origin: b.origin, host: host, lease: a.SessionRef, secret: a.TerminalSecret, config: cfg}
	var lc net.ListenConfig
	ln, err := lc.Listen(ctx, "tcp4", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	server := &http.Server{BaseContext: func(net.Listener) context.Context { return ctx }, Handler: bridge, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16384}
	context.AfterFunc(ctx, func() { closeTerminal(server) })
	go func() {
		if err := server.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Warn("Terminal listener stopped")
		}
	}()
	return "http://" + ln.Addr().String(), nil
}

// claim accepts one fresh, owner-issued ticket per connection, even on loopback.
// A second tab cannot interrupt a live shell or replay an earlier ticket.
func (b *terminalBridge) claim(ticket string, now time.Time) bool {
	stamp, mac, ok := strings.Cut(ticket, ".")
	issued, err := strconv.ParseInt(stamp, 10, 64)
	if !ok || err != nil || len(stamp) != 13 || issued < now.Add(-45*time.Second).UnixMilli() || issued > now.Add(maxClockSkew).UnixMilli() {
		return false
	}
	hash := hmac.New(sha256.New, []byte(b.secret))
	hash.Write([]byte("join:" + stamp))
	if !hmac.Equal([]byte(mac), []byte(hex.EncodeToString(hash.Sum(nil)))) {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.ctx.Err() != nil || issued <= b.lastIssue || !b.claimed.CompareAndSwap(false, true) {
		return false
	}
	b.lastIssue = issued
	return true
}

type terminalSize struct {
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

func (size terminalSize) valid() bool {
	return size.Cols >= 2 && size.Cols <= 500 && size.Rows >= 1 && size.Rows <= 300
}

// ServeHTTP redirects the lease root to the dashboard after Access sign-in.
// Only the dashboard origin can upgrade /socket and present a join ticket.
func (b *terminalBridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	if r.Method != "GET" || r.Host != b.host || r.URL.RawQuery != "" || b.ctx.Err() != nil {
		http.NotFound(w, r)
		return
	}
	// Top-level navigation allows Access to authenticate the tunnel origin.
	// The redirect carries only the non-secret lease ID, never a join ticket.
	if r.URL.Path == "/" {
		http.Redirect(w, r, b.origin+"/terminal/#"+b.lease, http.StatusSeeOther)
		return
	}
	if r.URL.Path != "/socket" || r.Header.Get("Origin") != b.origin {
		http.NotFound(w, r)
		return
	}
	up := websocket.Upgrader{HandshakeTimeout: 5 * time.Second, CheckOrigin: func(req *http.Request) bool { return req.Header.Get("Origin") == b.origin }}
	ws, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer closeTerminal(ws)
	stop := context.AfterFunc(r.Context(), func() { closeTerminal(ws) })
	defer stop()
	b.accept(r.Context(), ws)
}

func (b *terminalBridge) accept(ctx context.Context, ws *websocket.Conn) {
	ws.SetReadLimit(terminalFrameLimit)
	if ws.SetReadDeadline(time.Now().Add(10*time.Second)) != nil {
		return
	}
	var hello struct {
		Ticket string       `json:"ticket"`
		Size   terminalSize `json:"size"`
	}
	if ws.ReadJSON(&hello) != nil || !hello.Size.valid() {
		return
	}
	if !b.claim(hello.Ticket, time.Now()) {
		if b.claimed.Load() {
			if err := ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4009, "Terminal already open"), time.Now().Add(time.Second)); err != nil {
				slog.Debug("Terminal tab closed")
			}
		}
		return
	}
	defer b.claimed.Store(false)
	// Expire an abandoned tab even if the underlying edge connection is still alive.
	if ws.SetReadDeadline(time.Now().Add(terminalIdleTimeout)) != nil {
		return
	}
	ws.SetPongHandler(func(string) error { return ws.SetReadDeadline(time.Now().Add(terminalIdleTimeout)) })
	done := make(chan struct{})
	defer close(done)
	go pingTerminal(ws, done)
	b.shell(ctx, ws, hello.Size)
}

func pingTerminal(ws *websocket.Conn, done <-chan struct{}) {
	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			if ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)) != nil {
				closeTerminal(ws)
				return
			}
		}
	}
}

// shell always connects to the pinned, dedicated local sshd with a PTY.
// The browser cannot supply a destination, account, program or forwarding target.
func (b *terminalBridge) shell(ctx context.Context, ws *websocket.Conn, size terminalSize) {
	const target = "127.0.0.1:2222"
	var dial net.Dialer
	conn, err := dial.DialContext(ctx, "tcp4", target)
	if err != nil {
		return
	}
	defer closeTerminal(conn)
	stop := context.AfterFunc(ctx, func() { closeTerminal(conn) })
	defer stop()
	if conn.SetDeadline(time.Now().Add(10*time.Second)) != nil {
		return
	}
	client, ch, req, err := ssh.NewClientConn(conn, target, b.config)
	if err != nil {
		return
	}
	sshClient := ssh.NewClient(client, ch, req)
	defer closeTerminal(sshClient)
	sess, err := sshClient.NewSession()
	if err != nil {
		return
	}
	defer closeTerminal(sess)
	input, err := sess.StdinPipe()
	if err != nil {
		return
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	out := newTerminalStream(ctx, ws)
	sess.Stdout = out
	sess.Stderr = out
	if sess.RequestPty("xterm-256color", size.Rows, size.Cols, ssh.TerminalModes{}) != nil || sess.Shell() != nil {
		return
	}
	if conn.SetDeadline(time.Time{}) != nil || out.send(websocket.TextMessage, []byte("ready")) != nil {
		return
	}
	var workers sync.WaitGroup
	workers.Go(func() {
		if err := sess.Wait(); err != nil {
			slog.Debug("Terminal session ended")
		}
		closeTerminal(ws)
	})
	queue := make(chan terminalEvent, 64)
	workers.Go(func() {
		defer closeTerminal(ws)
		for event := range queue {
			if err := event.apply(sess, input); err != nil {
				return
			}
		}
	})
	b.active.Store(true)
	out.read(queue)
	b.active.Store(false)
	cancel()
	// Interrupt SSH window waits and WebSocket writes before joining both
	// directions. A blocked peer must never retain the lease's shell slot.
	closeTerminal(conn)
	closeTerminal(ws)
	close(queue)
	workers.Wait()
}

func closeTerminal(c io.Closer) {
	if err := c.Close(); err != nil && !errors.Is(err, net.ErrClosed) && !errors.Is(err, io.EOF) {
		slog.Debug("Terminal resource already closed")
	}
}

type terminalEvent struct {
	data []byte
	size terminalSize
}

func (e terminalEvent) apply(sess *ssh.Session, input io.Writer) error {
	if e.size.valid() {
		return sess.WindowChange(e.size.Rows, e.size.Cols)
	}
	_, err := input.Write(e.data)
	return err
}

type terminalStream struct {
	ws      *websocket.Conn
	mu      sync.Mutex
	pending chan struct{}
	done    <-chan struct{}
}

func newTerminalStream(ctx context.Context, ws *websocket.Conn) *terminalStream {
	return &terminalStream{ws: ws, pending: make(chan struct{}, 16), done: ctx.Done()}
}

// read must keep processing pongs, disconnects and output acknowledgements
// even while the SSH peer has stopped consuming input.
func (w *terminalStream) read(queue chan<- terminalEvent) {
	for {
		kind, data, err := w.ws.ReadMessage()
		if err != nil {
			return
		}
		var event terminalEvent
		switch {
		case kind == websocket.BinaryMessage:
			event.data = data
		case string(data) == "ack":
			select {
			case <-w.pending:
				continue
			default:
				return
			}
		default:
			if json.Unmarshal(data, &event.size, json.RejectUnknownMembers(true)) != nil || !event.size.valid() {
				return
			}
		}
		select {
		case queue <- event:
		default:
			return
		}
	}
}

func (w *terminalStream) send(kind int, p []byte) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.ws.SetWriteDeadline(time.Now().Add(10 * time.Second)); err != nil {
		return err
	}
	return w.ws.WriteMessage(kind, p)
}

// Write caps unparsed output at 16 frames of 32 KiB across stdout and stderr.
// Only xterm's parse callback returns a slot, so a slow tab backpressures SSH.
func (w *terminalStream) Write(p []byte) (int, error) {
	written := 0
	for len(p) > 0 {
		select {
		case w.pending <- struct{}{}:
		case <-w.done:
			return written, io.ErrClosedPipe
		case <-time.After(terminalIdleTimeout):
			closeTerminal(w.ws)
			return written, io.ErrClosedPipe
		}
		n := min(len(p), terminalFrameLimit)
		if err := w.send(websocket.BinaryMessage, p[:n]); err != nil {
			closeTerminal(w.ws)
			return written, err
		}
		p = p[n:]
		written += n
	}
	return written, nil
}
