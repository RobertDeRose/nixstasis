# Nixstasis Mini

## Purpose

A field technician can identify an unassigned device, check its label and reach its web UI through a browser.
Keep the Nixstasis Linux agent and make Mini an explicit deployment choice. Full retains its Phoenix and FRP
workflow. Mini uses a Worker, static assets, Access and D1. No shared wildcard key is needed for remote HTTPS.

## Device and operator boundaries

Registration binds a MAC, random proof and separate proposed runtime credential. An administrator confirms a
code derived from the local proof. Store hashes in D1 and support retry after approval without issuing another
credential. Keep machine endpoints separate from Access sign-in. For humans, verify the signed application
audience and issuer before mapping the operator to a scope. Neither a network match nor a button press changes
authorization. Product integrations can add factory verification before accepting an enrollment.

Mini enters a dedicated poll loop before script discovery or the general command handler starts. The agent
advertises typed local capabilities. A new capability needs a fixed request and acknowledgment contract,
bounded lifetime, local opt-in and a safe stop path. The Worker cannot supply a script, executable or origin.

## Identification and access

Use the authenticated button event to prioritize recently pressed devices for one minute. Maintain a single
light reservation per scope and bound every flash on the client. Device list, visit and detail views consume the
same action state. Only explicit technician confirmation adds a device to the visit.

A web lease has one operator, device, hostname and fixed expiry. Reserve atomically, checkpoint Cloudflare
resources, verify the exact Entra policy before publishing DNS, and return only the tunnel credential for
that lease. The connector uses a locally selected loopback service and validates the application audience.
The lifecycle must survive lost responses and partial creation. Remove DNS and disconnect the connector before
retiring the Access policy. Preserve an interrupted creation for a second reconciliation pass.

Full integration can reuse the connector contract at the heartbeat authorization boundary in
`packages/server/lib/nixstasis/monitoring.ex`. An SSH provider must preserve host verification and the existing
temporary SSH key authorization and revocation protocol. Keep the device and web lease permissions separate.

## Validation and documentation

Exercise registration retries, role checks, session races, cleanup retries, button ordering and flash timeouts
in isolation. Qualify Cockpit sign-in, WebSockets, copied links, network loss and teardown on an approved
Cloudflare zone, a Linux unit and both wired and cellular routers. Verify that a physical light stops after the
deadline and that button events are debounced.

`packages/mini/README.md` owns operator setup and the hardware contract. The existing pages
`website/docs/repository-structure.md`, `website/docs/modules/client-cli.md` and
`website/docs/modules/client-transport.md` describe package, command and wire boundaries.
