package lite

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/script"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

const readyBody = `{"status":200,"readyConnections":1,"connectorId":"22222222-2222-4222-8222-222222222222"}`

// TestMain lets the test binary stand in for cloudflared.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "tunnel" {
		fakeCloudflared()
		os.Exit(1)
	}
	os.Exit(m.Run())
}

func fakeCloudflared() {
	if len(os.Args) != 8 || !slices.Equal(os.Args[1:6], []string{"tunnel", "--no-autoupdate", "--config", "/proc/self/fd/3", "--metrics"}) || os.Args[7] != "run" || !strings.HasPrefix(os.Args[6], "127.0.0.1:") || os.Getenv("TUNNEL_TOKEN") != "" {
		return
	}
	cf := webGrant().Cloudflare
	raw, err := os.ReadFile("/proc/self/fd/4")
	var creds map[string]string
	if err != nil || json.Unmarshal(raw, &creds) != nil || len(creds) != 3 || creds["TunnelSecret"] != cf.TunnelSecret || creds["AccountTag"] != cf.AccountID || creds["TunnelID"] != cf.TunnelID {
		return
	}
	for _, path := range []string{"/proc/self/fd/3", "/proc/self/fd/4"} {
		info, err := os.Stat(path)
		if err != nil || info.Mode().Perm() != 0o600 || os.WriteFile(path, []byte("change"), 0o600) == nil {
			return
		}
	}
	rules, err := os.ReadFile("/proc/self/fd/3")
	if err != nil || bytes.Contains(rules, []byte(cf.TunnelSecret)) || !bytes.Contains(rules, []byte(`"required":true`)) {
		return
	}
	if os.WriteFile("metrics.addr", []byte(os.Args[6]), 0o600) != nil {
		return
	}
	http.ListenAndServe(os.Args[6], http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ready":
			io.WriteString(w, readyBody)
		case "/metrics":
			io.WriteString(w, "cloudflared_tunnel_total_requests 1\ncloudflared_tunnel_concurrent_requests_per_tunnel 0\n")
		}
	}))
}

func TestProbe(t *testing.T) {
	for _, tt := range []struct {
		code int
		body string
		want bool
	}{
		{200, readyBody, true},
		{503, readyBody, false},
		{200, "OK", false},
		{200, "{}", false},
		{200, strings.Replace(readyBody, `"readyConnections":1`, `"readyConnections":0`, 1), false},
		{200, strings.Replace(readyBody, "22222222", "bad", 1), false},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tt.code)
			io.WriteString(w, tt.body)
		}))
		got := probe(t.Context(), server.Listener.Addr().String())
		server.Close()
		if got != tt.want {
			t.Errorf("probe returned %v for %s", got, tt.body)
		}
	}
}

func TestLiteRun(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("TUNNEL_TOKEN", "must-not-be-inherited")
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	grant := webGrant()
	n := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/socket") {
			http.NotFound(w, r)
			return
		}
		n++
		body, _ := io.ReadAll(r.Body)
		switch n {
		case 1:
			raw, err := json.Marshal(map[string]any{"data": struct {
				transport.LiteGrant
				Commands []string `json:"commands"`
			}{grant, []string{}}})
			if err != nil {
				t.Error(err)
			}
			w.Write(raw)
		case 2:
			if !bytes.Contains(body, []byte(`"active":true`)) || !bytes.Contains(body, []byte(`"in_use":true`)) || !bytes.Contains(body, []byte(grant.LeaseID)) {
				t.Errorf("missing readiness: %s", body)
			}
			io.WriteString(w, `{"data":{"commands":[]}}`)
		default:
			if bytes.Contains(body, []byte("lease_id")) || !bytes.Contains(body, []byte(`"active":false`)) {
				t.Errorf("withdrawal failed: %s", body)
			}
			cancel()
		}
	}))
	client, err := transport.NewClient(config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	client.SetAPIKey("test-token")
	err = Run(ctx, localConfig(), 50*time.Millisecond, client, "device", script.RuntimeConfig{}, transport.LiteIcons{})
	server.Close()
	if err != nil || n != 3 {
		t.Fatalf("Run returned %v after %d requests", err, n)
	}
	addr, err := os.ReadFile("metrics.addr")
	if err != nil || probe(t.Context(), string(addr)) {
		t.Error("connector did not stop on withdrawal")
	}
}

