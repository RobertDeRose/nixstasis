package transport

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
)

const emptyReply = `{"data":{"commands":[]}}`

// socketClient opens device sockets that worker serves until it returns.
func socketClient(t *testing.T, worker func(*websocket.Conn)) *Client {
	server := httptest.NewTestServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/api/v1/devices/device/socket" || r.Header.Get("Authorization") != "Bearer secret" {
			t.Errorf("unexpected upgrade: %s %s", r.Method, r.URL.Path)
		}
		conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		worker(conn)
	}))
	return &Client{baseURL: server.URL, httpClient: server.Client(), apiKey: "secret"}
}

func openSocket(t *testing.T, worker func(*websocket.Conn)) *LiteSocket {
	t.Helper()
	socket, err := socketClient(t, worker).OpenLiteSocket(t.Context(), "device")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(socket.Close)
	return socket
}

// answer replies to each report in turn, then waits for the client to leave.
func answer(replies ...string) func(*websocket.Conn) {
	return func(conn *websocket.Conn) {
		for _, reply := range replies {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
			for message := range strings.Lines(reply) {
				_ = conn.WriteMessage(websocket.TextMessage, []byte(message))
			}
		}
		_, _, _ = conn.ReadMessage()
	}
}

func beat(t *testing.T, socket *LiteSocket) (LiteResponse, error) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	return socket.LiteHeartbeat(ctx, "device", LiteReport{LeaseID: "lease", Status: telemetry.ConnectionStatus{Active: true}})
}

func ended(socket *LiteSocket) bool {
	synctest.Wait()
	select {
	case <-socket.Done():
		return true
	default:
		return false
	}
}

func TestLiteSocketExchangesReports(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var report string
		socket := openSocket(t, func(conn *websocket.Conn) {
			_, data, _ := conn.ReadMessage()
			report = string(data)
			_ = conn.WriteMessage(websocket.TextMessage, []byte(`{"data":{"commands":[],"remote_access_lease_id":"lease"}}`))
			answer("{\"wake\":true}\n{\"wake\":true}\n"+emptyReply, `{"error":"Service unavailable","status":503}`, emptyReply)(conn)
		})
		response, err := beat(t, socket)
		if err != nil || response.LeaseID != "lease" {
			t.Fatalf("got %+v, %v", response, err)
		}
		// The connection's own address needs no earlier report.
		if want := `{"capabilities":["cloudflare-web-v1"],"connection_status":{"active":true},"remote_access_lease_id":"lease","uplink":{"ip":"192.0.2.1"}}`; report != want {
			t.Errorf("sent %s, want %s", report, want)
		}

		// A wake during a report stays pending without being taken for the reply.
		if _, err := beat(t, socket); err != nil {
			t.Fatal(err)
		}
		<-socket.Wake()
		select {
		case <-socket.Wake():
			t.Error("requests for one heartbeat were not combined")
		default:
		}

		// A failed report must not cost the connection.
		if _, err := beat(t, socket); !errors.Is(err, HTTPStatusError(http.StatusServiceUnavailable)) || errors.Is(err, ErrLiteUnavailable) {
			t.Errorf("got %v", err)
		}
		if _, err := beat(t, socket); err != nil || ended(socket) {
			t.Errorf("connection ended: %v", err)
		}
	})
}

func TestLiteSocketTimeoutEndsConnection(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		socket := openSocket(t, func(conn *websocket.Conn) {
			_, _, _ = conn.ReadMessage()
			time.Sleep(6 * time.Second)
			_ = conn.WriteMessage(websocket.TextMessage, []byte(emptyReply))
		})
		start := time.Now()
		_, err := beat(t, socket)
		if !errors.Is(err, ErrLiteUnavailable) || !errors.Is(err, context.DeadlineExceeded) || time.Since(start) != 5*time.Second {
			t.Errorf("got %v after %v", err, time.Since(start))
		}
		if !ended(socket) || !errors.Is(socket.Err(), ErrLiteUnavailable) {
			t.Error("a late reply could answer the next report")
		}
		if _, err := beat(t, socket); !errors.Is(err, ErrLiteUnavailable) {
			t.Errorf("closed connection returned %v", err)
		}
		time.Sleep(2 * time.Second) // Let the late reply fail.
	})
}

