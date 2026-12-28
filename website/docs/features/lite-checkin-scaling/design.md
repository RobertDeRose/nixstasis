# Design — Lite device connections

## Metadata

- Feature slug: `lite-checkin-scaling`
- Design path: `website/docs/features/lite-checkin-scaling/design.md`
- Implemented record: `website/docs/features/lite-checkin-scaling/index.md`

## Feature Summary

Each Lite device holds one outbound WebSocket to the Worker. The Worker uses it to ask the device to check in as soon as
an operator requests something. An idle device then checks in every five minutes instead of every few seconds, and a
check-in that changes nothing writes nothing to D1. HTTP polling remains as the fallback. The Worker also publishes a
spare session for each operator who has the dashboard open, so that opening a device does not wait for Cloudflare.

## User Intent

- Hold hundreds of devices in one free Cloudflare account. Polling every 15 seconds limits it to 17.
- Push remote access, actions, renames and revocation to the device immediately.
- Keep HTTP polling as the fallback, every 30 seconds when idle. Keep the existing caps for a lease, a failure and a
  tracked job.
- Do not weaken security. An open socket alone never counts as renewed authorization.
- Open a device without waiting for Cloudflare to publish a new sign-in page, which takes 10 to 50 seconds.
- Rejected: a server-directed 60-second check-in with a longer action pickup window. The push makes both unnecessary.

## Goals

- An idle connected device costs about 15 billed requests and 288 D1 rows written per day.
- Operator requests reach a connected device in about one round trip.
- A device without a socket keeps every capability that it has today.
- An operator with a spare session waits only for the device's connector.

## Non-Goals

- Pushing updates to the dashboard. It keeps its own refresh interval.
- Changing the Full client, server or polling interval.
- Reducing writes during a lease or a tracked job.

## Requirements

### Functional Requirements

- Authenticate every check-in, including one that writes nothing.
- Write at once when a reported value, the public address or the uplink changes, and for name results, icons and every
  check-in while the device has a lease. Otherwise refresh `last_seen` after two minutes when polling and after 30
  seconds over the socket.
- Accept the same report over the socket as over HTTP and return the same decision.
- Push after a lease becomes available or closes, an action is queued, or a device rename is saved. The operator's request
  does not wait for the push. Repeat a push that fails or takes longer than five seconds, at most twice.
- Push again when cleanup clears a browser terminal key, because only a new report from the device can restore it.
- Close the socket when an administrator revokes the device. The client stops access without waiting for a timer.
- Return to polling when the socket is lost. Reconnect with backoff and jitter.
- Keep one spare session per operator and route while the operator uses the dashboard. Open a device without one as before.

### Quality Requirements

- Keep the online window at six minutes with room for one late check-in.
- Do not store connection state in Durable Object storage or D1.

### Compatibility and Migration Requirements

- The heartbeat request and response do not change, so either side can be upgraded first. Without a matching peer, a
  device polls.
- The deployment gains its first Durable Object class.

## Existing Context

`heartbeat` ran one `UPDATE` per check-in. That statement authenticated the device, refreshed `last_seen`, stored the
report and guarded the icon mutation through `changes()`. The [Lite module](../../modules/lite.md) describes the
separation between a report, the grant it returns and local enforcement in the client. This design keeps that separation.

## Proposed Design

### A push carries no authority

The Worker sends `{"wake":true}`. The device answers with an ordinary report, and the reply to that report carries the
grant, action or rename. There is one place that authorizes a device and one format for its decisions, whichever way
the report travels. The client measures the 30-second loss limit from the moment it sends a report, so neither a wake,
a ping nor an open socket extends access.

### One Durable Object per device

`DeviceSocket` is addressed by the device ID and holds that device's only socket. A reconnect closes the previous one.
An operator request reaches exactly one object, and one failing or busy object cannot delay another device. A push
costs the same as it would with one object per site, which would add routing between sockets and a shared bottleneck.

