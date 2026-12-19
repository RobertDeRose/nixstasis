package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/spf13/cobra"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/commandpolicy"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/commands"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/frp"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/inventory"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/lite"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/script"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/sshauth"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/telemetry"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

var pollCmd = &cobra.Command{
	Use:   "poll",
	Short: "Start the telemetry polling loop",
	RunE: func(cmd *cobra.Command, _ []string) error {
		cfg, err := commandConfig(cmd)
		if err != nil {
			return err
		}
		return runPoll(cfg)
	},
}

func init() {
	rootCmd.AddCommand(pollCmd)
}

// enrolledClient binds the stored runtime credential to the API client used by
// polling and the local Lite button handler.
func enrolledClient(cfg *config.Config, store *identity.Store) (*transport.Client, identity.Credentials, error) {
	credentials, err := store.Load()
	if err != nil {
		return nil, identity.Credentials{}, fmt.Errorf("no device identity found, please run 'nixstasis register' first: %w", err)
	}
	if credentials.UUID == "" || credentials.Token == "" {
		return nil, identity.Credentials{}, fmt.Errorf("device credentials are incomplete, please run 'nixstasis register' after approval")
	}

	client, err := transport.NewClient(cfg.API)
	if err != nil {
		return nil, identity.Credentials{}, err
	}
	client.SetAPIKey(credentials.Token)

	return client, credentials, nil
}

// loadLiteIcons keeps a bad dark override from displacing a usable default.
func loadLiteIcons(cfg config.IdentityConfig) transport.LiteIcons {
	icon, err := identity.LoadIcon(cfg.IconPath)
	if err != nil {
		slog.Warn("Using the default device illustration", "error", err)
		return transport.LiteIcons{Default: []byte{}}
	}
	icons := transport.LiteIcons{Default: icon}
	if len(icon) > 0 && cfg.DarkIconPath != "" {
		icons.Dark, err = identity.LoadIcon(cfg.DarkIconPath)
		if err != nil {
			slog.Warn("Using the same device icon in both themes", "error", err)
		}
	}
	return icons
}

// runPoll loads credentials and starts the selected heartbeat loop. Full
// resolves the identity MAC and backs off on failure. Lite manages its own cadence.
func runPoll(cfg *config.Config) error {
	startTime := time.Now()
	slog.Info("Starting polling service")

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// 1. Load Identity
	store := identity.NewStore(config.IdentityPath())
	client, credentials, err := enrolledClient(cfg, store)
	if err != nil {
		return err
	}
	uuid := credentials.UUID
	slog.Info("Device identity loaded", "uuid", uuid)
	if cfg.Lite.Enabled {
		return lite.Run(ctx, cfg.Lite, pollInterval(cfg), client, uuid, localRuntime(cfg), loadLiteIcons(cfg.Identity))
	}

	// 2. Resolve the identity MAC once so heartbeats keep reporting the registered MAC.
	mac, err := resolvePollMAC(ctx, cfg, store, credentials)
	if err != nil {
		return err
	}

	// 3. Setup Components
	policyStore := commandpolicy.NewStore(config.CommandPolicyPath())
	runtimeCfg := localRuntime(cfg)
	runtimeCfg.ExecCommandAllowlist, runtimeCfg.CommandPolicyVersion, runtimeCfg.CommandPolicyRevision = initialCommandPolicy(cfg, policyStore)
	frpManager := frp.NewManager()
	sshAuthStore := sshauth.NewStore()
	sshAuthoritySocket := sshAuthoritySocketPath(cfg)
	sshAuthServer := sshauth.NewServer(sshAuthoritySocket, sshAuthStore)
	if err := sshAuthServer.Start(ctx); err != nil {
		return fmt.Errorf("start ssh authorization server: %w", err)
	}
	slog.Info("SSH authorization server listening", "socket", sshAuthoritySocket)
	cmdHandler := commands.NewHandlerWithSSHAuthRuntimeConfigAndPolicyStore(cfg.Scripts.Dir, sshAuthStore, &runtimeCfg, policyStore)

	var consecutiveFailures int
	interval := pollInterval(cfg)
	pollState := &remoteAccessPollState{}

	// Run immediately once
	if err := pollOnce(ctx, cfg, client, &runtimeCfg, frpManager, cmdHandler, uuid, mac, startTime, pollState); err != nil {
		slog.Error("Initial poll failed", "error", err)
		consecutiveFailures++
	}
	nextDelay := nextPollDelay(consecutiveFailures, interval)
	timer := time.NewTimer(nextDelay)
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			slog.Info("Shutting down polling service", "reason", ctx.Err())
			return nil
		case <-timer.C:
			if err := pollOnce(ctx, cfg, client, &runtimeCfg, frpManager, cmdHandler, uuid, mac, startTime, pollState); err != nil {
				consecutiveFailures++
				slog.Error("Poll failed", "error", err, "consecutive_failures", consecutiveFailures)
			} else {
				consecutiveFailures = 0
			}
			nextDelay = nextPollDelay(consecutiveFailures, interval)
			if consecutiveFailures > 0 {
				slog.Info("Backing off before next poll", "delay", nextDelay, "consecutive_failures", consecutiveFailures)
			}
			timer.Reset(nextDelay)
		}
	}
}

