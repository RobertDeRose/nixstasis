# Nixstasis Compose Deployment

Single `docker-compose.yml` for both production and local development.
Environment variables are passed via `docker compose --env-file <file>`.
No `env_file:` directives in the compose file — each service declares the
variables it needs in its `environment:` block.

## Services

| Service     | Description                                                    |
|-------------|----------------------------------------------------------------|
| `nixstasis` | Phoenix server                                                 |
| `postgres`  | PostgreSQL database                                            |
| `caddy`     | Reverse proxy, TLS termination, AuthCrunch                     |
| `frps`      | FRP server for NAT-busting device tunnels                      |
| `client`    | Device simulator (systemd + PCP + sshd + frpc + client binary) |

## Quick Start (Development)

```sh
mise run deploy:dev -- up --clients 3
```

This builds all images locally, starts the stack, runs migrations, starts 3
client simulator containers, and pre-approves those real simulator devices.
Open `http://127.0.0.1:4000` when it finishes.

```sh
mise run deploy:dev -- down
```

This removes the dev-lab containers and named volumes, including the local
PostgreSQL data volume. The next `mise run deploy:dev -- up` starts from an
empty database.

The `mise` task exposes the client count as a flag:

```sh
mise run deploy:dev -- up --clients 2
```

`up` is the dev-lab bootstrap command: it starts Postgres, runs migrations,
starts the full stack, scales client containers, and pre-approves the running
client simulators. Clients use `https://${PHX_HOST}` through a
Compose alias for Caddy instead of plaintext Phoenix. During dev bootstrap,
only Caddy's public local CA certificate is copied into each client's OS trust
store before registration is restarted; private CA keys are never shared.
HTTPS certificate/hostname verification stays enabled and client API redirects
are rejected. With other private CAs, install the public CA certificate in the
client trust store before enrollment.

Seed deterministic schema-builder fixtures into the running
Compose database with:

```sh
mise run deploy:dev:seed
```

The seed task is idempotent for its stable offline devices, alert, report, and
telemetry samples. Each sample uses a bounded existence check, so reruns repair
partial telemetry batches without loading the telemetry table. Telemetry fixture
checks and inserts are serialized per seed marker, so concurrent seed invocations
cannot duplicate samples. The database-only
devices intentionally do not provide remote terminal/FRP routes; use a real
Compose client device for SSH testing. Add future
fixtures in `.mise/tasks/deploy/dev/seed.sh` with a new stable identifier or
telemetry marker. It requires the dev lab to be running and uses Compose `exec`;
it does not connect to a host PostgreSQL port.

Other commands pass through to Docker Compose, so use normal Compose commands such as
`mise run deploy:dev -- logs -f`, `mise run deploy:dev -- logs -f client`,
`mise run deploy:dev -- logs -f client1`, `mise run deploy:dev -- ps`, and
`mise run deploy:dev -- down`. The `client1`/`client2` log shorthand maps to
Compose's native `logs --index N client` form.

### deploy:dev passthrough

Any command not recognized by `.mise/tasks/deploy/dev.sh` is forwarded to `docker compose`
with the correct project name, compose file, and env file:

```sh
mise run deploy:dev -- logs -f nixstasis
mise run deploy:dev -- logs -f client1
mise run deploy:dev -- ps
mise run deploy:dev -- client-logs --index 1 -n 100
mise run deploy:dev -- exec nixstasis /bin/bash
```

### Options

| Flag          | Default | Description                                  |
|---------------|---------|----------------------------------------------|
| `--clients N` | 1       | Number of real Go client containers to start |

## Production

