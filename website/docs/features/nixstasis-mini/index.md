# Nixstasis Mini

Field technicians can identify a device, open its web UI and, with separate permission, connect with native SSH.
Mini pairs the Linux client with a Cloudflare Worker and a browser dashboard. Full remains the default deployment.
The original plan is in the [design record](design.md).

## What changed for users

- An administrator checks the MAC and the device's pairing code before admitting it to their scope.
- A button press prioritizes a device in the list. Technicians can flash one light per scope and use
  **Found it** to record a device in the current browser tab's visit.
- The **Actions** menu lists [local Stary actions](../../operations/mini.md#register-local-actions)
  advertised by the device. The dedicated light control still supports stopping an active indication.
- One operator can reserve a device for web or SSH access. Only the owner gets connection details after
  the device connects and the Access sign-in page is available. SSH also requires a pinned host key
  and confirmation of the technician's temporary public key.

## How it fits in

The Worker verifies Cloudflare Access identities and stores enrollment, reservations and audit events in D1.
The client runs a separate Mini poll loop. A withdrawn grant stops the connector and removes temporary SSH
authorization. Local timers enforce [access and identification limits](../../reference/mini.md#polling-and-leases)
even if polling stalls.

## Differences from the design

The implementation makes the following failure and access rules explicit.

- The Worker checks the configured web path or SSH root before offering a connection. The SSH helper
  signs in to Access at the explicit HTTPS root before launching OpenSSH.
- An SSH heartbeat timeout immediately stops the connector and withdraws the key. A non-network heartbeat
  error stops the connector and the light immediately.
- Losing `cloudflare-web-v1` permanently cancels the web lease even if the capability returns.
- Both the Access subject and email must match the owner. Scoped administrators can stop another
  operator's session without receiving connection details.

## Running it

Follow [Operate Nixstasis Mini](../../operations/mini.md) for Worker deployment, device setup, identification,
native SSH and recovery. See the [Mini reference](../../reference/mini.md) for bindings and API contracts.

## Not included

Mini omits remote script installation, provisioning and the Full command queue. A pairing code proves possession of
the pending enrollment. Device integrations handle factory identity verification and button debouncing.

## Tests

- `mise run mini:check` runs the tests under `packages/mini/test/`. Worker tests exercise local D1
  and `access.test.ts` checks login redirects and web paths. `dashboard.test.ts` covers browser decisions and response validation. Node runs
  `broker.test.mjs` with simulated Cloudflare calls and `ssh-helper.test.mjs` for the technician helper.
- Under `packages/client/cmd/nixstasis`, `register_test.go` covers Mini enrollment retries and MAC checks.
  `pairing_code_test.go` and `button_pressed_test.go` exercise the local commands. `poll_test.go` checks
  the shared poll interval. Under `packages/client`, `internal/mini` and `internal/transport` test the
  Mini poll loop, grants, light timers, connector shutdown and SSH authorization.
- `packages/client/build/tests/native_packaging_test.sh` checks the daemon, wrapper and socket selection
  on Linux.
- Live Access, network and hardware checks are separate [deployment tests](design.md#validation).

## Related pages

- [Project Structure](../../repository-structure.md) and [Runtime Boundaries](../../runtime-boundaries.md)
- [Module Reference](../../modules/index.md), [Nixstasis Mini](../../modules/mini.md),
  [Client CLI](../../modules/client-cli.md) and [Client Transport](../../modules/client-transport.md)
- [Client Installation](../../operations/client-installation.md) and [API & Runtime Contracts](../../reference/contracts.md)
- [Developer Tooling](../../development/tooling.md) and [Tooling Reference](../../development/tooling-reference.md)
