# Project Structure

Full deploys the Phoenix server and gateway. [Lite](modules/lite.md) deploys a Worker and dashboard.
Both use the same Go client.

## Root

| Path                                              | Contents                                                                                                                     |
|---------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------|
| `packages/server`                                 | The server, written in Elixir with Phoenix.                                                                                  |
| `packages/client`                                 | The client that runs on each device, written in Go.                                                                          |
| `packages/lite`                                   | The optional Cloudflare Worker, D1 schema and technician dashboard.                                                          |
| `packages/caddy`                                  | The Caddy image with the AuthCrunch plugin.                                                                                  |
| `packages/frp`                                    | The FRPS image, the pinned FRP download script, and the FRPS config renderer.                                                |
| `packages/shared/e2e_log_viewer`                  | The E2E log viewer shared by the static report export and LiveDashboard.                                                     |
| `deploy/compose`                                  | The Full deployment includes the Compose file, Caddyfiles, `frps.toml`, environment templates, and validation scripts.       |
| `examples/brand`                                  | An example brand folder for [white labeling](operations/white-labeling.md) Full or Lite.                                     |
| `website`                                         | The Docusaurus site: `docs/` holds the content, `sidebars.ts` the navigation, and `src/` the styles, fonts, and client code. |
| `site`                                            | The product page at the GitHub Pages root, the brand tokens it shares with the docs, and the share image both sites use.     |
| `scripts`                                         | Release checks, GitHub Pages deployment setup and local site preview.                                                        |
| `.github/workflows`                               | Validation, release, image build, E2E report, and GitHub Pages workflows.                                                    |
| `mise.toml`, `hk.pkl`, `cog.toml`, `package.json` | Tool versions and tasks, Git hooks and checks, changelog and commit rules.                                                   |
| `flake.nix`                                       | The Nix package for the client.                                                                                              |
| `prod.env`                                        | Production version pins used by release and image workflows.                                                                 |
| `AGENTS.md`                                       | Instructions for automated agents.                                                                                           |

## Server: `packages/server`

| Path                       | Contents                                                                                                                                 |
|----------------------------|------------------------------------------------------------------------------------------------------------------------------------------|
| `lib/nixstasis/`           | Context modules such as `devices.ex` and `scripts.ex`, the Ash domain in `domain.ex`, and their resources and helpers in subdirectories. |
| `lib/nixstasis_web/`       | The router, endpoint, controllers, LiveViews, components, channels, plugs, and LiveDashboard pages.                                      |
| `lib/mix/tasks/`           | Custom Mix tasks, such as `db.ensure` and `e2e.export_static`.                                                                           |
| `priv/repo/migrations/`    | Database migrations.                                                                                                                     |
| `priv/brand/`              | The default brand: logo, icon and theme, also used by Lite and the sign-in page.                                                         |
| `priv/static/openapi.yaml` | The generated Ash JSON:API specification.                                                                                                |
| `config/`                  | Compile-time and runtime configuration.                                                                                                  |
| `Dockerfile`, `mise.toml`  | The release image and the pinned Elixir and Erlang versions.                                                                             |

## Client: `packages/client`

| Path                      | Contents                                                                                                                                                                    |
|---------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `cmd/nixstasis/`          | The Cobra command tree.                                                                                                                                                     |
| `internal/`               | `actionjob`, `config`, `durable`, `identity`, `transport`, `lite`, `telemetry`, `inventory`, `script`, `commands`, `commandpolicy`, `sshauth`, `frp`, `logging`, and `e2e`. |
| `scripts/e2e/`            | The E2E entrypoints, journeys, and scaffolding.                                                                                                                             |
| `scripts/mock_api/`       | A mock server API for client tests.                                                                                                                                         |
| `build/`                  | Packaging: the installed file tree with systemd units and templates, plus packaging scripts.                                                                                |
| `Dockerfile`, `mise.toml` | The device simulator image, and the Go toolchain and client tasks.                                                                                                          |

## Lite (`packages/lite`)

| Path                                     | Contents                                                                           |
|------------------------------------------|------------------------------------------------------------------------------------|
| `src/`                                   | Worker handlers, Cloudflare resource management and shared operator contracts.     |
| `dashboard.js`, `dashboard/`             | Browser entry point, requests, state, controls and views.                          |
| `index.html`, `dashboard.css`, `public/` | Dashboard markup, styles, initial theme and static response headers.               |
| `brand.ts`, `theme.css`                  | Build step that applies the brand, and the default color tokens.                   |
| `connect/`                               | Browser handoff and readiness checks for a requested reservation.                  |
| `terminal/`                              | Browser SSH terminal and touch controls.                                           |
| `photo/`                                 | Isolated callback for Microsoft sign-in.                                           |
| `scripts/sync-profile.mjs`               | Manual import or removal of a Graph profile.                                       |
| `migrations/`                            | D1 schema for devices, icons, access, events, actions, profiles, Review and audit. |
| `examples/`                              | Stary scripts for device-registered actions.                                       |
| `test/`                                  | Worker and dashboard tests plus Node tests for the broker, profiles and theme.     |
| `cloudflare.config.ts`                   | Worker entry point, assets, bindings, preview settings and cleanup schedule.       |

Each package's architecture is described in the [Module Reference](modules/index.md).