func sshAuthoritySocketPath(cfg *config.Config) string {
	const fixedPath = sshauth.DefaultSocketPath

	if cfg != nil && cfg.Runtime.SSHAuthoritySocket != "" && cfg.Runtime.SSHAuthoritySocket != fixedPath {
		slog.Warn(
			"ignoring non-default SSH authority socket; using fixed installation path",
			"configured_socket",
			cfg.Runtime.SSHAuthoritySocket,
			"socket",
			fixedPath,
		)
	}

	return fixedPath
}

// localRuntime shares the device's configured Stary limits across both server modes.
// Only Full applies policy previously delivered by a Full server.
func localRuntime(cfg *config.Config) script.RuntimeConfig {
	return script.RuntimeConfig{
		Timeout:               5 * time.Second,
		WarnAfter:             3 * time.Second,
		MQTTBroker:            runtimeMQTTBroker(cfg.Runtime.MQTTBroker),
		ExecCommandAllowlist:  cfg.Runtime.ExecCommands,
		ExecArgumentAllowlist: cfg.Runtime.ExecCommandArgs,
		ReadFileAllowlist:     cfg.Runtime.ReadFiles,
		ExecWorkDir:           cfg.Runtime.ExecWorkDir,
		ExecEnv:               cfg.Runtime.ExecEnv,
		MQTTPublishTopics:     cfg.Runtime.MQTTPublishTopics,
		MQTTSubscribeTopics:   cfg.Runtime.MQTTSubscribeTopics,
	}
}

func initialCommandPolicy(cfg *config.Config, store *commandpolicy.Store) (allowlist map[string]string, version string, revision int) {
	if store != nil {
		state, err := store.Load()
		if err == nil {
			return state.Commands, state.Version, state.Revision
		}
		if !errors.Is(err, commandpolicy.ErrNoPolicy) {
			slog.Warn("Failed to load persisted command policy", "error", err)
		}
	}
	if cfg == nil {
		return nil, "", 0
	}
	return cfg.Runtime.ExecCommands, "", 0
}

func runtimeMQTTBroker(configured string) string {
	if configured != "" {
		return configured
	}
	return os.Getenv("NIXSTASIS_MQTT_BROKER")
}

func pollInterval(cfg *config.Config) time.Duration {
	if cfg != nil && cfg.Poll.Interval > 0 {
		return cfg.Poll.Interval
	}
	return 30 * time.Second
}

const maxBackoff = 5 * time.Minute

func nextPollDelay(failures int, base time.Duration) time.Duration {
	if failures <= 0 {
		return base
	}
	return backoffDelay(failures, base)
}