func TestLiteSocketEnds(t *testing.T) {
	for name, tt := range map[string]struct {
		worker func(*websocket.Conn)
		want   error
	}{
		"revoked": {func(conn *websocket.Conn) {
			_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(4403, "Device is not approved"))
		}, HTTPStatusError(http.StatusForbidden)},
		"replaced": {func(conn *websocket.Conn) {
			_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "Replaced"))
		}, ErrLiteUnavailable},
		"dropped": {func(*websocket.Conn) {}, ErrLiteUnavailable},
		"unrequested reply": {func(conn *websocket.Conn) {
			_ = conn.WriteMessage(websocket.TextMessage, []byte(emptyReply))
			_, _, _ = conn.ReadMessage()
		}, errLiteMessage},
		"malformed message": {func(conn *websocket.Conn) {
			_ = conn.WriteMessage(websocket.TextMessage, []byte("{"))
			_, _, _ = conn.ReadMessage()
		}, errLiteMessage},
		"reply disguised as a wake": {func(conn *websocket.Conn) {
			_ = conn.WriteMessage(websocket.TextMessage, []byte(`{"wake":true,"data":{"commands":[]}}`))
			_, _, _ = conn.ReadMessage()
		}, errLiteMessage},
		"binary message": {func(conn *websocket.Conn) {
			_ = conn.WriteMessage(websocket.BinaryMessage, []byte(`{"wake":true}`))
			_, _, _ = conn.ReadMessage()
		}, errLiteMessage},
		"oversized message": {func(conn *websocket.Conn) {
			_ = conn.WriteMessage(websocket.TextMessage, make([]byte, maxAPIResponseBytes+1))
			_, _, _ = conn.ReadMessage()
		}, errLiteMessage},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				socket := openSocket(t, tt.worker)
				<-socket.Done()
				if !errors.Is(socket.Err(), tt.want) || errors.Is(socket.Err(), ErrLiteUnavailable) != errors.Is(tt.want, ErrLiteUnavailable) {
					t.Errorf("got %v, want %v", socket.Err(), tt.want)
				}
				if _, err := beat(t, socket); !errors.Is(err, tt.want) {
					t.Errorf("heartbeat returned %v, want %v", err, tt.want)
				}
			})
		})
	}
}

func TestLiteSocketRefusedDuringReport(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		socket := openSocket(t, func(conn *websocket.Conn) {
			_, _, _ = conn.ReadMessage()
			_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(4403, ""))
		})
		start := time.Now()
		if _, err := beat(t, socket); !errors.Is(err, HTTPStatusError(http.StatusForbidden)) || time.Since(start) != 0 {
			t.Errorf("got %v after %v", err, time.Since(start))
		}
	})
}

func TestLiteSocketDetectsDeadConnection(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		silent := make(chan struct{})
		socket := openSocket(t, func(conn *websocket.Conn) {
			// Reading answers protocol pings. Stop without closing, like a lost route.
			_ = conn.SetReadDeadline(time.Now().Add(time.Hour))
			_, _, _ = conn.ReadMessage()
			<-silent
		})
		time.Sleep(time.Hour)
		if ended(socket) {
			t.Fatal("idle connection ended")
		}
		start := time.Now()
		<-socket.Done()
		if lost := time.Since(start); lost > liteSilenceLimit || !errors.Is(socket.Err(), ErrLiteUnavailable) {
			t.Errorf("got %v after %v", socket.Err(), lost)
		}
		close(silent)
	})
}

func TestOpenLiteSocketFailures(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for _, status := range []int{http.StatusFound, http.StatusForbidden, http.StatusNotFound, http.StatusServiceUnavailable} {
			requests := 0
			server := httptest.NewTestServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				requests++
				w.Header().Set("Location", "/elsewhere")
				w.WriteHeader(status)
			}))
			client := &Client{baseURL: server.URL, httpClient: server.Client(), apiKey: "secret"}
			_, err := client.OpenLiteSocket(t.Context(), "device")
			if !errors.Is(err, HTTPStatusError(status)) || requests != 1 {
				t.Errorf("status %d: got %v after %d requests", status, err, requests)
			}
		}
	})
}

func TestOpenLiteSocketUnreachable(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := httptest.NewTestServer(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			<-r.Context().Done() // Never answer the upgrade.
		}))
		client := &Client{baseURL: server.URL, httpClient: server.Client(), apiKey: "secret"}
		start := time.Now()
		_, err := client.OpenLiteSocket(t.Context(), "device")
		if !errors.Is(err, ErrLiteUnavailable) || time.Since(start) != liteHandshakeTimeout {
			t.Errorf("got %v after %v", err, time.Since(start))
		}
		if _, err := client.OpenLiteSocket(t.Context(), "../device"); err == nil || errors.Is(err, ErrLiteUnavailable) {
			t.Errorf("invalid ID returned %v", err)
		}
	})
}

// The API also serves HTTP/2, which cannot carry the upgrade.
func TestLiteSocketOverTLS(t *testing.T) {
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		answer(emptyReply)(conn)
	}))
	server.EnableHTTP2 = true
	server.StartTLS()
	defer server.Close()
	client := &Client{baseURL: server.URL, httpClient: server.Client(), apiKey: "secret"}
	socket, err := client.OpenLiteSocket(t.Context(), "device")
	if err != nil {
		t.Fatal(err)
	}
	defer socket.Close()
	if _, err := beat(t, socket); err != nil {
		t.Error(err)
	}
	client.httpClient = &http.Client{Transport: &http.Transport{}}
	if _, err := client.OpenLiteSocket(t.Context(), "device"); !errors.Is(err, ErrLiteUnavailable) {
		t.Errorf("untrusted certificate returned %v", err)
	}
}
