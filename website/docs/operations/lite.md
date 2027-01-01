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
   Skip this step if you [use a separate device API host](#use-a-separate-device-api-host).
4. Create a dedicated Worker API token with permission to manage tunnels, Access applications and policies
   in the selected account and DNS records in the selected zone. Keep it off devices and out of the browser.

For full names with [generic OIDC](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/generic-oidc/#custom-oidc-claims),
request the `profile` scope and add `name` to the provider's OIDC claims in Access. Sign in again
to refresh the profile. Until the full name is available, the dashboard shows the part of the
verified email before `@`.

### Use a separate device API host

By default the dashboard and device API share a host. A separate host such as `api.example.com` removes the
need for a Bypass policy on the dashboard. Both hosts reach the same Worker and database.

1. Choose an API hostname under an active zone in the same Cloudflare account. Keep it outside every Access
   application, including wildcards, because devices cannot follow a sign-in redirect.
2. When you [deploy the Worker](#deploy-the-worker), list both hosts:
   `domains: ["console.example.com", "api.example.com"],`.
3. On each device, set `api.url` to the API host and
   [`lite.dashboard_origin`](#open-a-browser-terminal) to the dashboard before enrollment.

The API host is public. The Worker still requires device credentials for heartbeats and button events, and
rate limits registration. The host also serves the dashboard's static files, which contain no device data.
Operator requests without an Access assertion return HTTP 401.

### Grant a group standard access

Group members can rename approved devices, open web access and run every registered device action
in their scope, including package upgrades when configured. Review direct members and guests before
adding the group. Grant administrator and SSH permissions separately in the
[individual operator map](../reference/lite.md#operator-map).

1. Assign the group to the Entra enterprise application. Set `groupMembershipClaims` to
   `ApplicationGroup` so Entra sends the object IDs of assigned groups for direct members.
   Check that members can supply the email required by Access.
2. Add `groups` to the existing Cloudflare Access OIDC provider's custom claims.
3. Map the group object ID to a scope in the Worker's `env`. For example,
   `OPERATOR_GROUPS: bindings.json<Record<string, string>>({ "11111111-1111-4111-8111-111111111111": "lab" })`
   grants access to approved lab devices. Apply D1 migrations and deploy the Worker before opening
   the dashboard policy.
4. Require the same Entra login method in the dashboard Allow policy. Add an Include rule matching
   the provider's `groups` OIDC claim to the exact group object ID. Preserve existing individual
   rules. Leave the device API and per-lease Access policies unchanged.
5. Sign in again as a member without an individual role. Verify the scope, rename pencil, web
   controls and device actions. Confirm SSH and administrator controls are unavailable.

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

To show your own name, logo and colors, follow [Brand Lite](white-labeling.md#brand-lite) before you build.

### Name a dashboard group

To give a scope a readable name, set `SCOPE_NAMES` in the Worker's `env` configuration. For example,
`SCOPE_NAMES: bindings.json<Record<string, string>>({ lab: "Test Lab" })` displays **Test Lab**
for everyone in `lab`. Leave the entry out to use the [matching directory group](../reference/lite.md#account-labels)
when available. Keep the original scope ID in `OPERATORS`.

### Refresh photos at sign-in

To use the directory that signs operators in, configure the existing single-tenant Entra application.

1. Keep the Cloudflare Access redirect URI. Add `https://console.example.com/photo/` as a
   **Single-page application** redirect URI, substituting the dashboard hostname. Keep the trailing
   slash and protect the callback with the same Access application as the dashboard.
2. Add the delegated Microsoft Graph `User.Read` permission. A tenant administrator can consent for
   all users to avoid individual prompts. Lite only requests the signed-in user's own profile.
3. In `cloudflare.config.ts`, set `ENTRA_PHOTOS` to
   `bindings.json({ tenantId: "<directory UUID>", clientId: "<application UUID>" })` and deploy.
   Both identifiers are public. Keep secrets out of the dashboard.

Lite tries [silent sign-in](https://learn.microsoft.com/en-us/entra/msal/javascript/browser/login-user#silent-login-with-ssosilent)
when the dashboard loads or detects a new Access session. If you have a saved photo, Lite shows
it immediately. A matching Microsoft photo replaces it for the current page only. The saved image
stays visible if sign-in fails, Microsoft has no photo or the browser cannot decode the replacement.

Without a saved photo, Lite shows initials while it checks Microsoft. If silent sign-in fails,
select **Load Microsoft photo** to try again through a popup.

### Sync a Microsoft Graph profile

After applying D1 migrations, you can import a photo to use on its own or as a fallback for
automatic lookup. This helps guests whose photo exists only in their home directory. Leave both
`ENTRA_PHOTOS` identifiers empty to also use the imported name when Access supplies no name.
Run this from `packages/lite` on a trusted workstation with the Azure CLI signed in to your
home tenant and the project `cf` CLI authorized to write the Lite database. A guest account
may have no photo in the directory used for sign-in.

Set `D1_ID` to the Lite database UUID, `LITE_EMAIL` to your verified operator address and
`HOME_TENANT_ID` to the Microsoft tenant UUID containing your photo.

```sh
node scripts/sync-profile.mjs "$D1_ID" "$LITE_EMAIL" "$HOME_TENANT_ID"
```

The command checks the signed-in account's Graph mail against the operator address, ignoring
case. It copies the display name and [48 × 48 photo](https://learn.microsoft.com/en-us/graph/api/profilephoto-get)
to D1. The Microsoft token stays on the workstation. The import itself requires no
Graph permissions on the Access app. Repeat the command to refresh the copy and reload the
dashboard. A successful sync that finds no photo clears the saved image.
A failed request or mismatched account leaves stored data unchanged.

The copy persists until replaced or deleted. Remove it when offboarding an operator or before
reassigning their address. The removal command requires D1 write access only.

```sh
node scripts/sync-profile.mjs "$D1_ID" "$LITE_EMAIL" --remove
```

### Initialize D1

Production `DB` selects `nixstasis-lite` by name. Start with a fresh database.

1. Run `./node_modules/.bin/cf d1 list --name nixstasis-lite`.
2. If the name is unused, run `./node_modules/.bin/cf d1 create --name nixstasis-lite`. If the name is
   already in use, confirm that the database belongs to this installation before proceeding.

Check the exact name and copy its database UUID into `D1_ID`. The migrations command takes that UUID.
Apply pending migrations before publishing the Worker. The dispatch trigger in
`0015_consume_action_catalog.sql` prevents a disconnected device from offering a second
action after a timeout.
Use a fresh database for a new deployment. Register LED controls through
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

The `deploy` script applies the new version to running Durable Objects immediately. Without that option, a device
with an active session can keep using the previous code and operator map for up to five minutes. Idle device
sockets stay connected. If you publish or change a secret another way, pass `--durable-objects-code-update-mode immediate`
to `cf deploy` or run this script afterwards.

### Plan for the free limits

On the Workers Free plan each of these limits applies to the whole account and resets daily at 00:00 UTC.
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) have limits separate from
[Workers](https://developers.cloudflare.com/workers/platform/limits/) and [D1](https://developers.cloudflare.com/d1/platform/pricing/).

- An idle connected device writes about 288 D1 rows per day, one for each check-in. It uses a Worker request only
  to connect.
- A device that polls every 30 seconds uses 2,880 Worker requests and writes about 720 rows per day. Its attempts to
  reconnect add up to about 300 requests. Around 30 devices polling all day use the whole Worker request limit.
- A visible dashboard tab refreshes every five seconds. In eight hours that is up to 5,760 Worker requests, each reading
  about three D1 rows per device in the scope. With 100 devices, one tab reads about 1.7 million of the 5 million rows
  that the plan allows per day. A hidden tab does not refresh.
- The scheduled cleanup reads about one row per device every minute, or about 150,000 rows per day with 100 devices.

| Limit reached                       | Effect                                                                                          |
|-------------------------------------|-------------------------------------------------------------------------------------------------|
| Durable Object requests or duration | Devices poll over HTTP. Operator requests wait for the next poll.                               |
| Worker requests                     | The dashboard, HTTP polling and new sockets fail. Sockets that are already open keep reporting. |
| D1 rows read or written             | Check-ins and operator requests fail. Devices keep their sockets and retry every ten seconds.   |

Reaching a limit never extends access. Each device stops its connector if it cannot renew authorization in time.

Every open or [spare session](../reference/lite.md#spare-sessions) uses a tunnel, an Access application and a DNS record. A deployment
keeps at most 20 spare sessions. Compare the total with the [Access](https://developers.cloudflare.com/cloudflare-one/account-limits/)
and [DNS record](https://developers.cloudflare.com/dns/manage-dns-records/#dns-records-quota) limits, which deployments in the same account or zone share.

### Check the deployment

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

The device keeps one outbound WebSocket open to `api.url`. `poll.interval` applies only when that connection is
unavailable. An explicit value replaces the 30-second default.

This example uses one host for the dashboard and device API. If yours differ, see
[Use a separate device API host](#use-a-separate-device-api-host).

Set `lite.team_name` exactly to `ACCESS_TEAM` and `lite.zone` exactly to `TUNNEL_ZONE`. Keep the bare zone
within 211 characters for browser SSH or 212 for native SSH and web access. A mismatch causes the
device to reject the grant. Choose the loopback IP and port of your web application.

If Traefik serves both Cockpit and its MQTT WebSocket, route the whole web session through Traefik.
Replace these fields in the existing `lite` block and remove any redundant `/mqtt_private` route.
Use the DNS name on the proxy's trusted certificate. Omit `server_name` if the certificate covers the IP.

```yaml
lite:
  origin: https://127.0.0.1:443
  server_name: device.example.com
```

The proxy receives the public lease hostname in the HTTP `Host` header. Check which paths it serves
for that host, including WebSocket upgrades. Keep application authentication enabled. If the proxy
also uses single sign-on, verify its callback URL and cookie scope for the lease hostname.
Signing in to Cloudflare Access alone does not establish a session with the proxy.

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

For either configuration, restart the poller when the device is idle.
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
a 16 KiB limit. The device list, details and **Review** follow the dashboard theme.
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

1. Stop access and retire the old enrollment at its original control plane. In Lite, also remove any unused
   [pre-approval](#pre-approve-devices) for the device. Preserve the pending code
   or Lite enrollment key until rejection. If you have neither, follow
   [abandoned enrollment recovery](#recover-an-abandoned-pending-enrollment).
2. Stop `nixstasis-poll.path`, `nixstasis-poll.service` and `nixstasis-registration.service`.
   For an unmanaged installation stop both client commands.
3. Confirm the paths in the service environment. Securely remove the retired identity
   (`NIXSTASIS_IDENTITY_PATH`, default `/etc/nixstasis/id`) and enrollment
   (`NIXSTASIS_REGISTRATION_PATH`, default `/etc/nixstasis/registration`). Clear a shared file once.
4. When moving to another Lite installation, first clear `lite.enrollment_key_path` or replace the file
   with that installation's key. Otherwise registration sends the old key to the new endpoint.
   Set the new endpoint and mode. The packaged registration condition and poll path watcher both
   check `/etc/nixstasis/id` even with environment overrides. Use separate default paths with these
   units or adjust the units for your actual identity path and reload systemd.
5. Start the path unit and registration service, or run `nixstasis register` manually. Complete
   approval on the target installation before polling. For Lite, follow [Enroll and approve](#enroll-and-approve).

### Set an enrollment key

An enrollment key lets an administrator approve a device without reading its pairing code. Anyone who
has the key and an expected MAC can enroll in that device's place, so treat the key as a secret.

1. Generate a key with `openssl rand -hex 32`. A key has 16 to 128 printable ASCII characters without
   spaces. Devices can share one key.
2. Set `lite.enrollment_key_path: /etc/nixstasis/enrollment-key` in `/etc/nixstasis/config.yaml`.
3. On a new device, install the package now. It creates the `nixstasis` group that the next step needs.
   Until the file exists, registration uses the pairing code.
4. Save the key on the device, readable by the client and no other users. Run this command, paste the key,
   press Enter and then press Ctrl-D:

   ```bash
   sudo install -m 0640 -o root -g nixstasis /dev/stdin /etc/nixstasis/enrollment-key
   ```

5. If the device is not enrolled yet, run `sudo systemctl restart nixstasis-registration.service`.

The client reads the file once each time registration starts and sends the key to `api.url`. If the file is
missing, enrollment uses the pairing code. An invalid or world-accessible file stops registration.
Use a regular file of up to 256 bytes that holds only the key and optional line endings after it.
To change the key, replace the file, restart registration on the waiting devices and pre-approve them
again with the new key. Enrolled devices are unaffected.

### Pre-approve devices

1. As an administrator, choose **Pre-approve…** on **Devices**.
2. Paste up to 250 MAC addresses, enter the enrollment key and choose **Pre-approve**.

Each listed device joins your group as soon as it registers with the matching key. This uses up its
entry, as does approving the device by hand. A pending device that already presented the key joins on its next retry,
normally within two minutes.
If another pending enrollment holds the MAC, Lite rejects it and admits the device with the key.
An enrolled device keeps its MAC. Revoke it before pre-approving its replacement or a fresh installation.

Entries do not expire. Choose **Remove** to withdraw one. Entries stay valid if the administrator who
added them loses access, so review the list when an administrator leaves.

### Enroll and approve

A [pre-approved device](#pre-approve-devices) is normally approved by its first request, so skip step 2.

1. Start `nixstasis-registration.service` if needed. It runs `nixstasis register`. Keep the pending
   `/etc/nixstasis/registration` file private and intact across retries.
2. An administrator matches the MAC in the dashboard, selects **Approve** and enters the device's
   [enrollment key](#set-an-enrollment-key) or pairing code. The pairing code works for every pending
   device and is the only option without a key. To read its twelve hexadecimal digits, run
   `sudo -u nixstasis nixstasis pairing-code` locally. Verify factory identity separately when
   required. If the list is limited, choose **All devices** and type the full MAC (for example,
   `aa:bb:cc:dd:ee:ff`) into **Search devices** to find a pending enrollment outside the displayed list.
3. Let a pending device retry registration with the same MAC and secrets. Once approved, the client saves
   its UUID and token in `/etc/nixstasis/id`. Keep this file private. The packaged `nixstasis-poll.path` starts
   `nixstasis-poll.service` when the identity appears. Keep registration and identity in separate
   files for automatic startup. The watcher checks file existence, so a shared path can trigger
   polling before approval and prevent registration from restarting.
4. Confirm a post-approval heartbeat by checking that the device advertises web access
   (`web: true` in the [device list](../reference/lite.md#device-list)). The dashboard shows
   **Connecting** until that heartbeat, normally within two minutes. Until then, the device has no
   actions, web access or reported name.

## Identify a device and open its web UI

Open **Devices** in the sidebar or the phone's bottom navigation. **Review** shows the devices
you have selected for your account and group. Lite saves up to 250 selections in D1. Sign in
with the same account and group on another device to pick up the list. Other operators have
their own lists. Changes appear on the next refresh, normally within five seconds.
The appearance controls follow the system by default. Choose light or
dark to override it for this dashboard in the current browser.

Search by display name, full label, the four digits after AP, MAC address, interface or IP.
**Devices**, **Review** and device details show the source of the board's connection to Lite,
for example `eth0: 172.20.30.15`. The address appears once the device has connected, or after its second successful
check-in while it polls.
If the interface is unknown, only the IP appears. Older clients and offline devices omit this row.
Use **Open device** for access.

**Device name** uses the reported hostname without the trailing `.local`. If no host is configured,
it uses the enrollment name. The display title has a separate override.

**Shared public IP** means the device and your browser appear to use the same public address.
They can still be at different sites. Press the physical button to move a device to the top of the list.
If the device offers **Flash LEDs**, press it once and look for the pattern.

All operators can rename an approved device for everyone in their scope. Open the device, tap the
pencil beside its name, enter a display name and choose **Save**. The editor tells you whether the
change also goes to the device. If the device supports renaming, the title changes immediately and
the device receives the latest edit when it checks in. Watch the status under the title. If the
handler fails, correct the local problem, reopen the editor and choose **Save and retry**.

Choose **Use reported name** to remove an override. When there is no Lite override, **Clear device
override** asks a supporting device to clear its local override. Connecting a handler leaves existing
names alone. To apply an existing Lite name, open the editor and save it again.

To opt a client in, set `lite.name_handler` to the absolute path of a local executable and restart
the poller when idle. The [handler contract](../reference/lite.md#device-name-handler) describes
how to receive changes and report success. Leave the setting empty for dashboard-only names.

Choose **Add for review** on the same device row as soon as you identify it. The control changes to
**In review** and the review count updates without leaving the list. Tap **In review** to undo the selection.
The control is also available in device details. Flashing LEDs and pressing a device button leave
the selection up to you.

To select several devices, open **Review** and choose **Edit list**. Check or uncheck
rows to update the list immediately. Search and filters keep your selections. Choose **Done**
to return to **Review**. You can also choose **Remove from review** in details or review.

The Review badge counts all saved selections in the group. The device list shows up to 250 devices.
When some selections fall outside that page, Review shows the visible and saved counts. Losing
administrator access hides pending selections. Your next list edit removes those hidden selections.

In **Review**, **Clear list** shows how many saved selections it will remove, including off-page devices.
This applies across browsers. **Undo** in the same tab restores the devices you cleared until
you change the selection or reload the page. Updates to other devices from another browser
are preserved. Clearing the list leaves approvals and active connections unchanged.

Choose **Open device** on a device row, then **Web UI** or **SSH terminal**. If only one destination
is available, the row opens it directly. A new tab waits for the device and Cloudflare Access, then
opens only the reservation it requested. Sign in if prompted. The list stays open in the original tab.
The dashboard prepares a [spare session](../reference/lite.md#spare-sessions) while it is open, so that a device usually opens
within seconds. Right after you load the dashboard or open another device, the next session may not be ready yet, so opening
can take about a minute.
The new tab polls for up to six minutes and 30 seconds to allow for a slow idle heartbeat.
If it times out, open the device details to resume or stop the existing reservation.

Select the device name for details, host key verification or native SSH. If you close the new tab
during setup, return to the list and use the ready link. Choose **Stop access** when finished.
This preserves enrollment.

Web and SSH share one reservation per device. A reservation starts with up to 65 minutes and
renews automatically during use. Background web polling and an open SSH shell count as use,
even if you are away. After the last use, reservations normally expire within 60 to 65 minutes.

If a group membership grants your web access, the reservation ends no later than the expiry
of the Cloudflare Access assertion that authorized it. For example, if the assertion has ten
minutes left when you open the device, you have at most ten minutes, even with continuous
traffic. Signing in again cannot extend that reservation. Open a new one to continue.

You can close the Lite dashboard while working. Cloudflare Access can still ask you to sign in again.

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

Restart `nixstasis-poll.service` after changing a registration or its script. On the Devices list,
choose **Actions** on the device row. Verify the device and select **Check hostname**, then choose
**Run action**. Lite preselects the only menu entry when there is just one. You can also select a
task under **Actions** on the device detail page. **Request accepted** means the script ran and
its output matched the schema. The hostname itself stays on the device. If the result is
unknown, inspect the device before requesting another run. A lost response can follow a successful run.

For a long operation, use a fixed helper that starts a specific background service and returns
within the five-second script deadline. Restrict the helper's arguments and privileges to that
operation. Without a status file, Lite can confirm only that the script submitted the job.

### Report a background job

To track a service through completion, add an `async` block to its registration. The service must
also publish status. Create a private, persistent directory writable by the poller and use a
different file for each action. Keep the launcher and service definition read-only to the poller.

```yaml
lite:
  actions:
    - id: apt-upgrade
      label: Start APT upgrade
      script: /usr/local/share/nixstasis/actions/apt-upgrade.stary
      async:
        status: /var/lib/nixstasis/actions/apt-upgrade.json
        timeout: 1h
```

1. At service start, read `apt-upgrade.json.request` and bind its `id` to this invocation. The
   poller writes that file before calling the script. Never take a command or arguments from it.
2. Atomically replace `apt-upgrade.json` with a [status record](../reference/lite.md#device-api)
   for that ID at each stage. Use a public summary such as `Installing packages`. Keep logs local.
   If the job can measure progress, include a nondecreasing whole `percent` from 0 to 100 while
   running. For a job with several stages, map each stage to its share of the entire operation.
3. For a systemd oneshot service, use `ExecStopPost` to publish the final outcome. Require both a
   successful `SERVICE_RESULT` and completion of all upgrade steps. Include the exit code when
   available. Omit `percent` from the final report. Run the reporting helper as the poller user before accessing the status directory.
4. Watch the bar below the hostname in **Devices** or under **Actions** in the device view.
   Before a measurement arrives, the bar shows that a request is pending without estimating
   progress. Activity and bulk results also show reported percentages. Wait for the final result
   even when the bar is full.
5. Open **Action history** in the device view for the ten most recent requests, who requested
   them and the time from dispatch to the result. **Completed** confirms the tracked job succeeded.
   For **Failed**, check the message and service journal. If the result is unknown, verify the
   service before retrying. The reporting timeout does not stop the service.

The poller reports failure if it cannot save and sync the request or if the launcher is cancelled
before the script starts. This includes missing the 30-second delivery deadline while saving the
request or waiting to run. During a graceful shutdown, the poller waits for the launch decision
and saves a confirmed skip with the request. On restart it reports the failure to the Worker.
After acknowledgement, the poller removes the request and offers actions again.

If the journal shows `Cannot persist launch failure`, check directory permissions and storage
health. The poller still reports the failure from memory. Restarting before acknowledgement
can leave the request waiting for job status until its deadline.

Once the script starts, a timeout or invalid output can occur after the service has started.
The poller watches for the matching result until the job deadline, even across restarts. It never
relaunches the service during recovery. Check the service journal and request ID before retrying
an unknown result. Test both success and failure on a disposable job before enabling maintenance.

Dispatch hides action controls until the device advertises actions again. A timeout alone
does not restore them, even while the device appears online. For tracked jobs the poller waits
for the Worker to accept the final report, then removes the matching `.request` file and syncs
its directory. If the result appears but the controls stay hidden, check
the poller journal for `Cannot release action request`. Verify directory permissions and storage
health. The poller retries automatically and accepts a file that is already gone. If the ID differs,
identify the service that owns that request before intervening. Never delete another job's request.

### Review activity

Open **Activity** to see requests across approved devices in your group, newest first. The page
refreshes while open and keeps earlier results visible after a reload or a later action. Lite
retains up to ten requests per device and displays the newest 250 across the group.

Choose **Failed** and search for an action such as `APT upgrade` to isolate unsuccessful runs.
You can also search by device name, MAC address, operator, message or exit code. Search for
`Exit 0` to find a reported zero. Use the reported outcome to judge success. Choose a device
name to open its details when the device is on the current device page. Other names appear as
plain text. Each entry shows the local request time and operator. Elapsed time
runs from dispatch until the device reports a final result.

The **Accepted** filter finds **Request accepted** results for untracked actions, including quick
buttons. Only a tracked job can report **Completed**. For **Unknown**, check the device before retrying.

### Run an action on multiple devices

1. Open **Review** to work only with devices on your review list, or use **Devices** to search or
   filter the current page. Only visible rows can become bulk targets. Open **Bulk actions** and choose a task such as **APT upgrade**. The number
   beside each task counts eligible devices in the current list.
   Lite groups quick buttons and menu actions by matching ID and label across device types.
2. Check individual devices or choose **Select all**. Only approved, online devices offering the
   task with no action in progress are eligible. Filtering removes hidden selections. Switching
   between **Review** and **Devices** clears the action selection. Your review list stays unchanged.
   **Cancel** exits without sending anything.
3. Choose **Review** and check each device name and MAC address. If a selected device changes or
   becomes unavailable, go back and review the selection again. Choose **Run action** to confirm.
   The same checks apply to quick buttons and menus. If your account or group changes, or a device
   changes its displayed name, hostname, MAC or action revision before queuing, refresh and review
   the affected device again.
4. Check the queue summary for individual errors. A missing or invalid request ID leaves the
   submission unconfirmed. Check **Activity** before retrying. Each device picks up its request independently
   on a check-in, so start times can differ. A queued request does not guarantee completion.
   The summary follows each request while the page stays open. **Accepted** counts untracked
   submissions from both quick buttons and menus separately from completed jobs.
5. The summary closes 10 seconds after every selected device confirms completion. If any request
   fails, is skipped, is only accepted or has no confirmed result, the summary stays visible. Check **Activity**
   before retrying and use **Dismiss** to close the summary.

Use the same action ID and label only for tasks with the same meaning. Each device runs its own
local script. Lite cannot compare the contents of those scripts.

### Add a quick action

Set `type: quick` on at most one action per device to put a button on its row and detail page. The
button uses the registered label and runs the action in one click. Remaining actions use `type: menu`
by default and appear under **Actions** on the device row and the detail page.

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

**Request accepted** means the helper accepted the request. Check the device to confirm the LEDs flashed.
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
   Lite pins the first host key that an approved device reports. Approving a device therefore also
   trusts its SSH host key.
3. Grant the technician `"ssh": true` in the [operator map](../reference/lite.md#operator-map) and publish
   the updated secrets.

### Confirm a changed host key

Lite blocks SSH when an approved device reports another host key, and the device page shows **Host key changed**.
A device that enrolls and is approved again starts with a new pin, so its key needs no confirmation.

1. Find out why the key changed. If you cannot explain it, do not confirm it.
2. If you rotated the key, restart the dedicated daemon.
3. Run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256` at a trusted device console, or get the
   fingerprint from a trusted inventory.
4. As a scoped administrator, wait until the device is online with no lease. Enter just the `SHA256:…` field
   on the device page and choose **Replace host key**.

### Open a browser terminal

Keep the dashboard and tunnel hostnames under the same site, such as `console.example.com` and
`term-<lease>.example.com`. Protect `/terminal/` and `/connect/` with the dashboard's Access policy.

The device must know the URL technicians use to reach the dashboard:

- **Shared host**: `api.url` supplies it. Include any non-default port in both URLs.
- **Separate hosts**: keep `api.url` on the device API, set
  [`lite.dashboard_origin`](../reference/lite.md#device-configuration) to the dashboard and restart
  `nixstasis-poll.service`. The dashboard must use the default HTTPS port.

  ```yaml
  api:
    url: "https://api.example.com"
  lite:
    dashboard_origin: "https://console.example.com"
  ```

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

Use a macOS or Linux terminal with OpenSSH 8.5 or later and
[cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/)
on your path. The [browser terminal](#open-a-browser-terminal) needs no local installation.
Only one reservation can be active per device. To switch from a browser terminal, choose **Stop access**
and wait for cleanup.

1. Choose **Native SSH** in device details. In a local shell, generate a temporary key pair and
   display its public key. Keep this shell open.

   ```bash
   lite_dir=$(mktemp -d) && ssh-keygen -q -t ed25519 -N '' -C '' -f "$lite_dir/key" &&
     awk '{print $1, $2}' "$lite_dir/key.pub"
   ```

2. Paste only the displayed `ssh-ed25519` line into Lite and choose **Request SSH**.
3. Once ready, choose **Copy SSH command** and run it in the same shell. Sign in to Cloudflare
   Access as the same operator. The command uses the reservation hostname, the pinned device key
   and `cloudflared` as the OpenSSH proxy. It leaves your SSH configuration and agent unchanged.
4. When finished, exit SSH and choose **Stop access**. Disconnecting alone leaves the device reserved.
   Even if setup failed, remove the temporary files from the shell where you created them.

   ```bash
   rm -- "${lite_dir:?}/key" "$lite_dir/key.pub" && rmdir "$lite_dir" && unset lite_dir
   ```

To disable SSH, close the lease, set `lite.ssh_enabled: false`, restart the poll service and run
`sudo systemctl disable --now nixstasis-lite-sshd.service`.

## Recovery and cleanup

- **Registration stalls.** Check `journalctl -u nixstasis-registration.service` for the original MAC,
  endpoint or persistence error. Restore the correct interface and file permissions before retrying.
  **Reject** requires the pairing code or the device's enrollment key. If you have neither, use the
  [pending enrollment recovery procedure](#recover-an-abandoned-pending-enrollment).
  **Revoke device** withdraws an approved enrollment. After rejection or revocation,
  [reset the device identity](#reset-the-device-identity).
- **A device responds slowly to requests.** It may be polling because it has no socket. Look for `Lite connection failed` or
  `Lite connection ended` in `journalctl -u nixstasis-poll.service`. Check the [free limits](#plan-for-the-free-limits).
  If the device uses a proxy, use an `http` or `socks5` proxy URL and allow WebSocket upgrades to `api.url`.
  The device reconnects by itself, which can take up to ten minutes after a long outage. Restart the poll
  service to reconnect sooner.
- **Access never becomes ready.** Check `journalctl -u nixstasis-poll.service`, the team and zone,
  local service, connector path and outbound connectivity. For SSH check the dedicated daemon and pin.
- **Waiting for Cloudflare Access persists.** Without a spare session, Cloudflare can take about a minute to publish the
  sign-in page. `Lite spare session unavailable` in the Worker logs means that the Worker could not prepare one. It tries
  again after cleanup. If the wait takes longer, check the lease hostname, proxied DNS record, Access
  application and team sign-in page. Lite expects the team page to name the application before any
  identity provider redirect. The check retries automatically within the original lease deadline.
- **SSH is missing on an online device.** Check the dedicated unit and [listener files](#enable-a-device)
  as the poller's service user. A restricted procfs mount such as `hidepid=2` or a systemd process
  visibility policy can hide the root-owned listener. Keep SSH disabled if the poller cannot verify it.
- **Browser terminal opens the wrong host or never connects.** Check that `lite.dashboard_origin`, or
  `api.url` if it is unset, matches the [dashboard URL](#open-a-browser-terminal). Correct it and
  restart the poller.
- **Native SSH failed.** Check `ssh -V` and `cloudflared --version`. Use the same terminal where
  you generated the key. If the session expired or you lost the key, stop access and start again.
  If host verification fails, verify the device fingerprint independently before reconnecting.
- **Operator access changes.** To remove access, remove both individual and group eligibility.
  Revoke the user's Access sessions and have a scoped administrator stop outstanding leases.
  Directory changes alone do not update claims already issued. Removing an individual entry alone
  can leave standard access through a group. If a bad map disabled access, correct and republish it.
  Request fresh leases for withdrawn sessions.
- **The tunnel seed, zone, account or lease prefix changes.** First
  [retire every session](#change-the-tunnel-seed-zone-account-or-lease-prefix).
- **A device stays reserved.** Use the following read-only queries in the bound D1 database. Correlate
  the device and lease IDs with [audit events](../reference/lite.md#audit-events). A row without a device is a spare session.

```sql
SELECT id, device_id, phase, expires, busy_until, recheck, resources FROM leases;
SELECT at, device_id, actor, action, lease_id FROM audit ORDER BY id DESC LIMIT 50;
```

Check the scheduled trigger, Worker logs and management token permissions. The Worker removes DNS,
disconnects and retires the tunnel, then removes Access. A failed cleanup retains the reservation for
retry. During cleanup, a scoped administrator can still choose **Revoke device** to invalidate the
enrollment. The Worker continues cleanup after revocation. Leave the lease row intact so the Worker
can find the remaining resources. Allow a second pass after interrupted creation. Confirm the lease row
disappears. For a device, `closed` also appears in the audit log. A spare session writes no audit events.

### Change the tunnel seed, zone, account or lease prefix

A session works only with the seed it was created with, and the Worker cannot clean up sessions in a zone or account
that it no longer uses or under a name that it no longer expects. Retire every session before you change `TUNNEL_SEED`,
`TUNNEL_ZONE`, `LEASE_PREFIX` or the Cloudflare account:

1. Ask operators to stop access and close every dashboard tab until you finish. Pause any script that requests the device
   list. Each of these requests prepares missing [spare sessions](../reference/lite.md#spare-sessions).
2. Stop the remaining leases as an administrator of each scope, then close your own dashboard.
3. Retire the spare sessions in the bound D1 database:

   ```sql
   UPDATE leases SET expires=0 WHERE device_id IS NULL;
   ```

4. Wait until `SELECT count(*) FROM leases;` returns 0. The scheduled cleanup handles two sessions per minute.
5. Change the setting, publish it and reopen the dashboard.

A new seed also invalidates every pre-approval, so add those devices again. An enrollment key can
approve a pending device again after its next registration retry. Its pairing code keeps working.

### Recover an abandoned pending enrollment

If a device loses its pending file and code, a retry with new secrets cannot claim that MAC.
If the device has an enrollment key, [pre-approve it](#pre-approve-devices) instead of using this procedure.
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
    "UPDATE devices SET status='rejected',key_hash=NULL WHERE id=? AND mac=? AND last_seen=? " +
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