// backoffDelay returns the full delay with jitter based on the number of
// consecutive poll failures.
func backoffDelay(failures int, base time.Duration) time.Duration {
	if failures <= 0 {
		return base
	}

	// Exponential: base * 2^(failures-1), capped at maxBackoff.
	delay := base
	for i := 1; i < failures && delay < maxBackoff; i++ {
		delay *= 2
	}
	if delay > maxBackoff {
		delay = maxBackoff
	}

	jitterWindow := delay / 2
	if jitterWindow <= 1 {
		return delay
	}

	// Add jitter: +/- 25% of delay, clamped so the result is always positive.
	jitter := time.Duration(rand.Int64N(int64(jitterWindow))) - delay/4 // #nosec G404 -- jitter does not require cryptographic randomness.
	d := delay + jitter
	if d <= 0 {
		d = 1
	}
	return d
}

type pollClient interface {
	Poll(ctx context.Context, uuid string, payload telemetry.Payload, status telemetry.ConnectionStatus) (*transport.PollResponse, error)
	SendCommandResults(ctx context.Context, uuid string, results []transport.CommandResult) error
	FetchCommandPayload(ctx context.Context, uuid, ref string) (*transport.CommandPayload, error)
}

type scriptRunner interface {
	ExecuteScripts(ctx context.Context, scripts []script.ScriptInfo) (map[string]script.ScriptResult, error)
}

type frpController interface {
	Start(configPath string, frpConfig config.FRPConfig) error
	Stop() error
	GetStatus() telemetry.ConnectionStatus
}

type remoteAccessPollState struct {
	tokenHash             string
	profileKey            string
	expiresAtMS           int64
	leaseID               string
	commandInventoryProbe *transport.CommandInventoryProbe
}

type inventoryPollClient interface {
	PollWithInventory(ctx context.Context, uuid string, payload telemetry.Payload, status telemetry.ConnectionStatus, inventory *transport.CommandInventoryEvidence) (*transport.PollResponse, error)
}

// secureHeartbeatPollClient is implemented by the real transport client. The
// optional interface keeps lightweight test and E2E poll clients compatible.
type secureHeartbeatPollClient interface {
	PollWithInventoryAndHostKey(ctx context.Context, uuid string, payload telemetry.Payload, status telemetry.ConnectionStatus, inventory *transport.CommandInventoryEvidence, sshHostKey string) (*transport.PollResponse, error)
}

func collectCommandInventory(ctx context.Context, state *remoteAccessPollState) *transport.CommandInventoryEvidence {
	if state == nil || state.commandInventoryProbe == nil {
		return nil
	}
	return inventory.Collect(ctx, state.commandInventoryProbe)
}

func sendHeartbeat(ctx context.Context, client pollClient, uuid string, payload telemetry.Payload, status telemetry.ConnectionStatus, commandInventory *transport.CommandInventoryEvidence, sshHostKey string) (*transport.PollResponse, error) {
	if secure, ok := client.(secureHeartbeatPollClient); ok {
		return secure.PollWithInventoryAndHostKey(ctx, uuid, payload, status, commandInventory, sshHostKey)
	}
	if extended, ok := client.(inventoryPollClient); ok {
		return extended.PollWithInventory(ctx, uuid, payload, status, commandInventory)
	}
	return client.Poll(ctx, uuid, payload, status)
}

// resolvePollMAC returns the identity MAC for heartbeats. Without a configured
// interface it records the detected MAC on identities saved before the MAC was
// recorded, so later restarts keep the first detection.
func resolvePollMAC(ctx context.Context, cfg *config.Config, store *identity.Store, credentials identity.Credentials) (string, error) {
	mac, err := identity.ResolveMAC(ctx, cfg.Identity.Interface, credentials.MACAddress, cfg.API.URL)
	if err != nil {
		return "", err
	}
	if credentials.MACAddress == "" && cfg.Identity.Interface == "" {
		credentials.MACAddress = mac
		if err := store.Save(credentials); err != nil {
			return "", fmt.Errorf("failed to record identity MAC: %w", err)
		}
	}
	return mac, nil
}

