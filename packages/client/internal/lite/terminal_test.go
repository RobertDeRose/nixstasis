package lite

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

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
	b := terminalBridge{ctx: t.Context(), secret: strings.Repeat("a", 64), host: "term-device.example.test", origin: "https://find.example.test"}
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
	b.active.Store(false)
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
