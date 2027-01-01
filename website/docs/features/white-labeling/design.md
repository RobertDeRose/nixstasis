# Design — White labeling

## Metadata

- Feature slug: `white-labeling`
- Design path: `website/docs/features/white-labeling/design.md`
- Implemented record: `website/docs/features/white-labeling/index.md`

## Feature Summary

An operator supplies a name, a tagline and one folder with a logo, an icon and a theme. Full and Lite then show that
brand on every web page. A "Powered by Nixstasis" link to the project remains.

## User Intent

- Full and Lite allow full customization at deployment: theme, logo, name and similar details.
- The documentation explains how, with a complete example.
- One thing stays: "Powered by Nixstasis", with Nixstasis linking to the GitHub repository.

## Goals

- Brand prebuilt Full images without rebuilding them.
- Use the same settings and the same folder for both products.
- Cover the pages outside the main application too: Full's sign-in page, and Lite's connection and terminal pages.
- Never mix brands. A folder without an icon or logo is an error, not a reason to show the Nixstasis one.

## Non-Goals

- Renaming anything on devices, or internal identifiers such as settings, roles, headers and image names.
- Changing the brand in the UI, or per operator or tenant.
- Custom page templates or layout changes.

## Requirements

### Functional Requirements

- `NIXSTASIS_BRAND_NAME`, `NIXSTASIS_BRAND_TAGLINE` and `NIXSTASIS_BRAND_DIR` have the same meaning in both products. Blank
  values count as unset, because Compose passes unset variables as empty strings.
- The folder holds `logo.svg`, `favicon.png` and `theme.css`. All are required, and the error names a missing one.
- The brand's theme replaces the default palette. Operators can still choose the other palettes and highlights on Full.
- Full's public address follows `PHX_HOST`.
- The attribution link appears on every page of Full's operator UI and on the Lite dashboard, at every screen size, with
  no setting to remove it.

### Quality Requirements

- The operator's text is escaped on every page.
- The default brand uses the same path as a custom one, so there is no separate branch to test.
- A new color token works in existing themes, because a theme holds only overrides.

## Existing Context

Both products hard-coded their name, logo and icon. Full kept its default colors in daisyUI themes and its other palettes
in `:root[data-palette]` rules. Lite copied the default palette into its own stylesheet, and its terminal repeated the
dark colors. AuthCrunch's sign-in page had no Nixstasis styling at all. Three Caddyfiles and the certificate check fixed
the operator host as `nixstasis.<base-domain>`, although `PHX_HOST` was already configurable.

## Proposed Design

### One folder, served unchanged

Both products publish the folder at `/brand/`. The Nixstasis brand is an ordinary brand folder at
`packages/server/priv/brand`, and `examples/brand` is a second one that the tests also use.

### Override by cascade

Defaults sit in a CSS layer: daisyUI already puts Full's there, and Lite's `theme.css` and the sign-in page's
`portal.css` declare one. A brand's `:root` rules have no layer, so they win whichever stylesheet loads first. Full's other
palettes and highlights use the more specific `:root[data-palette]` and `:root[data-highlight]`, so they still win over the
brand.

Scripts that need a color, such as charts and xterm.js, ask the browser to resolve the token. A theme can therefore use
any CSS color notation.

### Full

`Nixstasis.Brand` holds the settings, which `config/runtime.exs` reads at startup. `NixstasisWeb.Endpoint` serves the folder
and makes browsers revalidate it, because the files have no digest in their names. Compose mounts the folder read-only in
the Phoenix and Caddy containers.

The sign-in page gets the name, logo and icon through AuthCrunch's `ui` block. `caddy/portal.css` maps AuthCrunch's class
names to the theme tokens.

### Public address

Caddy routes `PHX_HOST` instead of a fixed name, and `Nixstasis.Deployment` approves that host for certificates. The
sign-in cookie and `check_domain` cover direct subdomains of `BASE_DOMAIN`, so Phoenix refuses to start with any other
host. It also refuses names that Caddy routes elsewhere.

### Lite

`brand.ts` is a Vite plugin. It checks the folder, copies it into the published files and replaces placeholders in the four
HTML pages. Scripts read the name from the page's `application-name` element, so the name is not compiled into them.

Session names appear on Cloudflare's sign-in page, so their prefix is a Worker setting, `LEASE_PREFIX`. It is separate
from the brand name because cleanup finds resources by this name, and a changed name would orphan open sessions.

## Architecture Consistency

### Invariants Preserved

- Caddy's trust boundary does not change. Only the host name in the operator route does.
- A Lite session's name is unique and exact, and readiness checks still require it on the sign-in page.

### New Decisions Introduced

- The logo is shown as supplied. Full no longer inverts it in dark mode, which would distort a brand's colors.
- The attribution is a requirement in the UI and the documentation. The repository has no license that states it.

## Documentation Impact

| Documentation concern      | Exact page                                                                                                                                                                                                   | Create or update | Planned change                                               |
|----------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|------------------|--------------------------------------------------------------|
| Usage / Operations         | `website/docs/operations/white-labeling.md`                                                                                                                                                                  | Create           | How to brand both products.                                  |
| Usage / Operations         | `website/docs/operations/index.md`, `website/docs/operations/deployment.md`, `website/docs/operations/lite.md`, `website/docs/operations/client-installation.md`, `website/docs/operations/health-checks.md` | Update           | Link to the guide and use the configured host.               |
| Reference                  | `website/docs/reference/deployment-configuration.md`, `website/docs/reference/lite.md`                                                                                                                       | Update           | Settings, `PHX_HOST` rules and `LEASE_PREFIX`.               |
| Architecture               | `website/docs/modules/server-web.md`, `website/docs/modules/gateway-caddy.md`, `website/docs/modules/lite.md`, `website/docs/repository-structure.md`, `website/docs/runtime-boundaries.md`                  | Update           | Where each product applies the brand.                        |
| Navigation                 | `website/sidebars.ts`                                                                                                                                                                                        | Update           | Add the guide under Operations.                              |
| Implemented Feature Record | `website/docs/features/white-labeling/index.md`                                                                                                                                                              | Create           | Describe delivered behavior and differences from the design. |

## Validation Strategy

- Server tests cover defaults, each setting, missing files, page content, served files, email and host rules.
- Lite tests cover defaults, escaping, published files, missing files, theme parity with Full and invalid prefixes.
- The Caddy boundary test runs with a host other than `nixstasis`.
- A browser check covers both brands in light and dark mode at desktop and phone widths, including the sign-in page.
- Tests check behavior and never match text in configuration files.

## Risks and Tradeoffs

- `theme.css` could hide the attribution. Only the documentation forbids it.
- `portal.css` depends on AuthCrunch's class names. Check the sign-in page when its pinned version changes.
- A brand can choose unreadable colors. The guide gives the contrast target, and Full keeps its High Contrast palette.

## Rejected Alternatives

- **Settings for each color.** They would duplicate the token list in two products and still not cover fonts.
- **Falling back to a default file for each missing one.** A branded site could then show a Nixstasis icon unnoticed.
- **Deriving Lite's session prefix from the brand name.** Renaming the brand would orphan open sessions.
- **A brand editor in the UI.** Deployment settings meet the need without storage, uploads or permissions.
