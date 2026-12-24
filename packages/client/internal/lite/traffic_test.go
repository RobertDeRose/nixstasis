package lite

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

const sample = "# TYPE cloudflared_tunnel_total_requests counter\ncloudflared_tunnel_total_requests %s\ncloudflared_tunnel_concurrent_requests_per_tunnel %s\ncloudflared_tunnel_ha_connections 4\n"

func TestTrafficProbe(t *testing.T) {
	for _, ssh := range []bool{false, true} {
		samples := []string{
			fmt.Sprintf(sample, "0", "0"), fmt.Sprintf(sample, "1", "0"), fmt.Sprintf(sample, "1", "0"),
			fmt.Sprintf(sample, "2", "1"), fmt.Sprintf(sample, "2", "1"), fmt.Sprintf(sample, "2", "0"),
			fmt.Sprintf(sample, "3", "NaN"), fmt.Sprintf(sample, "+Inf", "1"), "cloudflared_tunnel_total_requests 4\n",
			fmt.Sprintf(sample, "4", "1") + strings.Repeat("x", 256<<10), fmt.Sprintf(sample, "4", "1"),
		}
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/metrics" {
				t.Errorf("unexpected probe %q", r.URL.Path)
			}
			if len(samples) == 1 {
				w.WriteHeader(http.StatusBadGateway)
			}
			fmt.Fprint(w, samples[0])
			samples = samples[1:]
		}))
		probe := trafficProbe(server.Listener.Addr().String(), ssh)
		for i, want := range []bool{false, !ssh, false, true, true, false, false, false, false, false, false} {
			if got := probe(t.Context()); got != want {
				t.Errorf("ssh=%t sample=%d got %t", ssh, i, got)
			}
		}
		server.Close()
	}
}

func TestTrafficRenewal(t *testing.T) {
	for _, kind := range []string{"web", "ssh"} {
		t.Run(kind, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := sshSession()
				defer s.stop()
				g := webGrant()
				if kind == "ssh" {
					g = sshGrant(otherLease)
				}
				g.ExpiresAtMS = time.Now().Add(maxLease).UnixMilli()
				exchange(t, s, g)
				expected := g.ExpiresAtMS
				p := s.process
				used := false
				p.traffic = func(context.Context) bool { return used }
				// Continue polling across the original deadline without restarting the stream.
				for elapsed := time.Duration(0); elapsed < 70*time.Minute; elapsed += activeInterval {
					time.Sleep(activeInterval)
					used = elapsed == 55*time.Minute
					if used {
						expected = time.Now().Add(maxLease).UnixMilli()
						g.ExpiresAtMS = expected + maxClockSkew.Milliseconds()
					}
					report := exchange(t, s, g)
					if !report.Status.Active || report.InUse != used || !s.running() || s.process != p || s.active.expires != expected {
						t.Fatalf("wrong renewal at %v", elapsed)
					}
				}
				// A ready but idle connector cannot authorize another extension.
				original := s.active.expires
				g.ExpiresAtMS = time.Now().Add(maxLease).UnixMilli()
				exchange(t, s, g)
				if s.active.expires != original {
					t.Fatal("idle session extended")
				}
				time.Sleep(maxLoss)
				synctest.Wait()
				if s.running() {
					t.Fatal("renewal disabled watchdog")
				}
			})
		})
	}
}

func TestTrafficCannotUndoShortening(t *testing.T) {
	s := sshSession()
	defer s.stop()
	g := sshGrant(otherLease)
	exchange(t, s, g)
	s.process.traffic = func(context.Context) bool { return true }
	short := g
	short.ExpiresAtMS -= 5000
	exchange(t, s, short)
	exchange(t, s, g)
	if s.active.expires != short.ExpiresAtMS {
		t.Fatal("traffic overrode shorter deadline")
	}
}
