package lite

import (
	"context"
	"encoding/json/jsontext"
	"errors"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/sshauth"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const (
	hostKey     = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB"
	operatorKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC"
	otherKey    = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMD"
	otherLease  = "33333333-3333-4333-8333-333333333333"
)

func sshGrant(id string) transport.LiteGrant {
	g := webGrant()
	g.Profile.Name = "ssh"
	g.LeaseID = id
	g.Cloudflare.Hostname = "ssh-" + id + ".example.test"
	g.SSHAuthorize = transport.LiteSSHAuthorize{
		SessionRef: id, TargetUser: sshauth.TargetUser, PublicKey: operatorKey, HostPublicKey: hostKey,
	}
	return g
}

func sshSession() *session {
	cfg := localConfig()
	cfg.SSHEnabled = true
	return &session{
		cfg: cfg, start: fakeConnector,
		access: sshAccess{
			store:          sshauth.NewStore(),
			loadHostKey:    func() (string, error) { return hostKey, nil },
			checkAuthority: func(context.Context, string) bool { return true },
		},
	}
}

func exchange(t *testing.T, s *session, g transport.LiteGrant) transport.LiteReport {
	t.Helper()
	var sent transport.LiteReport
	s.heartbeat(t.Context(), fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
		sent = r
		return transport.LiteResponse{LiteGrant: g}, nil
	}), "device")
	return sent
}

func TestSSHHeartbeatAndIngress(t *testing.T) {
	s := sshSession()
	defer s.stop()
	g := sshGrant(otherLease)
	s.start = func(ctx context.Context, cfg config.LiteConfig, cf transport.CloudflareGrant) (*connector, error) {
		rules, err := ingress(cfg, cf)
		if err != nil {
			t.Fatal(err)
		}
		want := jsontext.Value(`{"tunnel":"` + cf.TunnelID + `","credentials-file":"/proc/self/fd/4",
            "warp-routing":{"enabled":false},"ingress":[
            {"hostname":"` + g.Cloudflare.Hostname + `","service":"ssh://127.0.0.1:2222",
            "originRequest":{"access":{"required":true,"teamName":"my-team","audTag":["` + cf.AUD + `"]}}},
            {"service":"http_status:404"}]}`)
		got := jsontext.Value(rules)
		if want.Canonicalize() != nil || got.Canonicalize() != nil || string(want) != string(got) {
			t.Fatal("incorrect pinned SSH ingress")
		}
		return fakeConnector(ctx, cfg, cf)
	}
	if r := exchange(t, s, g); r.SSHHostKey != hostKey || r.SSHAuthorizedKey != "" || r.Status.Active {
		t.Fatal("bad pickup report")
	}
	if !s.running() || s.access.store.Len() != 1 || !s.access.authorized(t.Context(), s.active.authorization) {
		t.Fatal("missing SSH authorization")
	}
	p := s.process
	p.ready = func(context.Context) bool { return false }
	if r := exchange(t, s, g); r.Status.Active || r.Status.Error != "cloudflared not ready" || r.LeaseID != otherLease {
		t.Fatal("acknowledged unready connector")
	}
	p.ready = func(context.Context) bool { return true }
	if r := exchange(t, s, g); !r.Status.Active || r.SSHAuthorizedKey != operatorKey || r.LeaseID != otherLease || r.SSHHostKey != hostKey || s.process != p {
		t.Fatal("missing ready acknowledgement or churned connector")
	}
	s.access.store.RevokeAll()
	if r := exchange(t, s, transport.LiteGrant{}); r.Status.Active || r.Status.Error != "SSH authorization unavailable" || r.LeaseID != otherLease {
		t.Fatal("acknowledged revoked key")
	}
	if s.running() || s.active.leaseID != "" {
		t.Fatal("withdrawal left lease running")
	}
}

func TestSSHRequiresAuthorityLookup(t *testing.T) {
	s := sshSession()
	defer s.stop()
	g := sshGrant(otherLease)
	exchange(t, s, g)
	s.access.checkAuthority = func(context.Context, string) bool { return false }
	if r := exchange(t, s, g); r.Status.Active || r.Status.Error != "SSH authorization unavailable" || r.LeaseID != otherLease {
		t.Fatal("acknowledged SSH without a working authority socket")
	}
}

