# Nixstasis Mini

Field technicians can identify a device, open its web UI and, with separate permission, connect with native SSH.
Mini pairs the Linux client with a Cloudflare Worker and a browser dashboard. Full remains the default deployment.
The original plan is in the [design record](design.md).

## What changed for users

- An administrator checks the MAC and the device's pairing code before admitting it to their scope.
- A button press puts the device near the top of the list for one minute. A technician can flash one light per
  scope for up to ten seconds. **Found it** records the device in the current browser tab's visit.
- One operator can reserve a device for web or SSH access for up to ten minutes. Only the owner gets connection
  details, and only after the device confirms readiness. SSH also requires a pinned host key and confirmation
  of the technician's temporary public key.

## How it fits in

The Worker verifies Cloudflare Access identities and stores enrollment, reservations and audit events in D1.
The client runs a separate Mini poll loop. A withdrawn grant stops the connector and removes any temporary SSH
authorization. Local timers enforce expiry and a 30-second limit on lost authorization even if polling stalls.

## Running it

Follow `packages/mini/README.md` for Worker bindings, device setup, hardware hooks and the technician SSH helper.
Install `cloudflared` separately. Enable the dedicated loopback SSH service only on devices that need it.

## Not included

Mini omits Stary execution, provisioning and the Full command queue. The pairing code links an approval to a
pending enrollment. Factory identity verification and physical button debouncing belong to the device integration.

## Tests

`mise run mini:check` covers the Worker with local D1, simulated provider calls and the technician helper.
Under `packages/client`, Go tests in `internal/mini` and `internal/transport` exercise grant validation, light timers,
connector shutdown and SSH authorization. Live Access, network and hardware checks are separate deployment tests.

## Related pages

- [Project Structure](../../repository-structure.md) and [Runtime Boundaries](../../runtime-boundaries.md)
- [Module Reference](../../modules/index.md), [Nixstasis Mini](../../modules/mini.md),
  [Client CLI](../../modules/client-cli.md) and [Client Transport](../../modules/client-transport.md)
- [Client Installation](../../operations/client-installation.md) and [API & Runtime Contracts](../../reference/contracts.md)
- [Developer Tooling](../../development/tooling.md) and [Tooling Reference](../../development/tooling-reference.md)
