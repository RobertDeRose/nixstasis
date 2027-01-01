# Nixstasis Lite

Field technicians can identify a device, open its web UI and, with separate permission, use browser or native SSH.
Lite pairs the Linux client with a Cloudflare Worker and a browser dashboard. Full remains the default deployment.
The original plan is in the [design record](design.md).

## What changed for users

- An administrator checks the MAC and the device's enrollment key or pairing code before admitting it to
  their scope. They can also [pre-approve devices](../../operations/lite.md#pre-approve-devices) by MAC and key.
- A device can supply a [custom icon](../../operations/lite.md#set-a-device-icon) and an optional
  dark theme version. Operators can set a shared display name or restore the reported name for
  approved devices in their scope. An optional local handler can apply edits on the device
  and report the result at check-in. Enrollment and routing still use the original identity.
- **Devices**, **Review** and device details show the outbound interface and IP of online approved devices.
  Technicians can search by address. A shared address is a hint and grants no access.
- A button press prioritizes a device in the list. Technicians can choose **Add for review**
  on any row, including after a quick action, or select several devices at once in **Review**.
  The list stays private to each operator and syncs across browsers in the same group.
- A device can advertise one [local Stary action](../../operations/lite.md#register-local-actions) as
  a quick button such as **Flash LEDs**. Other actions appear in the **Actions** menu on the
  device row and in device details.
- Technicians can [run a shared action on multiple devices](../../operations/lite.md#run-an-action-on-multiple-devices)
  from **Bulk actions** on Devices or Review. They confirm the visible targets before dispatch.
  The Worker checks the operator and displayed identity again when queuing each request.
  The dashboard tracks each acknowledged request by its run ID. For quick and menu actions,
  **Request accepted** confirms script submission and **Completed** confirms a tracked job succeeded.
- [Background jobs](../../operations/lite.md#report-a-background-job) can report progress and final
  results. Devices shows a progress bar below each hostname while a request is pending. Tracked
  jobs can supply a percentage. Dispatch consumes the device's advertised choices. The device
  offers them again after final delivery and cleanup. A timeout alone leaves them unavailable.
  The device view shows recent requests, operators and elapsed time.
- [Activity](../../operations/lite.md#review-activity) shows current and past requests across
  approved devices. Operators can filter failures and find earlier results after another action.
- One operator can reserve a device for web or SSH access. Only the owner gets connection details after
  the device connects and the Access sign-in page is available. SSH also requires a pinned host key
  and confirmation of a temporary public key. The poller generates the key pair for xterm.js.
  For native SSH the technician submits a temporary Ed25519 public key and copies an OpenSSH command.
  Active tunnel traffic renews the reservation without interrupting the connection.

## How it fits in

The Worker verifies Cloudflare Access identities and stores enrollment, reservations and audit events in D1.
Web sessions can use a single loopback proxy or exact path overrides. Each HTTPS origin can
verify its own certificate name while receiving the public lease hostname in the HTTP `Host` header.
The client runs a separate Lite poll loop. A withdrawn grant stops the connector and removes temporary SSH
authorization. Local timers enforce [access deadlines](../../reference/lite.md#polling-and-leases)
even if polling stalls.

## Differences from the design

The design approves every device by its pairing code. An enrollment key can replace that code and allows
approval before the device registers.

The design has an administrator verify and pin every host key. The Worker pins the first key that an
approved device reports, because approval already establishes trust in the device. An administrator
verifies only a changed key.

The dashboard extends the detail menu to device rows and offers bulk actions from Review as well
as Devices. The implementation also makes the following failure and access rules explicit.

- The Worker checks the configured web path or SSH root before offering a connection. The native command
  signs in at the HTTPS root and uses `cloudflared` as the OpenSSH proxy. Browser sessions return to
  the dashboard after Access sign-in. Only the owner can obtain a one-use ticket to start a shell.
- An SSH heartbeat timeout immediately stops the connector and withdraws the key. A non-network heartbeat
  error stops the connector immediately.
- Losing `cloudflare-web-v1` permanently cancels the web lease even if the capability returns.
- Both the Access subject and email must match the owner. Scoped administrators can stop another
  operator's session without receiving connection details.

## Running it

Follow [Operate Nixstasis Lite](../../operations/lite.md) for Worker deployment, device setup, identification,
native SSH and recovery. See the [Lite reference](../../reference/lite.md) for bindings and API contracts.

## Not included

Lite omits remote script installation, provisioning and the Full command queue. A pairing code proves possession of
the pending enrollment. An enrollment key shared by several devices does not identify one of them. Device integrations handle factory identity verification and button debouncing.

## Tests

- `mise run lite:check` runs the tests under `packages/lite/test/`. Worker tests exercise local D1
  and `access.test.ts` checks login redirects and web paths. `dashboard.test.ts` covers browser decisions,
  response validation and native command generation. `broker.test.mjs` simulates Cloudflare calls.
- Under `packages/client/cmd/nixstasis`, `register_test.go` covers Lite enrollment retries and MAC checks.
  `pairing_code_test.go` and `button_pressed_test.go` exercise the local commands. `poll_test.go` checks
  the shared poll interval. Under `packages/client`, `internal/lite` and `internal/transport` test the
  Lite poll loop, grants, action delivery, connector shutdown and SSH authorization.
- `packages/client/build/tests/native_packaging_test.sh` checks SSH accounts, daemon configuration,
  wrapper and socket selection, and service setup and removal with stubbed system commands.
- Live Access, network and hardware checks are separate [deployment tests](design.md#validation).

## Related pages

- [Project Structure](../../repository-structure.md) and [Runtime Boundaries](../../runtime-boundaries.md)
- [Module Reference](../../modules/index.md), [Nixstasis Lite](../../modules/lite.md),
  [Client CLI](../../modules/client-cli.md) and [Client Transport](../../modules/client-transport.md)
- [Client Installation](../../operations/client-installation.md) and [API & Runtime Contracts](../../reference/contracts.md)
- [Developer Tooling](../../development/tooling.md) and [Tooling Reference](../../development/tooling-reference.md)
