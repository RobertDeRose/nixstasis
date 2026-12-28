# Runtime Boundaries

Where each part of Nixstasis runs, what it trusts, and how it is kept apart from the rest. How each component works
inside is covered in the [Module Reference](modules/index.md).

The Full deployment uses Phoenix and FRP. See [Lite](#lite) for the Worker and its dedicated connector.

## Processes

- **Phoenix** runs as one OTP release. Stateful work runs in supervised processes
  ([Server Application](modules/server-application.md)); each browser terminal session is its own `SshClient` process
  that wraps an OS `ssh` command through an Elixir Port.
- **The client** runs `nixstasis poll` as a long-running service that loops on a ticker. Scripts run concurrently,
  and commands run concurrently unless they change files, keys, or policy.
- **`frpc`** runs only while remote access is granted, as a transient systemd unit or a poll-owned `frp-session` child,
  with a one-hour timeout ([Client FRP Manager](modules/client-frp-manager.md)).
- **Caddy, FRPS, and PostgreSQL** run as Compose services ([Deployment](operations/deployment.md)).

## Untrusted inputs

| Input                        | Enters through                         | Trusted after                                                                                                                                    |
|------------------------------|----------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------|
| Operator actions             | LiveViews and controllers behind Caddy | AuthCrunch authentication, the proxy credential, and Phoenix role and scope checks ([Server Web](modules/server-web.md)).                        |
| Device requests              | `/api/v1/devices/...`                  | Device token authentication; registration is public but proves possession of client-saved secrets ([Server Devices](modules/server-devices.md)). |
| Device telemetry             | Heartbeats                             | Size and shape validation before any side effect ([Server Monitoring](modules/server-monitoring.md)).                                            |
| JSON:API requests            | `/api/json`                            | AuthCrunch, then route and data-layer policies ([Server Domain](modules/server-domain.md)).                                                      |
| E2E requests                 | `/e2e`                                 | The E2E gate and runner authentication ([Server E2E](development/e2e/server.md)).                                                                |
| Certificate requests         | Caddy's `check_domain` ask             | Phoenix approval for a device with an active lease.                                                                                              |
| Laptop TLS diagnostics       | `/_nixstasis/laptop/tls_observations`  | A development-only token; not a product API.                                                                                                     |
| Scripts and command policies | Local files and server commands        | Client-side parsing, schema checks, and execution limits ([Client Starlark Runtime](modules/client-starlark-runtime.md)).                        |

Phoenix ignores forwarded identity headers and the client-IP header unless the request also carries the secret
credential Caddy adds, so nobody can fake them by calling Phoenix directly. Device scope is never taken from identity
claims at all.

## Browser terminal authorization

A browser terminal passes through four parties, and each one has to agree before a session opens:

1. **Phoenix** checks the operator's remote-access permission, generates an ephemeral key pair, creates a session
   reference, and queues `ssh_authorize` for the device. It activates the browser token only after the device reports
   success, and queues `ssh_revoke` on close, expiry, or failure.
2. **The client** validates the authorization and keeps the public key only in its in-memory SSH authority, never on
   disk.
3. **The OpenSSH helper**, `nixstasis ssh-authorized-keys`, runs as the locked `nixstasis-ssh-authority` user. It
   validates `%u %t %k`, queries the [Full socket](reference/contracts.md#ssh-authority-sockets) and
   prints a key only on an exact allow. It cannot run client commands and has no file fallback.
4. **OpenSSH** authenticates the `nixstasis-support` account with `AuthorizedKeysFile none`. FRP only carries the
   connection.

Because the key only ever lives in the client's memory, a client restart, an expired or revoked session, or a broken
socket all end in the same place: access denied. On the server, each session keeps its
private key and pinned host key in a `0700` temporary directory with `0600` files, and connects with `ssh` through an
`ncat` HTTP proxy to the FRPS TCP mux. The wire format is in
[API & Runtime Contracts](reference/contracts.md#browser-terminal-ssh-authorization-contract).

## Network exposure

| Service    | Exposure                                                                                                       |
|------------|----------------------------------------------------------------------------------------------------------------|
| Caddy      | Ports 80 and 443 on `BIND_HOST`: the only public HTTP ingress.                                                 |
| FRPS       | `FRPS_BIND_PORT` on `BIND_HOST` for device tunnels; its HTTP vhost, TCP mux, and dashboard ports are internal. |
| Phoenix    | `PORT` on `PHOENIX_BIND_HOST`, which stays `127.0.0.1` in production, for local diagnostics only.              |
| PostgreSQL | Internal, unless `DATABASE_URL` points at an external database.                                                |

Devices call the server at the configured `api.url`, normally `https://nixstasis.<base-domain>` through Caddy. Caddy
reaches Phoenix and FRPS on the internal Compose network, and FRPS reaches Phoenix's `/internal/frp` plugin endpoint the
same way.

## Lite

[Nixstasis Lite](modules/lite.md) runs a Worker, a static dashboard, D1 and one Durable Object per connected device. The
Worker verifies the Access assertion and operator scope. Enrolled devices authenticate directly with a runtime token. The
Durable Object holds the device's WebSocket and grants nothing by itself. Only the Worker
holds the Cloudflare management token. The device receives credentials for one tunnel.

The same Linux client can advertise [registered Stary actions](operations/lite.md#register-local-actions).
The operator selects a name. The client loads the code locally and applies its own runtime policy.
The Worker receives a success flag for ordinary actions. A tracked job can send status, a public
message, percentage and exit code. Script output and service logs stay on the device.

The Linux poller starts a locally installed `cloudflared` child. It passes ingress rules and tunnel credentials
in sealed, anonymous memory files (`memfd`) through `/proc/self/fd/3` and `/proc/self/fd/4`, respectively.
The connector checks the Access team and audience and routes the lease hostname to the configured loopback
web service, dedicated SSH listener or temporary browser terminal bridge. The poller probes readiness on loopback and stops the child on
withdrawal, expiry or [loss of authorization](reference/lite.md#polling-and-leases).

For opt-in SSH, `nixstasis-lite-sshd.service` uses the standalone `/etc/ssh/nixstasis-lite-sshd.conf` and
listens only on `127.0.0.1:2222`. It accepts Ed25519 keys for `nixstasis-support` through the root-owned
`/usr/libexec/nixstasis/lite-ssh-authorized-keys` wrapper. The wrapper runs as `nixstasis-ssh-authority` and
queries the poller's in-memory authority through the dedicated
[Lite socket](reference/contracts.md#ssh-authority-sockets). For native SSH, the technician keeps the temporary
private key locally. For browser SSH, the poller holds it in memory and runs a lease-scoped WebSocket
listener on a random IPv4 loopback port. The listener checks the dashboard origin and a one-use ticket,
then starts a pinned SSH shell on the same dedicated daemon. The browser and Worker never receive
the private key. The agent withdraws authorization and closes the bridge when the connector stops.
