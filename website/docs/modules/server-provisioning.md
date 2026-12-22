# Server Provisioning

`Nixstasis.Provisioning` gives a freshly installed device its first configuration. An operator uploads one
artifact, and the server passes those exact bytes to the device's provisioning service over the device's `device-bootstrap` FRP route. The
server never writes to the device's filesystem or unpacks the artifact; the provisioning service does all of that itself.
Nixstasis supports remote provisioning for [AtomixOS](https://github.com/RobertDeRose/atomixos); other operating
systems can add support by implementing the same provisioning API.

## Owns

- `Nixstasis.Provisioning` in `packages/server/lib/nixstasis/provisioning.ex`, with the artifact, HTTP client, and
  `Delivery` resource under `packages/server/lib/nixstasis/provisioning/`.
- Each delivery's record, its route lease, and its audit events.

## Entry points

The routes live under `/api/v1/provisioning`, behind Caddy and AuthCrunch operator sign-in. The operator needs
remote-access permission for the target device.

- `POST /devices/:device_id` uploads the artifact as an `application/octet-stream` body. The optional
  `x-config-filename` header names the file and defaults to `config.toml`. The optional
  `x-nixstasis-bootstrap-attempt-id` header, a UUID, marks a deliberate new attempt.
- `GET /deliveries/:id` shows a delivery's state, job progress, events, result, diagnostics, and audit identifiers. It
  never returns the artifact itself.
- `POST /deliveries/:id/withdraw` releases a route lease that was kept after an unclear outcome. It does not send the
  artifact again.

### How an upload runs

1. The server checks permission before reading the request body. The device must be approved and online.
2. It opens a lease with the `device-bootstrap` profile. On its next heartbeat the device exposes its local
   `127.0.0.1:8080` HTTP service through that route, rewriting the `Host` header to `localhost`. The route itself is
   defined on the device, not by the server.
3. The server sends `HEAD /api/config` through the route until it gets a 2xx, or the 405 that endpoint normally
   returns. This gives the device time to pick up the lease, since heartbeats arrive every 30 seconds with the packaged config, or every 10 seconds when `poll.interval` is unset. Each
   probe has a 30-second budget including connection time, capped by the time remaining in the 60-second
   readiness window. A reply at or after the deadline fails the attempt and withdraws the lease without an upload.
4. It posts the artifact and then polls the provisioning job until it finishes, as described below.

## Boundaries

### Each delivery holds its own lease

Each delivery can acquire one lease, tied to its UUID in PostgreSQL. Resuming an attempt uses its original
lease and deadline. A delivery in the `succeeded` or `failed` state loses its credential immediately, even
if another operator still has access to the device. An `indeterminate` delivery can retain access until an
operator withdraws it or the lease expires.

If the provisioning worker stops after saving the attempt but before acquiring a lease, it marks that attempt
`indeterminate` and withdrawn on restart. Recovery never opens a replacement lease. The operator can start
a new attempt with a new UUID.

The server records a terminal job result, completion time and withdrawal in one update. If cleanup stops
after that update, repeating the withdrawal or restarting either worker closes the lease and restores the
device's remaining access. Cleanup preserves the original withdrawal time and does not repeat the audit event.

On startup the lease manager revokes expired leases. Both the manager and the provisioning worker check for
missing withdrawal timestamps on revoked leases. Each worker reports that it has started before running
recovery and finishes it before handling requests. An active delivery that lost its lease becomes
`indeterminate`. Recovery preserves terminal outcomes. It never uploads the artifact or polls the device.
If a pending upload or poll returns after recovery has recorded withdrawal, the caller gets the recorded
outcome. The late response cannot change it or emit another expiry event.

Provisioning leases outrank browser leases, so an operator opening the device page cannot interrupt an upload. The full
precedence rules are in [Server Devices](server-devices.md).

### What the server accepts

The artifact must be non-empty and at most 32 MiB, with one of these filenames:

- `config.toml`
- `config-bundle.tar.gz` or `config-bundle.tgz`
- `config.tar.zst`, `config.tar.zstd`, or `config.tzst`

The server records the size and the lowercase SHA-256 digest, then sends the same bytes to `POST /api/config` with
`Content-Type: application/octet-stream` and `x-config-filename`. It sends no browser `Origin` or `Referer` header.
Checking the TOML or archive contents, and limiting decompression, is up to the provisioning service.

### Talking to the provisioning service

The server reaches the provisioning service at `https://atom-<normalized-device-uuid>-provisioning.<BASE_DOMAIN>`, the same host the
device's bootstrap route serves. `NIXSTASIS_PROVISIONING_BASE_URL` overrides it.

The provisioning service answers the upload with HTTP `202` and JSON containing a `job_id`, a job `state`, and a relative `job_url`
such as `/api/jobs/<job_id>`. The server only follows a job URL on the same host, with a short, URL-safe job ID.

The server then polls `GET /api/jobs/<job_id>` until the job finishes, for up to five minutes by default. The job
states are `submitted`, `running`, `succeeded`, and `failed`. The server keeps `current_step`, `events`, `error`,
`result`, and `rollback_status` when the provisioning service sends them.

Every response body is capped at 1 MiB. The server stops reading as soon as a body passes that size, before decoding or
saving anything. A `result.reapply: true` is not treated as success, because this is a first boot. `result.warnings`
and the older `result.forwarding_url` are kept for diagnosis only; the server never follows the forwarding URL.

### States and retries

The guiding rule is that the server never risks creating the same provisioning job twice.

| Delivery state          | Meaning                                                                  | Route lease                             |
|-------------------------|--------------------------------------------------------------------------|-----------------------------------------|
| `submitting`            | The attempt is recorded, and the upload is not yet accepted.             | active                                  |
| `submitted` / `running` | The provisioning service accepted the job, and the server is polling it. | active                                  |
| `succeeded`             | The first boot finished and the result is recorded.                      | withdrawn                               |
| `failed`                | The provisioning service reported failure, or the request was rejected.  | withdrawn                               |
| `indeterminate`         | The attempt was interrupted or the outcome is unknown.                   | if issued, ends on withdrawal or expiry |

- **Only a `409` is retried**, at most twice, with a growing delay. The server checks the original lease before
  each attempt. After a `202`, it never repeats the upload. If the response includes a job URL, the server
  verifies the outcome there, even when the upload response already reports a terminal state.
- **An unclear upload becomes `indeterminate`.** That covers a network error, a 5xx, or an oversized `202` or 5xx
  response. A definite 4xx that is too large fails without the server reading the body.
- **Readiness probes and job polls run in separate supervised tasks.** Each request has a deadline that
  remains in effect if the provisioning worker stops. The worker treats unexpected request exits as transport
  failures and retries within the remaining time budget.
- **Polling never re-uploads.** Each wait and job request is capped at the remaining poll budget.
  The request deadline covers the connection and the entire response, even if data keeps arriving.
  The original route lease and the polling deadline must both be valid before and after each request.
  If either expires during a request, the outcome stays indeterminate even if the job reports success.
  A `404` received while both are valid counts as a failure.
- **If the device never becomes reachable**, the delivery fails before anything is posted, and the lease is withdrawn.

Deliveries are identified by device, artifact SHA-256, and attempt ID. Asking again for an attempt that is still
running resumes polling its job, and asking again for a finished one returns the same result. After a failed or
`indeterminate` delivery, the operator has to check what happened on the device or start a new attempt with a new
attempt UUID. The server never quietly sends the same artifact again.

Withdrawal releases a retained lease without waiting for another device's poll. It can safely be repeated and leaves
the provisioning job untouched. A request to withdraw an active delivery returns `409`.

### Auditing

The server publishes structured events on `provisioning_audit`, through both Logger and PubSub, when an upload is
rejected, starts, succeeds, fails, or ends up `indeterminate`, and when a lease is withdrawn. Each event names the
operator, device, attempt, artifact digest, delivery state, job ID, and a short error message. The delivery record
keeps the progress and rollback details operators need to work out what happened.

The request and response shapes are in the Device API under [OpenAPI Contracts](../reference/openapi/index.md). The FRP
route that carries the artifact is described in [Gateway FRP](gateway-frp.md).