// TestLiteRunOverSocket serves a whole lease without a second HTTP heartbeat.
func TestLiteRunOverSocket(t *testing.T) {
	t.Chdir(t.TempDir())
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	grant, err := json.Marshal(map[string]any{"data": struct {
		transport.LiteGrant
		Commands []string `json:"commands"`
	}{webGrant(), []string{}}})
	if err != nil {
		t.Fatal(err)
	}
	var polls atomic.Int32
	stopped := make(chan bool, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/socket") {
			polls.Add(1)
			io.WriteString(w, `{"data":{"commands":[]}}`)
			return
		}
		conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		defer cancel()
		exchange := func(reply string) string {
			_, report, err := conn.ReadMessage()
			if err != nil {
				t.Error(err)
			}
			_ = conn.WriteMessage(websocket.TextMessage, []byte(reply))
			return string(report)
		}
		exchange(`{"data":{"commands":[]}}`)
		_ = conn.WriteMessage(websocket.TextMessage, []byte(`{"wake":true}`))
		exchange(string(grant))
		if report := exchange(string(grant)); !strings.Contains(report, `"active":true`) {
			t.Errorf("missing readiness: %s", report)
		}
		addr, err := os.ReadFile("metrics.addr")
		if err != nil {
			t.Error(err)
		}
		// Revocation closes the socket. The client must stop access without another report.
		_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(4403, ""))
		until := time.Now().Add(3 * time.Second)
		for probe(r.Context(), string(addr)) && time.Now().Before(until) {
			time.Sleep(20 * time.Millisecond)
		}
		stopped <- !probe(r.Context(), string(addr))
	}))
	defer server.Close()
	client, err := transport.NewClient(config.APIConfig{URL: server.URL, AllowLoopbackHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	client.SetAPIKey("test-token")
	if err := Run(ctx, localConfig(), time.Hour, client, "device", script.RuntimeConfig{}, transport.LiteIcons{}); err != nil {
		t.Fatal(err)
	}
	select {
	case ok := <-stopped:
		if !ok {
			t.Error("connector survived the revocation")
		}
	default:
		t.Error("the socket did not carry a lease")
	}
	if n := polls.Load(); n > 2 {
		t.Errorf("sent %d HTTP heartbeats", n)
	}
}

// TestParentDeath kills the polling process before deferred cleanup can run.
func TestParentDeath(t *testing.T) {
	if os.Getenv("LITE_TEST_PARENT") == "1" {
		process, err := startConnector(t.Context(), localConfig(), webGrant().Cloudflare)
		if err != nil {
			t.Fatal(err)
		}
		<-process.done
		t.Fatal("connector exited before parent")
	}
	dir := t.TempDir()
	cmd := exec.CommandContext(t.Context(), "/proc/self/exe", "-test.run=^TestParentDeath$")
	cmd.Dir = dir
	cmd.Env = []string{"LITE_TEST_PARENT=1"}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Wait()
	defer cmd.Process.Kill()
	until := time.Now().Add(5 * time.Second)
	var addr []byte
	for {
		addr, _ = os.ReadFile(filepath.Join(dir, "metrics.addr"))
		if len(addr) > 0 && probe(t.Context(), string(addr)) {
			break
		}
		if time.Now().After(until) {
			t.Fatal("connector never ready")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	until = time.Now().Add(2 * time.Second)
	for probe(t.Context(), string(addr)) {
		if time.Now().After(until) {
			t.Fatal("connector survived poller crash")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestConnectorDeadlinesWithoutPolling(t *testing.T) {
	for _, reason := range []string{"expiry", "loss"} {
		t.Run(reason, func(t *testing.T) {
			t.Chdir(t.TempDir())
			s := session{cfg: localConfig(), start: startConnector}
			defer s.stop()
			g := webGrant()
			now := time.Now()
			requested := now
			if reason == "expiry" {
				g.ExpiresAtMS = now.Add(time.Second).UnixMilli()
			} else {
				requested = now.Add(-29 * time.Second)
			}
			s.apply(t.Context(), g, requested)
			s.awaitReady(t.Context(), nil)
			if !s.status(t.Context()).Active {
				t.Fatal("connector did not become ready")
			}
			select {
			case <-s.process.done:
				if time.Since(now) < 950*time.Millisecond {
					t.Fatal("connector stopped early")
				}
			case <-time.After(2 * time.Second):
				t.Fatal("connector survived its deadline")
			}
		})
	}
}
