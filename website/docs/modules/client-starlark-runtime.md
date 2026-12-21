# Client Starlark Runtime

The client's Stary script engine. It parses, checks, installs, finds, and runs `.stary` scripts, and turns what they
return into heartbeat telemetry in Full mode. In Lite mode, `internal/lite/actions.go` loads explicitly
configured scripts and uses the same runtime and schema validator. Ordinary actions report success or failure.
[Tracked jobs](../operations/lite.md#report-a-background-job) also report status and may include a public
message, percentage or exit code. Script output stays on the device.

## Owns

- `packages/client/internal/script/`: parsing and validation (`format.go`, `validator.go`), discovery and versioning
  (`discovery.go`, `version.go`), execution (`runtime.go`, `executor.go`, `report.go`), the REPL (`repl.go`), and the
  builtins (`builtins_exec.go`, `builtins_read_file.go`, `builtins_mqtt.go`).

## Entry points

- `ParseStaryFile` and `ParseStaryContent` parse a script; `CompileSchema` and `ValidateOutput` check its schema and
  results.
- `DiscoverScripts` and `SelectLatestScripts` find installed scripts and choose the newest version of each.
- `NewRuntime` and `NewExecutor` run scripts; `ToReport` converts their results into telemetry fields.
- Before each heartbeat, the Full poller runs the newest version it discovers for each script name.
  [Client Command Handler](client-command-handler.md) runs server-delivered `run_script` content through the same
  runtime without installing it.
- The `nixstasis script` commands in [Client CLI](client-cli.md) install, list, remove, test, and explore scripts.

## Boundaries

### Script format

A `.stary` file is YAML front matter followed by a Starlark body that defines a callable `main()`. Its non-null result
must be a dictionary. Front-matter schemas are compiled before a script can contribute telemetry, and source is limited
to 1 MiB before parsing, for files and server-delivered content alike.

### Execution limits

- Each run has a five-second wall-clock timeout and a 1,000,000-step Starlark computation budget; exceeding either is
  a normal execution error. A slow-script warning is logged after three seconds.
- The step budget limits interpreter work, not memory, so builtins and result conversion enforce their own size limits.
- Converting results to Go rejects cycles and limits nesting to 64 levels, totals to 10,000 values and keys, strings and
  keys to 256 KiB, and the whole result to about 1 MiB.

### Installation and heartbeat limits

`nixstasis script install` writes to the invoking user's `$HOME/.config/nixstasis/scripts`. The polling service
searches its own home directory, the packaged scripts in `/usr/libexec/nixstasis/scripts`, and the configured
`scripts.dir`. Put scripts for service telemetry in `scripts.dir` and make them readable by the service account.
Remote installations use that directory too.

The server accepts at most 16,384 bytes per string and 65,536 bytes for the normalized telemetry document,
including connection status. The client budgets for exponent notation and for the server's
[handling of embedded NULs](../client-server-interface.md#heartbeat) in keys and string values.
It considers reports in name order and replaces oversized results with a small error report when it fits.
When a report must be omitted, the client reserves space for a notice in the poll metadata and retains
the earlier reports that fit. If device metadata alone exceeds the limits, the client replaces it with
an omission notice and uses the remaining space for script reports. The device can still check in and
receive commands.
See [Server Monitoring](server-monitoring.md#boundaries) for nesting and collection limits.

### Builtins

- **`exec_cmd`** runs nothing unless it is allowed. A command name runs only if the current command policy maps it to
  an absolute executable path. If the script passes arguments, they must exactly match an entry for that path in the
  device's own `runtime.exec_command_args`, which the server's policy cannot add to. Combined stdout and stderr are capped at 256 KiB; a command that writes
  more is stopped and the call fails. Commands can run as a restricted UID and GID.
- **`read_file`** reads only exact paths listed in the client-local `runtime.read_files`, at most 64 KiB per read, and
  always refuses paths under `/etc/nixstasis` and `/run/nixstasis`. It refuses symlinks anywhere in the path and
  anything that is not a regular file, and it opens files in a way that stops a path from being swapped out, or a
  FIFO used, to get around those checks. The
  shipped command map has no generic `cat`.
- **`pub_and_get`** publishes to MQTT and waits for a reply. Allowlist entries may use `+` and `#`, but scripts must
  name concrete topics, and wildcard entries never match `$`-prefixed system topics. Replies over 1 MiB fail the call.
  The script deadline covers submission and acknowledgement of connect, subscribe, publish and
  unsubscribe operations as well as the reply wait. The runtime discards interrupted connections and
  refuses new MQTT calls while a previous submission is still returning. Cancellation cannot retract
  a message already submitted to the broker.
- **`json`** encodes and decodes JSON.

### Command policy

Lite always uses the local `runtime.exec_commands` allowlist and argument restrictions. Full starts with
the local allowlist and applies the server policy once delivered. See [Client Command Handler](client-command-handler.md).
Package names, catalog IDs and inventory evidence never grant command access.
