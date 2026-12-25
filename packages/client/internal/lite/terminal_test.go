package lite

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

func TestTerminalDashboardOrigin(t *testing.T) {
	const origin = "https://console.example.com"
	for _, tt := range []struct {
		url, origin string
		want        int
	}{
		{"https://Console.Example.com", origin, http.StatusBadRequest},
		{origin + ":443", origin, http.StatusBadRequest},
		{origin + ":8443", origin + ":8443", http.StatusBadRequest},
		{origin + ":8443", origin, http.StatusNotFound},
		{origin, "https://other.example.com", http.StatusNotFound},
	} {
		c, err := transport.NewClient(config.APIConfig{URL: tt.url})
		if err != nil {
			t.Fatal(err)
		}
		b := terminalBridge{ctx: t.Context(), host: "term.example.com", origin: c.DashboardOrigin()}
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "https://term.example.com/socket", nil)
		req.Header.Set("Origin", tt.origin)
		rec := httptest.NewRecorder()
		b.ServeHTTP(rec, req)
		// A matching origin reaches the upgrader without a WebSocket handshake.
		if rec.Code != tt.want {
			t.Errorf("URL %s, origin %s: got %d, want %d", tt.url, tt.origin, rec.Code, tt.want)
		}
	}
}

func TestTerminalSeparateDashboard(t *testing.T) {
	const api, dashboard = "https://api.example.com", "https://console.example.com"
	c, err := transport.NewClient(config.APIConfig{URL: api})
	if err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct{ override, want, other string }{
		{"", api, dashboard},
		{dashboard, dashboard, api},
	} {
		b := terminalBridge{ctx: t.Context(), host: "term.example.com", lease: otherLease, origin: dashboardOrigin(config.LiteConfig{DashboardOrigin: tt.override}, c)}
		get := func(path, origin string) *httptest.ResponseRecorder {
			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "https://term.example.com"+path, nil)
			req.Header.Set("Origin", origin)
			rec := httptest.NewRecorder()
			b.ServeHTTP(rec, req)
			return rec
		}
		if got := get("/", "").Header().Get("Location"); got != tt.want+"/terminal/#"+otherLease {
			t.Errorf("override %q: redirected to %q", tt.override, got)
		}
		// A matching origin reaches the upgrader without a WebSocket handshake.
		if got := get("/socket", tt.want).Code; got != http.StatusBadRequest {
			t.Errorf("override %q: rejected %s with %d", tt.override, tt.want, got)
		}
		if got := get("/socket", tt.other).Code; got != http.StatusNotFound {
			t.Errorf("override %q: accepted %s with %d", tt.override, tt.other, got)
		}
	}
}

func TestTerminalOnlyOnLiveMatchingGrant(t *testing.T) {
	s := sshSession()
	defer s.stop()
	s.browser.origin = "https://find.example.test"
	offer := exchange(t, s, transport.LiteGrant{}).TerminalKey
	if !canonicalEd25519(offer) || offer == hostKey {
		t.Fatal("missing disposable public key")
	}
	g := sshGrant(otherLease)
	g.Cloudflare.Hostname = "term-" + otherLease + ".example.test"
	g.SSHAuthorize.TerminalSecret = strings.Repeat("a", 64)
	g.SSHAuthorize.PublicKey = offer
	var origin string
	s.start = func(ctx context.Context, cfg config.LiteConfig, cf transport.CloudflareGrant) (*connector, error) {
		origin = cfg.Origin
		return fakeConnector(ctx, cfg, cf)
	}
	exchange(t, s, g)
	if !s.running() || !strings.HasPrefix(origin, "http://127.0.0.1:") {
		t.Fatal("no isolated terminal bridge")
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, origin+"/", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = g.Cloudflare.Hostname
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 303 || res.Header.Get("Location") != s.browser.origin+"/terminal/#"+otherLease {
		t.Fatal("incorrect redirect")
	}
	report := exchange(t, s, g)
	if report.InUse || !report.Status.Active || report.SSHAuthorizedKey != offer {
		t.Fatal("page request alone cannot renew SSH")
	}
	g.SSHAuthorize.TerminalSecret = strings.Repeat("b", 64)
	exchange(t, s, g)
	if s.running() || s.browser.signer != nil || s.browser.offer(hostKey) == offer {
		t.Fatal("stale grant or key survived teardown")
	}
}

func TestTerminalStopImmediatelyOffersNewKey(t *testing.T) {
	s := sshSession()
	s.browser.origin = "https://find.example.test"
	old := s.browser.offer(hostKey)
	g := sshGrant(otherLease)
	g.Cloudflare.Hostname = "term-" + otherLease + ".example.test"
	g.SSHAuthorize.TerminalSecret = strings.Repeat("a", 64)
	g.SSHAuthorize.PublicKey = old
	exchange(t, s, g)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	var next string
	s.poll(ctx, time.Minute, fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
		if r.LeaseID == "" {
			next = r.TerminalKey
			cancel()
		}
		return transport.LiteResponse{}, nil
	}), "device")
	if next == old || !canonicalEd25519(next) {
		t.Fatal("terminal key did not rotate before idle delay")
	}
}

