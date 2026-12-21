package lite

import (
	"context"
	"encoding/base64"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

func localConfig() config.LiteConfig {
	return config.LiteConfig{Enabled: true, TeamName: "my-team", Zone: "example.test", Origin: "http://127.0.0.1:9090", CloudflaredPath: "/proc/self/exe"}
}

func webGrant() transport.LiteGrant {
	const id = "11111111-1111-4111-8111-111111111111"
	return transport.LiteGrant{
		LeaseID: id, Provider: "cloudflare",
		ExpiresAtMS: time.Now().Add(time.Minute).UnixMilli(),
		Profile:     config.RouteProfileSelection{Name: "web", Version: 1},
		Cloudflare: transport.CloudflareGrant{
			AccountID: strings.Repeat("a", 32), TunnelID: "22222222-2222-4222-8222-222222222222",
			TunnelSecret: base64.StdEncoding.EncodeToString([]byte(strings.Repeat("x", 32))),
			TeamName:     "my-team", Hostname: "web-" + id + ".example.test", AUD: strings.Repeat("b", 64),
		},
	}
}

func fakeConnector(ctx context.Context, _ config.LiteConfig, _ transport.CloudflareGrant) (*connector, error) {
	return &connector{done: ctx.Done(), ready: func(context.Context) bool { return true }}, nil
}

func TestInvalidGrantStopsExistingSession(t *testing.T) {
	for name, mutate := range map[string]func(*transport.LiteGrant){
		"provider": func(g *transport.LiteGrant) { g.Provider = "frp" },
		"lease":    func(g *transport.LiteGrant) { g.LeaseID = "invalid" },
		"expired":  func(g *transport.LiteGrant) { g.ExpiresAtMS = time.Now().UnixMilli() },
		"ssh":      func(g *transport.LiteGrant) { g.Profile.Name = "ssh" },
		"version":  func(g *transport.LiteGrant) { g.Profile.Version = 2 },
		"account":  func(g *transport.LiteGrant) { g.Cloudflare.AccountID = strings.Repeat("z", 32) },
		"tunnel":   func(g *transport.LiteGrant) { g.Cloudflare.TunnelID = "00000000-0000-0000-0000-000000000000" },
		"secret":   func(g *transport.LiteGrant) { g.Cloudflare.TunnelSecret = strings.Repeat("a", 44) },
		"encoding": func(g *transport.LiteGrant) { g.Cloudflare.TunnelSecret = strings.Repeat("_", 43) + "=" },
		"padding": func(g *transport.LiteGrant) {
			g.Cloudflare.TunnelSecret = strings.TrimSuffix(g.Cloudflare.TunnelSecret, "=")
		},
		"team":               func(g *transport.LiteGrant) { g.Cloudflare.TeamName = "different" },
		"aud":                func(g *transport.LiteGrant) { g.Cloudflare.AUD = strings.Repeat("f", 63) },
		"another lease":      func(g *transport.LiteGrant) { g.Cloudflare.Hostname = "web-" + otherLease + ".example.test" },
		"missing web prefix": func(g *transport.LiteGrant) { g.Cloudflare.Hostname = g.LeaseID + ".example.test" },
		"suffix":             func(g *transport.LiteGrant) { g.Cloudflare.Hostname = "web.badexample.test" },
		"nested":             func(g *transport.LiteGrant) { g.Cloudflare.Hostname = "deep.web.example.test" },
		"wildcard":           func(g *transport.LiteGrant) { g.Cloudflare.Hostname = "*.example.test" },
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
	g.LeaseID = otherLease
	g.Cloudflare.Hostname = "web-" + g.LeaseID + ".example.test"
	s.apply(ctx, g, time.Now())
	if second == s.process || s.active.leaseID != g.LeaseID {
		t.Fatal("lease change ignored")
	}
	s.apply(ctx, transport.LiteGrant{}, time.Now())
	if s.running() || s.active.leaseID != "" || s.status(ctx).Error != "" {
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
		g.LeaseID = testRequestID
		g.Cloudflare.Hostname = "web-" + g.LeaseID + ".example.test"
		g.ExpiresAtMS = time.Now().Add(5 * time.Second).UnixMilli()
		s.apply(t.Context(), g, time.Now())
		if !s.running() {
			t.Fatal("initial grant rejected")
		}
		retry := g
		retry.LeaseID = strings.ToUpper(g.LeaseID)
		retry.ExpiresAtMS = time.Now().Add(time.Minute).UnixMilli()
		s.apply(t.Context(), retry, time.Now())
		if s.running() || s.active != (lease{}) || s.failure == "" {
			t.Fatal("case variant accepted or reported")
		}
		retry.LeaseID = g.LeaseID
		s.apply(t.Context(), retry, time.Now())
		if !s.running() || s.active.expires != g.ExpiresAtMS {
			t.Fatal("retry lost original expiry")
		}
		s.apply(t.Context(), transport.LiteGrant{}, time.Now())
		time.Sleep(5 * time.Second)
		s.apply(t.Context(), retry, time.Now())
		s.apply(t.Context(), retry, time.Now())
		if s.running() || s.active != (lease{}) || s.failure == "" {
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
	if s.running() || s.access.store.Len() != 0 || s.active != (lease{}) {
		t.Fatal("expired replacement retained lease or key")
	}
	retry := g
	retry.SSHAuthorize.PublicKey = otherKey
	r := exchange(t, s, retry)
	if r.LeaseID != "" || r.SSHAuthorizedKey != "" || r.Status.Active || r.Status.Error == "" {
		t.Fatal("reported invalid grant state")
	}
	if s.running() || s.access.store.Len() != 0 {
		t.Fatal("retry changed pinned authorization")
	}
	g.ExpiresAtMS += 30000
	exchange(t, s, g)
	if !s.access.authorized(t.Context(), s.active.authorization) || s.active.expires != g.ExpiresAtMS-30000 {
		t.Fatal("valid retry lost original expiry")
	}
}

const testRequestID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

type fakeHeartbeat func(transport.LiteReport) (transport.LiteResponse, error)

func (f fakeHeartbeat) LiteHeartbeat(_ context.Context, _ string, r transport.LiteReport) (transport.LiteResponse, error) {
	return f(r)
}

func TestIconUntilAcknowledged(t *testing.T) {
	s := session{icons: transport.LiteIcons{Default: []byte("icon"), Dark: []byte("dark")}}
	count := 0
	send := fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
		count++
		if count <= 2 && (string(r.Icons.Default) != "icon" || string(r.Icons.Dark) != "dark") ||
			count > 2 && (r.Icons.Default != nil || r.Icons.Dark != nil) {
			t.Errorf("wrong icon on request %d", count)
		}
		if count == 1 {
			return transport.LiteResponse{}, transport.ErrLiteUnavailable
		}
		return transport.LiteResponse{}, nil
	})
	for range 3 {
		s.heartbeat(t.Context(), send, "device")
	}
	if count != 3 {
		t.Fatal("missing heartbeat")
	}
}

func TestLiteIdleDelay(t *testing.T) {
	var s session
	for input, want := range map[time.Duration]time.Duration{
		time.Millisecond: time.Second,
		time.Second:      time.Second,
		90 * time.Second: 90 * time.Second,
		5 * time.Minute:  5 * time.Minute,
		time.Hour:        5 * time.Minute,
	} {
		if got := s.delay(input); got != want {
			t.Errorf("idle %v: got %v, want %v", input, got, want)
		}
	}
	s.actions.catalog = &transport.ActionCatalog{}
	if s.delay(time.Hour) != 30*time.Second {
		t.Error("idle polling can miss a registered action")
	}
	s.active.leaseID = "web"
	if s.delay(time.Hour) != 10*time.Second {
		t.Error("web refresh interval changed")
	}
}
