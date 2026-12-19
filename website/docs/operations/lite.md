# Operate Nixstasis Lite

Lite connects Linux devices to a Cloudflare Worker with a dashboard and D1. Use one installation for
devices whose administrators can all see pending enrollment details. After approval, the device belongs
to the administrator's scope. Use separate installations if pending devices must remain private.

## Prepare Cloudflare Access

1. Choose a dedicated dashboard hostname such as `console.example.com` under an active Cloudflare zone.
   Reserve first-level names for the [lease hostnames](../reference/lite.md#polling-and-leases).
2. Create a [self-hosted Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
   covering the dashboard host, including `/api/operator/*`. Allow approved operators through the Entra
   provider only. Record the team slug, application audience and provider ID.
3. Create a more specific application on the same host for `/api/v1/devices/*` with a
   [Bypass policy](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/) for machine requests.
   Keep that exception confined to this path. The Worker checks device credentials.
4. Create a dedicated Worker API token with permission to manage tunnels, Access applications and policies
   in the selected account and DNS records in the selected zone. Keep it off devices and out of the browser.

For full names with [generic OIDC](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/generic-oidc/#custom-oidc-claims),
request the `profile` scope and add `name` to the provider's OIDC claims in Access. Sign in again
to refresh the profile. Until the full name is available, the dashboard shows the part of the
verified email before `@`.

## Deploy the Worker

From the repository root run `mise run lite:install`. Run the remaining commands in `packages/lite`.
Use the package's `cf` executable and check that the active account owns the zone.

```sh
./node_modules/.bin/cf auth login
./node_modules/.bin/cf auth whoami
```

In [`cloudflare.config.ts`](https://developers.cloudflare.com/cf/projects/cloudflare-config/) add
`domains: ["console.example.com"],` inside `worker` alongside `name`, substituting your hostname.
The configuration already disables `workersDev` and `previewUrls`. Keep the
`/api/*` Worker routing rule and the once-per-minute scheduled trigger. Keep
`global_fetch_strictly_public` enabled so same-zone readiness checks reach Cloudflare Access
through the public edge. Check that the
[rate limit namespace](../reference/lite.md#worker-bindings) is available in this account.

If a device serves its UI below the root, set its approved enrollment UUID in `worker.env.WEB_PATHS`
and publish the updated configuration. For example, replace the sample UUID in this binding with the
one in the device detail URL.

```ts
WEB_PATHS: bindings.json<Record<string, string>>({
  "26b9af97-5cdd-46ce-bfcb-f2ec3cc2eb03": "/cockpit/device-configuration",
}),
```

Leave `lite.origin` on the device as a bare loopback origin. Unlisted devices open at `/`.
Update the map if a replacement enrollment receives a new UUID.

### Name a dashboard group

To give a scope a readable name, set `SCOPE_NAMES` in the Worker's `env` configuration. For example,
`SCOPE_NAMES: bindings.json<Record<string, string>>({ lab: "Test Lab" })` displays **Test Lab**
for everyone in `lab`. Leave the entry out to use the [matching directory group](../reference/lite.md#account-labels)
when available. Keep the original scope ID in `OPERATORS`.

### Initialize D1

Production `DB` selects `nixstasis-lite` by name. Start with a fresh database.

1. Run `./node_modules/.bin/cf d1 list --name nixstasis-lite`.
2. If the name is unused, run `./node_modules/.bin/cf d1 create --name nixstasis-lite`. If the name is
   already in use, confirm that the database belongs to this installation before proceeding.

Check the exact name and copy its database UUID into `D1_ID`. The migrations command takes that UUID.
Apply pending migrations before publishing the Worker. On an existing Lite database,
`0002_actions.sql` adds action registration and results without changing device identities or leases.
`0003_retire_lights.sql` removes dedicated light requests. Register LED controls through
[local actions](#register-local-actions).

```sh
D1_ID='replace-with-the-database-uuid'
./node_modules/.bin/cf d1 migrations apply "$D1_ID"
./node_modules/.bin/cf d1 migrations list "$D1_ID"
```

`npm run db:local` uses a separate development ID and local storage. For an incompatible pre-release
schema, deploy a fresh database and enroll devices again.

### Supply secrets and publish

Prepare a private JSON file outside the checkout with one string per
[secret binding](../reference/lite.md#worker-bindings). Restrict it to the deploying account. Generate
`TUNNEL_SEED` with `openssl rand -hex 32`. Encode the [operator map](../reference/lite.md#operator-map)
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
npm run deploy -- --prebuilt --secrets-file /secure/path/lite.json
```

Verify that a visitor who has signed out cannot read the dashboard or `/api/operator/devices`. Sign in with an
approved account and confirm the expected scope. Check that a device registration reaches the Worker
without a browser redirect. Verify the cleanup schedule and confirm the production D1 binding points to
the database you initialized.

## Configure the device

Install a trusted Linux `cloudflared` binary. Allow [outbound connectivity](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/)
including HTTPS on TCP 443 and Tunnel on TCP or UDP 7844. When changing control planes,
[reset the device identity](#reset-the-device-identity) before registering.
Prepare `/etc/nixstasis/config.yaml` **before** [installing a package](client-installation.md#choose-an-install-method)
that starts registration automatically.

```yaml
api:
  url: https://console.example.com
poll:
  interval: 30s
lite:
  enabled: true
  ssh_enabled: false
  team_name: example
  zone: example.com
  origin: http://127.0.0.1:9090
  cloudflared_path: /usr/bin/cloudflared
  label: AP-4821
  host: apollo-4821.local
```

Set `lite.team_name` exactly to `ACCESS_TEAM` and `lite.zone` exactly to `TUNNEL_ZONE`. Keep the bare zone
within 211 characters for browser SSH or 212 for native SSH and web access. A mismatch causes the
device to reject the grant. Choose the loopback IP and port of your web application. For HTTPS use a trusted certificate valid for that IP. Keep the application's
own authentication and check its host, origin, redirect and WebSocket rules.

If the UI uses a separate listener for a WebSocket, add the exact path under `lite.web_routes`.
For example, a Cockpit page on port 9090 can use an authenticated MQTT WebSocket served by a local
HTTPS proxy on port 443. Replace the certificate name with the one served by your proxy.

```yaml
lite:
  origin: http://127.0.0.1:9090
  web_routes:
    - path: /mqtt_private
      origin: https://127.0.0.1:443
      server_name: device.example.com
```

Keep the existing `lite` settings when adding the route. Restart the poller when the device is idle.
Open a fresh web session and check for HTTP 101 on the WebSocket request. Keep the proxy's own
authentication and rate limits in place.

Omit `label` and `host` if unnecessary. See [device configuration](../reference/lite.md#device-configuration)
for defaults and [register local actions](#register-local-actions) to add device-specific controls.

### Set a device icon

Install a **128 × 128 pixel PNG** on the device. Set its absolute path in `/etc/nixstasis/config.yaml`.
By default the dashboard uses this image in both themes. If the device blends into dark backgrounds,
add a second PNG with brighter edges and the same framing.

```yaml
identity:
  icon_path: /etc/nixstasis/reader.png
  dark_icon_path: /etc/nixstasis/reader-dark.png  # optional
```

Each source file can be up to 128 KiB. The client strips metadata and re-encodes each PNG within
a 16 KiB limit. The device list, details and **Review visit** follow the dashboard theme.
In **System** mode, they switch automatically when the operating system changes appearance.

After updating the file or path, restart `nixstasis-poll.service` when the device has no active
session. The first successful check-in publishes both images together. Remove `dark_icon_path` to
use one image again. Remove `icon_path` to restore the built-in illustration in both themes.
If the poller cannot load the dark image, it logs a warning and uses the main image. If it cannot
load the main image, it logs a warning and restores the built-in illustration.

### Reset the device identity

Use this procedure after rejection or revocation and when switching between Full and Lite or
changing installations. A saved identity skips packaged registration. A saved enrollment can
send credentials from the previous installation to the new endpoint.

1. Stop access and retire the old enrollment at its original control plane. Preserve the pending code
   until rejection. If the pending proof is gone, follow [abandoned enrollment recovery](#recover-an-abandoned-pending-enrollment).
2. Stop `nixstasis-poll.path`, `nixstasis-poll.service` and `nixstasis-registration.service`.
   For an unmanaged installation stop both client commands.
3. Confirm the paths in the service environment. Securely remove the retired identity
   (`NIXSTASIS_IDENTITY_PATH`, default `/etc/nixstasis/id`) and enrollment
   (`NIXSTASIS_REGISTRATION_PATH`, default `/etc/nixstasis/registration`). Clear a shared file once.
4. Set the new endpoint and mode. The packaged registration condition and poll path watcher both
   check `/etc/nixstasis/id` even with environment overrides. Use separate default paths with these
   units or adjust the units for your actual identity path and reload systemd.
5. Start the path unit and registration service, or run `nixstasis register` manually. Complete
   approval on the target installation before polling. For Lite, verify the new pairing code below.

### Enroll and approve

1. Start `nixstasis-registration.service` if needed. It runs `nixstasis register`. Keep the pending
   `/etc/nixstasis/registration` file private and intact across retries.
2. Run `sudo -u nixstasis nixstasis pairing-code` locally. An administrator matches the MAC in the
   dashboard, enters the twelve hexadecimal digits and selects **Approve**. Verify factory identity
   separately when required. If the list is limited, choose **All devices** and type the full MAC
   (for example, `aa:bb:cc:dd:ee:ff`) into **Search devices** to find a pending enrollment
   outside the displayed list.
3. Let registration retry with the same MAC and secrets. The client saves its approved UUID and token
   in `/etc/nixstasis/id`. Keep this file private. The packaged `nixstasis-poll.path` starts
   `nixstasis-poll.service` when the identity appears. Confirm the device comes online in the dashboard.

## Identify a device and open its web UI

Open **Devices** in the sidebar or the phone's bottom navigation. **Review visit** shows the devices
you have selected in this tab. The appearance controls follow the system by default. Choose light or
dark to override it for this dashboard in the current browser.

Search by display name, full label, the four digits after AP or the MAC. A debounced button press can
move the device to the top of the list. A shared public IP is only a hint, especially on VPNs or mobile networks.
If the device offers **Flash LEDs**, press it once and look for the pattern.

Administrators can rename an approved device for everyone in their scope. Open the device, tap the
pencil beside its name, enter a display name and choose **Save**. To undo a rename, tap the pencil and
choose **Use reported name**. The device keeps its hostname and active connections.

Choose **Add to visit** on the same device row as soon as you identify it. The control changes to
**In visit** and the review count updates without leaving the list. Tap **In visit** to undo the selection.
The control is also available in device details. Flashing LEDs and pressing a device button leave
the selection up to you.

To select several devices, open **Review visit** and choose **Edit visit**. Check or uncheck
rows to update the visit immediately. Search and filters keep your selections. Choose **Done**
to return to **Review visit**. You can also choose **Remove from visit** in details or review.

In **Review visit**, choose **Clear visit** to remove all devices from this tab's list at once.
**Undo** restores the list until you change the selection or reload the page. Clearing the visit
leaves approvals and active connections unchanged.

Choose **Open device** on a device row, then **Web UI** or **SSH terminal**. If only one destination
is available, the row opens it directly. A new tab waits for the device and Cloudflare Access, then
opens only the reservation it requested. Sign in if prompted. The list stays open in the original tab.
The new tab polls for up to six minutes and 30 seconds to allow for a slow idle heartbeat.
If it times out, open the device details to resume or stop the existing reservation.

Select the device name for details, host key verification or native SSH. If you close the new tab
during setup, return to the list and use the ready link. Choose **Stop access** when finished.
This preserves enrollment.
Web and SSH share one reservation per device. Both start with 65 minutes. The deadline advances
automatically while the device sees web requests or an open stream on the Access-protected tunnel.
After the last use, expect 60 to 65 minutes before expiry. Background web polling and an open SSH
shell count as use, even if you are away. Choose **Stop access** when finished. You can close
the Lite dashboard while working. Cloudflare Access can still ask you to sign in again.

Deploy matching versions of the Lite client and Worker. Keep the device clock synchronized.
See [polling and leases](../reference/lite.md#polling-and-leases)
for deadlines and withdrawal rules.

## Register local actions

Use the same `nixstasis` executable in both modes. Full polls for telemetry and commands. Lite uses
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
lite:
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

### Add a quick action

Set `type: quick` on at most one action per device to put a button on its row and detail page. The
button uses the registered label and runs the action in one click. Remaining actions use `type: menu`
by default and appear in the **Actions** dropdown on the detail page.

For example, copy `packages/lite/examples/flash-leds.stary` to `/etc/nixstasis/actions/flash-leds.stary`.
Install a trusted, administrator-owned helper that accepts `start`, schedules a short LED pattern and
returns promptly. The helper must stop the pattern independently and respect higher-priority alarms.
Keep the helper and script read-only for the client. Merge these entries with the existing action
list and runtime policy, then restart `nixstasis-poll.service`.

```yaml
lite:
  actions:
    - id: flash-leds
      label: Flash LEDs
      type: quick
      script: /etc/nixstasis/actions/flash-leds.stary
runtime:
  exec_commands:
    nixstasis-identify: /usr/local/libexec/nixstasis-identify
  exec_command_args:
    /usr/local/libexec/nixstasis-identify:
      - ["start"]
```

**Completed** means the helper accepted the request. Check the device to confirm the LEDs flashed.
The dashboard has no separate stop control or shared reservation for LEDs. To identify several devices
visually, wait for each pattern to finish before starting the next one.

## Native SSH

**Grant SSH only to trusted device administrators.** The packaged `nixstasis-support` account has
passwordless sudo. Ending access closes the stream and removes temporary authorization. Changes made
during the session persist.

### Enable a device

1. Install OpenSSH server and ensure the device has a unique Ed25519 host key. Run
   `sudo systemctl enable --now nixstasis-lite-sshd.service`. Keep its
   [standalone configuration](../runtime-boundaries.md#lite) separate from the system daemon.
   The `nixstasis` service user must be able to read `/run/nixstasis-lite-sshd.pid` and the
   root-owned listener's `comm`, `status` and `cmdline` files under `/proc/<pid>/`.
   The poller uses them to verify the dedicated listener before advertising SSH.
2. Set `lite.ssh_enabled: true` and run `sudo systemctl restart nixstasis-poll.service`. The device
   advertises SSH when its dedicated daemon and [key authority](../reference/contracts.md#ssh-authority-sockets)
   are available.
3. As a scoped administrator, obtain the fingerprint from a trusted inventory or run
   `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256` at a trusted device console. Wait for an
   online device with no lease. Enter just the `SHA256:…` field on the detail page and choose **Pin host key**.
   Investigate any change. After rotating the host key, restart the dedicated daemon and verify the
   replacement independently before pinning it.
4. Grant the technician `"ssh": true` in the [operator map](../reference/lite.md#operator-map) and publish
   the updated secrets.

### Open a browser terminal

Keep the dashboard and tunnel hostnames under the same site, such as `console.example.com` and
`term-<lease>.example.com`. Protect `/terminal/` and `/connect/` with the dashboard's Access policy. The device's
configured server origin must match the URL technicians use to reach the dashboard.

1. Choose **SSH terminal** from the list or **Open terminal** in device details. This requires SSH
   permission, a pinned key and a client advertising browser SSH. The poller creates a temporary key.
2. Complete Access sign-in if prompted. The tab returns to the dashboard's xterm.js page. If you left
   the page during setup, use **Connect to terminal** on the device. Check the device name and account.
3. On a phone, tap **Ctrl** then a letter to send a control character. The arrow, Esc and Tab keys
   are available above the on-screen keyboard.
4. Choose **Stop access** when finished. The button shows **Stopping…** until Lite confirms the
   stop and returns you to the device. If confirmation fails, check the device page before retrying.

Closing the tab ends the shell but leaves the reservation available until stopped or expired.
**Reconnect** starts a new shell. Only one tab can connect at a time. After an abrupt disconnect,
allow up to 75 seconds for the old connection to clear.

### Connect from a technician machine

#### Set up automatic native SSH

Install OpenSSH, Python 3.9 or newer and [client-side cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/ssh/ssh-cloudflared-authentication/)
on macOS or Linux. From the repository root run the installer with the dashboard hostname and
the tunnel zone. Use bare names without paths or URL schemes.

```sh
packages/lite/bin/nixstasis-lite-native --install console.example.com example.com
```

For **Open in Terminal**, put `Include ~/.ssh/nixstasis-lite/openssh.conf` at the top of
`~/.ssh/config` once. Use a registered `ssh://` handler that honors OpenSSH configuration.
The helper's profile matches only `*.lite-ssh.invalid`. The installer leaves your main configuration
untouched. **Copy SSH command** selects the same profile with `ssh -F` and works without the Include.
Keep the installed Python and Cloudflare executables available. Repeat the installer if their paths change.

#### Start a native session

1. Choose **Native SSH** on the device. This prepares a one-use link for two minutes without reserving the board.
2. Choose **Open in Terminal** and accept the browser's prompt, or choose **Copy SSH command** and
   run it in a local terminal. Both choices use the same link. Sign in with the same operator account.
3. Wait for the helper to request access and verify the pinned host. It generates a fresh Ed25519 key
   on the computer and registers the public key automatically.
4. Exit the shell normally. The helper removes the temporary files and requests closure of this lease.
   If interrupted, check the device and use **Stop access** if needed. Get a new link for a new shell.

#### Connect with a manually supplied key

1. Install OpenSSH and [client-side cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/ssh/ssh-cloudflared-authentication/)
   on macOS or Linux. From the repository root run `packages/lite/bin/nixstasis-lite-ssh example.com`
   with your bare zone. The helper also accepts `NIXSTASIS_LITE_ZONE` or prompts for the zone.
2. Leave the helper running. Choose **Use a public key manually**. Paste only the temporary **public**
   key into the device detail page and choose **Request SSH**.
3. Once the device and Access are ready, choose **Copy connection**. Paste the line into the waiting
   helper. It checks the zone and temporary key fingerprint, pins the approved host key and starts
   `cloudflared access login` at the lease's HTTPS root. Complete browser sign-in when prompted.
   The helper discards the printed token and starts OpenSSH only after sign-in succeeds.
4. Choose **Stop access** after disconnecting. The helper removes temporary key files on normal exit.
   The lease stays open until stopped, withdrawn or expired. Use a fresh key for each request.

#### Optional links for the manual exchange

Run `packages/lite/bin/nixstasis-lite-ssh --links example.com` for the same exchange. After Access
sign-in the helper waits with a temporary OpenSSH profile for this lease. The profile disables agent,
X11 and port forwarding. Keep the helper open while connecting.

- **Copy SSH command** selects the profile explicitly with `ssh -F`. Paste it into another local terminal.
- **Open in Terminal** sends `ssh://nixstasis-support@ssh-<lease>.<zone>` to the registered SSH app.
  Use an app that honors OpenSSH configuration. Put `Include ~/.ssh/nixstasis-lite/*/config` at
  the top of `~/.ssh/config` once to enable links. The URL contains only the account and host.
  The app must be able to run `cloudflared`.

Press Enter in the helper to delete the temporary profile and private key. The helper leaves
`~/.ssh/config` and the SSH agent untouched. Choose **Stop access** in Lite.

To disable SSH, close the lease, set `lite.ssh_enabled: false`, restart the poll service and run
`sudo systemctl disable --now nixstasis-lite-sshd.service`.

## Recovery and cleanup

- **Registration stalls.** Check `journalctl -u nixstasis-registration.service` for the original MAC,
  endpoint or persistence error. Restore the correct interface and file permissions before retrying.
  **Reject** requires the pending code. If the proof was lost, use the
  [pending enrollment recovery procedure](#recover-an-abandoned-pending-enrollment).
  **Revoke device** withdraws an approved enrollment. After rejection or revocation,
  [reset the device identity](#reset-the-device-identity).
- **Access never becomes ready.** Check `journalctl -u nixstasis-poll.service`, the team and zone,
  local service, connector path and outbound connectivity. For SSH check the dedicated daemon and pin.
- **Waiting for Cloudflare Access persists.** Check the lease hostname, proxied DNS record, Access
  application and team sign-in page. Lite expects the team page to name the application before any
  identity provider redirect. The check retries automatically within the original lease deadline.
- **SSH is missing on an online device.** Check the dedicated unit and [listener files](#enable-a-device)
  as the poller's service user. A restricted procfs mount such as `hidepid=2` or a systemd process
  visibility policy can hide the root-owned listener. Keep SSH disabled if the poller cannot verify it.
- **SSH sign-in failed.** Choose **Stop access**, restart the helper and request SSH with its new key.
- **Operator access changes.** Have a scoped administrator stop outstanding leases, remove the operator
  from the map and revoke their Access session. If a bad map disabled access, correct and republish the
  secrets. Request fresh leases for withdrawn sessions. Rotate `TUNNEL_SEED` only after closing all leases.
- **A device stays reserved.** Use the following read-only queries in the bound D1 database. Correlate
  the device and lease IDs with [audit events](../reference/lite.md#audit-events).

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

### Recover an abandoned pending enrollment

If a device loses its pending file and code, a retry with new secrets cannot claim that MAC.
Only a trusted database administrator should retire the abandoned row. Never approve by MAC alone.

1. Stop registration on the device. Verify physical ownership, the MAC and the installation
   independently against the inventory. Record the operator and reason in the change log.
2. In the bound D1 database, select `id, mac, last_seen` from `devices` for that exact lowercase MAC
   and `status = 'pending'`. Confirm the UUID and last retry time. Stop if the device is active,
   already approved or ambiguous.
3. From a trusted administrative environment with the installation's D1 binding `db`, run this
   batch once. Bind the verified `id`, `mac` and numeric `lastSeen` from the same row. Keep the
   batch outside public request handlers. The audit insert depends on the preceding update.

```js
const [retired] = await db.batch([
  db.prepare(
    "UPDATE devices SET status='rejected' WHERE id=? AND mac=? AND last_seen=? " +
    "AND status='pending' AND runtime_hash IS NULL RETURNING id"
  ).bind(id, mac, lastSeen),
  db.prepare(
    "INSERT INTO audit(at,device_id,actor,action) SELECT ?,?,'system','rejected' WHERE changes()=1"
  ).bind(Date.now(), id),
]);
```

4. Require exactly one returned row in `retired.results` with the expected ID and confirm the
   `rejected` audit event. If nothing changed, recheck the enrollment before taking any action.
   Keep the old row and hashes to prevent reuse.
5. [Reset the local files](#reset-the-device-identity) and start a fresh enrollment. Confirm the
   new UUID in the dashboard and compare the pairing code on the device before approving it.
