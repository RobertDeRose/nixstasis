# Client Transport

For both Phoenix and the [Nixstasis Lite](lite.md) Worker, the client requires HTTPS with a narrow loopback
exception, rejects redirects and limits response sizes.

## Owns

- `packages/client/internal/transport/client.go` defines `Client`, shared registration and the Full heartbeat,
  command result and deferred payload contracts.
- `packages/client/internal/transport/lite.go` defines Lite heartbeat reports, route grants,
  registered action choices and results, and the authenticated button request.
- `packages/client/internal/transport/lite_socket.go` defines `LiteSocket`, which carries the same reports and
  replies over one WebSocket.
- The HTTP client built by `NewHTTPClient` from the `api` configuration.

## Entry points

| Method                      | Route                                                                                              |
|-----------------------------|----------------------------------------------------------------------------------------------------|
| `RegisterDeviceCredentials` | `POST /api/v1/devices/register`                                                                    |
| `Poll`                      | `POST /api/v1/devices/{id}/heartbeat`                                                              |
| `LiteHeartbeat`             | `POST /api/v1/devices/{id}/heartbeat`                                                              |
| `OpenLiteSocket`            | `GET /api/v1/devices/{id}/socket`, upgraded to a WebSocket                                         |
| `ButtonPressed`             | `POST /api/v1/devices/{id}/button`                                                                 |
| `SendCommandResults`        | `POST /api/v1/devices/{id}/command_results`                                                        |
| `FetchCommandPayload`       | `GET /api/v1/devices/{id}/command_payloads/{ref}`; `ValidatePayloadRef` checks the reference first |

`SetAPIKey` installs the runtime token, sent as `Authorization: Bearer`. The Full poll loop sends a single
`PollRequest` containing telemetry, connection status and optional inventory and SSH host key evidence.
It sets `pause_commands` while retrying a result batch.
The client bounds telemetry before sending it. Inventory and the host key have separate limits. Request and
response shapes for Full are in the Device API under [OpenAPI Contracts](../reference/openapi/index.md).

The [Lite device API](../reference/lite.md#device-api) keeps identification independent of tunnel grants.
The client confirms an SSH key only after the lease, connector and local key lookup are ready. A retry
cannot extend the lease or change authorized keys. See [polling and leases](../reference/lite.md#polling-and-leases)
for withdrawal rules. `ButtonPressed` sends one event per invocation without queuing or retrying.

`OpenLiteSocket` uses the certificate, loopback and proxy settings of the HTTP client over HTTP/1.1. It supports `http` and
`socks5` proxies. With an `https` or `socks5h` proxy the device polls instead.

`LiteSocket` sends one report at a time and closes the connection when a reply is late, so a reply always answers the
latest report. `Wake` signals that the Worker asked for a report. `Err` separates a refused device or an invalid
message, which end access, from a lost connection. The socket sends a protocol ping every 30 seconds and gives up after
75 seconds of silence.

## Boundaries

- **HTTPS only:** requests verify certificates and hostnames. A private CA must be in the OS trust store or supplied as
  a PEM bundle through `SSL_CERT_FILE`.
- **Loopback exception:** `api.allow_loopback_http` (default `false`) allows plain HTTP to `localhost` or a loopback IP
  for local mocks only. It bypasses proxies and dials `localhost` as `127.0.0.1`; LAN and Compose HTTP URLs are still
  rejected.
- **Base URL:** userinfo, query strings, and fragments are rejected, and an invalid URL fails before any request.
- **Redirects are never followed,** so registration bodies and runtime credentials cannot leak to another URL.
- **Response bodies and socket messages are limited to 1 MiB** before decoding.
- Operators set these options as described in [Client Installation](../operations/client-installation.md#point-the-client-at-the-server).
- This package depends on `internal/actionjob`, `internal/config`, `internal/identity`, and `internal/telemetry`.