1. Check out the whole repository on the server, because the default brand
   folder is outside `deploy/compose`. Copy `.env.example` to `.env` and fill
   every required value, including `DATABASE_URL`, `BASE_DOMAIN`, `PHX_HOST`,
   `AUTHORIZED_ROLES`, `AUTHORIZED_GROUPS`, the
   `NIXSTASIS_*_GROUPS` group-to-role mapping values, and a fresh
   `NIXSTASIS_PROXY_AUTH_TOKEN` generated with `openssl rand -hex 32`.
   Matching single or double quotes around this value do not count toward its
   minimum length of 32 characters. If E2E is enabled, also set a dedicated
   `NIXSTASIS_E2E_RUNNER_ID` and fresh `NIXSTASIS_E2E_RUNNER_TOKEN` generated
   the same way.
2. Set `BIND_HOST=0.0.0.0`, keep `PHOENIX_BIND_HOST=127.0.0.1`, and set `CADDY_CONFIG=./caddy/Caddyfile`.
3. Set image refs to digest-pinned GHCR references.
4. Run migrations, which never run at startup:
   `docker compose --env-file .env run --rm nixstasis /app/bin/migrate`
5. Start the server services: `docker compose --env-file .env up -d nixstasis caddy frps postgres`

For an external PostgreSQL instance, point `DATABASE_URL` at the managed
database. The bundled PostgreSQL service will start but can be ignored or
removed. When using the bundled PostgreSQL service, keep `DATABASE_URL`
targeting the compose `postgres` host.

## Environment Files

| File           | Purpose                             |
|----------------|-------------------------------------|
| `dev.env`      | Tracked defaults for local dev/test |
| `.env.example` | Template for production             |
| `.env`         | Operator-created, git-ignored       |

### Key env vars that differ between dev and prod

| Variable                           | Dev                                  | Prod                           |
|------------------------------------|--------------------------------------|--------------------------------|
| `BIND_HOST`                        | `127.0.0.1`                          | `0.0.0.0`                      |
| `PHOENIX_BIND_HOST`                | `127.0.0.1`                          | `127.0.0.1`                    |
| `CADDY_CONFIG`                     | `./caddy/Caddyfile.dev`              | `./caddy/Caddyfile`            |
| `CHECK_ORIGIN_EXTRA`               | `nixstasis.localhost,127.0.0.1:4000` | (unset)                        |
| `NIXSTASIS_FORCE_SSL`              | `false`                              | (unset, defaults to true)      |
| `NIXSTASIS_SESSION_COOKIE_SECURE`  | `false`                              | `true`                         |
| `NIXSTASIS_PROXY_AUTH_TOKEN`       | tracked local-only value             | fresh 32+ byte random secret   |
| `NIXSTASIS_E2E_RUNNER_ID`          | `local-runner`                       | dedicated CI/runner principal  |
| `NIXSTASIS_E2E_RUNNER_TOKEN`       | tracked local-only value             | fresh 32+ byte random secret   |
| `NIXSTASIS_SIMULATOR_HTTP_ENABLED` | `true`                               | `false`                        |
| `NIXSTASIS_SSH_FRP_HOST`           | `frps`                               | reachable FRPS TCP mux host    |
| `NIXSTASIS_PROVISIONING_BASE_URL`  | derived from device host             | optional explicit FRP API base |
| `*_IMAGE_REF`                      | Local tags (`*:dev`)                 | Digest-pinned GHCR refs        |

## Runtime Contract

- Public ingress terminates at Caddy.
- Production and laptop Nixstasis hosts remove client-supplied `X-Token-*`
  headers at request entry, before AuthCrunch authorization injects verified
  claims. Device runtime requests reach Phoenix without operator claims;
  authorized operator requests retain only claims injected by AuthCrunch.
- Those hosts reject requests with `400` before authorization or proxying if any
  `Connection` header names an `X-Token-*` header or `X-Nixstasis-Proxy-Token`.
  Matching is case-insensitive across comma-separated and repeated fields, so
  hop-by-hop cleanup cannot remove verified claims. Ordinary WebSocket
  upgrade requests remain supported.
- Caddy overwrites `X-Nixstasis-Proxy-Token` on every Phoenix proxy request with
  `NIXSTASIS_PROXY_AUTH_TOKEN`. Phoenix refuses `X-Token-*` operator claims
  unless that internal proxy credential matches, so direct loopback or Compose
  peers cannot manufacture an AuthCrunch identity from claim headers alone.
