# Nixstasis Lite

Lite connects the [Linux client](../client/README.md) to a Cloudflare Worker with a static dashboard and D1.
The default Nixstasis installation still uses Phoenix and FRP. Lite provides enrollment, identification
and time-limited web, browser SSH or native SSH access. The same client runs [registered Stary actions](../../website/docs/operations/lite.md#register-local-actions)
in Lite mode. Provisioning, periodic script discovery and the Full command queue remain Full features.

[Native SSH](../../website/docs/operations/lite.md#connect-from-a-technician-machine) uses OpenSSH
and `cloudflared` with a temporary local key. Browser SSH uses the built-in terminal.

## Local checks

From the repository root, run `mise run lite:check` to install locked dependencies, check the code, run the tests
and build Lite. The checks include strict browser JavaScript type checking with `tsconfig.browser.json`.
For dependencies alone, run `mise run lite:install`. The tests use a local Workers runtime, D1,
a test signing key and simulated Cloudflare API responses. Production secret bindings can stay empty for these tests.
To inspect the dashboard locally, run `npm run db:local` and `npm run dev` in this package after installing
the locked dependencies. Requests to the operator API require a valid Access assertion even during development.
Use an isolated development account for any integration that can create or remove Cloudflare resources.

## Documentation

- [Deploy Lite, enroll devices and open web or SSH access](../../website/docs/operations/lite.md)
- [Worker bindings, device configuration, APIs and local actions](../../website/docs/reference/lite.md)
- [Your own name, logo and colors](../../website/docs/operations/white-labeling.md)
- [Worker, dashboard and client architecture](../../website/docs/modules/lite.md)
