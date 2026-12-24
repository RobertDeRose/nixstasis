# Nixstasis Lite

## Metadata

- Feature slug `nixstasis-mini`
- [Implemented record](index.md)

## Goals

Let a field technician identify an enrolled device, check its label and reach its web UI through a browser.
Allow authorized operators to start approved browser and native SSH sessions. Keep the Linux client and make Lite an
explicit deployment choice.

## Non-Goals

Lite excludes remote script installation, periodic telemetry, provisioning, the Full command queue and factory identity verification.
Device integrations handle physical button debouncing.

## Decisions

Use a Worker, static assets, Access and D1. Keep the web origin on the device and issue credentials for
one tunnel per lease. This avoids sharing a wildcard private key with devices.

## Architecture Consistency

Reuse client identity storage, HTTPS transport and in-memory SSH authorization. Keep Full's Phoenix and
FRP workflow as the default. The [Lite module](../../modules/lite.md) owns its separate polling and
lease logic. The Worker and dashboard share a dependency-free operator contract.

### Device and operator boundaries

Registration binds a MAC, random proof and separate proposed runtime credential. An administrator confirms a
code derived from the local proof. Store hashes in D1. Bind approval to the proposed replacement token so a
retry can recover only that same token. Keep machine endpoints separate from Access sign-in. Verify the signed Access
assertion issuer and audience before mapping an operator to a scope. Network matches and button presses
give no additional permissions. Product integrations can add factory verification before accepting an enrollment.

Lite enters a dedicated poll loop before periodic script discovery or the general command handler starts. The agent
advertises typed local capabilities. A new capability needs a fixed request and acknowledgment contract,
bounded lifetime, local opt-in and a safe stop path. The Worker cannot supply a script, executable or origin.

### Device names

Allow operators to set or clear a shared display name for approved devices in their scope.
Keep the override separate from the reported label, enrollment identity and connection hostname.
Only an explicit save while the device advertises `display-name-v1` queues a change. Compare the name
and opt-in revision at save time so a dashboard-only edit cannot silently become a device update.
Use a revision to associate results with the latest edit.
A device administrator chooses the local handler. It must be safe to repeat after a lost response
or restart. Removing the capability cancels pending delivery.

### Local actions

