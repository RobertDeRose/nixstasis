# Nixstasis Mini

Mini runs the existing Linux client against a Cloudflare Worker, static dashboard and D1.
The default Nixstasis installation still uses Phoenix and FRP. Mini provides enrollment, identification
and a time-limited web connection. SSH, Stary execution, provisioning and the Full command queue are outside
this mode.

## Local checks

From the repository root, run `mise run mini:check`. The tests use a local Workers runtime, D1, a test signing
key and simulated Cloudflare API responses. Production secret bindings can stay empty for these tests.
To inspect the dashboard locally, run `npm run db:local` and `npm run dev` in this package after installing
the locked dependencies. Requests to the operator API require a valid Access assertion even during development.
Use an isolated development account for any integration that can create or remove Cloudflare resources.

## Prepare an installation

Use one trust domain per deployment. Approvers can see pending enrollment metadata across this installation.
After approval, the device belongs to the approver's scope. A scope is a permission group independent of the
device's physical location. Use dedicated first-level hostnames under an active Cloudflare zone.

1. Configure a dashboard hostname on the Worker in `cloudflare.config.ts`. Disable public preview addresses.
   Create a [self-hosted Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
   for the portal and operator API. Allow only the approved Entra provider. Keep `/api/v1/devices/*` available
   for machine requests without a browser login, for example using a more specific path application.
   Never exempt `/api/operator/*`. Check that unauthenticated operator requests are denied.
2. Bind a D1 database to `DB`. Run `cf d1 migrations apply <database-id>` in this package on the intended database.
   The `db:local` script uses a separate development ID. Keep the scheduled cleanup enabled.
3. Supply the following Worker bindings through the deployment secret store. The management token needs only
   tunnel management, Access application and policy management, and DNS record management for the selected zone.
   Keep it off the device and out of the browser. Use a dedicated account or zone where appropriate.
4. Build with `npm run build`. Check the intended account, hostname, access rules and D1 binding before deployment.
   Verify the [outbound network requirements](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/)
   including HTTPS on 443 and Tunnel over TCP or UDP on 7844.

- `ACCESS_TEAM` is the team slug. `ACCESS_AUD` is the dashboard Access application audience.
- `OPERATORS` is a JSON map keyed by lowercase verified email. Each entry specifies a scope and optional administrator
  permission. An example is `{"tech@example.com":{"scope":"lab"},"lead@example.com":{"scope":"lab","admin":true}}`.
- `CF_IDP_ID` identifies the Entra provider. `CF_ACCOUNT_ID`, `CF_ZONE_ID`, `CF_API_TOKEN` and `TUNNEL_ZONE`
  target the Cloudflare account and zone. Use the bare zone name for `TUNNEL_ZONE`.
- `TUNNEL_SEED` is 32 random bytes encoded as 64 lowercase hexadecimal characters. It derives a unique
  credential per lease and a separate daily digest for comparing network exits. Rotate after closing active leases.

## Configure the device

Install the Nixstasis client and a trusted Linux `cloudflared` executable. Use a clean identity when moving to a
different control plane. Set the following in `/etc/nixstasis/config.yaml` and adjust the example values.

```yaml
api:
  url: https://console.example.com
poll:
  interval: 30s
mini:
  enabled: true
  team_name: example
  zone: example.com
  origin: http://127.0.0.1:9090
  cloudflared_path: /usr/bin/cloudflared
  label: AP-4821
  host: apollo-4821.local
  identify_path: /usr/libexec/device/identify
```

The origin must be an HTTP or HTTPS loopback IP and explicit port. With HTTPS use a certificate valid for the
configured IP and trusted by the connector. Preserve the web application's own authentication and check its
host, origin, redirect and WebSocket rules. The label and host are optional display fields.

1. Run `nixstasis register` using the registration service. During enrollment, run `nixstasis pairing-code` locally
   with permission to read the enrollment file. Match the MAC and enter the twelve hexadecimal digits in the
   approver's dashboard. Keep the full enrollment and runtime files private. A pairing code confirms possession
   of that enrollment. A factory identity check is separate.
2. The registration retry saves the approved UUID and token. Start `nixstasis poll` through the client service.
   Idle polling is bounded between one second and five minutes, or at most 30 seconds with identification enabled.
   Shorter intervals improve response time and increase request volume.
3. Choose **Open device UI**. A single operator holds a web lease for up to ten minutes. The dashboard offers
   the protected URL after the device reports connector readiness. Use **Stop access** to end it early.
   The agent stops the connector on withdrawal, absolute expiry or 30 seconds without fresh authorization.
   In D1, check `leases` for pending cleanup and `audit` for changes. Failed cleanup keeps the reservation until
   a retry succeeds. Removing an operator also requires ending any live session and revoking their Access session.
4. Rejecting or revoking blocks the old credentials. A fresh registration requires new local enrollment secrets
   and another approval. Closing a web session preserves enrollment.

## Identification hooks

Omit `identify_path` when the unit has no light. A configured unit advertises `identify-v1`.
The agent runs the locally configured absolute helper path with exactly one argument, `start` or `stop`.
Install the helper under administrator ownership, executable by the unprivileged client, with no write access
for the client. Both operations must return within one second. Start arms an independent hardware or supervisor
cutoff of at most ten seconds, then returns. Stop is idempotent and restores the prior indication.
Decline identification while a higher-priority indicator owns the light. The helper must remain safe if killed.

The dashboard queues one light per scope. An undelivered request expires after 90 seconds.
Delivery starts the ten-second window. The UI reports flashing only after acknowledgment. The client polls
every second while identifying, runs a separate stop timer and never extends a repeated action.
A button handler on the device invokes `nixstasis button-pressed` once per debounced physical press as the
client account. It sends a fresh event ID using the device credential. Repeated delivery of the same event
does not extend its highlight. Presses remain highlighted for one minute and expire from storage after a day.

A shared public IP is a hint. A VPN, mobile carrier or shared gateway can produce misleading matches.
Enter the four digits after AP, the full label or the MAC address. Compare the physical label and light. **Found it** and **Undo** only change the visit in this browser tab.
They leave approval, scope and web access unchanged.
