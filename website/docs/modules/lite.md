# Nixstasis Lite

Lite lets a technician identify an enrolled Linux device and request temporary web, browser SSH or native SSH access.
The Worker decides who can connect. The agent controls which local service the tunnel can reach.

## Owns

- In `packages/lite`, `src/index.ts` routes requests and runs scheduled cleanup. `src/auth.ts` verifies
  Access assertions and maps individual operators or signed groups to scopes.
  `migrations/0014_operator_groups.sql` records the authorizing group on leases and action requests
  and the assertion expiry on leases. This lets heartbeat and cleanup handlers recheck the current
  mapping without retaining sign-in tokens.
  `src/devices.ts`, `src/identify.ts` and `src/ssh.ts`
  handle enrollment, physical signals and host key changes.
- `src/checkin.ts` authenticates each heartbeat, stores the report and returns the device's current work. It first
  reads the row for the approved device and credential digest. If the report matches that row, the
  device has no lease and `last_seen` is recent, it skips the write. Otherwise a single
  update authenticates again and applies the conditional columns. The stored uplink never encrypts to the same value
  twice, so `src/network.ts` decrypts it to compare. `refreshAge` sets what counts as recent for each path, so
  a skipped write can never push the next recorded check-in past the online window.
- `src/socket.ts` holds each device's outbound WebSocket in its own Durable Object, addressed by the device ID.
  The object passes every report to the same check-in as HTTP, so an open socket grants nothing. It uses
  the WebSocket Hibernation API and no storage. The socket's attachment keeps the device ID, credential digest and
  public address. `src/push.ts` asks a device to check in after a lease opens or closes, an action is queued or
  a rename is saved, and closes the socket when an administrator revokes the device. A push never carries a decision. It
  runs in the background with `waitUntil`, so the operator's request neither waits for it nor fails with it. An attempt
  that fails or takes longer than five seconds is repeated, at most twice. Cleanup that clears a browser terminal key
  also asks for a check-in, because only the device can offer a key again.
- `src/leases.ts` reserves devices and issues grants. `src/broker.ts` creates and retires Cloudflare resources.
  `src/spares.ts` publishes a spare session per route for each operator who has the dashboard open, because Cloudflare
  can take a minute to publish one. A spare is a `leases` row without a device. It uses the same creation, cleanup and
  retry steps, and its Access policy already names its only operator. `open` assigns it to a device with the
  same conditions as a new reservation. Without a matching spare, `open` publishes a new session. Each session serves one
  reservation and is then retired.
  `src/access.ts` validates web paths and checks the public Access sign-in route. Heartbeats schedule
  these checks with `waitUntil` so propagation delays cannot block device grants. The first check waits ten
  seconds after provisioning. A check before public DNS has the new hostname makes Cloudflare remember it as
  missing for about 90 seconds. Only an active, unexpired reservation can record a successful check.
  In `migrations/0001_mini.sql`, `devices` holds credential hashes, scope, capabilities, labels, hostnames,
  the encrypted uplink, the daily network digest and the reported and pinned SSH keys.
  `src/network.ts` binds each encrypted address to the device ID and heartbeat time. The scoped list
  reveals it only for online approved devices. Rejection clears it immediately, and scheduled cleanup
  clears offline addresses. `leases` tracks reservations and cleanup progress.
  `presses` records button events and `audit` records changes.
