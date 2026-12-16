package mini

import (
	"context"
	"encoding/json/v2"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

// Anonymous files leave no paths or credentials behind on a crash. cloudflared
// opens them as regular files via /proc/self/fd, including on config rereads.
func memoryFile(data []byte) (*os.File, error) {
	fd, err := unix.MemfdCreate("nixstasis", unix.MFD_CLOEXEC|unix.MFD_ALLOW_SEALING)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), "nixstasis")
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return nil, err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return nil, err
	}
	if _, err := unix.FcntlInt(f.Fd(), unix.F_ADD_SEALS, unix.F_SEAL_WRITE|unix.F_SEAL_GROW|unix.F_SEAL_SHRINK|unix.F_SEAL_SEAL); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func startConnector(ctx context.Context, cfg config.MiniConfig, cf transport.CloudflareGrant) (*connector, error) {
	rules, err := ingress(cfg, cf)
	if err != nil {
		return nil, err
	}
	credentials, err := json.Marshal(map[string]string{
		"AccountTag": cf.AccountID, "TunnelID": cf.TunnelID, "TunnelSecret": cf.TunnelSecret,
	})
	if err != nil {
		return nil, err
	}
	configFile, err := memoryFile(rules)
	if err != nil {
		return nil, err
	}
	defer configFile.Close()
	secretFile, err := memoryFile(credentials)
	if err != nil {
		return nil, err
	}
	defer secretFile.Close()

	var lc net.ListenConfig
	listener, err := lc.Listen(ctx, "tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	addr := listener.Addr().String()
	if err := listener.Close(); err != nil {
		return nil, err
	}
	// Only a trusted local absolute path can select the executable.
	cmd := exec.CommandContext(ctx, cfg.CloudflaredPath, "tunnel", "--no-autoupdate", "--config", "/proc/self/fd/3", "--metrics", addr, "run") // #nosec G204 -- local configuration only.
	cmd.Env = []string{"HOME=/nonexistent"}
	cmd.ExtraFiles = []*os.File{configFile, secretFile}
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}

	started := make(chan error, 1)
	done := make(chan struct{})
	go func() {
		// Linux delivers Pdeathsig when the creating thread dies.
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)
		err := cmd.Start()
		started <- err
		if err == nil {
			if err := cmd.Wait(); err != nil && ctx.Err() == nil {
				slog.Warn("cloudflared exited unexpectedly")
			}
		}
	}()
	if err := <-started; err != nil {
		return nil, err
	}
	return &connector{done: done, ready: func(ctx context.Context) bool { return probe(ctx, addr) }}, nil
}

var metricsClient = &http.Client{
	Transport:     &http.Transport{DisableKeepAlives: true},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	Timeout:       time.Second,
}

func probe(ctx context.Context, addr string) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+addr+"/ready", http.NoBody)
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
	var data struct {
		Status      int    `json:"status"`
		Connections int    `json:"readyConnections"`
		ConnectorID string `json:"connectorId"`
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4097))
	return err == nil && len(body) <= 4096 && json.Unmarshal(body, &data) == nil &&
		data.Status == http.StatusOK && data.Connections > 0 && validUUID(data.ConnectorID)
}