The same client runs in Full or Lite mode. A device administrator selects local Stary files for the
[action registry](../../operations/lite.md#register-local-actions). Each selection names one preloaded action.
The Worker rechecks scope and claims a request once. A missing response leaves an uncertain result because
retrying a script can repeat a physical operation.

Separate launch from completion for long jobs. Bind local status to a persistent request ID and
resume observation across restarts. Persist the request before launch. Use the existing heartbeat
for bounded progress and final results. Offer new work only after final delivery and durable cleanup. Display a measured percentage only when the device supplies one. Do not infer success
from a full bar or estimate progress from elapsed time. Keep the service journal local and show recent requests only in the approved scope.

Group advertised choices by action ID and label on Devices. Let technicians check eligible devices
and review the exact targets before dispatch. Keep visit membership separate. Invalidate a review
when an identity, registration or eligibility changes. Check the operator and the displayed device
identity again when reserving each slot. Use bounded parallel requests with the
individual catalog revisions and report unconfirmed requests separately.

Read current and retained results together for Activity so a later request cannot hide a recent
failure. Filter by the current approval and scope on every read. Use the same outcome labels in
the activity list and on individual devices. Keep the visit list independent of action history.

### Identification and access

Show the source IP and interface of the device's Lite connection to operators in its scope.
Keep the daily public address digest separate for the shared network badge. Encrypt the reported
interface and IP in D1 and bind them to the device and heartbeat.
Hide it when the device goes offline and clear the stored value on rejection or scheduled cleanup.
Use the address for identification and search only. Keep access behind a lease.

Use the authenticated button event to prioritize recently pressed devices within the [highlight window](../../reference/lite.md#button).
Allow the client to mark one action as `quick` for direct access on the list and detail page. Put other
actions in the detail menu. The same request and authorization rules apply to both. An LED helper owns
its own cutoff. Keep the visit toggle available on each device row regardless of the last action or
button event. Only explicit technician confirmation adds a device to the visit.
Persist the review list in D1 per verified Access subject and scope. Apply edits to individual
memberships so concurrent changes to other devices survive. Keep bulk targets and Undo local
to the browser tab.

A lease has one operator, device, hostname and renewable expiry. Match both Access subject and email to
identify the owner. Reserve the device atomically and save each Cloudflare resource ID. Verify the exact
Entra policy before publishing DNS and return only the tunnel credential for that lease.
The connector uses a locally selected loopback service and validates the application audience.
Allow a local TLS name per HTTPS origin while preserving the lease hostname for HTTP routing.
Use the dedicated connector's request and stream metrics for renewal. Require a fresh authorization
and a matching active lease. Keep the same connector and keys so renewal preserves open streams.
The lifecycle must survive lost responses and partial creation. Remove DNS and disconnect the connector before
retiring the Access policy. Preserve an interrupted creation for a second reconciliation pass.

Lite SSH uses a separate, opt-in operator permission, a dedicated loopback daemon and the existing
in-memory key authority. For native SSH, the operator generates a temporary local key pair and submits
only the public key. The dashboard provides an OpenSSH command with the verified host key and an
Access proxy. The operator stops the reservation after disconnecting. For browser SSH the poller
holds a disposable key in memory. The xterm.js page obtains a short-lived ticket from the Worker and
connects over the Access-protected tunnel to a single shell on the dedicated daemon. An administrator pins the
independently verified device host key. The device confirms the exact operator key before the Worker
releases connection details. Web and SSH share one exclusive reservation per device. A missing grant
withdraws authorization without depending on another command or a running queue. A host key change
invalidates the SSH reservation even if the original key reappears.

## Validation

- With local D1 and simulated Cloudflare responses, exercise enrollment retries and token substitution, scope
  and role changes, competing web and SSH requests, owner-only disclosure, interrupted creation and cleanup retries.
  Check button ordering, duplicate events and action acknowledgment.
- Check that bulk actions exclude unavailable devices, preserve visit membership, revalidate changed
  registrations and report individual failures without sending duplicate requests.
- Exercise the agent with malformed, missing and expired grants, a stalled heartbeat and a stopped connector.
  Check local script permissions, host key changes, exact SSH key lookup and revocation. Test the native command
  with mismatched lease IDs and pins. Verify the packaged daemon, wrapper and socket selection on Linux.
- For live qualification, use an approved Cloudflare zone and a Linux device behind wired and cellular routers.
  Check Cockpit sign-in, WebSockets, copied links, button debouncing and any configured LED helper's cutoff. Connect with
  native SSH and xterm.js. Verify the host pin, key rotation, terminal resize and rejection of a second tab.
  Check denial for a different key. Check web and SSH teardown after manual
  stop, expiry and network loss, including removal of temporary access and provider resources.

## Documentation

- `AGENTS.md`, `README.md`, `packages/client/README.md` and `packages/lite/README.md` map deployment
  choices, package responsibilities and local checks.
- `website/docs/README.mdx`, `website/docs/architecture.md` and `website/docs/data-flow.md` introduce
  Lite and describe the enrollment and lease sequence.
- `website/sidebars.ts` and `website/docs/operations/index.md` provide navigation.
- `website/docs/operations/lite.md` covers deployment, enrollment, identification, access and recovery.
  `website/docs/reference/lite.md` defines configuration, APIs, local actions, states and limits.
- `website/docs/features/nixstasis-mini/index.md` describes the delivered behavior.
- `website/docs/repository-structure.md`, `website/docs/modules/index.md`, `website/docs/modules/lite.md`,
  `website/docs/modules/client-cli.md`, `website/docs/modules/client-identity.md`,
  `website/docs/modules/client-frp-manager.md` and `website/docs/modules/client-transport.md` map the Worker
  and agent.
- `website/docs/operations/client-installation.md`, `website/docs/runtime-boundaries.md` and
  `website/docs/reference/contracts.md` cover installation, connector isolation and SSH authorization.
- `website/docs/development/tooling.md` and `website/docs/development/tooling-reference.md` describe local checks.