func TestTerminalTicket(t *testing.T) {
	b := terminalBridge{terminalClaims: &terminalClaims{}, ctx: t.Context(), secret: strings.Repeat("a", 64), host: "term-device.example.test", origin: "https://find.example.test"}
	now := time.Now()
	issue := func(at time.Time) string {
		stamp := strconv.FormatInt(at.UnixMilli(), 10)
		hash := hmac.New(sha256.New, []byte(b.secret))
		hash.Write([]byte("join:" + stamp))
		return stamp + "." + hex.EncodeToString(hash.Sum(nil))
	}
	for _, invalid := range []string{"", issue(now) + "0", issue(now.Add(-time.Minute)), issue(now.Add(time.Minute))} {
		if b.claim(invalid, now) {
			t.Fatal("invalid ticket accepted")
		}
	}
	if !b.claim(issue(now), now) || b.claim(issue(now.Add(time.Second)), now) {
		t.Fatal("single shell enforcement failed")
	}
	identity := terminalIdentity{claims: b.terminalClaims}
	if identity.connected(t.Context()) {
		t.Fatal("reserving a ticket counted as a connected shell")
	}
	b.claimed.Store(false)
	if b.claim(issue(now), now) {
		t.Fatal("ticket was replayed")
	}
	for _, path := range []string{"/socket", "/socket?ticket=forbidden", "/other"} {
		r := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "https://"+b.host+path, nil)
		r.Header.Set("Origin", "https://other.example.test")
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		if w.Code != 404 {
			t.Fatal("untrusted handshake")
		}
	}
}

func TestTerminalRetryPreservesKeyAndReplayGuard(t *testing.T) {
	s := sshSession()
	defer s.stop()
	s.browser.origin = "https://find.example.test"
	g := sshGrant(otherLease)
	g.Cloudflare.Hostname = "term-" + otherLease + ".example.test"
	g.SSHAuthorize.TerminalSecret = strings.Repeat("a", 64)
	g.SSHAuthorize.PublicKey = s.browser.offer(hostKey)
	exit := make(chan struct{})
	s.start = func(ctx context.Context, cfg config.LiteConfig, cf transport.CloudflareGrant) (*connector, error) {
		c, err := fakeConnector(ctx, cfg, cf)
		c.done = exit
		return c, err
	}
	exchange(t, s, g)
	claims := s.browser.claims
	close(exit)
	s.start = fakeConnector
	exchange(t, s, g)
	if !s.running() || claims == nil || s.browser.claims != claims || !s.browser.matches(g.SSHAuthorize) {
		t.Fatalf("lost terminal authorization on retry: %s", s.failure)
	}
	exchange(t, s, transport.LiteGrant{})
	exchange(t, s, g)
	if s.running() || s.browser.matches(g.SSHAuthorize) || s.browser.claims != nil {
		t.Fatal("withdrawn terminal key was reused")
	}
}

func terminalSockets(t *testing.T) (*websocket.Conn, *websocket.Conn) {
	t.Helper()
	peer := make(chan *websocket.Conn, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		up := websocket.Upgrader{}
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		peer <- ws
	}))
	t.Cleanup(server.Close)
	client, resp, err := websocket.DefaultDialer.DialContext(t.Context(), "ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if resp != nil {
		resp.Body.Close()
	}
	if err != nil {
		t.Fatal(err)
	}
	ws := <-peer
	t.Cleanup(func() { closeTerminal(ws); closeTerminal(client) })
	return ws, client
}

func TestTerminalDisconnectWhileInputBlocked(t *testing.T) {
	ws, client := terminalSockets(t)
	queue := make(chan terminalEvent, 1)
	done := make(chan struct{})
	stream := newTerminalStream(t.Context(), ws)
	go func() {
		defer close(done)
		stream.read(queue)
	}()
	// Leave the queue full, as when sshd has exhausted its receive window.
	if err := client.WriteMessage(websocket.BinaryMessage, []byte("test")); err != nil {
		t.Fatal(err)
	}
	closeTerminal(client)
	select {
	case <-done:
		if len(queue) != 1 {
			t.Fatal("input was lost before disconnect")
		}
	case <-time.After(time.Second):
		t.Fatal("reader waited for SSH input")
	}
}

func TestTerminalOutputWaitsForParser(t *testing.T) {
	ws, client := terminalSockets(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := newTerminalStream(ctx, ws)
	go stream.read(nil)
	done := make(chan error, 1)
	go func() {
		_, err := stream.Write(make([]byte, (cap(stream.pending)+2)<<15))
		done <- err
	}()
	if err := client.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	for i := 0; i <= cap(stream.pending); i++ {
		if i == cap(stream.pending) {
			if len(stream.pending) != cap(stream.pending) {
				t.Fatal("missing parser backpressure")
			}
			if err := client.WriteMessage(websocket.TextMessage, []byte("ack")); err != nil {
				t.Fatal(err)
			}
		}
		kind, frame, err := client.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage || len(frame) != 32<<10 {
			t.Fatalf("unexpected frame %d, size %d: %v", i, len(frame), err)
		}
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("writer bypassed parser limit: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("writer stayed blocked")
	}
}