The object uses the WebSocket Hibernation API and no storage. The socket's attachment holds the device ID, the digest
of the runtime credential and the public address from the upgrade request. Each check-in rechecks that digest and the
approval in D1.

### Protocol

`GET /api/v1/devices/{id}/socket` upgrades with the runtime credential and the same approval check as a heartbeat.

| Message                      | Direction | Meaning                                                                                |
|------------------------------|-----------|----------------------------------------------------------------------------------------|
| Heartbeat request body       | Device    | A report. The device sends one at a time.                                              |
| `{"data":{…}}`               | Worker    | The reply, identical to an HTTP 200 body.                                              |
| `{"error":"…","status":503}` | Worker    | The report failed. The socket stays open.                                              |
| `{"wake":true}`              | Worker    | Check in now.                                                                          |
| Close code `4403`            | Worker    | The device is not approved. The client treats it as HTTP 403 and stops access at once. |

Replies need no request IDs. The client closes the socket when a report times out, so a late reply cannot be matched to
a later report. It also closes the socket on a reply that it did not request.

### Online status

A connected device checks in every five minutes and `online` still means seen within six. That is one row written per
check-in, or 288 per day. Asking the objects instead would cost a request per device on every dashboard refresh.
An open socket does not count as online, because a device that lost power can leave one behind.

### Skipping writes

A check-in first reads the row that matches the device ID, approval and credential digest. A missing row is HTTP 403.
If the stored values match the report, the device has no lease and `last_seen` is recent, that row answers the check-in.
Otherwise the original `UPDATE` runs, including its own authentication and conditional columns.

A skipped check-in still restarts the device's idle interval. The age that counts as recent plus the longest interval must
therefore stay inside the six-minute online window. Polling allows two minutes and waits at most three. The
socket allows 30 seconds and waits five minutes.

The stored uplink uses a random IV and is bound to `last_seen`, so ciphertexts never match. The Worker decrypts the
stored value and compares it with the report. The daily digest of the public address changes once a day, which causes
one write.

### Client

The poll loop stays the only owner of session state. A separate goroutine opens sockets and hands each one to the loop,
which reports at once to pick up anything it missed. The loop then waits for a wake, a lost socket, local work or the
idle interval. Protocol pings every 30 seconds detect a dead connection within 75 seconds. They are free and do not
wake the object.

A lost socket makes the device check in over HTTP immediately and poll until it reconnects. The first retry waits a
random time of up to about 30 seconds. The range doubles after each failure up to ten minutes and starts again after a
connection has lasted a minute.

### Spare sessions

A spare is a `leases` row without a device. Creation, cleanup, retries and the sweep are the same as for any session. The
device list request starts missing spares in the background, which covers the first visit, the replacement of a used
spare and its expiry without a schedule. A partial unique index allows one spare per Access subject, email and route.

The Access policy names the operator from the start, exactly as for a session on request. Opening a device therefore
changes nothing at Cloudflare. It assigns the row to the device in one conditional update that repeats every check of a
new reservation. Each session is used once and then retired, so an earlier sign-in never carries over to another device.

A spare lasts 12 hours, which covers a working day. A deployment keeps at most 20, because the account shares one limit
for Access applications. A failed spare keeps its row until cleanup finishes and so delays the next attempt. The sweep
gives devices and spares one slot each while both are waiting, and every attempt moves a lease to the back of its queue.
Failing devices therefore cannot block expired spares, and many expired spares cannot delay a device.

### Free limits

| Exhausted                           | Behavior                                                                                                                                  |
|-------------------------------------|-------------------------------------------------------------------------------------------------------------------------------------------|
| Durable Object requests or duration | Upgrades and pushes fail. Devices poll over HTTP. Beyond about 30 devices, polling for a whole day also exceeds the Worker request limit. |
| Worker requests                     | HTTP polling, the dashboard and new sockets fail. Sockets that are already open keep working.                                             |
| D1 rows written or read             | Check-ins fail with status 503. The socket stays open, so retries do not use Worker requests.                                             |

The client stops a connector whenever it cannot renew authorization in time. Exhausting a limit never extends access.

