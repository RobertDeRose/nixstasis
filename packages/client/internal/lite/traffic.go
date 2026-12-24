package lite

import (
	"context"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
)

var metricsClient = &http.Client{
	Transport:     &http.Transport{DisableKeepAlives: true},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	Timeout:       time.Second,
}

// trafficProbe samples only the dedicated connector's loopback metrics.
// Proxied requests include WebSocket streams carrying native SSH. Neither
// /ready nor the connector's persistent edge connections count as use.
func trafficProbe(addr string, ssh bool) func(context.Context) bool {
	var previous float64
	return func(ctx context.Context) bool {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+addr+"/metrics", http.NoBody)
		if err != nil {
			return false
		}
		resp, err := metricsClient.Do(req)
		if err != nil {
			return false
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return false
		}
		const limit = 256 << 10
		body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
		if err != nil || len(body) > limit {
			return false
		}
		total, open, ok := tunnelTraffic(string(body))
		if !ok {
			return false
		}
		used := open || (!ssh && total > previous)
		previous = total
		return used
	}
}

// tunnelTraffic reads the two unlabelled Prometheus series for this tunnel.
// Missing or invalid samples never renew a lease.
func tunnelTraffic(body string) (total float64, open, ok bool) {
	seenTotal, seenOpen := false, false
	for line := range strings.Lines(body) {
		name, raw, _ := strings.Cut(line, " ")
		if name != "cloudflared_tunnel_total_requests" && name != "cloudflared_tunnel_concurrent_requests_per_tunnel" {
			continue
		}
		n, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
		if err != nil || math.IsInf(n, 0) || math.Trunc(n) != n || n < 0 {
			return 0, false, false
		}
		if name == "cloudflared_tunnel_total_requests" {
			if seenTotal {
				return 0, false, false
			}
			total, seenTotal = n, true
		} else {
			if seenOpen {
				return 0, false, false
			}
			open, seenOpen = n > 0, true
		}
	}
	return total, open, seenTotal && seenOpen
}
