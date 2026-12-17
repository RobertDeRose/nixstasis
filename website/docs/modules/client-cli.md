# Client CLI

The `nixstasis` executable registers a Linux device and runs its polling loop. Full uses Phoenix by default.
[Nixstasis Mini](mini.md) uses a Cloudflare Worker. See [Client Installation](../operations/client-installation.md).

## Owns

- The command tree under `packages/client/cmd/nixstasis/`, rooted in `main.go`.
- Selection of the poll loop in `poll.go`. With `mini.enabled`, it calls `mini.Run` in `internal/mini` and
  skips Full script discovery, command handling and FRP. Both modes share the local Stary runtime.
  Mini runs only [explicitly registered actions](../operations/mini.md#register-local-actions).
- Configuration loading through Viper (`internal/config`): `config.yaml` from `/etc/nixstasis`, then
  `$HOME/.config/nixstasis`, then the working directory, or the file named by `NIXSTASIS_CONFIG_FILE`, overridden by
  `NIXSTASIS_*` environment variables.
- A Go `runtime/trace` flight recorder; when a command fails and `NIXSTASIS_WRITE_TRACE_ON_ERROR=true`, it writes the
  trace under the system temp directory in `nixstasis/`.

## Entry points

| Command                           | Purpose                                                                                                                                           |
|-----------------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------|
| `nixstasis register`              | Registers with Phoenix or the Mini Worker using the detected device identity (`register.go`).                                                     |
| `nixstasis pairing-code`          | Prints the local code for a pending Mini enrollment (`pairing_code.go`).                                                                          |
| `nixstasis button-pressed`        | Sends one authenticated event from the local Mini button handler (`button_pressed.go`).                                                           |
| `nixstasis poll`                  | Runs Full telemetry, commands and FRP by default. Mini uses a separate heartbeat for web, SSH and identification.                                 |
| `nixstasis script install <path>` | Installs a Stary script in the invoking user's `$HOME/.config/nixstasis/scripts`.                                                                 |
| `nixstasis script list`           | Lists installed scripts.                                                                                                                          |
| `nixstasis script remove <name>`  | Removes an installed script.                                                                                                                      |
| `nixstasis script test <path>`    | Runs a script and prints its YAML output.                                                                                                         |
| `nixstasis script repl`           | Opens an interactive Starlark REPL with the Stary builtins.                                                                                       |
| `nixstasis frp-session`           | Hidden. Runs one FRP tunnel session with a timeout; started by the transient systemd unit ([Client FRP Manager](client-frp-manager.md)).          |
| `nixstasis ssh-authorized-keys`   | Hidden. The `sshd` `AuthorizedKeysCommand` helper that prints a key only while it is authorized ([Runtime Boundaries](../runtime-boundaries.md)). |

## Boundaries

- The commands delegate device state and runtime behavior to the `internal/` packages.
- `register`, `poll` and Mini's `button-pressed` use [Client Transport](client-transport.md) for device API requests.
  `pairing-code` reads the pending Mini enrollment locally.