func TestSSHRejectsInvalidGrants(t *testing.T) {
	for name, mutate := range map[string]func(*transport.LiteGrant){
		"missing":          func(g *transport.LiteGrant) { g.SSHAuthorize = transport.LiteSSHAuthorize{} },
		"session":          func(g *transport.LiteGrant) { g.SSHAuthorize.SessionRef = otherLease },
		"account":          func(g *transport.LiteGrant) { g.SSHAuthorize.TargetUser = "root" },
		"host as operator": func(g *transport.LiteGrant) { g.SSHAuthorize.PublicKey = hostKey },
		"key comment":      func(g *transport.LiteGrant) { g.SSHAuthorize.PublicKey += " comment" },
		"options":          func(g *transport.LiteGrant) { g.SSHAuthorize.PublicKey = "restrict " + operatorKey },
		"whitespace":       func(g *transport.LiteGrant) { g.SSHAuthorize.PublicKey = operatorKey + "\n" },
		"wrong type":       func(g *transport.LiteGrant) { g.SSHAuthorize.PublicKey = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAAQQ" },
		"truncated":        func(g *transport.LiteGrant) { g.SSHAuthorize.PublicKey = operatorKey[:len(operatorKey)-1] },
		"pin":              func(g *transport.LiteGrant) { g.SSHAuthorize.HostPublicKey = otherKey },
		"pin comment":      func(g *transport.LiteGrant) { g.SSHAuthorize.HostPublicKey += " comment" },
		"wrong route":      func(g *transport.LiteGrant) { g.Cloudflare.Hostname = "ssh-" + otherLease + ".example.test" },
		"web hostname":     func(g *transport.LiteGrant) { g.Cloudflare.Hostname = webGrant().Cloudflare.Hostname },
		"wrong version":    func(g *transport.LiteGrant) { g.Profile.Version = 2 },
		"web authorization": func(g *transport.LiteGrant) {
			g.Profile.Name = "web"
			g.Cloudflare.Hostname = webGrant().Cloudflare.Hostname
		},
		"web on ssh hostname": func(g *transport.LiteGrant) { g.Profile.Name = "web"; g.SSHAuthorize = transport.LiteSSHAuthorize{} },
		"expired":             func(g *transport.LiteGrant) { g.ExpiresAtMS = time.Now().UnixMilli() },
		"too long": func(g *transport.LiteGrant) {
			g.ExpiresAtMS = time.Now().Add(maxLease + maxClockSkew + time.Second).UnixMilli()
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := sshSession()
			defer s.stop()
			exchange(t, s, sshGrant(otherLease))
			if !s.access.authorized(t.Context(), s.active.authorization) {
				t.Fatal("setup failed")
			}
			g := sshGrant(webGrant().LeaseID)
			mutate(&g)
			exchange(t, s, g)
			if s.running() || s.access.store.Len() != 0 || s.failure == "" {
				t.Fatal("invalid grant accepted or previous key retained")
			}
		})
	}
}

func TestSSHUnavailable(t *testing.T) {
	for _, reason := range []string{"disabled", "no socket", "missing", "invalid", "changed in flight"} {
		t.Run(reason, func(t *testing.T) {
			s := sshSession()
			defer s.stop()
			switch reason {
			case "disabled":
				s.cfg.SSHEnabled = false
				s.access.loadHostKey = func() (string, error) { t.Fatal("read host key without opt-in"); return "", nil }
			case "no socket":
				s.access.store = nil
			case "missing":
				s.access.loadHostKey = func() (string, error) { return "", errors.New("missing") }
			case "invalid":
				s.access.loadHostKey = func() (string, error) { return "invalid", nil }
			}
			s.heartbeat(t.Context(), fakeHeartbeat(func(r transport.LiteReport) (transport.LiteResponse, error) {
				if reason == "changed in flight" {
					s.access.loadHostKey = func() (string, error) { return otherKey, nil }
				} else if r.SSHHostKey != "" {
					t.Error("advertised unavailable SSH")
				}
				return transport.LiteResponse{LiteGrant: sshGrant(otherLease)}, nil
			}), "device")
			if s.running() || s.access.store.Len() != 0 {
				t.Fatal("accepted unavailable SSH")
			}
			exchange(t, s, webGrant())
			if r := exchange(t, s, transport.LiteGrant{}); !r.Status.Active || r.SSHAuthorizedKey != "" {
				t.Fatal("affected web")
			}
		})
	}
}

