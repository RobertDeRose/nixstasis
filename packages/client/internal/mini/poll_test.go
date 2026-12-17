package mini

import (
	"context"
	"encoding/base64"
	"encoding/json/jsontext"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

func localConfig() config.MiniConfig {
	return config.MiniConfig{Enabled: true, TeamName: "my-team", Zone: "example.test", Origin: "http://127.0.0.1:9090", CloudflaredPath: "/proc/self/exe"}
}

func webGrant() transport.MiniGrant {
	return transport.MiniGrant{
		LeaseID: "11111111-1111-4111-8111-111111111111", Provider: "cloudflare",
		ExpiresAtMS: time.Now().Add(time.Minute).UnixMilli(),
		Profile:     config.RouteProfileSelection{Name: "web", Version: 1},
		Cloudflare: transport.CloudflareGrant{
			AccountID: strings.Repeat("a", 32), TunnelID: "22222222-2222-4222-8222-222222222222",
			TunnelSecret: base64.StdEncoding.EncodeToString([]byte(strings.Repeat("x", 32))),
			TeamName:     "my-team", Hostname: "web-ab12.example.test", AUD: strings.Repeat("b", 64),
		},
	}
}

func TestLocalPolicy(t *testing.T) {
	cfg := localConfig()
	if err := validateLocal(cfg); err != nil {
		t.Fatal(err)
	}
	for _, origin := range []string{"http://localhost:80", "http://localhost.example.test:80", "http://127.0.0.1:0", "http://127.0.0.1", "ssh://127.0.0.1:22", "http://127.0.0.1:80/", "https://[::]:443", "http://127.0.0.1@192.0.2.1:80", "http://127.0.0.1:80?", "http://127.0.0.1:80#x"} {
		if validOrigin(origin) {
			t.Errorf("accepted %q", origin)
		}
	}
	if !validOrigin("https://[::1]:443") {
		t.Error("IPv6 loopback rejected")
	}
	for _, zone := range []string{"", "com", ".example.test", "*.example.test", "example.test.", "example..test"} {
		bad := cfg
		bad.Zone = zone
		if validateLocal(bad) == nil {
			t.Errorf("accepted zone %q", zone)
		}
	}
	cfg.TeamName = "bad.team"
	if validateLocal(cfg) == nil {
		t.Error("accepted invalid team")
	}
	cfg = localConfig()
	cfg.CloudflaredPath = "cloudflared"
	if validateLocal(cfg) == nil {
		t.Error("allowed PATH lookup")
	}
}

func TestIngress(t *testing.T) {
	cfg := localConfig()
	cf := webGrant().Cloudflare
	got, err := ingress(cfg, cf)
	if err != nil {
		t.Fatal(err)
	}
	want := jsontext.Value(`{
		"tunnel":"` + cf.TunnelID + `","credentials-file":"/proc/self/fd/4",
		"warp-routing":{"enabled":false},
		"ingress":[
			{"hostname":"web-ab12.example.test","service":"http://127.0.0.1:9090",
			 "originRequest":{"access":{"required":true,"teamName":"my-team","audTag":["` + cf.AUD + `"]}}},
			{"service":"http_status:404"}
		]}`)
	actual := jsontext.Value(got)
	if want.Canonicalize() != nil || actual.Canonicalize() != nil || string(want) != string(actual) {
		t.Error("ingress did not match pinned web route and deny-all fallback")
	}
}

func fakeConnector(ctx context.Context, _ config.MiniConfig, _ transport.CloudflareGrant) (*connector, error) {
	return &connector{done: ctx.Done(), ready: func(context.Context) bool { return true }}, nil
}

func TestInvalidGrantStopsExistingSession(t *testing.T) {
	for name, mutate := range map[string]func(*transport.MiniGrant){
		"provider": func(g *transport.MiniGrant) { g.Provider = "frp" },
		"lease":    func(g *transport.MiniGrant) { g.LeaseID = "invalid" },
		"expired":  func(g *transport.MiniGrant) { g.ExpiresAtMS = time.Now().UnixMilli() },
		"ssh":      func(g *transport.MiniGrant) { g.Profile.Name = "ssh" },
		"version":  func(g *transport.MiniGrant) { g.Profile.Version = 2 },
		"account":  func(g *transport.MiniGrant) { g.Cloudflare.AccountID = strings.Repeat("z", 32) },
		"tunnel":   func(g *transport.MiniGrant) { g.Cloudflare.TunnelID = "00000000-0000-0000-0000-000000000000" },
		"secret":   func(g *transport.MiniGrant) { g.Cloudflare.TunnelSecret = strings.Repeat("a", 44) },
		"encoding": func(g *transport.MiniGrant) { g.Cloudflare.TunnelSecret = strings.Repeat("_", 43) + "=" },
		"padding": func(g *transport.MiniGrant) {
			g.Cloudflare.TunnelSecret = strings.TrimSuffix(g.Cloudflare.TunnelSecret, "=")
		},
		"team":     func(g *transport.MiniGrant) { g.Cloudflare.TeamName = "different" },
		"aud":      func(g *transport.MiniGrant) { g.Cloudflare.AUD = strings.Repeat("f", 63) },
		"suffix":   func(g *transport.MiniGrant) { g.Cloudflare.Hostname = "web.badexample.test" },
		"nested":   func(g *transport.MiniGrant) { g.Cloudflare.Hostname = "deep.web.example.test" },
		"wildcard": func(g *transport.MiniGrant) { g.Cloudflare.Hostname = "*.example.test" },
	} {
		t.Run(name, func(t *testing.T) {
			s := session{cfg: localConfig(), start: fakeConnector}
			defer s.stop()
			g := webGrant()
			s.apply(t.Context(), g, time.Now())
			p := s.process
			mutate(&g)
			s.apply(t.Context(), g, time.Now())
			if s.process != nil || s.status(t.Context()).Error == "" {
				t.Fatal("bad grant accepted")
			}
			select {
			case <-p.done:
			default:
				t.Error("original session still running")
			}
		})
	}
}

func TestWatchdogAndExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		s := session{cfg: localConfig(), start: fakeConnector}
		defer s.stop()
		g := webGrant()
		s.apply(ctx, g, time.Now())
		p := s.process
		time.Sleep(20 * time.Second)
		s.apply(ctx, g, time.Now())
		time.Sleep(29 * time.Second)
		if p != s.process || !s.status(ctx).Active {
			t.Fatal("renewal churned or failed")
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if s.running() {
			t.Fatal("connector survived 30s loss without polling")
		}

		g.ExpiresAtMS = time.Now().Add(time.Hour).UnixMilli()
		s.apply(ctx, g, time.Now())
		if !s.running() {
			t.Fatal("reauthorization failed")
		}
		time.Sleep(10 * time.Second)
		synctest.Wait()
		if s.running() {
			t.Fatal("retry extended original hard expiry")
		}
		s.apply(ctx, g, time.Now())
		if s.running() {
			t.Fatal("restarted expired lease")
		}
	})
}

