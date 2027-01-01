# White labeling

A deployment can show its own name, logo, icon and colors on every Full and Lite web page. The original plan is in the
[design record](design.md), and [White Labeling](../../operations/white-labeling.md) explains how to use it.

## What changed for users

- Three settings brand either product: `NIXSTASIS_BRAND_NAME`, `NIXSTASIS_BRAND_TAGLINE` and `NIXSTASIS_BRAND_DIR`.
  `examples/brand` is a complete example.
- The brand covers page titles, navigation, tab icons, Full's sign-in page and alert email, and Lite's connection and
  terminal pages.
- Full's default palette takes the brand's name and colors. The other palettes and the highlights stay available.
- Every page of Full's operator UI and the Lite dashboard show "Powered by Nixstasis", linked to the project.

## How it fits in

- Full reads the settings when it starts, so prebuilt images need no rebuild. Lite applies them when it builds.
- Both products publish the folder unchanged at `/brand/` and stop with an error if a required file is missing or
  unreadable.
- The operator address is `PHX_HOST`, which can be any direct subdomain of `BASE_DOMAIN` that is not reserved. It is no
  longer fixed as `nixstasis.<base-domain>`.
- `LEASE_PREFIX` sets the start of the session names on Cloudflare's sign-in page for Lite devices.

## Also different without a custom brand

- Full shows its logo in its own colors in dark mode instead of inverting it.
- Lite shows "Nixstasis Lite" on one line, and its terminal follows the dashboard's dark colors.
- Alert email comes from `alerts@<base-domain>` instead of `alerts@nixstasis.local`.
- The page-loading bar uses the primary color, and the generated API is titled "JSON API".
- The unlinked Nixstasis icons and web manifest are gone.

## Not included

- Names on devices, settings, roles, headers and the FRPS dashboard keep their current form.
- Cloudflare's sign-in page for Lite is branded in Cloudflare.

## Tests

- `test/nixstasis/brand_test.exs` and `test/nixstasis_web/brand_test.exs` in `packages/server` cover the settings, pages,
  served files and email. `test/nixstasis/deployment_test.exs` covers the host rules.
- `test/brand.test.mjs` in `packages/lite` covers the build step, and `test/theme.test.mjs` compares the default colors with
  Full's. `test/broker.test.mjs` and `test/access.test.ts` cover the session prefix.
- `deploy/compose/scripts/check_proxy_claims.py` runs the gateway checks with a custom host.

## Related pages

- [Server Web](../../modules/server-web.md)
- [Gateway Caddy](../../modules/gateway-caddy.md)
- [Lite module](../../modules/lite.md)