- `src/profile.ts` resolves the authenticated operator's display name, photo and scope label.
  With [automatic photos](../operations/lite.md#refresh-photos-at-sign-in), `dashboard/graph.js`
  uses MSAL and the isolated `photo/` callback to request the operator's own Graph profile.
  The browser checks the tenant and verified email before displaying the result. Graph credentials
  stay in browser memory. The Worker also returns the operator's saved photo, if available, from
  [a profile imported into D1](../operations/lite.md#sync-a-microsoft-graph-profile).
  The browser keeps that image until it decodes a replacement for the same active account.
  `dashboard/profile.js` loads the profile once per Access session. It discards replies and
  photo callbacks after the account, scope or session changes. Profile fields never grant access.
- `src/icons.ts` prepares the optional change to the default and dark icons in `device_icons` and
  checks the approved scope when serving either image. `src/checkin.ts` executes the mutation immediately
  after the authenticated heartbeat update in one transaction so SQLite `changes()` guards the write. The device list includes only digests. The dashboard requests the current theme's image as
  rows come into view and switches images when the dashboard or system theme changes.
- `src/actions.ts` validates device registrations and handles scoped requests. `migrations/0002_actions.sql`
  adds the catalog and a slot per device with a required choice type and queue time. Quick, menu and
  bulk submissions share `runInput` in `dashboard/state.js`. The Worker checks the operator guard and
  reserves the slot only if the displayed identity and catalog revision still match.
  The Worker stores catalog fields in a fixed order so equivalent heartbeats preserve queued work.
  The `consume_action_catalog` trigger clears the offer in the dispatch transaction. A timeout
  alone cannot restore it. Only a subsequent heartbeat can advertise actions again.
  The client's `internal/lite/actions.go` runs the selected file through the
  [shared Stary runtime](client-starlark-runtime.md) independently of the connector. One optional `quick` action appears
  as a button. The other registrations appear in the device's `Actions` menu.
- `internal/actionjob` persists a pending request and validates local status records. A known
  pre-launch failure is saved with the request so recovery can resend it without running the script. The Lite
  poller delivers progress without offering a catalog until it has acknowledged the final
  report and synced removal of the request file. Once a launcher can have started a service, the
  matching status file and persisted deadline determine the result, even if the launcher fails.
  `migrations/0010_action_percent.sql` adds the current
  request's optional percentage. The Worker checks the request ID and rejects decreasing samples.
  The dashboard uses a native progress bar until the result becomes final or unconfirmed.
  `migrations/0009_action_feedback.sql` archives replaced
  requests. `dashboard/history.js` loads scoped history and `dashboard/outcome.js` formats results.
- `dashboard/activity.js` reads the [Activity feed](../operations/lite.md#review-activity) only
  while open. A change to the approved devices on the page invalidates old links and pending
  results. Polls during a read share one follow-up refresh. The dashboard checks the operator
  and scope before rendering and filters results locally. Both history views share the query in
  `src/actions.ts`.
- `dashboard/bulk.js` keeps the [bulk selection](../operations/lite.md#run-an-action-on-multiple-devices)
  separate from visit storage. `dashboard/batch.js` groups visible devices by action ID and label.
  It sends up to eight concurrent operator requests, each with the reviewed device's own revision.
  Each confirmed request has its own run ID. The recorded tracking mode determines whether
  success confirms submission or completion. Quick and menu choices use the same rule.
  The Worker authorizes and audits each request independently. A rejection leaves other requests
  intact and the dashboard never automatically retries a write.
- Keep `src/operator.ts` dependency-free. It defines the [operator API](../reference/lite.md#operator-api)
  shared by the dashboard and Worker. Keep `src/constants.ts` and `src/keys.ts` usable in the browser,
  Worker and Node tests without runtime-specific imports.
- `dashboard.js` coordinates the browser modules in `dashboard/`. `api.js` sends requests and validates
  responses. `state.js` holds pure display and action rules. `controls.js` handles navigation, filters and
  actions. `visit.js` reconciles saved selections with pending edits. `src/review.ts` stores each
  selection by Access subject, scope and device in D1. `src/visibility.ts` supplies the same visibility rule for the
  device list and Review. Edits prune inaccessible memberships before applying the change in one
  transaction. Revoking or reassigning a device removes obsolete selections.
  `views.js`, `ssh.js` and `dialog.js` render the
  device views, SSH controls and dialogs using `dom.js`. `rename.js` keeps display name edits tied to
  the selected device and operator through dashboard refreshes. It retains the initial name and
  opt-in revision for the conditional write in `src/devices.ts`.
- `internal/lite/name.go` runs the configured name handler independently of actions and access.
  It reports the result of one revision on the next heartbeat. The Worker returns the latest
  pending edit until the matching result arrives or the device withdraws support.
- The dashboard bundles Full's Noto Sans font. `public/appearance.js` applies the saved theme
  before the first paint on the dashboard and connection page. `dashboard/theme.js` handles changes
  and keeps tabs in sync. `theme.css` follows Full's default Coherent Current colors in both modes.
  `test/theme.test.mjs` checks them against the server's `assets/css/app.css`.
- `brand.ts` is a Vite plugin that applies the [brand settings](../operations/white-labeling.md) at build time. It copies the
  brand folder to `public/brand/`, which Git ignores, and fills the name and tagline into the HTML pages. The tokens in `theme.css`
  are in a CSS layer, so the brand's own theme replaces them. The terminal uses the same tokens in dark mode.
- In `packages/client/internal/lite`, `poll.go` coordinates grants and alone owns the session state. `link.go` opens
  the [device socket](../reference/lite.md#device-socket), reconnects with increasing random delays and hands each
  connection to the poll loop. The loop reports over the socket while one is open and over HTTP otherwise.
  `grant.go` validates routes,
  `connector_linux.go` supervises `cloudflared` and `ssh.go` checks SSH readiness.
  `terminal.go` manages the in-memory browser key, validates join tickets and bridges one WebSocket
  to a pinned local SSH shell. A bounded queue separates SSH writes from WebSocket reads so the
  poller can detect disconnects even if SSH stops reading. The separately bundled
  `packages/lite/terminal/` page acknowledges [output frames](../reference/lite.md#browser-terminal)
  after xterm.js parses them.

## Entry points

- `src/expected.ts` owns pre-approved devices, enrollment key digests and the rules for matching and using up
  an entry. D1 keeps the entries in `expected_devices` and a pending device's key digest in
  `devices.key_hash`. `register` in `src/devices.ts` approves a listed device and removes its entry in one
  transaction. `dashboard/expected.js` edits the list and blocks changes while the dashboard is stale.
- [Client CLI](client-cli.md) uses `nixstasis register` for enrollment. `nixstasis pairing-code` reads the
  pending proof locally. With `lite.enabled`, `nixstasis poll` enters `lite.Run` before periodic script discovery or
  command handling. A local button handler invokes `nixstasis button-pressed`.
- [Client Transport](client-transport.md) sends registration, heartbeat and button requests to
  `/api/v1/devices/` and opens the device socket there. Heartbeats advertise `cloudflare-web-v1` and optionally
  `actions-v1`, `cloudflare-ssh-v1` and `browser-ssh-v1`. A socket reports its own local TCP address and that address's
  unique interface owner. Over HTTP a connection trace captures both for the next heartbeat, including on
  reused connections.
  Enrollment interface selection stays independent of routing.
- The dashboard reads the [device list](../reference/lite.md#device-list) and posts [actions](../reference/lite.md#actions).
  `dashboard/access-menu.js` offers the permitted browser destinations. `dashboard/launch.js` passes
  a single selection through the new tab's session storage. The `/connect/` page consumes it before
  requesting access. The Review key represents the verified Access subject, email and scope.
  The Worker checks this key on Review edits and action runs. The connection tab checks it
  locally alongside email and scope, then posts an empty object to open web or terminal access.
  The Worker authorizes the reservation from the current Access identity and permissions.
  Both this page and the device detail panel follow only the acknowledged
  reservation for the same operator and scope. Visiting the connection URL alone starts nothing.
  The browser obtains a short-lived [ticket](../reference/lite.md#browser-terminal) from the Worker.
  For native SSH, `dashboard/ssh.js` submits a temporary public key. Once the device confirms it,
  `dashboard/state.js` validates the lease hostname and pinned host key before building the OpenSSH
  command. The private key stays on the technician's computer.
- The scheduled Worker calls `sweep` to withdraw expired or unauthorized leases and retry unfinished cleanup.

## Boundaries

- An administrator supplies the pairing code or enrollment key and assigns the device to their scope.
  Approval binds the proposed runtime token. A retry cannot substitute another token. Subsequent
  device requests require the runtime credential.
- Operator actions require a verified Access identity and an individual or group role under the
  [operator map rules](../reference/lite.md#operator-map). Actions are POST requests that require a matching origin
  and `X-Lite-Action: 1`. The only GET request that creates anything is the device list, which prepares the
  verified operator's own spare sessions. Administrators confirm changed host keys. Opening SSH also requires explicit `ssh` permission.
  The Worker rechecks scope and any required SSH permission before issuing a grant. Network hints, button presses and
  visit selections confer no permissions.
- Web and SSH share a single reservation per device. The broker verifies the operator's Entra policy before
  publishing DNS. A spare session has no connector and appears in no list. The Worker rechecks the operator's permissions
  when a device takes it. Ownership requires matching Access subject and email for disclosure and closing.
  Scoped administrators can also stop other leases. Only the owner receives connection details after a
  matching readiness report and Access check. SSH requires the pinned device key and the exact temporary operator key.
- The agent limits routes to locally configured loopback web origins, the dedicated SSH listener or its browser
  bridge. The default web origin and exact path overrides can each specify a TLS name without changing
  the HTTP `Host` header. The agent enforces deadlines independently of the Worker.
  Browser renewal requires a connected shell. `traffic.go` samples the connector's local
  counters for renewal without reading request logs. See [Runtime Boundaries](../runtime-boundaries.md#lite).
- Cleanup removes DNS and disconnects the tunnel before retiring Access. A failed cleanup holds the reservation
  for retry. Interrupted creation requires a second pass to catch delayed provider writes.
