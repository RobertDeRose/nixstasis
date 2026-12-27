# Lite device connections

Lite devices keep one outbound connection to the Worker. Requests for access, actions and renames reach a connected
device almost at once, and an idle device uses a small fraction of the free Cloudflare limits that polling used. The
original plan is in the [design record](design.md).

## What changed for users

- Opening or stopping access, running an action and renaming a device no longer wait for the next poll.
- Revoking a device closes its connection, and the device stops any open session at once.
- A device without a connection behaves as before. It polls, by default every 30 seconds.

## How it fits in

- The Worker holds each device's WebSocket in its own Durable Object. It uses the connection to ask the device to check in.
- Every check-in takes the same path whether it arrives over the connection or over HTTP. The Worker verifies the credential,
  the approval and the operator's permissions each time. An open connection grants nothing by itself.
- The device stops access after 30 seconds without a new authorization, connected or not.
- A check-in that reports nothing new writes to D1 only to keep the device online: after two minutes when polling and after
  30 seconds over the connection.

## Running it

- The deployment includes a Durable Object class. Use the package's `deploy` script so that active sessions pick up new code and
  settings immediately.
- A Worker that wraps the Lite entry point must export `DeviceSocket` and forward `GET /api/v1/devices/{id}/socket`.
- The Worker and the client can be upgraded in either order. A device polls until both support connections.
- Set `poll.interval` to `30s` or remove it from devices that configure a shorter one.

## Not included

- Devices behind an `https` or `socks5h` proxy keep polling.
- The dashboard still refreshes on its own interval.
- A connected device reports local changes, such as a new SSH host key, within five minutes.
- A session or tracked job still checks in every few seconds and writes each time.
- If a push fails while the connection stays open, the device learns of the request at its next check-in. A queued
  action can expire first.

## Tests

- `packages/lite/test/checkin.test.ts` covers which check-ins write, and the rows written.
- `packages/lite/test/socket.test.ts` covers authentication, pushes, revocation, permission checks during a session, replaced
  connections, hibernation and failures.
- `internal/transport/lite_socket_test.go` in `packages/client` covers replies, timeouts, refusals and dead connections.
- `internal/lite/link_test.go` in `packages/client` covers intervals, fallback, reconnect delays and the limit on access without
  authorization. `connector_linux_test.go` runs a whole session over a socket.

## Related pages

- [Lite module](../../modules/lite.md)
- [Client Transport](../../modules/client-transport.md)
- [Operate Nixstasis Lite](../../operations/lite.md#plan-for-the-free-limits)
- [Lite reference](../../reference/lite.md#device-socket)
