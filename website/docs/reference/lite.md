# Lite reference

Use the [Lite operator guide](../operations/lite.md) to install the Worker and client. The contracts below
apply to Lite. The [Full device API](openapi/index.md) runs on Phoenix.

## Worker bindings

`packages/lite/cloudflare.config.ts` declares the following bindings.

- `DB` selects the D1 database named `nixstasis-lite` in production. Development uses a separate local ID.
- `ENROLL` sets an [approximate limit](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
  of 120 requests per 60 seconds per key at each Cloudflare location. Reserve namespace `1001`
  exclusively for this limiter in the account, or choose an unused namespace. Registration uses the client IP
  (fallback `unknown`), pairing attempts use `pair:<Access subject>` and button events use
  `press:<runtime token hash>`. Exceeding the limit returns HTTP 429.
- `LEASE_PREFIX` starts the name of each session's tunnel and Access application, which operators see when they sign in to
  a device. The default is `nixstasis-lite-`. Use up to 32 lowercase letters, digits and hyphens, starting with a letter
  or digit and ending with a hyphen. It cannot be `web-`, `ssh-`, `term-` or the end of one, such as `b-`, because
  session hostnames start with these. Sessions do not open with an invalid prefix, and no device is reserved.
  [Retire every session](../operations/lite.md#change-the-tunnel-seed-zone-account-or-lease-prefix) before
  changing it.
- `OPERATOR_GROUPS` maps lowercase Entra group object IDs to Lite scope IDs. The default is `{}`.
  See [group setup](../operations/lite.md#grant-a-group-standard-access).
- `SCOPE_NAMES` is an optional JSON map from Lite scope IDs to display names. The default is `{}`.
  A configured label takes precedence over a matching directory group's display name. Labels have
  no effect on permissions, group membership or enrollment.
- `ENTRA_PHOTOS` contains the public `tenantId` and `clientId` UUIDs for
  [automatic photos](../operations/lite.md#refresh-photos-at-sign-in). Both default to empty strings.
  Both must be valid to enable Graph requests alongside saved photos. An incomplete or invalid
  configuration disables both Graph requests and imported profiles.
- `WEB_PATHS` is a JSON object keyed by enrollment UUID. The default `{}` opens every web UI at `/`.
  A configured path starts with `/` and contains at most 1,024 characters. Segments use ASCII letters,
  digits, underscores, hyphens and dots. Segments cannot start with a dot or be empty. A single trailing
  slash is allowed. URLs, queries, fragments and percent escapes are invalid. An invalid path returns
  HTTP 503 on web open before provisioning. SSH always uses `/` for Access sign-in.

`exports` in the same file declares the `DeviceSocket` Durable Object class, which holds
[device sockets](#device-socket). The Worker addresses it through its own exports and needs no binding. A Worker that wraps
`src/index.ts` must export the class and forward the socket route.

All other bindings are secrets with string values.

| Secret                           | Value                                                                                                                                  |
|----------------------------------|----------------------------------------------------------------------------------------------------------------------------------------|
| `ACCESS_TEAM`                    | Access team slug, for example `example` in `example.cloudflareaccess.com`.                                                             |
| `ACCESS_AUD`                     | Dashboard Access application audience, 64 lowercase hexadecimal digits.                                                                |
| `OPERATORS`                      | JSON text containing the [operator map](#operator-map).                                                                                |
| `CF_ACCOUNT_ID` and `CF_ZONE_ID` | Cloudflare account and DNS zone IDs, each 32 hexadecimal digits.                                                                       |
| `CF_IDP_ID`                      | Entra identity provider ID in Access, a lowercase UUID or 32 hexadecimal digits.                                                       |
| `CF_API_TOKEN`                   | Worker token for account tunnels, Access applications and policies, and DNS records in the zone.                                       |
| `TUNNEL_ZONE`                    | Bare lowercase DNS zone, for example `example.com`. See [device configuration](#device-configuration).                                 |
| `TUNNEL_SEED`                    | 32 random bytes as 64 lowercase hexadecimal digits, used for per-lease secrets, the address encryption key and enrollment key digests. |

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
  A valid individual entry takes precedence over all group memberships.
- Without an individual entry, the signed Access assertion must match exactly one configured group
  in `custom.groups` or `custom.oidc_fields.groups`. The claim may be a single ID or an array of IDs.
  Zero or multiple matching groups return HTTP 403. Group membership never grants SSH or administrator rights.
- Group web leases and queued action pickup expire no later than the authorizing assertion.
  Lite rechecks the group mapping at grant time. Already running actions follow their device timeout.
- All operators can identify and rename approved devices, open web access and run registered actions
  in their scope. Only literal JSON `true` grants `admin` or `ssh`. Administrators see pending devices
  across the installation, decide enrollment, revoke devices, pin keys and stop any lease in their scope.
  Even administrators need `ssh` to request SSH.
- Invalid JSON or a top-level value other than an object makes authenticated operator requests fail with
  HTTP 503. The Worker treats all owners as unauthorized. A device heartbeat immediately withdraws its
  waiting lease. Each scheduled sweep handles **at most two** eligible leases, including cleanup retries.
  Restoring the map cannot reopen a withdrawn lease.

## Device configuration

The client reads `/etc/nixstasis/config.yaml`. Set `api.url` to the device API HTTPS origin. Its default is
`https://localhost:4000`. `poll.interval` defaults to `30s` with Lite enabled. It applies only while the device
has no [socket](#device-socket). The [polling limits](#polling-and-leases) also apply to explicitly configured intervals.

- `lite.enabled` and `lite.ssh_enabled` both default to `false`. All Lite string fields default to empty
  except `lite.cloudflared_path`, which defaults to `/usr/bin/cloudflared` and must be absolute.
- When the dashboard and device API have different hosts, set `lite.dashboard_origin` to the
  dashboard HTTPS origin, for example `https://console.example.com`. Use a lowercase DNS name without
  a port, path, query or fragment. Browser SSH redirects and WebSocket origin checks use this exact
  origin. When omitted they use the `api.url` origin with a lowercase host and without the default
  port 443. Devices always send credentials to `api.url`.
- `lite.team_name` must match `ACCESS_TEAM` and `lite.zone` must match `TUNNEL_ZONE`. Use lowercase DNS
  labels of 1–63 characters with letters, digits and interior hyphens. The team is one label. The zone
  needs at least two labels and a final label of 2–63 letters. A complete hostname fits in 253
  characters. Web and native SSH allow **212 characters** for the zone. Browser SSH allows **211**
  because of the longer `term-` prefix. The client omits the browser key for longer zones.
- `lite.origin` requires `http` or `https`, a loopback IP and an explicit nonzero port. Omit credentials,
  path, trailing slash, query and fragment.
- Optional `lite.server_name` requires an HTTPS origin. Set it to the lowercase DNS name for TLS
  server name indication (SNI) and certificate verification. By default the certificate must cover the
  loopback IP. The dial address and the HTTP `Host` header (the public lease hostname) stay unchanged.
- Optional `lite.web_routes` entries match a unique, exact `path` before falling back to `lite.origin`.
  Use a non-root absolute path with letters, digits, underscores, dots, hyphens and single slashes.
  Omit trailing slashes and dot segments. Each route sets its own `origin` and optional `server_name`
  under the same rules. Routes do not inherit `lite.server_name`. Each route requires the same Access
  audience as the default origin. SSH and browser terminal sessions ignore web routes and TLS names.
- `identity.icon_path` and `identity.dark_icon_path` default to empty. The dark override requires a main image.
  See [Set a device icon](../operations/lite.md#set-a-device-icon)
  for the local PNG requirements. Only the Lite polling loop publishes icons.
- `lite.label` and `lite.host` are optional display values. The Go client accepts them and the Worker ignores
  malformed values. Both start with an ASCII letter or digit. Labels allow up to 48 characters including
  letters, digits, spaces, underscores, dots and hyphens. Hosts allow up to 127 letters, digits, dots and hyphens.
- `lite.enrollment_key_path` defaults to an empty string. An absolute path names the private file with the
  [enrollment key](../operations/lite.md#set-an-enrollment-key).
- `lite.name_handler` defaults to an empty string. An absolute executable path enables the
  [device name handler](#device-name-handler).
- `lite.actions` defaults to an empty list. Register up to 12 local files with an absolute `.stary`
  path in `script`, a unique `id` matching `^[a-z][a-z0-9-]{0,31}$` and a unique `label` following
  the same rules as `lite.label`. Invalid or duplicate entries, unreadable scripts, invalid front
  matter and invalid schemas prevent the configured poller from starting.
- `type` defaults to `menu`. At most one action per device may use `quick`. Both use the same
  permissions, execution policy and request lifecycle.
- Optional `async.status` is a unique, absolute, normalized path ending in `.json`. Set
  `async.timeout` to a whole number of seconds from `90s` through `24h` using duration syntax.

## Device API

The device and operator APIs accept `application/json` POST objects up to 32,768 bytes, except for
heartbeats, which accept up to 65,536 bytes to accommodate both icons. Success wraps the result in
`data`. Errors return a top-level `error` string. IDs are lowercase UUIDs and times are Unix milliseconds.
Device requests use POST under `/api/v1/devices/`, except for the [device socket](#device-socket). Heartbeats, button
events and the socket require `Authorization: Bearer <api_token>`.

### Registration

`register` accepts `mac_address` (six colon-separated hexadecimal pairs), `registration_token` (proof)
and `replacement_token` (proposed runtime token). Use two distinct 43-character unpadded base64url strings.
An optional `product_name` matching `^[A-Za-z0-9_.-]{1,64}$` supplies the device name. Otherwise the Worker
uses the lowercase MAC. The client builds this name from
[`identity.name_prefix`](../operations/client-installation.md#point-the-client-at-the-server). The Worker stores the name
from the first request, and retries do not change it. The dashboard title shows it when the device has no display name
override or `lite.label`. [**Device name**](../operations/lite.md#identify-a-device-and-open-its-web-ui) shows it when
the device has no `lite.host`, and is hidden when it matches the title. The Worker ignores the shared client's
`schema_definition` and `metadata`.

An optional `enrollment_key` holds 16 to 128 printable ASCII characters without spaces. The Worker stores
only an HMAC of the key derived from `TUNNEL_SEED` and clears it on approval or rejection. Send the key
with every retry while the device is pending. Each retry replaces the stored digest, or clears it if the
key is omitted.

- A [pre-approved](#pre-approved-devices) MAC with the matching key is approved in the same request.
  If its entry changes during the request, the device can stay pending until the next retry.
- Pending registration returns HTTP 201 with `id`, `approval_status: "pending"` and `registration_token`.
  The pairing code is the first 12 hexadecimal digits of the proof's SHA-256 digest.
  Keep both credentials for every retry. Changing only one returns HTTP 403 and leaves the enrollment pending.
- Approval assigns the administrator's scope. Retry with the same MAC and credentials to receive HTTP 201
  with `id`, `approval_status: "approved"` and `api_token` equal to the proposal. A committed token can only
  be recovered by proposing that same token. See [Client Identity](../modules/client-identity.md).
- Rejection retains both pending hashes and blocks reuse of either credential for that MAC.
  Successful token exchange clears those hashes. Revocation after exchange blocks reuse of the
  retained runtime token. Both decisions set `rejected`. See [lost proof recovery](../operations/lite.md#recover-an-abandoned-pending-enrollment).

### Heartbeat

`{id}/heartbeat` accepts the following fields.

- `capabilities` lists `cloudflare-web-v1` and optionally `cloudflare-ssh-v1`, `browser-ssh-v1`, `display-name-v1` and `actions-v1`.
- `connection_status` contains boolean `active`, optional boolean `in_use` and optional string `error`.
  Report the current `remote_access_lease_id` with connector status. Set `in_use` only for traffic
  observed on that active connector. Omit it for readiness alone.
- `ssh_host_key` reports the device key for SSH. The Worker pins the first key from an approved device and blocks
  SSH if it changes until an administrator confirms it. `ssh_authorized_key` confirms the temporary key on an
  active SSH route. Keys are canonical OpenSSH `ssh-ed25519` lines without options or comments.
- `terminal_key` is a disposable Ed25519 public key for `browser-ssh-v1`. It requires the SSH capability
  and must differ from the host key. Changing or withdrawing it closes the associated browser lease.
- `label` and `host` provide optional display values.
- `uplink` optionally reports the local address of the socket or, over HTTP, of the previous heartbeat
  connection. Its `ip` is an IPv4 or IPv6 literal. The optional `interface` is a 1–15 character interface name using letters, digits,
  dots, underscores, plus signs or hyphens. Omitting the object clears the previous observation.
- `icon_png` supplies the default image. Include `dark_icon_png` in the same heartbeat for a dark
  theme override. Each is a 128 × 128 PNG of up to 16 KiB before standard base64 encoding. The Worker
  accepts 8-bit RGB or RGBA without extra chunks. An invalid image envelope leaves the stored pair intact.
  The client sends the images until its first successful heartbeat after startup. Omitting `icon_png`
  retains both images. Sending it alone replaces the default and removes any dark override. An empty
  `icon_png` clears both.

With `display-name-v1`, the Worker returns `data.rename` only for a pending edit. The object holds
`revision` (UUID) and `name` (string). Send `name_result` with that `revision` and a boolean `success`
on a later authenticated heartbeat. Only the current pending revision accepts a result. Omitting
the capability drops the pending edit and its revision. Restoring support never replays old edits.

With `actions-v1`, `actions` carries a `revision` (26 uppercase base32 characters) and `items`, each
containing `id`, `label`, `type` (`quick` or `menu`) and, for background jobs, `timeout` in seconds.
The revision changes on startup and after each script execution. JSON object field order has
no effect on catalog identity. Item order, labels, types, timeouts, IDs and revision all matter.
A missing or malformed catalog withdraws the choices. The agent omits the catalog while a script runs or a tracked request
awaits cleanup. With `actions-v1`, the Worker still accepts feedback without a catalog and
returns no new action. Ordinary scripts return `action_result` with the request UUID in `id` and a
boolean `success`. Background jobs return `action_progress` using the following local contract.

The poller writes `<status>.request` with `id` and `deadline` (Unix milliseconds). It syncs the
file and its directory before launching the script. If publication or sync fails, or the launcher
misses its deadline before invoking the script, the poller reports `failed`. When the request
exists, the poller records the failure message in its optional `launch_failure` field. Graceful
shutdown waits for the launch decision and records any confirmed skip before exit. After a restart,
this field restores the failed report even if the job deadline has passed. The poller retains the
request until the Worker acknowledges the report.

Once invoked, a launcher can fail after starting the service, so the poller continues tracking
the job. The job writes a regular JSON file of at most 1,024 bytes at the configured status path.
For example,

```json
{"id":"e40bb4e0-e3e3-4efb-bf35-d12401e8c601","state":"running","message":"Installing packages","percent":62}
```

Only a `running` report can include `percent`, a whole number from 0 through 100 for the entire
request. Omit it when progress is unknown. The Worker retains the last measured value across
message-only updates and ignores lower samples for that request. A value of 100 does not
complete the job or extend its deadline. Replace the file with a separate final report, for example,

```json
{"id":"e40bb4e0-e3e3-4efb-bf35-d12401e8c601","state":"failed","message":"Package upgrade failed","exit_code":100}
```

Use the matching request ID and `running`, `succeeded` or `failed` in `state`. Optional `message`
allows up to 96 ASCII letters, digits, spaces and punctuation from `.,:()/_+-`. Optional
`exit_code` accepts 0–255 on failure or 0 on success. Do not include process output. A missing,
invalid or stale record cannot confirm success. The poller reports `unconfirmed` at the deadline
if no valid final result is available. The poller keeps the saved request until the heartbeat
carrying the final report succeeds. It removes only the matching request and syncs the directory even if
the file is already absent. On cleanup failure the poller repeats the final report and retries
cleanup after each successful heartbeat. A different request ID blocks removal.

HTTP 200 returns `commands: []`. Lite rejects nonempty command lists. An optional `action` supplies
a request UUID in `id`, the chosen ID in `action`, the device revision and `expires_at_ms`. The
client rejects additional fields and runs only the configured script under its local runtime policy,
with a five-second ceiling. Polling continues during execution. A route grant adds the following fields
directly to `data`. Omitting the grant withdraws access.

| Field                         | Value                                                                                                                                                  |
|-------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------|
| `remote_access_provider`      | `cloudflare`                                                                                                                                           |
| `remote_access_lease_id`      | Lease UUID                                                                                                                                             |
| `remote_access_expires_at_ms` | Absolute expiry                                                                                                                                        |
| `remote_access_profile`       | Object with `name` (`web` or `ssh`) and `version` 1                                                                                                    |
| `cloudflare`                  | `account_id`, `tunnel_id`, base64 `tunnel_secret`, `hostname`, `team_name` and lease application `aud`                                                 |
| `ssh_authorize`               | SSH only. `session_ref` equals the lease ID, `target_user` is `nixstasis-support`, `public_key` is the temporary key and `host_public_key` is the pin. |

For browser SSH, `ssh_authorize.terminal_secret` is a per-lease signing key derived separately from
the tunnel secret. Only the authenticated device receives it. It authorizes [terminal connections](#browser-terminal).

### Device socket

`GET {id}/socket` with `Upgrade: websocket` opens a connection that carries heartbeats and lets the Worker ask for one.
It requires the runtime credential of an approved device. A missing upgrade returns HTTP 426, a missing credential
HTTP 401 and a device that is not approved HTTP 403. Each device has one socket. A new one closes the previous
one with code `1000`.

Every message is a JSON text message.

| Message                      | Sender | Meaning                                                                     |
|------------------------------|--------|-----------------------------------------------------------------------------|
| Heartbeat fields             | Device | One report. Wait for its reply before sending the next.                     |
| `{"data":{…}}`               | Worker | The reply to a report, identical to an HTTP 200 body.                       |
| `{"error":"…","status":503}` | Worker | The report failed with the status that HTTP would return. The socket stays. |
| `{"wake":true}`              | Worker | Send a report now. It can arrive while a report is waiting for its reply.   |

The Worker closes the socket with code `4403` when an administrator revokes the device, or instead of replying with
status 403. The Worker checks the credential, approval and permissions again for every report. Neither an open socket nor
a wake renews access.

### Button

`{id}/button` takes `event_id`, a fresh UUIDv4, and returns HTTP 200 with `data.ok` set to `true`.
Duplicates from that device keep the first timestamp. Presses take priority for one minute. Scheduled
cleanup deletes events older than one day.

## Operator API

The Worker verifies `Cf-Access-Jwt-Assertion` using RS256, the team issuer
`https://<ACCESS_TEAM>.cloudflareaccess.com` and `ACCESS_AUD`. It requires `exp`, `sub` and `email`.
Lease ownership requires **both** the original subject and lowercase email. Only the owner can receive
connection details. The owner and scoped administrators can close the lease.

### Account labels

`GET /api/operator/profile` returns the verified `email` and `scope` plus nullable `fullName` and
`scopeName`. If the verified email has a saved photo, `avatarJpeg` contains a base64 JPEG limited to
16 KiB of text. With automatic photos, `entraPhotos` also contains the tenant and client IDs.
The browser fetches the current account's name and 48 × 48 JPEG directly from Graph. Only a
matching tenant and email can supply display fields. The browser keeps the saved photo if sign-in
fails or Graph has no usable image. Graph tokens and new photos stay in browser memory.

The verified Access name takes precedence. With both directory identifiers empty, the imported
name can fill a gap before the Access identity lookup. Automatic mode fills any remaining gap
from Graph. Missing names fall back to the email prefix, missing photos to initials and missing
group labels to the scope ID.

The Worker checks the email returned by [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/#user-identity)
against the verified operator. It reads the profile name or OIDC `name` and looks for a group whose
ID, mail nickname, name or display name matches the scope, ignoring case. Other memberships stay
out of the response. A failed identity lookup leaves the device list and authorization unchanged.

### Device list

`GET /api/operator/devices` returns `now`, `email`, `scope`, `admin`, `ssh`, `limited`, `review` and
`devices` in `data`. The optional `issuedAt` is the verified Access assertion's issue time in Unix seconds.
A change triggers a new profile lookup without fetching photos on every device poll.
The list includes approved devices in scope and, for administrators, pending candidates. It returns
up to 250 entries and sets `limited` when more match. Recent presses sort first, followed by reservations,
online status, display name (falling back to label then registered name) and MAC.
Administrators may supply `pendingMac` as a complete colon-separated MAC address. The Worker
places that exact pending match first before applying the limit. Partial addresses and requests
from non-administrators leave the order unchanged. The same visibility and pairing rules apply.
Each request also starts missing [spare sessions](#spare-sessions) for the operator, which creates Cloudflare resources.

`review.ids` contains the signed-in operator's saved device IDs in this scope, including eligible
selections beyond the device list cutoff. `review.key` binds action requests and list edits to the verified
Access subject, email and scope. A renewed token for the same identity keeps the same key. Send it to `POST /api/operator/review` with a matching `Origin`, `X-Lite-Action: 1` and
a JSON body containing `key`, `add` (boolean) and `ids` (1–250 distinct device UUIDs).
The Worker derives ownership from the verified Access subject and current scope. It returns HTTP
409 if the guard is stale, an addition is inaccessible or the list would exceed 250 devices.
A successful response contains `data.ids` with the accepted additions or the IDs actually removed.
Clear and Undo use the same operations. Each valid edit first removes selections the operator can no
longer see under the current role, then checks capacity in the same transaction. A device beyond the
page cutoff remains eligible. Review membership grants no device access.

Each device includes `id`, `name`, `mac`, `label`, `host`, `pending`, `keyed`, `lastSeen`, `online`, `web`, `failed`,
`pressedAt` and `sharedIp`. `keyed` is true for a pending device that presented an enrollment key.
`lastSeen` is the last recorded heartbeat, or the last registration attempt while pending. It can trail an unchanged
heartbeat by [up to two minutes](#polling-and-leases). Approval resets it to 0, so
an approved device stays offline until its first heartbeat.
`sharedIp` is true only when the device and operator share a known
public IP. An address match grants no access. The following fields can be null.

- `uplink` contains the approved device's last reported `ip` and optional `interface`. Only operators
  in the device's scope can see it. It is null for pending or offline devices and when unavailable.
  The Worker uses `CF-Connecting-IP` only for the daily `sharedIp` comparison in this view.
- `iconHash` and `darkIconHash` are the lowercase SHA-256 digests of the default and dark PNG files.
  Each is null when absent. Use either current digest with `GET /api/operator/devices/{id}/icon/{digest}`.
  Only operators in the approved device's scope can read the images. A stale digest returns HTTP 404.
  Revoking the device removes both images.
- `displayName` holds the shared name override or null. Heartbeats update the reported `label`
  independently. The dashboard searches both values.
- `nameSync` and `nameRevision` are both null for dashboard-only names. A supporting device has a
  revision UUID and a state of `ready` (no request), `pending`, `applied` or `failed`. The revision
  changes with each new opt-in and each save, including retries.
- `actions` contains the public registration or null. `run` contains the last request's `id`, `label`,
  `type` (`quick` or `menu` at submission) and `state` or is null. The states are `queued`, `sent`, `running`, `succeeded`, `failed`, `cancelled`,
  `expired` and `unconfirmed`. Optional fields include `tracked`, `busy`, `message` and `exitCode`.
  For `succeeded`, the dashboard shows **Completed** only when `tracked` is true. Otherwise it shows
  **Request accepted** for either action type.
  For a tracked, running request, `percent` carries the latest measured percentage when available.
  Stale and final results omit it in Devices, Activity and device history.
- `ssh` contains `fingerprint`, `pinned` and `changed` when a host key is available to an administrator or SSH operator.
  The optional `terminal: true` indicates support for browser SSH.
- `session` contains `id`, `kind`, `expires`, `state`, `url` and `sshConnection`. Only the owner and scoped
  administrators see the ID. Only a ready owner receives a web `url`, a browser `terminalUrl` or a native
  `sshConnection` object with `hostname` and `hostKey`. The hostname is `ssh-<lease>.<zone>` and
  `hostKey` is the pinned OpenSSH Ed25519 public key. Otherwise `sshConnection` is null.
  Both SSH variants require SSH permission. The optional `terminalUrl` is absent for other sessions.

### Pre-approved devices

Only administrators can use this list. It is separate for each scope and holds up to 250 devices.
`GET /api/operator/expected` returns `scope` and `devices` in `data`. Each device has a `mac`.
The response never includes keys.

`POST /api/operator/expected` requires a matching `Origin` and `X-Lite-Action: 1`. It accepts `scope` from the
displayed list, `add` (boolean) and `macs` (1–250 addresses). When adding, also send the
enrollment `key`. Adding a listed device replaces its key and administrator and makes it the newest entry.
Success returns the updated list. HTTP 409 means that the scope changed or that the list would exceed
250 different devices.

If two scopes list the same MAC and key, the older entry wins. Approving a device by hand uses up only the
entry in the administrator's own scope. An entry never replaces an approved device.

### Actions

`POST /api/operator/devices/{id}/{action}` requires a matching `Origin` and `X-Lite-Action: 1`. Send
`{}` for actions without fields. Success returns HTTP 200 with `data.ok` set to `true`.
The `open` and `terminal` actions also return the new reservation UUID in `data.lease`. Wait for the
matching device and reservation to become ready before opening its destination. If a valid ready
report ages past 30 seconds during the request, the tab keeps polling within the original setup
deadline. An expired reservation or invalid destination ends setup.

For pending decisions, send the `scope` from the displayed snapshot. The Worker returns HTTP 409 if the
scope or enrollment state has changed. A rejection with pairing fields cannot revoke an approved device.

| Action     | Body field                         | Preconditions and effect                                                                                                                    |
|------------|------------------------------------|---------------------------------------------------------------------------------------------------------------------------------------------|
| `approve`  | `code`, `scope`                    | Administrator supplies the pending device's pairing code or enrollment key and assigns the displayed scope.                                 |
| `reject`   | `code`, `scope` if pending         | Administrator rejects a candidate. Send `{}` to revoke an approved device in scope.                                                         |
| `rename`   | `name`, `previous`, `nameRevision` | Any operator can change or clear the name of an approved device in their scope.                                                             |
| `run`      | Six fields below                   | Request one advertised action on an online device in scope. Only one request can be pending per device.                                     |
| `open`     | None                               | Reserve web access on an online device advertising web support.                                                                             |
| `pin-ssh`  | `fingerprint`                      | Administrator confirms a changed key with its `SHA256:…` fingerprint. Requires an online device, a new pin and no lease, including cleanup. |
| `ssh`      | `publicKey`                        | SSH operator supplies a temporary Ed25519 key distinct from the online device's verified, pinned key.                                       |
| `terminal` | None                               | SSH operator reserves the device's advertised temporary key for the browser terminal on a pinned device.                                    |
| `close`    | `lease`                            | Owner or scoped administrator stops the matching lease by UUID.                                                                             |

For `run`, send exactly six strings from the reviewed snapshot.

- `key` is `review.key`. Use the device UUID in the request path.
- `mac` is the listed MAC address. `host` is the reported hostname or an empty string for null.
- `name` is the first nonempty value among `displayName`, `label`, `name` and `mac`.
- `action` is the selected public ID. `revision` is that device's `actions.revision`.

A changed operator, device identity or revision, a busy slot or lost eligibility returns HTTP 409.
Refresh and review the target again. A routine heartbeat with the same details preserves the selection.

For `rename`, send the initial `displayName` in `previous`, using an empty string for null. Include
the `nameRevision` from that same snapshot. Omitting it permits dashboard-only edits. Send a single
line of up to 64 UTF-16 code units in `name` or an empty string to restore the reported name. HTTP 409
means the previous value, revision, scope or enrollment state changed. Refresh before editing again.

`GET /api/operator/activity` returns the operator's `email`, `scope` and up to 250 `entries` ordered
by descending queue time and request ID. Each entry contains the same history fields as the
device view, plus `deviceId`, the current `deviceName` and `mac`. Both views include only records
from the current scope for devices still approved in that scope.

`GET /api/operator/devices/{id}/history` returns up to ten scoped requests for an approved device,
newest first. Each run includes `actor` (operator email), `queued`, `started` and `finished` in Unix
milliseconds. `started` records dispatch and `finished` records reported success or failure. Both remain null
for requests cancelled before dispatch, including after the request moves into history.

A successful `run` returns a UUID in `data.runId`. The dashboard requires it to confirm and track a
submission. The request waits up to 90 seconds for pickup. The Worker rechecks the operator's scope
at delivery. The pickup deadline must still be in the future when D1 claims the request, even if
the heartbeat arrived earlier.
A changed catalog, device revocation or lost scope cancels queued work. The Worker marks a
selection sent and clears the device's advertised catalog in one transaction. It returns the
selection once with a 30-second delivery deadline. After 90 seconds without a
report the outcome is unconfirmed. A tracked job retains the device slot until its final report
or its advertised timeout plus 90 seconds from dispatch, whichever comes first. Even after that
reservation ends, a new request requires the device to advertise its catalog again. If the
dispatch response was lost, the device can advertise the same revision on a later heartbeat.
The Worker can still record a late tracked result while that request remains in the slot and
the device has not reported a final outcome.
See [Register local actions](../operations/lite.md#register-local-actions) for a working example.

### Native SSH

The [technician](../operations/lite.md#connect-from-a-technician-machine) submits `ssh` with one
`ssh-ed25519` public key without options or comments. Once the reservation is ready, the dashboard
checks the hostname against the lease ID and parses the host key before constructing the command.
OpenSSH uses `KnownHostsCommand` for the pin and `cloudflared access ssh` as its `ProxyCommand`.
Closing the shell leaves the reservation open until stopped or expired.

### Browser terminal

The browser visits the terminal hostname for Access sign-in. The device redirects to
`/terminal/#<lease>` on the dashboard with only the lease UUID. The xterm.js page sends
`POST /api/operator/devices/{lease}/ticket` with `{}` and the same headers as other operator actions.
This route takes the **lease ID**. It checks ownership, scope, SSH permission, readiness and both keys.
The response data contains `device`, `name`, `host`, `expires`, `hostname` and a single-use `ticket`.

The page opens `wss://<hostname>/socket`. The poller checks the exact hostname and dashboard origin.
The first message carries the ticket and `size` with `cols` and `rows`. The poller checks the signature
and timestamp, accepting tickets up to 45 seconds old with at most five seconds of forward clock skew.
One shell may run at a time. After `ready`, binary messages carry terminal bytes. The browser
sends text messages with the JSON size or the literal `ack` after xterm.js parses each output
frame. The bridge allows 16 unacknowledged frames of up to 32 KiB each. It closes the socket
if the window stays full for 75 seconds while output is waiting or if the 64-message SSH input
queue overflows. Reconnecting requires a new ticket and starts a new shell.

## Polling and leases

- The Worker authenticates every heartbeat. It records one immediately if a reported value, the public
  address or the source address changed, if it carries a name result or icon, or if the device has a lease. Otherwise it
  records a heartbeat only when the last one is at least two minutes old, or 30 seconds over the socket.
- A device is online if seen within six minutes. With an open [socket](#device-socket), an idle device reports every five
  minutes and whenever the Worker asks. Without one it polls over HTTP. Idle poll intervals range from one second to
  three minutes, capped at 30 seconds with local actions enabled.
- Over either path, an active lease caps the delay at ten seconds. So does a failure until a later report clears it.
  A tracked job or unacknowledged progress report caps the delay at five seconds.
- When the socket is lost, the device polls at once and keeps polling until it reconnects. The first attempt follows after
  a random delay of 1 to 31 seconds. The range doubles after each failure up to ten minutes and starts again after a
  connection that lasted at least a minute.
- A web or SSH lease starts with a deadline 65 minutes after the request. For web access granted
  by group membership, the Worker uses the earlier of that deadline and the original Access
  assertion's expiry. It stores the assertion expiry in `leases.group_expires`. Hostnames are
  `web-<lease>.<zone>`, `ssh-<lease>.<zone>` for native SSH and `term-<lease>.<zone>` for browser SSH.
  The agent requires the exact hostname for its lease and configured zone. The dashboard checks
  the route prefix, lease ID and DNS suffix syntax before using a destination.
  D1 records `creating` during setup, `waiting` while the
  Worker can issue grants and `closing` during cleanup. The dashboard shows `busy` to other operators
  until closing. Owners see `checking` while the connector is active and Access is still being verified.
  `ready` requires a matching active report less than 30 seconds old and a verified login route.
  SSH also requires matching host and authorized keys.
- On an active heartbeat the Worker checks the unsigned HTTPS route in the background. It expects a
  302 to the configured Access team with the lease hostname, audience and destination path, then a
  200 HTML page naming the lease application. It sends no credentials and follows no further redirects.
  The first attempt waits until ten seconds after provisioning, so that public DNS has the hostname.
  Each attempt has five seconds to find the application within the first 128 KiB. The Worker retries
  on matching heartbeats until successful, then records the verified path in `leases.resources`.
  Changing the path requires a new check. Waiting never extends the lease.
- With at most 60 minutes left, an authenticated heartbeat reporting use can extend the deadline
  to 65 minutes from the Worker clock. Group web leases remain capped at the original
  `group_expires` even after a new sign-in. The five-minute buffer limits database writes. The lease must
  still be active and authorized, with a verified Access path. Its expiry must be later than both
  the Worker timestamp and D1's clock at the renewal write. The client only accepts
  a later expiry for the same running connector after reporting use. A shorter deadline takes
  precedence. The client tolerates up to five seconds of positive Worker clock skew and clamps
  the local deadline to 65 minutes from receipt. Longer grants are rejected. This tolerance
  never extends the heartbeat loss deadline.
- For browser SSH, use starts once SSH authentication and shell setup succeed and the bridge sends
  `ready`. Claiming a ticket reserves the tab during setup without extending the lease. An idle
  heartbeat can offer a new terminal key. Only a report for the current waiting browser lease can
  change its offer while reporting a lease ID. A connector retry for the same unexpired lease, route
  and authorization retains the private key and ticket replay guard. The poller discards both when
  the lease ends.
- For web and native SSH, the client samples the dedicated connector's loopback `/metrics` endpoint. An increase in
  `cloudflared_tunnel_total_requests` counts for web. A positive
  `cloudflared_tunnel_concurrent_requests_per_tunnel` counts for web and native SSH, including
  open WebSocket streams. Unavailable metrics do not extend access. Only a boolean travels
  to the Worker. Device heartbeats, edge connections and dashboard refreshes alone do not count.
- The client stops the connector on withdrawal, invalid grant, expiry or 30 seconds without renewed authorization.
  A heartbeat has a five-second deadline. An SSH timeout ends local SSH access immediately. Other network
  failures, including a lost socket, leave the existing timers running. A non-network heartbeat error, an invalid socket
  message or socket close code `4403` stops the connector immediately. An open socket or a wake never extends these
  timers. Losing web capability cancels a web lease permanently. Losing or changing the pinned host key cancels an
  SSH lease permanently.
- The Worker rechecks the owner's scope and any required SSH permission on heartbeat. The scheduled sweep
  runs once per minute and processes up to two eligible leases. Creation and cleanup locks last two minutes.
  Interrupted creation requires a second cleanup pass to catch delayed writes.

## Spare sessions

A spare session is published before anyone needs it. It is a `leases` row with a null `device_id`.

- Each request for the [device list](#device-list) starts the missing spares of that operator in the background: one for web
  access and, with the `ssh` permission, one for a browser terminal if its hostname fits the [zone](#device-configuration).
  Native SSH has none.
- Only the operator named in its Access policy can sign in. No connector serves its hostname. The API never
  returns it, and it writes no audit events.
- Opening a device takes the spare of the same Access subject, email and route, with the same checks as a new
  reservation. The lease keeps the ID and hostname of the spare. Its 65 minutes start at the request, and a group
  assertion can [end it earlier](#polling-and-leases).
- An unused spare expires after 12 hours. The scheduled sweep retires it then or when its operator loses permission.
  While both kinds are waiting, each sweep handles one lease of a device and one spare, those with the oldest attempt first.
- A deployment keeps at most 20 spares. A failed one blocks its replacement until cleanup finishes.

## Physical button

Run `nixstasis button-pressed` as the client account once per debounced physical press. It sends one
authenticated [button event](#button) and never retries.

## Audit events

D1 `audit` rows contain `id`, `at`, `device_id`, `actor` (Access subject or `system`), `action` and
`lease_id`. The last field holds the lease UUID for access, the corresponding request UUID for a
custom action, or null for enrollment, renaming and pinning.

- Enrollment and pinning record `approved`, `preapproved` (the actor is the administrator who listed the device), `rejected` (including revocation) and `ssh-host-pinned` (an administrator confirmed a changed key).
- Setting or clearing a display name records `renamed`.
- Custom actions record `action:<id>` at submission and `action-sent` at dispatch. If the requester
  loses scope before pickup, the delivery check records `action-cancelled`. The database trigger
  that cancels queued requests on catalog withdrawal writes no separate audit event. Check device
  history or Activity for those cancellations. Accepted final reports record `action-succeeded`,
  `action-failed` or `action-unconfirmed`.
- Access records `requested`, `ssh-requested` or `terminal-requested`, `provisioned`, `failed`, `stopped`, `withdrawn` and `closed`.
  `stopped` records an operator's request. `closed` records completed cleanup. An access request that takes a
  [spare session](#spare-sessions) records no `provisioned` event.

## Device name handler

Set `lite.name_handler` to an absolute path. The client runs that executable as the poller user
with no arguments, a five-second timeout and only `PATH=/usr/bin:/bin` and `LANG=C.UTF-8` in the
environment. Read one JSON object from standard input through EOF.

```json
{"revision":"cff9fa52-3413-45c0-af3b-e53b536c8445","name":"West entrance"}
```

Apply the name as data. Only an explicit empty string clears the local override. Return zero for
success. A timeout or nonzero exit reports failure and leaves the dashboard title in place. Handler
output is discarded. The poller runs at most one handler at a time and retains results across failed
heartbeats. Make the operation idempotent because a restart before acknowledgment can repeat it.
