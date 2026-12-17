# Mini reference

Use the [Mini operator guide](../operations/mini.md) to install the Worker and client. The contracts below
apply to Mini. The [Full device API](openapi/index.md) runs on Phoenix.

## Worker bindings

`packages/mini/cloudflare.config.ts` declares the following bindings.

- `DB` selects the D1 database named `nixstasis-mini` in production. Development uses a separate local ID.
- `ENROLL` sets an [approximate limit](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
  of 120 requests per 60 seconds per key at each Cloudflare location. Reserve namespace `1001`
  exclusively for this limiter in the account, or choose an unused namespace. Registration uses the client IP
  (fallback `unknown`), pairing attempts use `pair:<Access subject>` and button events use
  `press:<runtime token hash>`. Exceeding the limit returns HTTP 429.
- `WEB_PATHS` is a JSON object keyed by enrollment UUID. The default `{}` opens every web UI at `/`.
  A configured path starts with `/` and contains at most 1,024 characters. Segments use ASCII letters,
  digits, underscores, hyphens and dots. Segments cannot start with a dot or be empty. A single trailing
  slash is allowed. URLs, queries, fragments and percent escapes are invalid. An invalid path returns
  HTTP 503 on web open before provisioning. SSH always uses `/` for Access sign-in.

All other bindings are secrets with string values.

| Secret                           | Value                                                                                                           |
|----------------------------------|-----------------------------------------------------------------------------------------------------------------|
| `ACCESS_TEAM`                    | Access team slug, for example `example` in `example.cloudflareaccess.com`.                                      |
| `ACCESS_AUD`                     | Dashboard Access application audience, 64 lowercase hexadecimal digits.                                         |
| `OPERATORS`                      | JSON text containing the [operator map](#operator-map).                                                         |
| `CF_ACCOUNT_ID` and `CF_ZONE_ID` | Cloudflare account and DNS zone IDs, each 32 hexadecimal digits.                                                |
| `CF_IDP_ID`                      | Entra identity provider ID in Access, a lowercase UUID or 32 hexadecimal digits.                                |
| `CF_API_TOKEN`                   | Worker token for account tunnels, Access applications and policies, and DNS records in the zone.                |
| `TUNNEL_ZONE`                    | Bare lowercase DNS zone, for example `example.com`. See [device configuration](#device-configuration).          |
| `TUNNEL_SEED`                    | 32 random bytes as 64 lowercase hexadecimal digits, used to derive per-lease secrets and daily network digests. |

### Operator map

Key each entry by the lowercase verified email. A scope groups devices and operators for authorization.
The following example shows the decoded value of `OPERATORS`.

```json
{
  "lead@example.com": {"scope": "lab", "admin": true},
  "tech@example.com": {"scope": "lab", "ssh": true}
}
```

- `scope` must match `^[a-z0-9_-]{1,48}$`. The Worker silently skips entries with missing or invalid scopes.
  A signed-in operator without a matching entry receives HTTP 403.
- Every member can identify devices and open web access in their scope. Only literal JSON `true` grants
  `admin` or `ssh`. Administrators see pending devices across the installation, decide enrollment, revoke
  devices, pin keys and stop any lease in their scope. Even administrators need `ssh` to request SSH.
- Invalid JSON or a top-level value other than an object makes authenticated operator requests fail with
  HTTP 503. The Worker treats all owners as unauthorized. A device heartbeat immediately withdraws its
  waiting lease. Each scheduled sweep handles **at most two** eligible leases, including cleanup retries.
  Restoring the map cannot reopen a withdrawn lease.

## Device configuration

The client reads `/etc/nixstasis/config.yaml`. Set `api.url` to the dashboard HTTPS origin. Its default is
`https://localhost:4000`. `poll.interval` defaults to `10s`. The [polling limits](#polling-and-leases)
also apply to explicitly configured intervals.

- `mini.enabled` and `mini.ssh_enabled` both default to `false`. All Mini string fields default to empty
  except `mini.cloudflared_path`, which defaults to `/usr/bin/cloudflared` and must be absolute.
- `mini.team_name` must match `ACCESS_TEAM` and `mini.zone` must match `TUNNEL_ZONE`. Use lowercase DNS
  labels of 1–63 characters with letters, digits and interior hyphens. The team is one label. The zone
  needs at least two labels and a final label of at least two letters. Allow **212 characters** at most
  for the zone so the full lease hostname fits in 253 characters.
- `mini.origin` requires `http` or `https`, a loopback IP and an explicit nonzero port. Omit credentials,
  path, trailing slash, query and fragment.
- `mini.label` and `mini.host` are optional display values. The Go client accepts them and the Worker ignores
  malformed values. Both start with an ASCII letter or digit. Labels allow up to 48 characters including
  letters, digits, spaces, underscores, dots and hyphens. Hosts allow up to 127 letters, digits, dots and hyphens.
- `mini.actions` defaults to an empty list. Register up to 12 local files with an absolute `.stary`
  path in `script`, a unique `id` matching `^[a-z][a-z0-9-]{0,31}$` and a unique `label` following
  the same rules as `mini.label`. Invalid or duplicate entries, unreadable scripts, invalid front
  matter and invalid schemas prevent the configured poller from starting.
- `mini.identify_path` enables the [light helper](#identification-hooks) when set to an absolute path.

## Device API

The device and operator APIs accept POST bodies as `application/json` objects up to 32,768 bytes. Success wraps the result in
`data`. Errors return a top-level `error` string. IDs are lowercase UUIDs and times are Unix milliseconds.
Device requests use POST under `/api/v1/devices/`. Heartbeats and button events require
`Authorization: Bearer <api_token>`.

### Registration

`register` accepts `mac_address` (six colon-separated hexadecimal pairs), `registration_token` (proof)
and `replacement_token` (proposed runtime token). Use two distinct 43-character unpadded base64url strings.
An optional `product_name` matching `^[A-Za-z0-9_.-]{1,64}$` supplies the device name. Otherwise the Worker
uses the lowercase MAC. It ignores the shared client's `schema_definition` and `metadata`.

- Pending registration returns HTTP 201 with `id`, `approval_status: "pending"` and `registration_token`.
  The pairing code is the first 12 hexadecimal digits of the proof's SHA-256 digest.
- Approval assigns the administrator's scope. Retry with the same MAC and credentials to receive HTTP 201
  with `id`, `approval_status: "approved"` and `api_token` equal to the proposal. A committed token can only
  be recovered by proposing that same token. See [Client Identity](../modules/client-identity.md).
- Rejection or revocation sets `rejected` and blocks reuse of those credentials for that MAC.

### Heartbeat

`{id}/heartbeat` accepts the following fields.

- `capabilities` lists `cloudflare-web-v1` and optionally `identify-v1`, `cloudflare-ssh-v1` and `actions-v1`.
- `connection_status` contains boolean `active` and optional string `error`. Report the current
  `remote_access_lease_id` with connector status.
- `ssh_host_key` reports the device key for SSH. `ssh_authorized_key` confirms the temporary key on an
  active SSH route. Keys are canonical OpenSSH `ssh-ed25519` lines without options or comments.
- `label` and `host` provide optional display values. An optional `identify` acknowledgment contains
  `id` and `state` (`flashing`, `stopped` or `failed`).

With `actions-v1`, `actions` carries a `revision` (26 uppercase base32 characters) and `items`, each
containing only `id` and `label`. The revision changes on startup and after each execution. A missing
or malformed catalog withdraws the choices. A matching `action_result` contains a request UUID in `id`
and a boolean `success`. No output or diagnostics are returned.

HTTP 200 returns `commands: []`. Mini rejects nonempty command lists. An optional `action` supplies
a request UUID in `id`, the chosen ID in `action`, the device revision and `expires_at_ms`. The
client rejects additional fields and runs only the configured script under its local runtime policy,
with a five-second ceiling. Polling continues during execution. The Worker can independently include
an `identify` object with `id`, `expires_at_ms` and boolean `stop`. A route grant adds the following fields
directly to `data`. Omitting the grant withdraws access.

| Field                         | Value                                                                                                                                                  |
|-------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------|
| `remote_access_provider`      | `cloudflare`                                                                                                                                           |
| `remote_access_lease_id`      | Lease UUID                                                                                                                                             |
| `remote_access_expires_at_ms` | Absolute expiry                                                                                                                                        |
| `remote_access_profile`       | Object with `name` (`web` or `ssh`) and `version` 1                                                                                                    |
| `cloudflare`                  | `account_id`, `tunnel_id`, base64 `tunnel_secret`, `hostname`, `team_name` and lease application `aud`                                                 |
| `ssh_authorize`               | SSH only. `session_ref` equals the lease ID, `target_user` is `nixstasis-support`, `public_key` is the temporary key and `host_public_key` is the pin. |

### Button

`{id}/button` takes `event_id`, a fresh UUIDv4, and returns HTTP 200 with `data.ok` set to `true`.
Duplicates from that device keep the first timestamp. Presses take priority for one minute. Scheduled
cleanup deletes events older than one day.

## Operator API

The Worker verifies `Cf-Access-Jwt-Assertion` using RS256, the team issuer
`https://<ACCESS_TEAM>.cloudflareaccess.com` and `ACCESS_AUD`. It requires `exp`, `sub` and `email`.
Lease ownership requires **both** the original subject and lowercase email. Only the owner can receive
connection details. The owner and scoped administrators can close the lease.

### Device list

`GET /api/operator/devices` returns `now`, `email`, `scope`, `admin`, `ssh`, `limited` and `devices` in
`data`. The list includes approved devices in scope and, for administrators, pending candidates. It returns
up to 250 entries and sets `limited` when more match. Recent presses sort first, followed by reservations,
online status, label or name, and MAC.

Each device includes `id`, `name`, `mac`, `label`, `host`, `pending`, `lastSeen`, `online`, `web`, `failed`,
`identify`, `pressedAt` and `sharedIp`. The last field compares daily digests of public client IPs. The
following fields can be null.

- `actions` contains the public registration or null. `run` contains the last action label and state
  or null. The states are `queued`, `sent`, `succeeded`, `failed`, `cancelled`, `expired` and `unconfirmed`.
- `flash` contains `id`, `state` and `expires`. See [identification hooks](#identification-hooks).
- `ssh` contains `fingerprint`, `pinned` and `changed` when a host key is available to an administrator or SSH operator.
- `session` contains `id`, `kind`, `expires`, `state`, `url` and `sshConnection`. Only the owner and scoped
  administrators see the ID. A ready owner receives either an HTTPS URL or, with SSH permission,
  `<hostname> <pinned OpenSSH host key> <temporary key SHA256 fingerprint>`. Other connection fields are null.

### Actions

`POST /api/operator/devices/{id}/{action}` requires a matching `Origin` and `X-Mini-Action: 1`. Send
`{}` for actions without fields. Success returns HTTP 200 with `data.ok` set to `true`. A successful
`flash` also returns the request UUID in `data.flash`.

For pending decisions, send the `scope` from the displayed snapshot. The Worker returns HTTP 409 if the
scope or enrollment state has changed. A rejection with pairing fields cannot revoke an approved device.

| Action    | Body field                 | Preconditions and effect                                                                                                                |
|-----------|----------------------------|-----------------------------------------------------------------------------------------------------------------------------------------|
| `approve` | `code`, `scope`            | Administrator matches the pending device's pairing code and assigns the displayed scope.                                                |
| `reject`  | `code`, `scope` if pending | Administrator rejects a candidate. Send `{}` to revoke an approved device in scope.                                                     |
| `run`     | `action`, `revision`       | Request one advertised ID on an online device in scope. Only one request can be pending per device.                                     |
| `flash`   | None                       | Request the scope's light slot for an online device advertising identification.                                                         |
| `stop`    | `flash`                    | Cancel the matching light request by UUID.                                                                                              |
| `open`    | None                       | Reserve web access on an online device advertising web support.                                                                         |
| `pin-ssh` | `fingerprint`              | Administrator supplies the reported key's `SHA256:…` fingerprint. Requires an online device, a new pin and no lease, including cleanup. |
| `ssh`     | `publicKey`                | SSH operator supplies a temporary Ed25519 key distinct from the online device's verified, pinned key.                                   |
| `close`   | `lease`                    | Owner or scoped administrator stops the matching lease by UUID.                                                                         |

A request waits up to 90 seconds for pickup. The Worker rechecks the operator's scope at delivery.
A changed catalog, device revocation or lost scope cancels pending work. The Worker marks a selection
sent before returning it once, with a 30-second execution deadline. If no result arrives within 90
seconds of dispatch the outcome is unconfirmed. A new operator request is required to try again.
See [Register local actions](../operations/mini.md#register-local-actions) for a working example.

## Polling and leases

- A device is online if seen within six minutes. Idle poll intervals range from one second to five minutes, capped at
  30 seconds with identification or local actions enabled. An active lease or reported failure caps the delay at ten seconds.
  While the light is active the client polls every second.
- One web or SSH lease reserves a device for up to ten minutes from the request. Hostnames are
  `web-<lease>.<zone>` and `ssh-<lease>.<zone>`. D1 records `creating` during setup, `waiting` while the
  Worker can issue grants and `closing` during cleanup. The dashboard shows `busy` to other operators
  until closing. Owners see `checking` while the connector is active and Access is still being verified.
  `ready` requires a matching active report less than 30 seconds old and a verified login route.
  SSH also requires matching host and authorized keys.
- On an active heartbeat the Worker checks the unsigned HTTPS route in the background. It expects a
  302 to the configured Access team with the lease hostname, audience and destination path, then a
  200 HTML page naming the lease application. It sends no credentials and follows no further redirects.
  Each attempt has five seconds to find the application within the first 128 KiB. The Worker retries
  on matching heartbeats until successful, then records the verified path in `leases.resources`.
  Changing the path requires a new check. Waiting never extends the lease.
- The client stops the connector on withdrawal, invalid grant, expiry or 30 seconds without renewed authorization.
  A heartbeat has a five-second deadline. An SSH timeout ends local SSH access immediately. Other network
  failures leave the existing timers running. A non-network heartbeat error stops the connector and light
  immediately. Losing web capability cancels a web lease permanently. Losing or changing the pinned host
  key cancels an SSH lease permanently.
- The Worker rechecks the owner's scope and any required SSH permission on heartbeat. The scheduled sweep
  runs once per minute and processes up to two eligible leases. Creation and cleanup locks last two minutes.
  Interrupted creation requires a second cleanup pass to catch delayed writes.

## Identification hooks

Install an administrator-owned executable that the client can run but cannot modify. The client invokes
`mini.identify_path` with one argument, `start` or `stop`. The helper receives only `PATH=/usr/bin:/bin` in
its environment. Each call must return within one second. Before returning, `start` must arm an independent
hardware or supervisor cutoff of at most ten seconds. `stop` restores the previous indication and must be
safe to repeat. Decline a request if a higher-priority indicator owns the light. The hardware must remain
safe if the helper is killed.

One light per scope can be `queued` for up to 90 seconds. First delivery changes it to `offered` and starts
the ten-second window. Retries preserve that deadline. The dashboard shows `queued` until acknowledgment
confirms `flashing`. Canceling a queued request sets `off`. Canceling a delivered request sets `stopping` until
acknowledged or expired. A `failed` report holds the slot until expiry. Revocation releases the slot
immediately, but a replacement must wait for the previous hardware cutoff before delivery.

Run `nixstasis button-pressed` as the client account once per debounced physical press. It sends one
authenticated [button event](#button) and never retries.

## Audit events

D1 `audit` rows contain `id`, `at`, `device_id`, `actor` (Access subject or `system`), `action` and
`lease_id`. The last field holds the lease UUID for access, the corresponding request UUID for a flash or
custom action, or null for enrollment and pinning.

- Enrollment and pinning record `approved`, `rejected` (including revocation) and `ssh-host-pinned`.
- Custom actions record `action:<id>`, then `action-sent` or `action-cancelled` on a delivery decision
  and `action-succeeded` or `action-failed` for an accepted result.
- Identification records `identify-requested` and `identify-stop`.
- Access records `requested` or `ssh-requested`, `provisioned`, `failed`, `stopped`, `withdrawn` and `closed`.
  `stopped` records an operator's request. `closed` records completed cleanup.