- Only the device host itself and `PHX_HOST` may show a device page in a frame.
  Caddy replaces the device's `X-Frame-Options` header with this rule.
- Caddy forwards identity and `nixstasis/*` roles only, never device scope.
  Phoenix ignores `X-Token-Device-Ids` and its legacy aliases; device
  authorization is Phoenix-owned.
- `/e2e/*` bypasses browser OIDC at Caddy only because Phoenix requires the dedicated E2E runner credential. `X-E2E-Runner-ID` plus `Authorization: Bearer <token>` identify the runner, and each run is owner-scoped to that principal. Browser/AuthCrunch roles do not grant E2E access.
- Caddy also overwrites `X-Nixstasis-Client-IP` with the peer address it observes.
  Phoenix uses that value for pre-authentication rate limiting only when the same
  proxy credential validates; direct callers are limited by their socket peer.
- Phoenix runs on `PORT=4000` internally.
- Phoenix's optional host-published diagnostic port binds to
  `PHOENIX_BIND_HOST=127.0.0.1` by default. Do not expose it publicly in
  production; browser authorization is only supported through Caddy/AuthCrunch.
- FRPS delegates `Login` and `NewProxy` authorization to Phoenix. Heartbeats
  return a short-lived signed credential bound to the requesting device, and
  FRPS confines proxy names and domains to that device namespace. Devices no
  longer receive a deployment-wide FRPS client secret.
- PostgreSQL data is mounted at `/var/lib/postgresql` to match the PostgreSQL 18+
  image layout.
- `FRPS_HTTP_PORT` is an internal Compose port for Caddy wildcard proxying and is
  not published directly on the host.
- `FRPS_TCPMUX_PORT` is internal to the Compose network and is not published on
  the host. Phoenix connects to it directly through the `frps` service.
- `NIXSTASIS_SSH_FRP_HOST` is the hostname Phoenix uses for browser terminal SSH
  connections to FRPS TCP mux. In Compose it should stay `frps`; outside Compose
  it must be the FRPS TCP mux host reachable from the Phoenix runtime.
- `NIXSTASIS_PROVISIONING_BASE_URL` optionally overrides the per-device public
  FRP API base used by the server's initial device bootstrap action. When it
  is unset, the server derives
  `https://atom-<compact-device-uuid>-provisioning.<BASE_DOMAIN>`, using the
  server-assigned device UUID in lowercase without hyphens, not the MAC address.
  This hostname must resolve to Caddy and be eligible for TLS approval.
  The action still requires the authorized `device-bootstrap` route and
  resolves only the documented relative `/api/jobs/<job_id>` path.
- The client poll service and root-owned SSH helper use the fixed local socket
  `/run/nixstasis/ssh-authority.sock`; custom socket paths are unsupported.
- The tracked dev/test env uses `./caddy/Caddyfile.dev`, which keeps the stack
  loopback-only and relies on Phoenix's explicit local auth fallback. Use
  `./caddy/Caddyfile.laptop` only when validating AuthCrunch with real OIDC
  credentials.
- The tracked dev/test env builds the Phoenix release with non-secure session
  cookies so the loopback `http://127.0.0.1:4000` diagnostic UI can keep
  LiveView sessions. Production images must keep secure session cookies enabled.
- Branding: `NIXSTASIS_BRAND_NAME`, `NIXSTASIS_BRAND_TAGLINE`, and `NIXSTASIS_BRAND_DIR`. The folder is mounted
  read-only at `/brand` in the `nixstasis` and `caddy` services. See
  [White Labeling](../../website/docs/operations/white-labeling.md).
- Caddy TLS approval: `GET /api/v1/check_domain`.
- Caddy asks `http://nixstasis:${PORT}/api/v1/check_domain` before issuing device certs.
- The tracked dev/test Caddyfile uses Caddy's internal CA directly instead of
  on-demand TLS so local HTTPS is deterministic without public ACME or OIDC.