func TestSSHRevocation(t *testing.T) {
	for _, reason := range []string{"withdraw", "malformed", "key change", "host lost", "host rotation", "same lease web", "start failure", "connector death", "shutdown"} {
		t.Run(reason, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			s := sshSession()
			defer s.stop()
			g := sshGrant(webGrant().LeaseID)
			var kill context.CancelFunc
			s.start = func(run context.Context, cfg config.LiteConfig, cf transport.CloudflareGrant) (*connector, error) {
				child, stop := context.WithCancel(run)
				kill = stop
				return fakeConnector(child, cfg, cf)
			}
			s.heartbeat(ctx, fakeHeartbeat(func(transport.LiteReport) (transport.LiteResponse, error) {
				return transport.LiteResponse{LiteGrant: g}, nil
			}), "device")
			if !s.access.authorized(t.Context(), s.active.authorization) {
				t.Fatal("setup failed")
			}
			switch reason {
			case "withdraw":
				exchange(t, s, transport.LiteGrant{})
			case "malformed":
				s.heartbeat(ctx, fakeHeartbeat(func(transport.LiteReport) (transport.LiteResponse, error) {
					return transport.LiteResponse{}, errors.New("invalid response")
				}), "device")
			case "key change":
				g.SSHAuthorize.PublicKey = otherKey
				exchange(t, s, g)
			case "host lost", "host rotation":
				next := ""
				if reason == "host rotation" {
					next = otherKey
				}
				s.access.loadHostKey = func() (string, error) { return next, nil }
				if r := exchange(t, s, g); r.SSHAuthorizedKey != "" || r.Status.Active || r.SSHHostKey != next {
					t.Fatal("stale key reported")
				}
			case "same lease web":
				exchange(t, s, webGrant())
			case "start failure":
				s.start = func(context.Context, config.LiteConfig, transport.CloudflareGrant) (*connector, error) {
					if s.access.store.Len() != 0 {
						t.Error("old key retained during restart")
					}
					return nil, errors.New("failed to start")
				}
				g.Cloudflare.AUD = strings.Repeat("c", 64)
				exchange(t, s, g)
			case "connector death", "shutdown":
				if reason == "shutdown" {
					cancel()
				} else {
					kill()
				}
				select {
				case <-s.access.revoked:
				case <-time.After(time.Second):
					t.Fatal("no independent revocation")
				}
			}
			if s.running() || s.access.store.Len() != 0 || s.status(ctx).Active {
				t.Fatal("SSH remained active")
			}
		})
	}
}

func TestSSHReplacement(t *testing.T) {
	s := sshSession()
	defer s.stop()
	exchange(t, s, sshGrant(webGrant().LeaseID))
	first := s.process
	next := sshGrant(otherLease)
	next.SSHAuthorize.PublicKey = otherKey
	exchange(t, s, next)
	if s.process == first || s.access.store.Len() != 1 || !s.access.authorized(t.Context(), s.active.authorization) {
		t.Fatal("failed to replace authorization")
	}
	s.start = func(ctx context.Context, cfg config.LiteConfig, cf transport.CloudflareGrant) (*connector, error) {
		if cfg.Origin != localConfig().Origin || s.access.store.Len() != 0 {
			t.Error("SSH leaked to web")
		}
		return fakeConnector(ctx, cfg, cf)
	}
	if r := exchange(t, s, webGrant()); r.SSHAuthorizedKey != otherKey || r.LeaseID != otherLease {
		t.Fatal("wrong replacement acknowledgement")
	}
	if r := exchange(t, s, transport.LiteGrant{}); !r.Status.Active || r.SSHAuthorizedKey != "" || r.SSHHostKey != hostKey {
		t.Fatal("wrong web acknowledgement")
	}
}

func TestSSHReplacementExpiresDuringTeardown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := sshSession()
		defer s.stop()
		done := make(chan struct{})
		s.start = func(context.Context, config.LiteConfig, transport.CloudflareGrant) (*connector, error) {
			return &connector{done: done, ready: func(context.Context) bool { return true }}, nil
		}
		time.AfterFunc(2*time.Second, func() {
			if s.access.store.Len() != 0 {
				t.Error("SSH key retained while waiting for connector exit")
			}
			close(done)
		})
		exchange(t, s, sshGrant(otherLease))
		if !s.running() || s.access.store.Len() != 1 {
			t.Fatal("initial SSH grant failed")
		}
		s.start = fakeConnector
		next := sshGrant(webGrant().LeaseID)
		next.ExpiresAtMS = time.Now().Add(time.Second).UnixMilli()
		exchange(t, s, next)
		if s.process != nil || s.active != (lease{}) || s.last.leaseID != otherLease || s.failure == "" {
			t.Fatal("stale replacement accepted or original retry limits lost")
		}
	})
}

