# Nixstasis Mini

Mini connects the [Linux client](../client/README.md) to a Cloudflare Worker with a static dashboard and D1.
The default Nixstasis installation still uses Phoenix and FRP. Mini provides enrollment, identification
and time-limited web or native SSH access. Stary execution, provisioning and the Full command queue are
outside this mode.

## Local checks

From the repository root, run `mise run mini:check` to install locked dependencies, check the code, run the tests
and build Mini. For dependencies alone, run `mise run mini:install`. The tests use a local Workers runtime, D1,
a test signing key and simulated Cloudflare API responses. Production secret bindings can stay empty for these tests.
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
  SSH access requires a separate `"ssh":true` in the operator's entry, including for administrators.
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
  ssh_enabled: false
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
2. Keep the pending enrollment file intact across retries. Approval binds the proposed replacement token.
   A retry requires the same MAC and saves the approved UUID and token. Start `nixstasis poll` through the
   client service.
   Idle polling is bounded between one second and five minutes, or at most 30 seconds with identification enabled.
   Shorter intervals improve response time and increase request volume.
3. Choose **Open device UI**. A single operator holds a web lease for up to ten minutes. The dashboard offers
   the protected URL after the device reports connector readiness. Use **Stop access** to end it early.
   The agent stops the connector on withdrawal, absolute expiry or 30 seconds without fresh authorization.
   In D1, check `leases` for pending cleanup and `audit` for changes. Failed cleanup keeps the reservation until
   a retry succeeds. When removing an operator, close their active leases and revoke their Access session.
   The Worker rechecks scope and any required SSH permission before issuing a grant.
4. Rejecting or revoking blocks the old credentials. A fresh registration requires new local enrollment secrets
   and another approval. Closing a web session preserves enrollment.

## Native SSH

Mini uses [client-side cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/ssh/ssh-cloudflared-authentication/)
and OpenSSH. One device can have one active lease, either web or SSH, for up to ten minutes.

**Grant SSH only to trusted device administrators.** The packaged `nixstasis-support` account has
passwordless sudo. Ending access closes the stream and removes the temporary authorization. It cannot
undo changes made during the session.

### Enable a device

1. Install the Linux client package, OpenSSH server and cloudflared. Ensure the device has a unique Ed25519
   host key. Run `systemctl enable --now nixstasis-mini-sshd.service` on the device. The service uses
   `/etc/ssh/nixstasis-mini-sshd.conf` and only listens on `127.0.0.1:2222`. Keep that standalone configuration
   separate from the system SSH daemon. The packaged `mini-ssh-authorized-keys` wrapper selects
   `/run/nixstasis/mini-ssh-authority.sock`.
2. Set `mini.ssh_enabled: true` and restart `nixstasis-poll.service`. The agent advertises SSH when the
   dedicated daemon and key authority are available. Web and identification remain usable independently.
3. An approver obtains the host fingerprint through a trusted device console or inventory. On the device,
   run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256`. Enter just the `SHA256:…` field on the
   device detail page and choose **Pin host key**. A changed host key cancels the SSH lease. Investigate the change
   and verify the replacement independently before approving it. Restart the dedicated daemon after rotation.
4. In `OPERATORS`, grant the appropriate scoped account SSH permission. For example, use
   `{"lead@example.com":{"scope":"lab","admin":true},"support@example.com":{"scope":"lab","ssh":true}}`
   to separate approval and SSH roles. A device's SSH controls are visible only to these roles.

### Open and end a session

1. Install OpenSSH and cloudflared on a Mac or Linux technician machine. Run
   `packages/mini/bin/nixstasis-mini-ssh example.com` from the repository, substituting the bare tunnel
   zone. The helper also accepts `NIXSTASIS_MINI_ZONE` or prompts for the zone.
2. Leave the helper running. Paste its temporary **public** key into the device detail page and choose
   **Request SSH**. Only the public key goes to the Worker. Mini accepts a single canonical Ed25519 line.
3. After the device confirms the exact key, lease and connector, choose **Copy connection**. Paste that
   line into the waiting helper. It checks the zone and temporary key fingerprint, pins the approved
   host key for this connection and starts OpenSSH. Complete the Access sign-in when prompted.
4. Choose **Stop access** when finished. The helper removes temporary key files on normal exit. The lease
   stays open until stopped or expired. The device stops the connector and drops the temporary authorization
   on withdrawal, expiry, host key loss or an SSH heartbeat timeout. Other network interruptions can leave
   access active for up to 30 seconds without a fresh grant. A new request uses a new key.
5. To disable SSH, close the lease, set `mini.ssh_enabled: false`, restart the poll service and run
   `systemctl disable --now nixstasis-mini-sshd.service`.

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
Revocation cancels queued requests immediately. If a light was already offered, the next request can queue
immediately and waits for the previous ten-second cutoff before delivery.

A button handler on the device invokes `nixstasis button-pressed` once per debounced physical press as the
client account. It sends one authenticated event with a fresh ID and does not retry. The Worker rate-limits
presses per credential. Repeated delivery of the same event does not extend its highlight. Presses stay
highlighted for one minute and expire from storage after a day.

A shared public IP is a hint. A VPN, mobile carrier or shared gateway can produce misleading matches.
Enter the four digits after AP, the full label or the MAC address. Compare the physical label and light. **Found it** and **Undo** only change the visit in this browser tab.
They leave approval, scope and web access unchanged.
