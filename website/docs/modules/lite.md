# Nixstasis Lite

Lite lets a technician identify an enrolled Linux device and request temporary web or native SSH access.
The Worker decides who can connect. The agent controls which local service the tunnel can reach.

## Owns

- In `packages/lite`, `src/index.ts` routes requests and runs scheduled cleanup. `src/auth.ts` verifies
  Access assertions and maps operators to scopes. `src/devices.ts`, `src/identify.ts` and `src/ssh.ts`
  handle enrollment, heartbeats, physical signals and host key approval.
- `src/leases.ts` reserves devices and issues grants. `src/broker.ts` creates and retires Cloudflare resources.
  `src/access.ts` validates web paths and checks the public Access sign-in route. Heartbeats schedule
  these checks with `waitUntil` so propagation delays cannot block device grants. Only an active,
  unexpired reservation can record a successful check.
  In `migrations/0001_mini.sql`, `devices` holds credential hashes, scope, capabilities, labels, hostnames,
  network digests and reported and pinned SSH keys. `leases` tracks reservations and cleanup progress.
  `presses` records button events and `audit` records changes. Migration `0003` removes the old
  light reservations and identification flag without changing enrolled identities.
- `src/actions.ts` validates device registrations and handles scoped requests. `migrations/0002_actions.sql`
  adds the catalog and the latest request per device. `dashboard/actions.js` binds the menu to the current
  device and revision. The client's `internal/lite/actions.go` runs the selected file through the
  [shared Stary runtime](client-starlark-runtime.md) independently of the connector. One optional `quick` action appears
  as a button. The other registrations appear in the device's `Actions` menu.
- Keep `src/operator.ts` dependency-free. It defines the [operator API](../reference/lite.md#operator-api)
  shared by the dashboard and Worker. Keep `src/constants.ts` and `src/keys.ts` usable in the browser,
  Worker and Node tests without runtime-specific imports.
- `dashboard.js` coordinates the browser modules in `dashboard/`. `api.js` sends requests and validates
  responses. `state.js` holds pure display and action rules. `controls.js` handles navigation, filters and
  actions. `visit.js` keeps visit selections in this tab. `views.js`, `ssh.js` and `dialog.js` render the
  device views, SSH controls and dialogs using `dom.js`.
- The dashboard bundles Full's logo and Noto Sans font. `dashboard/theme.js` manages the browser's
  appearance preference. `dashboard.css` follows Full's default Coherent Current colors in both modes.
  `test/theme.test.mjs` checks them against the server's `assets/css/app.css`.
- In `packages/client/internal/lite`, `poll.go` coordinates grants, `grant.go` validates routes,
  `connector_linux.go` supervises `cloudflared` and `ssh.go` checks SSH readiness.

## Entry points

- [Client CLI](client-cli.md) uses `nixstasis register` for enrollment. `nixstasis pairing-code` reads the
  pending proof locally. With `lite.enabled`, `nixstasis poll` enters `lite.Run` before periodic script discovery or
  command handling. A local button handler invokes `nixstasis button-pressed`.
- [Client Transport](client-transport.md) sends registration, heartbeat and button requests to
  `/api/v1/devices/`. Heartbeats advertise `cloudflare-web-v1` and optionally `actions-v1` and `cloudflare-ssh-v1`.
- The dashboard reads the [device list](../reference/lite.md#device-list) and posts [actions](../reference/lite.md#actions).
  The technician runs `packages/lite/bin/nixstasis-lite-ssh` locally to generate a temporary key and connect.
- The scheduled Worker calls `sweep` to withdraw expired or unauthorized leases and retry unfinished cleanup.

## Boundaries

- An administrator matches the pending code and assigns the device to their scope. Approval binds the proposed
  runtime token. A retry cannot substitute another token. Subsequent device requests require the runtime credential.
- Operator actions require a verified Access identity and an `OPERATORS` entry. Writes require a matching origin
  and `X-Lite-Action: 1`. Administrators can pin host keys. Opening SSH also requires explicit `ssh` permission.
  The Worker rechecks scope and any required SSH permission before issuing a grant. Network hints, button presses and
  visit selections confer no permissions.
- Web and SSH share a single reservation per device. The broker verifies the operator's Entra policy before
  publishing DNS. Ownership requires matching Access subject and email for disclosure and closing.
  Scoped administrators can also stop other leases. Only the owner receives connection details after a
  matching readiness report and Access check. SSH requires the pinned device key and the exact temporary operator key.
- The agent accepts only a locally configured web origin or the dedicated SSH listener. It rejects commands
  and enforces deadlines independently of the Worker. `traffic.go` samples the connector's local
  counters for renewal without reading request logs. See [Runtime Boundaries](../runtime-boundaries.md#lite).
- Cleanup removes DNS and disconnects the tunnel before retiring Access. A failed cleanup holds the reservation
  for retry. Interrupted creation requires a second pass to catch delayed provider writes.
