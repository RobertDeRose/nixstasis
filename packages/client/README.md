# Nixstasis Client (Go)

The Nixstasis client is a Linux agent written in Go. Full uses Phoenix, Starlark telemetry and FRP by default.
[Nixstasis Lite](../lite/README.md) uses the same agent with a Cloudflare Worker and a separate polling loop.

The supported client runtime and release targets are Linux only. Native service,
SSH packaging, and release-artifact validation require a Linux host. macOS and
Windows are not supported runtime or packaging platforms.

## Features

- **Auto-Registration**: Registers with the Nixstasis server on first boot and persists a device UUID.
- **Full telemetry** discovers and runs `stary` scripts.
- **Full remote access** starts `frpc` tunnels on demand.
- **Lite** supports pairing, physical identification, [device icons](../../website/docs/operations/lite.md#set-a-device-icon),
  [local Stary actions](../../website/docs/operations/lite.md#register-local-actions)
  and temporary web, browser SSH or native SSH access through `cloudflared`.
- **Resilient**: Handles network interruptions and retries automatically.

## Project Layout

- `cmd/nixstasis`: Source directory for the `nixstasis` CLI (`register`, `poll`, etc.).
- `internal/` includes shared identity and transport, Full telemetry, scripts and FRP, and the Lite agent in
  `internal/lite/`.
- `build/` contains packaging scripts and the installed file tree.

## Building

### Prerequisites

- Go 1.27+
- mise

### Commands

```bash
mise run build      # Build binary locally (bin/nixstasis)
mise run build:local # Run the client CLI locally
mise run test       # Run unit tests with race detector and coverage
mise run test:coverage # Print coverage summary from coverage.out
```

## Usage

Registration persists a random enrollment proof and proposed runtime token before
contacting the server. Keep `/etc/nixstasis/registration` until registration has
saved `/etc/nixstasis/id` successfully: this owner-only state lets lost responses,
service restarts, and failed identity saves recover without losing credentials.
After success, the separate enrollment file is removed. If the identity and
registration path overrides point to the same file, that file is retained with
the runtime credentials, even when the paths use different spellings such as
`/etc/nixstasis/./id` and `/etc/nixstasis/id`. The runtime rejects a pending
pair even when it has a UUID. Use the separate default paths for automatic
startup. The packaged units check only whether `/etc/nixstasis/id` exists.

```bash
bin/nixstasis register
bin/nixstasis poll
```

## E2E Testing

The client includes a lightweight E2E harness for validating client/server integration.
Every E2E API call uses a dedicated runner principal. Set the runner token in the environment rather than in the YAML config:

```bash
export NIXSTASIS_E2E_RUNNER_ID=local-runner
export NIXSTASIS_E2E_RUNNER_TOKEN=dev-e2e-runner-token-0123456789abcdef0123456789abcdef
```

An entire suite of journeys can be run like the following:

```bash
scripts/e2e/run --suite full --env local --trigger manual --protocol-version 1
scripts/e2e/run --suite full --env local --trigger manual --protocol-version 1 --idempotency-key local-full-001
scripts/e2e/run --suite runtime --env local --trigger manual --protocol-version 1
scripts/e2e/run --suite runtime_step_labels --journey runtime_step_labels --env local --trigger manual --protocol-version 1
```

An individual journey can be like the following:

```bash
scripts/e2e/run --journeys auth,dashboard --env local --protocol-version 1
scripts/e2e/run --journey auth --env local --protocol-version 1
```

To aid in creating new suites of end-to-end tests, there is a scaffolding script:

```bash
scripts/e2e/scaffold --id disk_pressure --suite runtime --description "Validate disk pressure telemetry and alerting" \
--steps \
"register_device:device_registered,"\
"poll_with_scripts:poll_applied,"\
"verify_alert:alert_triggered,"\
"cleanup:resources_cleaned"
```

To see what the scaffold will do without doing it, there is a `--dry-run` flag

```bash
scripts/e2e/scaffold  --dry-run --id runtime_disk_pressure --steps register_device:device_registered
```

```bash
# optional custom step labels (only when needed):
scripts/e2e/scaffold --id runtime_disk_pressure --steps register_phase=register_device:device_registered
```

Configuration lives in `scripts/e2e/config.example.yaml` and can be customized per environment. `e2e.runner_id` may be set there or overridden with `--runner-id`/`NIXSTASIS_E2E_RUNNER_ID`; the bearer token is read only from `NIXSTASIS_E2E_RUNNER_TOKEN`. The CLI posts runs and
results to the server; use the printed `RunID` to query `/e2e/runs/:id`, `/e2e/runs/:id/results`, and
`/e2e/runs/:id/results/:journey_id/log`.

For local runtime E2E, keep `e2e.base_domain` aligned with the server's dev/test base domain. The default local value
is `devices.example.com`.

Journey logs are JSONL records in schema `e2e_log.v1`:

- journey start envelope with run metadata
- one terminal step record per action (`passed|failed`) with `duration_ms`
- journey completion summary with step totals and failure metadata

The runtime suite generates and executes 10+ Linux-oriented Starlark scripts (real `exec_cmd` usage) and validates:

- runtime API contracts (`register`, `heartbeat`, `command_payloads`, `command_results`, `check_domain`)
- telemetry persistence and report queryability
- alert triggering from script data

Stary source is capped at 1 MiB before YAML or Starlark parsing. The same limit
applies to discovered/installed files and server-delivered `install_script` or
`run_script` payloads, so parse-time work cannot bypass runtime execution limits.

Production `exec_cmd` usage is deny-by-default. Operators must explicitly
allowlist executable paths in the client runtime configuration before scripts can run
host commands. Commands execute with no arguments unless the exact argument vector is
listed locally under `runtime.exec_command_args` for that absolute executable path; server-delivered command
policies cannot expand those argument capabilities. The shipped configuration no longer exposes `cat`.
Scripts that need file-backed diagnostics must use `read_file`, which accepts only exact
paths listed locally under `runtime.read_files`; Nixstasis state under `/etc/nixstasis`
and `/run/nixstasis` is always denied, and each read is capped at 64 KiB.
Every path component must be free of symlinks, and only regular files are readable;
FIFOs, directories, and other special files are rejected without waiting for data.

Runtime suite journeys:

- `runtime_linux_telemetry` (full telemetry/report/alert flow)
- `runtime_transport_contract` (transport endpoint parity + command payload/result lifecycle)
- `runtime_transport_negative` (transport negative-path assertions for 404/400 behavior)

On non-Linux hosts, `scripts/e2e/run` automatically runs runtime E2E in an ephemeral Ubuntu container using Apple
Container first, then Docker, then Podman. The script rewrites the API host for the selected runtime automatically.
This executes Linux coverage and does not establish native support for the host platform.

## Configuration

The client reads `/etc/nixstasis/config.yaml`. Follow the
[Lite device setup](../../website/docs/operations/lite.md#configure-the-device) before registration.
See [SSH authority sockets](../../website/docs/reference/contracts.md#ssh-authority-sockets) for helper selection.

A typical Full configuration follows.

```yaml
api:
  url: "https://nixstasis.example.com" # Public Caddy host for the Nixstasis server

poll:
  interval: 10s

scripts:
  dir: "/var/lib/nixstasis/scripts"
```

The API URL defaults to `https://localhost:4000`. HTTPS certificate and hostname
verification are mandatory; API redirects are not followed. Install private CA
certificates in the client's OS trust store, or set Go's `SSL_CERT_FILE` to a
trusted PEM CA bundle. Do not disable certificate verification.

For a local HTTP mock only, set `api.url: http://127.0.0.1:4000` and
`api.allow_loopback_http: true` (environment: `NIXSTASIS_API_ALLOW_LOOPBACK_HTTP=true`).
This option defaults to false and accepts only `localhost` or loopback IP
addresses, never LAN addresses or Compose service names. HTTP connections bypass
proxies; `localhost` connects directly to `127.0.0.1` without DNS resolution.

For Compose dev-harness remote-access validation, use `mise run deploy:dev -- up`
from the repository root. It starts the full
stack including a containerized client that runs the real Go client binary with
systemd, sshd, and frpc — matching real device lifecycle. Scale client containers
with `--clients N`. The container image entrypoint writes
`/etc/nixstasis/config.yaml` from Compose-provided environment before systemd
starts. Clients use Caddy's HTTPS API hostname and the internal FRPS service
name. The dev task installs only Caddy's public local CA certificate into client
trust stores and restarts registration; Caddy's private CA keys are not shared. The image also keeps
`systemd-user-sessions.service` in `multi-user.target` so systemd removes
`/run/nologin` and SSH remote-access sessions can authenticate as the dedicated
`nixstasis-support` account.

## Packaging And Installation

GoReleaser is the supported client release path for archive, `.deb`, and `.rpm` outputs. Release CI also builds
self-extracting `.run` installers for systemd Linux hosts that do not use deb or rpm packages.

Native releases read the FRP version and both Linux archive digests from `../../prod.env`.
Compose passes the three pins to the simulator build. Both paths verify the selected archive
before extracting `frpc`.

Build and verify a snapshot from `packages/client`.

```bash
mise run release:snapshot
VERIFY_INSTALLERS=true mise run release:verify
```

The generated archive and native packages install these client assets:

- `nixstasis` at `/usr/bin/nixstasis`
- bundled `frpc` at `/usr/libexec/nixstasis/frpc`
- config template at `/usr/share/nixstasis/config.example.yaml`
- systemd units `nixstasis-registration.service`, `nixstasis-poll.service`, and `nixstasis-poll.path`
- Full SSH wrapper at `/usr/libexec/nixstasis/ssh-authorized-keys`
- opt-in Lite SSH unit at `/lib/systemd/system/nixstasis-lite-sshd.service`, standalone configuration at
  `/etc/ssh/nixstasis-lite-sshd.conf` and wrapper at `/usr/libexec/nixstasis/lite-ssh-authorized-keys`

When `systemctl` is available, installation enables registration and the polling
path. On a running systemd host both start immediately. The path starts the
poll service when `/etc/nixstasis/id` exists. Lite SSH stays opt-in.
Follow [Native SSH](../../website/docs/operations/lite.md#native-ssh) to enable it.

On package install, the maintainer script seeds `/etc/nixstasis/config.yaml`
from the example template if the host does not already have one. It also ensures
the `nixstasis` system user has `/var/lib/nixstasis` as its home and owns the
managed script directory `/var/lib/nixstasis/scripts`. Packaged scripts under
`/usr/libexec/nixstasis/scripts` remain root-owned and are discovered as
read-only system scripts. The installer preserves an existing `scripts.dir`.
If it points to the packaged directory, set it to `/var/lib/nixstasis/scripts`
in `/etc/nixstasis/config.yaml` so the service can install scripts.

Remote SSH access uses a separate `nixstasis-support` account with `/bin/bash` as its
login shell and in-memory SSH keys handled via an OpenSSH `AuthorizedKeysCommand`
helper backed by the client runtime over local IPC. Review the
[support account privileges](../../website/docs/operations/lite.md#native-ssh) before granting access.

Install native packages with the host package manager:

```bash
sudo apt install ./nixstasis_<version>_linux_<arch>.deb
sudo rpm -Uvh ./nixstasis-<version>-1.<arch>.rpm
```

The self-extracting installer contains the same filesystem payload as the native
packages and runs the package post-install script after extraction. It requires a
systemd host. GitHub Release downloads do not retain the executable bit, so run
it through `sh` as root:

```bash
sudo sh nixstasis-<version>-linux-<arch>.run
```

The installer overwrites binaries, systemd units, and the client-owned FRP
template at `/usr/share/nixstasis/frpc.toml`. It preserves existing
`/etc/nixstasis/config.yaml` and seeds it from the example template on fresh
installs. On a running systemd host, the shared post-install hook reloads
systemd, then enables and starts `nixstasis-registration.service` and
`nixstasis-poll.path`. If `systemctl daemon-reload` fails, installation stops
before the hook enables either unit.

To inspect the installer without running it:

```bash
sh ./dist/makeself/nixstasis-installer/linux<arch>/nixstasis-<version>-linux-<arch>.run --noexec --target /tmp/nixstasis-installer
```

Do not use `bash -n` or `sh -n` as an installer integrity check. A makeself
installer is a shell stub with appended archive bytes, so shell syntax checkers
can report false heredoc errors after the script payload boundary. Use
`VERIFY_INSTALLERS=true mise run release:verify` to extract and validate the payload.

After a normal install, the entrypoint removes `/entrypoint.sh`, `/package.lsm`
and `/cleanup.sh`. The post-install hook remains at
`/usr/libexec/nixstasis/postinstall.sh`. Inspection with `--noexec` skips the
entrypoint and its cleanup.

The bundled FRP client uses
`serverAddr = "{{ .Envs.FRPS_SERVER_ADDR }}"`; the packaged client injects that
from `frp.server_addr` in `/etc/nixstasis/config.yaml`. FRP authentication uses
`remote_access_token` returned by the server heartbeat response and passes it to
the transient FRPC unit through a root-only systemd `EnvironmentFile`.
Named, versioned `remote_access_profile` references select typed profiles already
owned by the client configuration; arbitrary FRPC TOML, plugin options, and
non-loopback local targets are rejected. Plain HTTP routes may use only a
validated localhost or loopback-IP Host rewrite; the client-owned
`device-bootstrap` profile uses `localhost` for its loopback provisioning
route. A remote access token must arrive with a supported profile reference.
The poller rejects a missing or unknown profile and stops any active tunnel.
Device subdomains use the registered device UUID. The
[FRP manager guide](../../website/docs/modules/client-frp-manager.md) describes how the client builds each name.

The container image also carries a disabled-by-default
`nixstasis-simulator-http.service`. Compose dev-lab enables it with
`NIXSTASIS_SIMULATOR_HTTP_ENABLED=true` to provide a local HTTPS target for FRP
HTTP-route smoke tests; native installs leave it disabled.

The repository also exposes a Nix flake package for Nix-managed hosts and build
validation:

```bash
nix build .#client
nix build .#packages.x86_64-linux.client
nix build .#packages.aarch64-linux.client
```

The flake package installs `nixstasis` under `$out/bin`, links bundled `frpc` at
`$out/libexec/nixstasis/frpc`, and installs templates under
`$out/share/nixstasis/`. It wraps the CLI with default FRPC paths pointing into
the Nix store. Unlike the native packages and `.run` installer, the flake
package does not seed `/etc/nixstasis/config.yaml` or install systemd units;
manage those with NixOS, Home Manager, or deployment tooling.