- Fixed hosts: `PHX_HOST` for the operator UI and APIs, `auth.<base-domain>`, and
  `frp-admin.<base-domain>`. `PHX_HOST` must be a direct subdomain of `BASE_DOMAIN`. Production and laptop AuthCrunch configurations
  restrict the FRPS dashboard host to the normalized `nixstasis/admin` role
  before FRPS applies its own dashboard credentials.
- Wildcard device hosts require `authorize with entra_policy` and a Phoenix
  `/internal/frp/access` forward-auth check before proxying. Phoenix derives the
  owning device ID from the FRP hostname and requires `can_remote_access`.
  Device scope comes only from Phoenix-owned permissions, never forwarded claims.
- AuthCrunch policy must allow roles `${AUTHORIZED_ROLES}` and groups `${AUTHORIZED_GROUPS}`.
- Caddy transforms provider-specific OIDC groups into provider-generic
  Nixstasis roles with `NIXSTASIS_VIEWER_GROUPS`, `NIXSTASIS_OPERATOR_GROUPS`,
  and `NIXSTASIS_ADMIN_GROUPS`. `AUTHORIZED_GROUPS` should include the union of
  those group IDs so the edge authorization policy and role transform stay in
  sync.
- Caddy injects AuthCrunch claims for Phoenix browser UI permission mapping with
  `X-Token-Subject`, `X-Token-User-Email`, `X-Token-User-Name`, and
  `X-Token-User-Roles`. Phoenix accepts those claims only when the request also
  carries the valid Caddy-injected `X-Nixstasis-Proxy-Token`, then consumes only
  normalized `nixstasis/viewer`, `nixstasis/operator`, and `nixstasis/admin`
  role values. Missing, untrusted, or unknown production claims fail closed.
- Migrations are explicit, not part of container startup.

Production image refs should look like `ghcr.io/<owner>/nixstasis-server@sha256:<digest>`.

The container entrypoints wait for the `DATABASE_URL` host and port to accept
connections before the Phoenix release starts or migrations run.

## Client Container

The `client` service is a full device simulator running Ubuntu with systemd
as PID 1. It includes:

- **sshd** — SSH server for remote access testing
- **frpc** — FRP client for tunnel connectivity
- **nixstasis client** — the Go client binary, started via systemd units
- **PCP** — Performance Co-Pilot services (`pmcd`, `pmlogger`) and tools for PCP telemetry validation
- **simulator HTTPS** — local endpoint on `127.0.0.1:443` for FRP HTTP-route smoke tests when `NIXSTASIS_SIMULATOR_HTTP_ENABLED=true`

The client registers with the server, polls for commands, and manages SSH
key authorization and FRP tunnels — the same lifecycle as a real device.
The container entrypoint writes `/etc/nixstasis/config.yaml` from Compose
environment before systemd starts, so the simulator uses the Compose-internal
Phoenix and FRPS hosts instead of the packaged example defaults.
If the image is run with an explicit command instead of systemd, the entrypoint
starts PCP directly before executing that command so PCP tooling can still be
tested in non-systemd container runs.
The image keeps `systemd-user-sessions.service` enabled so `/run/nologin` is
removed during boot and browser SSH terminal sessions can log in as
`nixstasis-support`. The `nixstasis` account remains the service identity, and
`nixstasis-ssh-authority` runs only the narrow key lookup helper. The tracked dev
env enables the simulator HTTPS endpoint so
`atom-<normalized-device-id>.localhost` can traverse Caddy, FRPS, FRPC, and a
real client-local TLS listener. Production env examples keep that endpoint
disabled.

