# Nixstasis Mini

## Metadata

- Feature slug `nixstasis-mini`
- [Implemented record](index.md)

## Goals

Let a field technician identify an enrolled device, check its label and reach its web UI through a browser.
Allow authorized operators to start approved native SSH sessions. Keep the Linux client and make Mini an
explicit deployment choice.

## Non-Goals

Mini excludes remote script installation, periodic telemetry, provisioning, the Full command queue and factory identity verification.
Device integrations handle physical button debouncing.

## Decisions

Use a Worker, static assets, Access and D1. Keep the web origin on the device and issue credentials for
one tunnel per lease. This avoids sharing a wildcard private key with devices.

## Architecture Consistency

Reuse client identity storage, HTTPS transport and in-memory SSH authorization. Keep Full's Phoenix and
FRP workflow as the default. The [Mini module](../../modules/mini.md) owns its separate polling and
lease logic. The Worker and dashboard share a dependency-free operator contract.

### Device and operator boundaries

Registration binds a MAC, random proof and separate proposed runtime credential. An administrator confirms a
code derived from the local proof. Store hashes in D1. Bind approval to the proposed replacement token so a
retry can recover only that same token. Keep machine endpoints separate from Access sign-in. Verify the signed Access
assertion issuer and audience before mapping an operator to a scope. Network matches and button presses
give no additional permissions. Product integrations can add factory verification before accepting an enrollment.

Mini enters a dedicated poll loop before periodic script discovery or the general command handler starts. The agent
advertises typed local capabilities. A new capability needs a fixed request and acknowledgment contract,
bounded lifetime, local opt-in and a safe stop path. The Worker cannot supply a script, executable or origin.

### Local actions

The same client runs in Full or Mini mode. A device administrator selects local Stary files for the
[Actions menu](../../operations/mini.md#register-local-actions). Each selection names one preloaded action.
The Worker rechecks scope and claims a request once. A missing response leaves an uncertain result because
retrying a script can repeat a physical operation.

### Identification and access

Use the authenticated button event to prioritize recently pressed devices within the [highlight window](../../reference/mini.md#button).
Maintain a single light reservation per scope and bound every flash on the client. Device list, visit and detail views consume the
same action state. Only explicit technician confirmation adds a device to the visit.

A lease has one operator, device, hostname and fixed expiry. Match both Access subject and email to
identify the owner. Reserve the device atomically and save each Cloudflare resource ID. Verify the exact
Entra policy before publishing DNS and return only the tunnel credential for that lease.
The connector uses a locally selected loopback service and validates the application audience.
The lifecycle must survive lost responses and partial creation. Remove DNS and disconnect the connector before
retiring the Access policy. Preserve an interrupted creation for a second reconciliation pass.

Mini SSH uses a separate, opt-in operator permission, a dedicated loopback daemon and the existing
in-memory key authority. The technician helper creates a fresh key locally. An administrator pins the
independently verified device host key. The device confirms the exact operator key before the Worker
releases connection details. Web and SSH share one exclusive reservation per device. A missing grant
withdraws authorization without depending on another command or a running queue. A host key change
invalidates the SSH reservation even if the original key reappears.

## Validation

- With local D1 and simulated Cloudflare responses, exercise enrollment retries and token substitution, scope
  and role changes, competing web and SSH requests, owner-only disclosure, interrupted creation and cleanup retries.
  Check button ordering, duplicate events and flash acknowledgment.
- Exercise the agent with malformed, missing and expired grants, a stalled heartbeat and a stopped connector.
  Check the light cutoff, host key changes, exact SSH key lookup and revocation. Test the technician helper's
  zone and key checks and verify the packaged daemon, wrapper and socket selection on Linux.
- For live qualification, use an approved Cloudflare zone and a Linux device behind wired and cellular routers.
  Check Cockpit sign-in, WebSockets, copied links, button debouncing and the physical light cutoff. Connect with
  native SSH, verify the host pin and test denial for a different key. Check web and SSH teardown after manual
  stop, expiry and network loss, including removal of temporary access and provider resources.

## Documentation

- `AGENTS.md`, `README.md`, `packages/client/README.md` and `packages/mini/README.md` map deployment
  choices, package responsibilities and local checks.
- `website/docs/README.mdx`, `website/docs/architecture.md` and `website/docs/data-flow.md` introduce
  Mini and describe the enrollment and lease sequence.
- `website/sidebars.ts` and `website/docs/operations/index.md` provide navigation.
- `website/docs/operations/mini.md` covers deployment, enrollment, identification, access and recovery.
  `website/docs/reference/mini.md` defines configuration, APIs, hooks, states and limits.
- `website/docs/features/nixstasis-mini/index.md` describes the delivered behavior.
- `website/docs/repository-structure.md`, `website/docs/modules/index.md`, `website/docs/modules/mini.md`,
  `website/docs/modules/client-cli.md`, `website/docs/modules/client-identity.md`,
  `website/docs/modules/client-frp-manager.md` and `website/docs/modules/client-transport.md` map the Worker
  and agent.
- `website/docs/operations/client-installation.md`, `website/docs/runtime-boundaries.md` and
  `website/docs/reference/contracts.md` cover installation, connector isolation and SSH authorization.
- `website/docs/development/tooling.md` and `website/docs/development/tooling-reference.md` describe local checks.