func TestSSHDeadlines(t *testing.T) {
	for _, reason := range []string{"loss", "absolute", "shortened"} {
		t.Run(reason, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := sshSession()
				defer s.stop()
				g := sshGrant(otherLease)
				g.ExpiresAtMS = time.Now().Add(maxLease).UnixMilli()
				if reason == "absolute" {
					g.ExpiresAtMS = time.Now().Add(25 * time.Second).UnixMilli()
				}
				exchange(t, s, g)
				p := s.process
				time.Sleep(20 * time.Second)
				remaining := maxLoss
				switch reason {
				case "absolute":
					g.ExpiresAtMS = time.Now().Add(time.Minute).UnixMilli()
					remaining = 5 * time.Second
				case "shortened":
					remaining = 3 * time.Second
					g.ExpiresAtMS = time.Now().Add(remaining).UnixMilli()
				}
				exchange(t, s, g)
				time.Sleep(remaining - time.Second)
				if !s.access.authorized(t.Context(), s.active.authorization) || !s.running() || s.process != p {
					t.Fatal("incorrect renewal")
				}
				s.heartbeat(t.Context(), fakeHeartbeat(func(transport.LiteReport) (transport.LiteResponse, error) {
					time.Sleep(time.Second)
					synctest.Wait()
					if s.access.store.Len() != 0 || s.running() {
						t.Fatal("connector or key outlived deadline during request")
					}
					return transport.LiteResponse{}, transport.ErrLiteUnavailable
				}), "device")
				if reason != "loss" {
					exchange(t, s, g)
					if s.running() || s.access.store.Len() != 0 {
						t.Fatal("renewed expired lease")
					}
				}
			})
		})
	}
}

func TestSSHHeartbeatTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := sshSession()
		defer s.stop()
		g := sshGrant(otherLease)
		exchange(t, s, g)
		s.heartbeat(t.Context(), fakeHeartbeat(func(transport.LiteReport) (transport.LiteResponse, error) {
			time.Sleep(6 * time.Second)
			return transport.LiteResponse{}, transport.ErrLiteUnavailable
		}), "device")
		if s.running() || s.access.store.Len() != 0 {
			t.Fatal("kept authorization after request timeout")
		}
		exchange(t, s, transport.LiteGrant{})
		s.heartbeat(t.Context(), fakeHeartbeat(func(transport.LiteReport) (transport.LiteResponse, error) {
			time.Sleep(6 * time.Second)
			return transport.LiteResponse{LiteGrant: g}, nil
		}), "device")
		if s.running() || s.access.store.Len() != 0 {
			t.Fatal("started from late response")
		}
	})
}

func TestSSHTransportTimeoutBeforeContextDeadline(t *testing.T) {
	s := sshSession()
	defer s.stop()
	exchange(t, s, sshGrant(otherLease))
	if !s.running() {
		t.Fatal("SSH did not start")
	}
	s.heartbeat(t.Context(), fakeHeartbeat(func(transport.LiteReport) (transport.LiteResponse, error) {
		return transport.LiteResponse{}, errors.Join(transport.ErrLiteUnavailable, context.DeadlineExceeded)
	}), "device")
	if s.running() || s.access.store.Len() != 0 {
		t.Fatal("transport timeout retained SSH access")
	}
}

func TestExpiredShorteningCannotRestoreSSH(t *testing.T) {
	s := sshSession()
	defer s.stop()
	original := sshGrant(otherLease)
	exchange(t, s, original)
	if !s.running() {
		t.Fatal("SSH did not start")
	}
	expired := original
	expired.ExpiresAtMS = time.Now().Add(-time.Second).UnixMilli()
	for _, grant := range []transport.LiteGrant{expired, original} {
		exchange(t, s, grant)
		if s.running() || s.active != (lease{}) || s.access.store.Len() != 0 {
			t.Fatal("expired lease retained or restored SSH authorization")
		}
	}
}