// pollOnce sends telemetry using the supplied identity MAC, executes server
// commands, and reconciles remote access with the heartbeat response.
//
//nolint:gocyclo // Poll orchestration intentionally keeps telemetry, commands, and FRP decisions in one cycle.
func pollOnce(ctx context.Context, cfg *config.Config, client pollClient, runtimeCfg *script.RuntimeConfig, frpManager frpController, cmdHandler commandExecutor, uuid, mac string, startTime time.Time, state *remoteAccessPollState) error {
	pollStart := time.Now()

	// Re-detect dynamic identity details (IP might change)
	ip, err := identity.GetPrimaryIP(ctx)
	if err != nil {
		slog.Warn("Failed to get primary IP", "error", err)
	}
	id := identity.DeviceIdentity{
		UUID:       uuid,
		MACAddress: mac,
		IPAddress:  ip,
		Name:       identity.GenerateDeviceName(mac),
	}

	scripts, err := script.DiscoverScripts(cfg.Scripts.Dir)
	if err != nil {
		slog.Warn("Error discovering scripts", "error", err)
	}
	executor := script.NewExecutor(*runtimeCfg)
	scriptReports, scriptErrors := runScripts(ctx, executor, scripts)

	// Get FRP Status
	status := frpManager.GetStatus()

	// Construct Payload
	payload := telemetry.Payload{
		Device: telemetry.DeviceStatus{
			Identity: id,
			Uptime:   uptimeSeconds(startTime),
		},
		Scripts: scriptReports,
		Meta: telemetry.PollMeta{
			Timestamp: time.Now(),
			Duration:  time.Since(pollStart).String(),
			Errors:    scriptErrors,
		},
	}

	commandInventory := collectCommandInventory(ctx, state)
	sshHostKey, hostKeyErr := sshauth.LoadHostPublicKey()
	if hostKeyErr != nil {
		slog.Debug("SSH host public key unavailable", "error", hostKeyErr)
	}

	slog.Debug("Sending telemetry", "scripts", len(payload.Scripts), "uptime", payload.Device.Uptime)
	resp, err := sendHeartbeat(ctx, client, uuid, payload, status, commandInventory, sshHostKey)
	if err != nil {
		return err
	}
	if state != nil {
		state.commandInventoryProbe = resp.CommandInventoryProbe
	}

	if err := handleCommandResponses(ctx, client, client, cmdHandler, uuid, resp.Commands); err != nil {
		slog.Error("Failed to handle command responses", "error", err)
	}

	// Re-read FRP status right before acting to avoid TOCTOU race with
	// the status snapshot sent in the telemetry payload above.
	currentFRPStatus := frpManager.GetStatus()

	switch {
	case resp.RemoteAccessToken != "" && (resp.RemoteAccessExpiresAtMS == 0 || resp.RemoteAccessExpiresAtMS > time.Now().UnixMilli()):
		remoteAccessTokenHash := tokenHash(resp.RemoteAccessToken)
		profileKey, profileErr := remoteAccessProfileKey(cfg.FRP, resp.RemoteAccessProfile)
		if profileErr != nil {
			slog.Error("Rejected server remote access profile", "error", profileErr)
			if currentFRPStatus.Active {
				if err := frpManager.Stop(); err != nil {
					slog.Error("Failed to stop FRP after rejecting route profile", "error", err)
				} else {
					clearRemoteAccessState(state)
				}
			} else {
				clearRemoteAccessState(state)
			}
			reportFRPError(frpManager, profileErr)
			break
		}

		switch {
		case !currentFRPStatus.Active:
			startFRP(frpManager, cfg, uuid, resp.RemoteAccessToken, resp.RemoteAccessProfile, remoteAccessTokenHash, profileKey, state)
		case state != nil && ((state.profileKey != "" && state.profileKey != profileKey) || state.leaseID != resp.RemoteAccessLeaseID || credentialNeedsRefresh(state.expiresAtMS, resp.RemoteAccessExpiresAtMS)):
			slog.Info("Server remote access profile or credential validity changed, restarting FRP")
			if err := frpManager.Stop(); err != nil {
				slog.Error("Failed to stop FRP before restart", "error", err)
			} else {
				clearRemoteAccessState(state)
				startFRP(frpManager, cfg, uuid, resp.RemoteAccessToken, resp.RemoteAccessProfile, remoteAccessTokenHash, profileKey, state)
			}
		case state != nil && (state.tokenHash == "" || state.profileKey == ""):
			slog.Info("Server remote access state unknown, restarting FRP")
			if err := frpManager.Stop(); err != nil {
				slog.Error("Failed to stop FRP before restart", "error", err)
			} else {
				startFRP(frpManager, cfg, uuid, resp.RemoteAccessToken, resp.RemoteAccessProfile, remoteAccessTokenHash, profileKey, state)
			}
		}
		if state != nil && state.tokenHash == remoteAccessTokenHash {
			state.expiresAtMS = resp.RemoteAccessExpiresAtMS
			state.leaseID = resp.RemoteAccessLeaseID
		}
	default:
		if currentFRPStatus.Active {
			slog.Info("Server disabled remote access, stopping FRP")
			if err := frpManager.Stop(); err != nil {
				slog.Error("Failed to stop FRP", "error", err)
			} else {
				clearRemoteAccessState(state)
				clearFRPError(frpManager)
			}
		} else {
			clearRemoteAccessState(state)
			clearFRPError(frpManager)
		}
	}

	return nil
}

