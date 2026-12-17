# Operate Nixstasis Mini

Mini connects Linux devices to a Cloudflare Worker with a dashboard and D1. Use one installation for
devices whose administrators can all see pending enrollment details. After approval, the device belongs
to the administrator's scope. Use separate installations if pending devices must remain private.

## Prepare Cloudflare Access

1. Choose a dedicated dashboard hostname such as `console.example.com` under an active Cloudflare zone.
   Reserve first-level names for the [lease hostnames](../reference/mini.md#polling-and-leases).
2. Create a [self-hosted Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
   covering the dashboard host, including `/api/operator/*`. Allow approved operators through the Entra
   provider only. Record the team slug, application audience and provider ID.
3. Create a more specific application on the same host for `/api/v1/devices/*` with a
   [Bypass policy](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/) for machine requests.
   Keep that exception confined to this path. The Worker checks device credentials.
4. Create a dedicated Worker API token with permission to manage tunnels, Access applications and policies
   in the selected account and DNS records in the selected zone. Keep it off devices and out of the browser.

## Deploy the Worker

From the repository root run `mise run mini:install`. Run the remaining commands in `packages/mini`.
Use the package's `cf` executable and check that the active account owns the zone.

```sh
./node_modules/.bin/cf auth login
./node_modules/.bin/cf auth whoami
```

In [`cloudflare.config.ts`](https://developers.cloudflare.com/cf/projects/cloudflare-config/) add
`domains: ["console.example.com"],` inside `worker` alongside `name`, substituting your hostname.
The configuration already disables `workersDev` and `previewUrls`. Keep the
`/api/*` Worker routing rule and the once-per-minute scheduled trigger. Check that the
[rate limit namespace](../reference/mini.md#worker-bindings) is available in this account.

If a device serves its UI below the root, set its approved enrollment UUID in `worker.env.WEB_PATHS`
and publish the updated configuration. For example, replace the sample UUID in this binding with the
one in the device detail URL.

```ts
WEB_PATHS: bindings.json<Record<string, string>>({
  "26b9af97-5cdd-46ce-bfcb-f2ec3cc2eb03": "/cockpit/device-configuration",
}),
```

Leave `mini.origin` on the device as a bare loopback origin. Unlisted devices open at `/`.
Update the map if a replacement enrollment receives a new UUID.

### Initialize D1

Production `DB` selects `nixstasis-mini` by name. Start with a fresh database.

1. Run `./node_modules/.bin/cf d1 list --name nixstasis-mini`.
2. If the name is unused, run `./node_modules/.bin/cf d1 create --name nixstasis-mini`. If the name is
   already in use, confirm that the database belongs to this installation before proceeding.

Check the exact name and copy its database UUID into `D1_ID`. The migrations command takes that UUID.
Apply pending migrations before publishing the Worker. On an existing Mini database,
`0002_actions.sql` adds action registration and results without changing device identities or leases.

```sh
D1_ID='replace-with-the-database-uuid'
./node_modules/.bin/cf d1 migrations apply "$D1_ID"
./node_modules/.bin/cf d1 migrations list "$D1_ID"
```

`npm run db:local` uses a separate development ID and local storage. For an incompatible pre-release
schema, deploy a fresh database and enroll devices again.

### Supply secrets and publish

Prepare a private JSON file outside the checkout with one string per
[secret binding](../reference/mini.md#worker-bindings). Restrict it to the deploying account. Generate
`TUNNEL_SEED` with `openssl rand -hex 32`. Encode the [operator map](../reference/mini.md#operator-map)
as a JSON string inside that file. For example, this fragment grants one administrator access to `lab`.

```json
{
  "OPERATORS": "{\"lead@example.com\":{\"scope\":\"lab\",\"admin\":true}}"
}
```

Validate the inner JSON, email keys, scopes and permissions before every update. A malformed map can
disable the operator API and withdraw active sessions. Confirm the account, hostname, Access rules and
database before [publishing the build](https://developers.cloudflare.com/cf/projects/). Substitute the
actual secrets file path.

```sh
npm run build
npm run deploy -- --prebuilt --secrets-file /secure/path/mini.json
```

Verify that a visitor who has signed out cannot read the dashboard or `/api/operator/devices`. Sign in with an
approved account and confirm the expected scope. Check that a device registration reaches the Worker
without a browser redirect. Verify the cleanup schedule and confirm the production D1 binding points to
the database you initialized.

## Configure the device

Install a trusted Linux `cloudflared` binary. Allow [outbound connectivity](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/)
including HTTPS on TCP 443 and Tunnel on TCP or UDP 7844. Use a fresh identity when changing control planes.
Prepare `/etc/nixstasis/config.yaml` **before** [installing a package](client-installation.md#choose-an-install-method)
that starts registration automatically.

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
```

Set `mini.team_name` exactly to `ACCESS_TEAM` and `mini.zone` exactly to `TUNNEL_ZONE`. Keep the bare zone
within 212 characters. A mismatch causes the device to reject the grant. Choose the loopback IP and port
of your web application. For HTTPS use a trusted certificate valid for that IP. Keep the application's
own authentication and check its host, origin, redirect and WebSocket rules.

Omit `label` and `host` if unnecessary. On devices with a light, install the
[identification helper](../reference/mini.md#identification-hooks) and add its absolute path as
`mini.identify_path`. See [device configuration](../reference/mini.md#device-configuration) for defaults.

### Enroll and approve

1. Start `nixstasis-registration.service` if needed. It runs `nixstasis register`. Keep the pending
   `/etc/nixstasis/registration` file private and intact across retries.
2. Run `sudo -u nixstasis nixstasis pairing-code` locally. An administrator matches the MAC in the
   dashboard, enters the twelve hexadecimal digits and selects **Approve**. Verify factory identity
   separately when required.
3. Let registration retry with the same MAC and secrets. The client saves its approved UUID and token
   in `/etc/nixstasis/id`. Keep this file private. The packaged `nixstasis-poll.path` starts
   `nixstasis-poll.service` when the identity appears. Confirm the device comes online in the dashboard.

## Identify a device and open its web UI

Open **Devices** in the sidebar or the phone's bottom navigation. **Review visit** shows the devices
you have confirmed in this tab. The appearance controls follow the system by default. Choose light or
dark to override it for this dashboard in the current browser.

Search by full label, the four digits after AP or the MAC. A debounced button press can move the device
to the top of the list. A shared public IP is only a hint, especially on VPNs or mobile networks.
Choose **Flash light** where available and check the physical device. **Found it** and **Undo** change
only this browser tab's visit.

Choose **Open device UI**. Once the device connects, **Waiting for Cloudflare Access…** means Mini
is checking that the new sign-in page is available. Leave the reservation open. When **Open web UI**
appears, follow the link and sign in. Choose **Stop access** when finished. This preserves enrollment.
Web and SSH share one reservation per device. See [polling and leases](../reference/mini.md#polling-and-leases)
for deadlines and withdrawal rules.

## Register local actions

Use the same `nixstasis` executable in both modes. Full polls for telemetry and commands. Mini uses
Cloudflare and advertises only the Stary actions configured by the device administrator. Every operator
in the device's scope can request those actions. Choose operations suitable for that whole group.

For a read-only check, save this file as `/etc/nixstasis/actions/check-hostname.stary`. Keep action files
outside periodic discovery directories. Give the client read access and reserve write access for the
administrator, including the parent directory.

```python
---
name: check-hostname
schema:
  type: object
  required: [hostname]
  properties:
    hostname: {type: string, minLength: 1}
---
def main():
    return {"hostname": read_file("/etc/hostname")}
```

Merge the following entries into the device configuration. Preserve existing runtime allowlists.

```yaml
mini:
  actions:
    - id: check-hostname
      label: Check hostname
      script: /etc/nixstasis/actions/check-hostname.stary
runtime:
  read_files:
    - /etc/hostname
```

Restart `nixstasis-poll.service` after changing a registration or its script. On the device detail
page, choose **Check hostname** under **Actions**, then **Run action**. **Completed** means the script
ran and the output matched the schema. The hostname itself stays on the device. If the result is
unknown, inspect the device before requesting another run. A lost response can follow a successful run.

For identification, use `mini.identify_path` and **Flash light**. The dedicated control manages
cancellation and the per-scope light limit. Avoid registering a second action for the same light.

## Native SSH

**Grant SSH only to trusted device administrators.** The packaged `nixstasis-support` account has
passwordless sudo. Ending access closes the stream and removes temporary authorization. Changes made
during the session persist.

### Enable a device

1. Install OpenSSH server and ensure the device has a unique Ed25519 host key. Run
   `sudo systemctl enable --now nixstasis-mini-sshd.service`. Keep its
   [standalone configuration](../runtime-boundaries.md#mini) separate from the system daemon.
2. Set `mini.ssh_enabled: true` and run `sudo systemctl restart nixstasis-poll.service`. The device
   advertises SSH when its dedicated daemon and [key authority](../reference/contracts.md#ssh-authority-sockets)
   are available.
3. As a scoped administrator, obtain the fingerprint from a trusted inventory or run
   `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256` at a trusted device console. Wait for an
   online device with no lease. Enter just the `SHA256:…` field on the detail page and choose **Pin host key**.
   Investigate any change. After rotating the host key, restart the dedicated daemon and verify the
   replacement independently before pinning it.
4. Grant the technician `"ssh": true` in the [operator map](../reference/mini.md#operator-map) and publish
   the updated secrets.

### Connect from a technician machine

1. Install OpenSSH and [client-side cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/ssh/ssh-cloudflared-authentication/)
   on macOS or Linux. From the repository root run `packages/mini/bin/nixstasis-mini-ssh example.com`
   with your bare zone. The helper also accepts `NIXSTASIS_MINI_ZONE` or prompts for the zone.
2. Leave the helper running. Paste only its temporary **public** key into the device detail page and
   choose **Request SSH**.
3. Once the device and Access are ready, choose **Copy connection**. Paste the line into the waiting
   helper. It checks the zone and temporary key fingerprint, pins the approved host key and starts
   `cloudflared access login` at the lease's HTTPS root. Complete browser sign-in when prompted.
   The helper discards the printed token and starts OpenSSH only after sign-in succeeds.
4. Choose **Stop access** after disconnecting. The helper removes temporary key files on normal exit.
   The lease stays open until stopped, withdrawn or expired. Use a fresh key for each request.

To disable SSH, close the lease, set `mini.ssh_enabled: false`, restart the poll service and run
`sudo systemctl disable --now nixstasis-mini-sshd.service`.

## Recovery and cleanup

- **Registration stalls.** Check `journalctl -u nixstasis-registration.service` for the original MAC,
  endpoint or persistence error. Restore the correct interface and file permissions before retrying.
  **Reject** requires the pending code. **Revoke device** withdraws an approved enrollment. After either
  decision, stop `nixstasis-poll.path`, `nixstasis-poll.service` and `nixstasis-registration.service`.
  Securely clear the rejected identity and enrollment files. Start the path unit and registration service
  again for a fresh approval.
- **Access never becomes ready.** Check `journalctl -u nixstasis-poll.service`, the team and zone,
  local service, connector path and outbound connectivity. For SSH check the dedicated daemon and pin.
- **Waiting for Cloudflare Access persists.** Check the lease hostname, proxied DNS record, Access
  application and team sign-in page. Mini expects the team page to name the application before any
  identity provider redirect. The check retries automatically within the original lease deadline.
- **SSH sign-in failed.** Choose **Stop access**, restart the helper and request SSH with its new key.
- **Operator access changes.** Have a scoped administrator stop outstanding leases, remove the operator
  from the map and revoke their Access session. If a bad map disabled access, correct and republish the
  secrets. Request fresh leases for withdrawn sessions. Rotate `TUNNEL_SEED` only after closing all leases.
- **A device stays reserved.** Use the following read-only queries in the bound D1 database. Correlate
  the device and lease IDs with [audit events](../reference/mini.md#audit-events).

```sql
SELECT id, device_id, phase, expires, busy_until, recheck, resources FROM leases;
SELECT at, device_id, actor, action, lease_id FROM audit ORDER BY id DESC LIMIT 50;
```

Check the scheduled trigger, Worker logs and management token permissions. The Worker removes DNS,
disconnects and retires the tunnel, then removes Access. A failed cleanup retains the reservation for
retry. During cleanup, a scoped administrator can still choose **Revoke device** to invalidate the
enrollment. The Worker continues cleanup after revocation. Leave the lease row intact so the Worker
can find the remaining resources. Allow a second pass after interrupted creation. Confirm the lease row
disappears and `closed` appears in the audit log.