func TestRotationReadinessAndWithdrawal(t *testing.T) {
	ctx := t.Context()
	s := session{cfg: localConfig(), start: fakeConnector}
	defer s.stop()
	g := webGrant()
	s.apply(ctx, g, time.Now())
	first := s.process
	first.ready = func(context.Context) bool { return false }
	if status := s.status(ctx); status.Active || status.Error == "" {
		t.Fatal("reported active before ready")
	}
	g.Cloudflare.AUD = strings.Repeat("c", 64)
	s.apply(ctx, g, time.Now())
	if first == s.process || !s.status(ctx).Active {
		t.Fatal("credential change ignored")
	}
	second := s.process
	g.LeaseID = "33333333-3333-4333-8333-333333333333"
	s.apply(ctx, g, time.Now())
	if second == s.process || s.leaseID != g.LeaseID {
		t.Fatal("lease change ignored")
	}
	s.apply(ctx, transport.MiniGrant{}, time.Now())
	if s.running() || s.leaseID != "" || s.status(ctx).Error != "" {
		t.Fatal("withdrawal failed")
	}
}

func TestShortenedExpiryAndStaleResponse(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := session{cfg: localConfig(), start: fakeConnector}
		defer s.stop()
		g := webGrant()
		now := time.Now()
		s.apply(t.Context(), g, now.Add(-30*time.Second))
		if s.running() {
			t.Fatal("started from stale response")
		}
		s.apply(t.Context(), g, now)
		g.ExpiresAtMS = now.Add(3 * time.Second).UnixMilli()
		s.apply(t.Context(), g, now)
		if !s.running() {
			t.Fatal("stopped early on shortened grant")
		}
		time.Sleep(3 * time.Second)
		synctest.Wait()
		if s.running() {
			t.Fatal("missed shortened expiry")
		}
	})
}

func TestLeaseRetryCeiling(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := session{cfg: localConfig(), start: fakeConnector}
		defer s.stop()
		g := webGrant()
		g.LeaseID = identifyID
		g.ExpiresAtMS = time.Now().Add(5 * time.Second).UnixMilli()
		s.apply(t.Context(), g, time.Now())
		if !s.running() {
			t.Fatal("initial grant rejected")
		}
		retry := g
		retry.LeaseID = strings.ToUpper(g.LeaseID)
		retry.ExpiresAtMS = time.Now().Add(time.Minute).UnixMilli()
		s.apply(t.Context(), retry, time.Now())
		if s.running() || s.lease != (lease{}) || s.failure == "" {
			t.Fatal("case variant accepted or reported")
		}
		retry.LeaseID = g.LeaseID
		s.apply(t.Context(), retry, time.Now())
		if !s.running() || s.expires != g.ExpiresAtMS {
			t.Fatal("retry lost original expiry")
		}
		s.apply(t.Context(), transport.MiniGrant{}, time.Now())
		time.Sleep(5 * time.Second)
		s.apply(t.Context(), retry, time.Now())
		s.apply(t.Context(), retry, time.Now())
		if s.running() || s.lease != (lease{}) || s.failure == "" {
			t.Fatal("expired lease revived or reported")
		}
	})
}

func TestExpiredReplacementKeepsRetryLimits(t *testing.T) {
	s := sshSession()
	defer s.stop()
	g := sshGrant(otherLease)
	exchange(t, s, g)
	bad := sshGrant(webGrant().LeaseID)
	bad.ExpiresAtMS = time.Now().UnixMilli()
	exchange(t, s, bad)
	if s.running() || s.store.Len() != 0 || s.lease != (lease{}) {
		t.Fatal("expired replacement retained lease or key")
	}
	retry := g
	retry.SSHAuthorize.PublicKey = otherKey
	r := exchange(t, s, retry)
	if r.LeaseID != "" || r.SSHAuthorizedKey != "" || r.Status.Active || r.Status.Error == "" {
		t.Fatal("reported invalid grant state")
	}
	if s.running() || s.store.Len() != 0 {
		t.Fatal("retry changed pinned authorization")
	}
	g.ExpiresAtMS += 30000
	exchange(t, s, g)
	if !s.authorized() || s.expires != g.ExpiresAtMS-30000 {
		t.Fatal("valid retry lost original expiry")
	}
}