func startFRP(frpManager frpController, cfg *config.Config, uuid, authToken string, selection *config.RouteProfileSelection, authTokenHash, profileKey string, state *remoteAccessPollState) {
	slog.Info("Server requested remote access, starting FRP", "profile", profileKey)
	configPath := config.FRPCConfigPath()
	frpConfig := runtimeFRPConfig(cfg.FRP, uuid)
	frpConfig.AuthToken = authToken
	if selection != nil {
		frpConfig.SelectedProfileName = selection.Name
		frpConfig.SelectedProfileVersion = selection.Version
	}
	if err := frpManager.Start(configPath, frpConfig); err != nil {
		slog.Error("Failed to start FRP", "error", err)
		return
	}
	if state != nil {
		state.tokenHash = authTokenHash
		state.profileKey = profileKey
	}
}

func remoteAccessProfileKey(frpConfig config.FRPConfig, selection *config.RouteProfileSelection) (string, error) {
	if selection == nil {
		return "", errors.New("remote access response did not name a route profile")
	}
	_, resolved, err := config.ResolveRouteProfile(frpConfig, selection)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s:%d", resolved.Name, resolved.Version), nil
}

// Renew before the stored credential expires, without churning on each newly signed heartbeat.
func credentialNeedsRefresh(storedExpiry, nextExpiry int64) bool {
	if nextExpiry <= 0 {
		return false
	}
	return storedExpiry <= 0 || nextExpiry < storedExpiry ||
		(storedExpiry <= time.Now().Add(30*time.Second).UnixMilli() && nextExpiry > storedExpiry)
}

func clearRemoteAccessState(state *remoteAccessPollState) {
	if state != nil {
		state.tokenHash = ""
		state.profileKey = ""
		state.expiresAtMS = 0
		state.leaseID = ""
	}
}

func reportFRPError(frpManager frpController, err error) {
	if reporter, ok := frpManager.(interface{ SetError(string) }); ok {
		reporter.SetError(err.Error())
	}
}

func clearFRPError(frpManager frpController) {
	if reporter, ok := frpManager.(interface{ SetError(string) }); ok {
		reporter.SetError("")
	}
}

func tokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return fmt.Sprintf("%x", sum[:])
}

func runtimeFRPConfig(base config.FRPConfig, uuid string) config.FRPConfig {
	frpConfig := base
	frpConfig.AuthToken = ""
	// Remote-access identity is derived from the registered device ID so a
	// local configuration override cannot claim another device namespace.
	frpConfig.Name = identity.GenerateDeviceName(uuid)
	return frpConfig
}