Scale client containers in the dev-lab bootstrap with `--clients N`. In raw
Docker Compose, scaling is done with `--scale client=N`, for example
`docker compose up --scale client=3 client`; Compose does not use `client:3`
syntax.
These are real runtime simulators: each container boots systemd, runs PCP,
runs the Go client, registers with the server, polls for commands, and opens
FRP/SSH routes.
The Device page PCP tab reads PCP-derived samples from heartbeat telemetry. The
FRP-exposed PCP TCP route is for direct remote diagnostics and is available only
while the server has requested remote access for that client, because the client
starts FRPC on demand.
The dev-lab script pre-approves the running client container MAC addresses after
the server is ready; the clients still complete registration themselves and then
poll with issued runtime credentials.

The dev-lab no longer seeds database-only virtual devices. Devices shown after
`up` should correspond to running client simulators or manually installed clients
that registered with the dev-lab server/FRPS.

Client application logs are in journald inside the systemd container, not Docker
stdout. Use
`mise run deploy:dev -- client-logs --index 1 -n 100`.

## Troubleshooting

- If `.localhost` names fail, confirm the browser resolves them to loopback.
- If the server shows origin check errors, ensure `CHECK_ORIGIN_EXTRA` includes
  the hostname you're accessing (e.g. `localhost`).
- On macOS, if Docker network creation fails, use
  [Colima](https://github.com/abiosoft/colima) (`colima start --cpu 2 --memory 4`).
- The client container requires `privileged: true` for systemd. If your runtime
  doesn't support this, the client won't start.
- If client containers stay offline, check `client-logs`; `docker compose logs
  client` only shows the systemd process stdout/stderr.
- If browser SSH terminal sessions end immediately with `pam_nologin`, confirm
  `systemd-user-sessions.service` ran and `/run/nologin` is absent in the client
  container.

## Contract Validation

Run the stack validation tests from the repository root. `mise run check` runs
them as well, and the pre-commit hook runs them whenever staged files under
`deploy/compose/` change:

```sh
python3 deploy/compose/scripts/test_validate_stack.py
```

The `frps-render-config.sh` renderer in `packages/frp` has its own tests, run
by the pre-commit hook whenever staged files under `packages/frp/` or
`deploy/compose/frps/` change:

```sh
uv run packages/frp/bin/test_frps_render_config.py
```

For real production/laptop Caddy/AuthCrunch proxy claim checks on macOS or Linux,
use Docker and the repository-built Caddy image in a disposable Compose container:

```sh
mise run deploy:dev -- build caddy
mise run deploy:dev -- run --rm --no-deps \
  --entrypoint /bin/sh \
  --volume "$PWD:/workspace:ro" \
  --workdir /workspace \
  caddy -c 'apk add --no-cache python3 &&
    python3 deploy/compose/scripts/check_proxy_claims.py --caddy /usr/bin/caddy'
```

The development stack already runs Caddy in a container. This check uses a separate
one-off container, not the live Caddy process. Python is installed only in that
disposable container; no host Caddy or Python installation is required. The check
starts its own Caddy processes and echo upstream on container-local loopback ports.
It does not require the full stack to be running or publish service ports. Package
installation requires network access. Do not execute the exported Linux Buildx
binary directly on macOS; the existing Linux CI workflow is unchanged.

Confirm the pinned frps binary accepts the `frps/frps.toml` template. The script
renders it with the image's own `frps-render-config.sh` using dummy values and
runs `frps verify` in the image; the FRPS image workflow runs the same check
before it publishes the image, and fails the release if the published image ID
differs from the verified one:

```sh
mise run deploy:dev -- build frps
deploy/compose/scripts/check_frps_config.sh nixstasis-frps:dev
```

Validate production deployment inputs separately:

```sh
deploy/compose/scripts/validate_stack.sh deploy/compose/.env
```

`validate_stack.sh` validates production deployment inputs and the production
`./caddy/Caddyfile` policy. Use `mise run deploy:dev -- up` for the local
`dev.env` and `./caddy/Caddyfile.dev` workflow.

## Production Operations

Production backup and restore, secret rotation, health checks, incident response,
upgrade and rollback, and HA boundary runbooks live in
`website/docs/operations/`.
