# Client Transport

For both Phoenix and the [Nixstasis Mini](mini.md) Worker, the client requires HTTPS with a narrow loopback
exception, rejects redirects and limits response sizes.

## Owns

- `packages/client/internal/transport/client.go` defines `Client`, shared registration and the Full heartbeat,
  command result and deferred payload contracts.
- `packages/client/internal/transport/mini.go` defines Mini heartbeat reports, route grants, identification
  actions and the authenticated button request.
- The HTTP client built by `NewHTTPClient` from the `api` configuration.

## Entry points

| Method                                                     | Route                                                                                              |
|------------------------------------------------------------|----------------------------------------------------------------------------------------------------|
| `RegisterDeviceCredentials`                                | `POST /api/v1/devices/register`                                                                    |
| `PollWithInventoryAndHostKey`, `PollWithInventory`, `Poll` | `POST /api/v1/devices/{id}/heartbeat`                                                              |
| `MiniHeartbeat`                                            | `POST /api/v1/devices/{id}/heartbeat`                                                              |
| `ButtonPressed`                                            | `POST /api/v1/devices/{id}/button`                                                                 |
| `SendCommandResults`                                       | `POST /api/v1/devices/{id}/command_results`                                                        |
| `FetchCommandPayload`                                      | `GET /api/v1/devices/{id}/command_payloads/{ref}`; `ValidatePayloadRef` checks the reference first |

`SetAPIKey` installs the runtime token, sent as `Authorization: Bearer`. The Full poll loop uses
`PollWithInventoryAndHostKey`, which sends command inventory and the device's SSH host key. Request and
response shapes for Full are in the Device API under [OpenAPI Contracts](../reference/openapi/index.md).

Mini sends a limited heartbeat with local capabilities, connection state and optional identification results.
It requires an empty `commands` array and keeps identification independent of tunnel authorization.
`button-pressed` sends one fresh event ID through `ButtonPressed` without queuing or retrying.

An opt-in `cloudflare-ssh-v1` device reports its Ed25519 `ssh_host_key`. An SSH grant contains a typed
`ssh_authorize` with the lease ID as `session_ref`, fixed `target_user`, temporary `public_key` and approved
`host_public_key`. The device reports `ssh_authorized_key` only while the matching lease, connector and
local key lookup are ready. A missing or invalid grant withdraws both the route and authorization.
A retry cannot extend the lease or change the authorized keys. A transport interruption leaves the existing
deadline in force. An SSH heartbeat timeout stops the connector immediately.

## Boundaries

- **HTTPS only:** requests verify certificates and hostnames. A private CA must be in the OS trust store or supplied as
  a PEM bundle through `SSL_CERT_FILE`.
- **Loopback exception:** `api.allow_loopback_http` (default `false`) allows plain HTTP to `localhost` or a loopback IP
  for local mocks only. It bypasses proxies and dials `localhost` as `127.0.0.1`; LAN and Compose HTTP URLs are still
  rejected.
- **Base URL:** userinfo, query strings, and fragments are rejected, and an invalid URL fails before any request.
- **Redirects are never followed,** so registration bodies and runtime credentials cannot leak to another URL.
- **Response bodies are limited to 1 MiB** before decoding.
- Operators set these options as described in [Client Installation](../operations/client-installation.md#point-the-client-at-the-server).
- This package depends on `internal/config`, `internal/identity`, and `internal/telemetry`.