### Configuration changes

An active object can keep running the previous version, with the previous operator map, for up to five minutes after a
deployment. The package's `deploy` script therefore applies code updates immediately. That resets only objects that are
running, such as those with a lease. Hibernating sockets stay connected. The scheduled sweep, which always runs the
current version, also withdraws unauthorized leases and wakes their devices.

## Architecture Consistency

### Existing Patterns Reused

- The authenticated update and its `changes()` guards, the lease lifecycle, the sweep and the client's loss watchdog.
- `gorilla/websocket`, which the browser terminal already uses.

### Invariants Preserved

- Every grant follows a fresh check of the approval, the owner's scope and SSH permission.
- A lease check-in always writes `last_seen`, so readiness still expires after 30 seconds.
- One Access application, tunnel and hostname per reservation, for one person, never reused.
- Terminal keys, action revisions and lease retry limits keep their replay rules.

### New Decisions Introduced

- One Durable Object per device, used only for its socket.
- The Worker pushes a request to check in and never pushes a decision.
- Spare sessions belong to one operator.

### Architecture Documentation Changes

The Lite module page gains the socket, the push, the write rule and spare sessions.

## Operational Considerations

The free plan allows only SQLite-backed Durable Object classes. The class is declared in `exports` in
`cloudflare.config.ts`. A Worker that wraps `src/index.ts` must export `DeviceSocket` and forward the upgrade route.

## Documentation Impact

| Documentation concern      | Exact page                                            | Create or update | Planned change                                       |
|----------------------------|-------------------------------------------------------|------------------|------------------------------------------------------|
| Architecture               | `website/docs/modules/lite.md`                        | Update           | Socket, push, skipped writes and spare sessions.     |
| Architecture               | `website/docs/modules/client-transport.md`            | Update           | Socket method and boundaries.                        |
| Usage / Operations         | `website/docs/operations/lite.md`                     | Update           | Deployment, limits, recovery and spare sessions.     |
| Reference                  | `website/docs/reference/lite.md`                      | Update           | Binding, socket, intervals and spare sessions.       |
| Implemented Feature Record | `website/docs/features/lite-checkin-scaling/index.md` | Create           | Delivered behavior and differences from this design. |

## Validation Strategy

- Worker tests against local D1 and Durable Objects cover each write rule, rows written per check-in, upgrade
  authentication, pushes, revocation and permission checks during a lease.
- Worker tests cover who can use a spare, the checks on opening, parallel requests, expiry, lost permission, failures and the limit.
- Client tests with fake time cover the intervals, fallback, reconnect delays, timeouts, revocation and the loss limit.
- `mise run lite:check`, the client test suite and `mise run check`.

## Implementation Decomposition

1. Skip unchanged writes.
2. Add the socket and pushes to the Worker.
3. Connect the client and lengthen the polling fallback.
4. Prepare spare sessions.

## Risks and Tradeoffs

- A connected device reports local changes, such as a new SSH host key, within five minutes instead of 30 seconds.
- If a push and its two retries fail while the socket stays open, the device learns of the request at its next check-in.
  A queued action can expire first. Checking in within the 90-second pickup window instead would more than triple the
  cost of an idle device.
- A device that an operator opens before the spare is published can still take about a minute. This affects the first device
  after loading the dashboard and the next one after using a spare.

## Rejected Alternatives

- **Send only pushes over the socket and report over HTTP.** Simpler, but a lease or tracked job would still spend
  hundreds of Worker requests per hour, and the dashboard shares that limit.
- **Push the grant itself.** This would add a second path that authorizes access, without a report to bind it to.
- **Compare a digest column for the network.** This needs a schema change to avoid one small decryption.
- **Share spare sessions between operators and add the person on opening.** This needs fewer sessions, but Cloudflare
  takes 2 to 10 seconds to apply the change and offers no public sign that it has. Someone could reach a refusal page.
- **Use one permanent Access application.** A sign-in for one device would then be valid for every other one.
