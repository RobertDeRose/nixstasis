# Nixstasis Mini

Mini connects the [Linux client](../client/README.md) to a Cloudflare Worker with a static dashboard and D1.
The default Nixstasis installation still uses Phoenix and FRP. Mini provides enrollment, identification
and time-limited web or native SSH access. The same client runs [registered Stary actions](../../website/docs/operations/mini.md#register-local-actions)
in Mini mode. Provisioning, periodic script discovery and the Full command queue remain Full features.

## Local checks

From the repository root, run `mise run mini:check` to install locked dependencies, check the code, run the tests
and build Mini. For dependencies alone, run `mise run mini:install`. The tests use a local Workers runtime, D1,
a test signing key and simulated Cloudflare API responses. Production secret bindings can stay empty for these tests.
To inspect the dashboard locally, run `npm run db:local` and `npm run dev` in this package after installing
the locked dependencies. Requests to the operator API require a valid Access assertion even during development.
Use an isolated development account for any integration that can create or remove Cloudflare resources.

## Documentation

- [Deploy Mini, enroll devices and open web or SSH access](../../website/docs/operations/mini.md)
- [Worker bindings, device configuration, APIs and identification hooks](../../website/docs/reference/mini.md)
- [Worker, dashboard and client architecture](../../website/docs/modules/mini.md)