func runScripts(ctx context.Context, executor scriptRunner, scripts []script.ScriptInfo) (reports map[string]telemetry.Report, errorMessages []string) {
	scripts = script.SelectLatestScripts(scripts)

	scriptStart := time.Now()
	scriptResults, err := executor.ExecuteScripts(ctx, scripts)
	if err != nil {
		slog.Error("Error executing scripts", "error", err)
	}
	scriptDuration := time.Since(scriptStart)
	slog.Info(fmt.Sprintf("polled using %d scripts in %d ms", len(scripts), scriptDuration.Milliseconds()))
	if scriptDuration > 5*time.Second {
		slog.Warn("script polling exceeded 5s", "duration_ms", scriptDuration.Milliseconds())
	}

	scriptReports := make(map[string]telemetry.Report)
	var scriptErrors []string
	for name, res := range scriptResults {
		scriptReports[name] = script.ToReport(res)
		if res.Status != script.StatusSuccess && res.Error != nil {
			scriptErrors = append(scriptErrors, name+": "+res.Error.Message)
		}
	}

	return scriptReports, scriptErrors
}

type commandExecutor interface {
	ExecuteBatch(ctx context.Context, commands []transport.CommandRequest) []transport.CommandResult
}

type commandResultsClient interface {
	SendCommandResults(ctx context.Context, uuid string, results []transport.CommandResult) error
}

type commandPayloadFetcher interface {
	FetchCommandPayload(ctx context.Context, uuid, ref string) (*transport.CommandPayload, error)
}

func handleCommandResponses(ctx context.Context, client commandResultsClient, fetcher commandPayloadFetcher, handler commandExecutor, uuid string, cmds []transport.CommandRequest) error {
	if len(cmds) == 0 {
		return nil
	}
	if len(cmds) > commands.MaxCommandsPerPoll {
		cmds = cmds[:commands.MaxCommandsPerPoll]
	}

	ready, preResults := hydrateCommandPayloads(ctx, fetcher, uuid, cmds)
	results := handler.ExecuteBatch(ctx, ready)
	results = append(results, preResults...)

	sendCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	return client.SendCommandResults(sendCtx, uuid, results)
}

func hydrateCommandPayloads(ctx context.Context, fetcher commandPayloadFetcher, uuid string, cmds []transport.CommandRequest) ([]transport.CommandRequest, []transport.CommandResult) {
	if fetcher == nil {
		return cmds, nil
	}

	type payloadHydrationResult struct {
		index   int
		cmd     transport.CommandRequest
		failure *transport.CommandResult
	}

	const maxConcurrentPayloadFetches = 8

	results := make([]payloadHydrationResult, len(cmds))
	jobs := make(chan int, len(cmds))
	workerCount := min(maxConcurrentPayloadFetches, len(cmds))
	var wg sync.WaitGroup

	for range workerCount {
		wg.Go(func() {
			for idx := range jobs {
				cmd := cmds[idx]
				result := payloadHydrationResult{index: idx, cmd: cmd}

				if cmd.PayloadRef == "" || cmd.Payload != nil {
					results[idx] = result
					continue
				}

				if err := transport.ValidatePayloadRef(cmd.PayloadRef); err != nil {
					result.failure = &transport.CommandResult{
						CommandID: cmd.CommandID,
						Status:    transport.CommandStatusFailed,
						Error:     "invalid_payload_ref: " + err.Error(),
					}
					results[idx] = result
					continue
				}

				fetchCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				payload, err := fetcher.FetchCommandPayload(fetchCtx, uuid, cmd.PayloadRef)
				cancel()
				if err != nil {
					result.failure = &transport.CommandResult{
						CommandID: cmd.CommandID,
						Status:    transport.CommandStatusFailed,
						Error:     "payload_fetch_failed: " + err.Error(),
					}
					results[idx] = result
					continue
				}

				cmd.Payload = payload
				result.cmd = cmd
				results[idx] = result
			}
		})
	}

	for idx := range cmds {
		jobs <- idx
	}
	close(jobs)
	wg.Wait()

	ready := make([]transport.CommandRequest, 0, len(cmds))
	failures := make([]transport.CommandResult, 0)
	for _, result := range results {
		if result.failure != nil {
			failures = append(failures, *result.failure)
			continue
		}
		ready = append(ready, result.cmd)
	}

	return ready, failures
}

func uptimeSeconds(startTime time.Time) int64 {
	return int64(time.Since(startTime).Seconds())
}
