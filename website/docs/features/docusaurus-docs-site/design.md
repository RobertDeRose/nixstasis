# Design — Docusaurus Documentation Site

## Metadata

- Feature slug: `docusaurus-docs-site`
- Design path: `website/docs/features/docusaurus-docs-site/design.md`
- Implemented record: `website/docs/features/docusaurus-docs-site/index.md`

## Feature Summary

Replace the mdBook documentation site with Docusaurus. Content stays in `website/docs`, existing `.md` pages keep plain
CommonMark semantics, and the hand-written OpenAPI specifications render as browsable API reference pages.

## User Intent

The maintainer no longer wants to work within mdBook's limitations and chose Docusaurus over Zensical. The maintainer
chose these constraints during planning:

- Parse `.md` pages as CommonMark, so prose containing Elixir maps (`%{}`), HEEx interpolation, or angle brackets needs
  no escaping. Pages that need React components opt in with the `.mdx` extension.
- Render the OpenAPI specifications as API reference pages as part of this migration.
- Keep content in `website/docs`, so every existing path, cross-link, and guidance reference stays valid.

## Goals

- Every existing page is reachable in the Docusaurus site with the same reading order and grouping.
- Mermaid diagrams render natively, without vendored scripts.
- The Nixstasis brand colors apply in light and dark modes.
- The site has full-text search without an external service.
- `builder-api.yaml`, `device-api.yaml`, `e2e-api.yaml`, and `report-api.yaml` render as operation-level reference pages.
- GitHub Pages deployment and E2E results publishing keep working.
- mise owns the Node toolchain; npm's lockfile owns the site dependencies.

## Non-Goals

- Versioned documentation per release.
- A blog or landing page beyond the existing introduction.
- Rewriting page content beyond what the migration requires.

## User-Facing Behavior

Readers get the same pages under the same grouping, with a collapsible sidebar, local search, light and dark themes,
edit links, and an API reference section generated from the specifications. Contributors run the same
`mise run docs:build` and `mise run docs:serve` commands.

## Requirements

### Functional Requirements

- The docs plugin reads `website/docs` and serves it at the site root path for docs.
- `markdown.format` is `detect`: `.md` files use CommonMark and `.mdx` files use MDX.
- `website/sidebars.ts` groups the reader guides and implemented feature records.
- Mermaid code fences render through `@docusaurus/theme-mermaid`.
- Broken internal links fail the build.
- OpenAPI pages are generated from the specifications at build time; generation failures fail the build.
- The Pages workflow publishes the built site and copies E2E results to `e2e-results/` in the output.

### Quality Requirements

- `mise run check` stays green, with a docs build step replacing the mdBook build step.
- Site dependencies install from a committed `package-lock.json` with `npm ci`.

### Compatibility and Migration Requirements

- Existing relative Markdown links between pages keep working without edits wherever Docusaurus resolves them.
- Repository paths cited in guidance (`website/docs/...`) stay valid.

## Existing Context

The original site used mdBook, a custom Mermaid preprocessor and a Markdown navigation file.
Docusaurus owns content rendering, diagram support and the navigation tree.

## Proposed Design

- **Site root:** `website/` follows the standard Docusaurus layout. It holds `package.json`, `package-lock.json`,
  `docusaurus.config.ts`, and `sidebars.ts`; the pages live in `website/docs/`, styles and client code in
  `website/src/`, and static assets in `website/static/`.
- **Navigation:** `sidebars.ts` replaces `SUMMARY.md` as the navigation source, using the same hierarchy.
- **Theme:** brand colors move from mdBook variables to Infima variables in `custom.css`.
- **Search:** `@easyops-cn/docusaurus-search-local` builds an offline index.
- **OpenAPI:** `docusaurus-plugin-openapi-docs` generates MDX pages from the specifications into a generated,
  git-ignored directory; `docusaurus-theme-openapi-docs` renders them.
- **Tooling:** mise tasks run `npm ci` and Docusaurus commands; the mdBook, `mdbook-mermaid`, and `mdbook-lint` tools and
  their configuration are removed.

## Architecture Consistency

### Existing Patterns Reused

- mise tasks are the single entry point for documentation commands.
- hk gates documentation changes on a successful build.
- The Pages workflow structure, gating, and E2E results checkout stay the same.

### Invariants Preserved

- `website/docs` remains the content root.
- Feature records keep durable content only.

### New Decisions Introduced

- Docusaurus is the documentation generator; `sidebars.ts` is the navigation source.
- `.md` is CommonMark; `.mdx` is reserved for pages that need components.

### Architecture Documentation Changes

`website/docs/repository-structure.md` describes the new `website/` layout.

## Operational Considerations

The docs build needs Node from mise and network access for `npm ci`. Pages deployment remains gated by the
`DOCS_DEPLOYMENT_ENABLED` repository variable.

## Documentation Impact

[Repository Structure](../../repository-structure.md) describes the site layout.
[Tooling](../../development/tooling.md) and the [tooling reference](../../development/tooling-reference.md)
cover the build and validation tasks. The [feature lifecycle](../../development/feature-lifecycle.md)
describes feature registration. Navigation lives in `website/sidebars.ts`. The
[OpenAPI reference](../../reference/openapi/index.md) links the rendered specifications.

## Validation Strategy

- `mise run docs:build` succeeds with broken-link detection set to fail.
- Spot-check rendered pages: a Mermaid diagram, an Elixir-heavy module page, a feature record, and each API spec.
- Light and dark themes show brand colors.
- `mise run check` passes.
- `actionlint` passes on the docs workflow.

## Risks and Tradeoffs

- Some pages may rely on mdBook-specific syntax or HTML that CommonMark parsing in Docusaurus renders differently.
- The Node dependency tree is much larger than mdBook's single binary.
- Old `*.html` page URLs stop resolving.

## Rejected Alternatives

- **Zensical:** closer to plain Markdown, but young, with an incomplete plugin ecosystem and no established OpenAPI
  rendering.
- **MDX for every page:** requires escaping braces and angle brackets across all existing prose.
- **Moving content to `docs/docs`:** invalidates every `website/docs` reference for no reader benefit.
