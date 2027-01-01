# White Labeling

Show your own name, logo, icon and colors instead of the Nixstasis brand. Full and Lite use the same three settings and
the same brand folder, and neither needs a source change. The only requirement is the
[attribution link](#keep-the-attribution-link).

## Settings

| Setting                   | What it sets                                                              | Default                         |
|---------------------------|---------------------------------------------------------------------------|---------------------------------|
| `NIXSTASIS_BRAND_NAME`    | The name in page titles, navigation, the sign-in page and alert email.    | `Nixstasis` or `Nixstasis Lite` |
| `NIXSTASIS_BRAND_TAGLINE` | The line under the name. A custom name has no tagline unless you set one. | `Atomic Coherence` on Full only |
| `NIXSTASIS_BRAND_DIR`     | The [brand folder](#create-the-brand-folder). Use an absolute path.       | `packages/server/priv/brand`    |

An empty value counts as unset. You can set the name without a folder, which keeps the Nixstasis logo and colors.

## Create the brand folder

From the repository root, copy the example, a fictional company called Acme Fleet, and replace its files:

```sh
sudo mkdir -p /etc/acme-fleet
sudo cp -R examples/brand /etc/acme-fleet/brand
```

| File          | Contents                                                                                                          |
|---------------|-------------------------------------------------------------------------------------------------------------------|
| `logo.svg`    | The logo, shown at 33 to 96 pixels next to the name. Make it roughly square and readable on light and dark pages. |
| `favicon.png` | The browser tab icon. Use a square PNG of at least 96 by 96 pixels.                                               |
| `theme.css`   | The [colors](#choose-colors). The file can be empty.                                                              |

All three files are required. Full does not start and Lite does not build when one is missing or unreadable, and the
error names it.

Everything in the folder is public, so keep other files out of it. Phoenix reads it as an unprivileged user in its
container, so make the files world-readable. The logo and icon can be any design that you have the right to use.

## Choose colors

`theme.css` replaces color tokens on `:root`. List only the ones you want to change. `light-dark(day, night)` sets both
modes:

```css
:root {
  --palette-primary: light-dark(#a3400f, #ffb27a);
  --color-primary: var(--palette-primary);
  --color-primary-content: light-dark(#ffffff, #2b1305);
}
```

| Token                                                                    | Used for                                                     | Used by                |
|--------------------------------------------------------------------------|--------------------------------------------------------------|------------------------|
| `--color-base-100`                                                       | Page background.                                             | Full, sign-in and Lite |
| `--color-base-200`                                                       | Navigation, sign-in background and hovered controls.         | Full, sign-in and Lite |
| `--color-base-300`                                                       | Borders, selected text, and some labels and buttons.         | Full, sign-in and Lite |
| `--color-base-content`                                                   | Text. Muted text is a lighter mix of it.                     | Full, sign-in and Lite |
| `--color-primary`                                                        | Buttons, links, focus outlines and the current page.         | Full, sign-in and Lite |
| `--palette-primary`                                                      | The "Palette default" choice in Settings. Match the primary. | Full                   |
| `--color-success`, `--color-warning`, `--color-error`                    | Status colors.                                               | Full and Lite          |
| `--color-secondary`, `--color-accent`, `--color-neutral`, `--color-info` | Supporting colors.                                           | Full                   |

Each token except the `base` and `palette` ones has a `-content` partner, such as `--color-primary-content`, for text on
that color.

- Give text a contrast of at least 4.5:1 against its background in both modes, as
  [WCAG 2.2 level AA](https://www.w3.org/TR/WCAG22/#contrast-minimum) requires. The example meets it.
- On Full, your colors replace the default palette, which then carries your brand name. Operators can still choose the
  other palettes, including High Contrast, and a highlight color.
- Lite has no palette menu, and its terminal always uses your dark colors.
- `theme.css` can also set other CSS, but selectors other than `:root` depend on markup that can change in any release.
  Put any font or image that it uses in the brand folder, because Lite blocks files from other sites. The sign-in page
  serves only the three required files.

## Brand Full

1. Set the values in the `.env` file for [Deployment](deployment.md):

   ```sh
   NIXSTASIS_BRAND_NAME=Acme Fleet
   NIXSTASIS_BRAND_TAGLINE=Every device, one view
   NIXSTASIS_BRAND_DIR=/etc/acme-fleet/brand
   ```

2. To use your own address, set `PHX_HOST` to a direct subdomain of `BASE_DOMAIN`, such as `fleet.acme.com`, in
   lowercase. The sign-in cookie covers only those names. `auth`, `frp-admin` and names starting with `atom-` or `tls-validate-` are reserved.
   Point DNS at the server.
3. Recreate the two services that use the brand:

   ```sh
   docker compose --env-file .env up -d nixstasis caddy
   ```

4. If you changed `PHX_HOST`, update every device that is already enrolled. It cannot report or open remote access until
   you do, so reach it another way. In its [configuration](client-installation.md#point-the-client-at-the-server), change
   the host in `api.url`, and in `frp.server_addr` if that names the old host. Then restart the poller, which reads the
   configuration only when it starts:

   ```sh
   sudo systemctl restart nixstasis-poll.service
   ```

   Keep the old DNS record until every device uses the new host.
5. Open the sign-in page, then the dashboard, in light and dark mode.

After you change a file in the folder, run `docker compose --env-file .env restart caddy`. Caddy reads the files when it
starts. Phoenix serves the new files at once. Browsers can keep the old logo, icon and colors of the sign-in page for up
to two hours.

## Brand Lite

Lite adds the brand when it builds, so build and deploy again after every change.

1. Create `packages/lite/.env`, which Git ignores. To use the shell instead, put `export` before each line:

   ```sh
   NIXSTASIS_BRAND_NAME="Acme Fleet"
   NIXSTASIS_BRAND_TAGLINE="Every device, one view"
   NIXSTASIS_BRAND_DIR=/etc/acme-fleet/brand
   ```

   Keep the brand folder outside `packages/lite/public`, or the build stops. Each build replaces `public/brand`.
2. Before the first deployment, set [`LEASE_PREFIX`](../reference/lite.md#worker-bindings) in `cloudflare.config.ts` to
   change the `nixstasis-lite-<id>` name that operators see when they sign in to a device. Opening the dashboard already
   creates sessions with this name. To change it later, first
   [retire every session](lite.md#change-the-tunnel-seed-zone-account-or-lease-prefix).
3. Build and deploy as in [Operate Nixstasis Lite](lite.md#supply-secrets-and-publish).
4. Brand the sign-in page in Cloudflare, which owns it. Set the organization name, logo and colors under
   [Access login page](https://developers.cloudflare.com/cloudflare-one/reusable-components/custom-pages/access-login-page/).

## Keep the attribution link

Every deployment must keep the "Powered by Nixstasis" link to `https://github.com/RobertDeRose/nixstasis`. Full shows it at
the bottom of every page of the operator UI and Lite at the bottom of the dashboard. No setting removes it. Do not hide it
with `theme.css`.

## What keeps the Nixstasis name

These names are not part of the web pages' brand and do not change:

- the `nixstasis` command, packages, systemd units, file paths and `nixstasis-support` account on devices. The support
  account also appears in SSH commands and in the header of Lite's terminal;
- `NIXSTASIS_*` settings, `nixstasis/*` roles, HTTP headers, cookies, and image, service, Worker and database names;
- the FRPS dashboard, which shows FRP's own brand.
