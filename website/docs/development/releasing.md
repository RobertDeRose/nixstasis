# Releasing

Every push to `dev` runs **Release** automatically and publishes a validated GitHub prerelease.
To ship a stable release, run the same workflow manually on `dev` and approve the promotion to `main`.

| Trigger                     | GitHub release               | Image tags                   | Approval                        |
|-----------------------------|------------------------------|------------------------------|---------------------------------|
| Push to `dev`               | Prerelease on `vX.Y.Z-dev.N` | `X.Y.Z-dev.N`                | None                            |
| Manual promotion from `dev` | Stable release on `vX.Y.Z`   | `X.Y.Z`, `X.Y`, and `latest` | Required before updating `main` |

For prereleases, `vX.Y.Z` is the last stable release tag on `main` (or `v0.0.0` before the first stable release),
and `N` counts dev builds since that release (`1`, `2`, ...). A prerelease leaves `main`, the stable tags, and
GitHub's **Latest** release unchanged. Prereleases run sequentially in their own concurrency group so `dev.N` tags
do not collide, without waiting on or displacing a pending promotion approval.

## Install a prerelease

Find the build in [GitHub Releases](https://github.com/RobertDeRose/nixstasis/releases) by its tag (`vX.Y.Z-dev.N`)
or download the client assets with `gh`. For example, to download the Linux AMD64 installer for `v0.1.0-dev.1`,
run the following command from a repository checkout.

```bash
gh release download v0.1.0-dev.1 --pattern 'nixstasis-*-linux-amd64.run'
```

For images, use the prerelease version without the leading `v` (`X.Y.Z-dev.N`) on all three GHCR repositories
(`nixstasis-server`, `nixstasis-caddy`, and `nixstasis-frps`). See [Deployment](../operations/deployment.md)
for pinning images by digest.

## Promote dev to main

Open the **Actions** tab, select **Release**, click **Run workflow**, and keep the branch on `dev`, or run the CLI.

```bash
gh workflow run release.yml --ref dev
```

Review the planned version, commit, and changelog in the run summary. Wait for validation and all four builds to pass,
then approve the `release` environment deployment to fast-forward `main` and publish the stable release.

## How the workflow runs

Both channels validate and build the commit before creating any remote Git tag, so a failed check or build leaves
the version number available.

1. **Plan** computes the version and release notes from the triggering `dev` commit and verifies that the previous
   release for that channel is already published. For stable promotions, it also checks that `main` can fast-forward
   to `dev`.
2. **Validate** runs the repository checks and the server and client test suites against the selected commit, just
   as it does for pull requests.
3. **Build** runs alongside validation. The server, Caddy, and FRPS workflows push images to GHCR under
   `sha-<short-commit>` and return their digests. The client workflow uses a local version tag for GoReleaser,
   verifies the packages and installers for both architectures, checks the staged files against the checksum manifest,
   and saves them as the `release-client` artifact.
4. **Publish** runs only after all checks and builds pass:
   - **Publish prerelease** (`push` to `dev`) runs automatically with `GITHUB_TOKEN`. It verifies the baseline,
     creates and pushes the annotated `vX.Y.Z-dev.N` tag with a `Release-Run` trailer, promotes each saved image
     digest to `X.Y.Z-dev.N` only, and publishes the GitHub prerelease (`--prerelease --latest=false`).
   - **Publish release** (`workflow_dispatch`) waits for approval on the `release` environment and receives
     `RELEASE_DEPLOY_KEY`. It rechecks the baseline before one atomic push fast-forwards `main` and creates the
     annotated `vX.Y.Z` tag with a `Release-Run` trailer, promotes each saved digest to `X.Y.Z`, `X.Y`, and
     `latest`, and publishes the stable GitHub release.

The fast-forward of `main` is an ordinary push, so workflows triggered by pushes to `main` (the E2E report and
documentation site) also run. It does not start another release.

## Recovering a failed release

For stable promotions, the Git push updates `main` and `vX.Y.Z` together; for prereleases, it creates `vX.Y.Z-dev.N`.
Each image promotion and the GitHub release are separate operations. Check the failed step before retrying.

- **Before the tag push**, the run may leave SHA-tagged images and Actions artifacts. The version is still available.
  Retry the failed jobs or start a new run after merging a fix. If another release changed the baseline, start a new
  run and review the regenerated notes.
- **After the tag push**, the version is reserved and some image tags may already have changed. A new plan for that
  channel stops and reports the run ID from the tag. In that run, rerun **Publish prerelease** or **Publish release**
  to reuse its saved digests and files. Only that run can resume the incomplete tag. An incomplete dev prerelease
  does not block a manual stable promotion.
- **If GitHub already has a release for the tag**, the job stops before changing image tags. Verify a published
  release against its run. For a leftover draft, confirm its origin and contents before removing only the draft and
  retrying the original publish job. Keep its Git tag intact.
- **If the original run cannot resume**, for example because the tag lacks a run ID or the artifacts expired,
  reconcile the tag, release assets, and all three image digests with a maintainer. Before reusing an unpublished
  version, make sure no earlier run can be retried against its replacement. Never move a published tag.

## Versions

Dev prereleases reuse the last stable tag reachable from `dev` (falling back to `v0.0.0`) and append `-dev.<N>`,
incrementing `N` for each dev build after that release. Commits that do not trigger a stable bump (such as
documentation or CI updates) still publish a dev prerelease.

Stable promotions use Cocogitto (`cog.toml` and Conventional Commits since the last stable release) to compute the
next `vX.Y.Z`. Planning evaluates Cocogitto in a scratch checkout without `v*-dev.*` tags so version bumps and
release notes cover every change since the previous stable release in one unified list. Manual promotion stops
before approval if the commits do not warrant a stable bump.

Builds receive the version as an input:

- The client gets it from GoReleaser's default `-X main.version` linker flag and reports it with `nixstasis --version`.
  Debian and RPM filenames replace `~` with `-` so GitHub Releases preserves the filenames recorded in
  `checksums.txt`, while package metadata retains native prerelease ordering.
- The server reads `NIXSTASIS_VERSION` in `mix.exs`. The server image passes it as a Docker build argument.
- Local `go build` reports `dev`, branch CI snapshots report `0.0.0-snapshot-<commit>`, and non-release server
  builds report `0.0.0-dev`.

Pushes to feature branches build images and client snapshots for verification. Manual image builds with `push`
enabled publish branch and commit tags for testing. Only the Release workflow assigns release tags and publishes
client packages.

## Repository setup

Configure these GitHub settings once.

- A `release` environment with yourself (or the maintainers) as required reviewers and deployments limited to the
  `dev` branch. The approval request appears on the run and shows the planned version and notes.
- A deploy key with write access whose private key is stored as the `RELEASE_DEPLOY_KEY` secret on the `release`
  environment, so only approved stable release jobs can read it.
- A branch ruleset on `main` that blocks direct updates, deletion, and force pushes, with the deploy key as the only
  bypass actor.
- A tag ruleset on `v*` excluding `v*-dev.*` that blocks creation, update, and deletion, with the same bypass. Allow
  the workflow's `GITHUB_TOKEN` to create `v*-dev.*` tags, publish GitHub releases, and write GHCR packages.

The deploy key's private half exists only in the `RELEASE_DEPLOY_KEY` environment secret and is never needed elsewhere.
To rotate it, or after a suspected exposure, delete the deploy key from the repository settings, generate a new
ed25519 key pair, add its public half as a write-enabled deploy key, and overwrite the secret with the private half.

```bash
gh repo deploy-key add release_deploy_key.pub --allow-write \
  --title 'Release workflow (main + v* tags)'
gh secret set RELEASE_DEPLOY_KEY --env release < release_deploy_key
```

Delete the local key files afterwards. The rulesets allow deploy keys as a class, so rotation needs no ruleset change.

The workflow uses the deploy key only for approved stable Git pushes because the rulesets grant that key a bypass. It
uses `GITHUB_TOKEN` to push `v*-dev.*` tags, check GitHub release state, publish releases, and access GHCR.
