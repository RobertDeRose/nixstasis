# Releasing

Releases are cut from `dev` and published on `main`. `main` only ever moves by
fast-forward to a validated `dev` commit, so both branches share identical,
signed history and no version-bump commit is ever created.

## How a release works

Run the **Release** workflow (`.github/workflows/release.yml`) from the Actions
tab on the `dev` branch or use the GitHub CLI.

```bash
gh workflow run release.yml --ref dev
```

1. **Plan** records the current `main` commit and latest version tag. It checks
   that `main` can fast-forward to the selected `dev` commit and that the latest
   tag has a published GitHub release. It uses `cog bump --auto --dry-run` and
   `cog changelog` to show the proposed version and notes in the run summary.
2. **Validate** runs the repository checks and the server and client test suites
   against the selected commit, just as it does for pull requests.
3. **Build** runs alongside validation. The server, Caddy and FRPS workflows
   push images to GHCR under `sha-<short-commit>` and return their digests.
   The client workflow uses a local version tag for GoReleaser. It verifies
   the packages and installers for both architectures, checks the staged files
   against the checksum manifest and saves them as the `release-client` artifact.
4. **Publish release** requires all checks and builds to pass and a reviewer
   to approve the `release` environment. It rechecks the starting commit and tag
   before one atomic push fast-forwards `main` and creates the annotated
   `vX.Y.Z` tag. The tag records the workflow run ID in a `Release-Run` trailer.
   The job promotes each saved digest to `X.Y.Z`, `X.Y` and `latest`, then
   publishes the GitHub release with the client files and notes.

The fast-forward of `main` is an ordinary push, so workflows triggered by
pushes to `main` (the E2E report and documentation site) also run.

## Recovering a failed release

The Git push updates both refs together. Each image promotion and the GitHub
release are separate operations. Check the failed step before retrying.

- **Before the push**, the run may leave SHA-tagged images and Actions
  artifacts. The release version is still available. Retry the failed jobs or
  start a new run after merging a fix. If another release changed `main` or the
  latest version tag, start a new run and review the regenerated notes.
- **After the push**, the version is reserved and some image tags may already
  have changed. A new plan stops and reports the run ID from the tag. In that
  run, rerun **Publish release** to reuse its saved digests and files. Only
  that run can resume while the version tag and `main` still point to its
  commit. A new run for the same commit cannot take over.
- **If GitHub already has a release for the tag**, the job stops before
  changing image tags. Verify a published release against its run. For a
  leftover draft, confirm its origin and contents before removing only the
  draft and retrying the original publish job. Keep its Git tag intact.
- **If the original run cannot resume**, for example because the tag lacks a
  run ID or the artifacts expired, reconcile the tag, release assets and all
  three image digests with a maintainer. Before reusing an unpublished version,
  make sure no earlier run can be retried against its replacement. Never move
  a published tag.

## Versions

Cocogitto derives the version from Conventional Commits since the latest `v*`
tag, using `cog.toml`. Builds receive the version as an input.

- The client gets it from GoReleaser's default `-X main.version` linker flag and
  reports it with `nixstasis --version`.
- The server reads `NIXSTASIS_VERSION` in `mix.exs`. The server image
  passes it as a Docker build argument.
- Local `go build` reports `dev`, branch CI snapshots report
  `0.0.0-snapshot-<commit>`, and non-release server builds report `0.0.0-dev`.

Branch pushes build images and client snapshots for verification. Manual
image builds with `push` enabled publish branch and commit tags for testing.
Only the Release workflow assigns release tags and publishes client packages.

## Repository setup

Configure these GitHub settings once.

- A `release` environment with yourself (or the maintainers) as required
  reviewers and deployments limited to the `dev` branch. The approval request
  appears on the run and shows the planned version and notes.
- A deploy key with write access whose private key is stored as the
  `RELEASE_DEPLOY_KEY` secret on the `release` environment, so only approved
  release jobs can read it.
- A branch ruleset on `main` that blocks direct updates, deletion, and force
  pushes, with the deploy key as the only bypass actor.
- A tag ruleset on `v*` that blocks creation, update, and deletion, with the
  same bypass.

The deploy key's private half exists only in the `RELEASE_DEPLOY_KEY`
environment secret and is never needed elsewhere. To rotate it, or after a
suspected exposure, delete the deploy key from the repository settings,
generate a new ed25519 key pair, add its public half as a write-enabled deploy
key, and overwrite the secret with the private half.

```bash
gh repo deploy-key add release_deploy_key.pub --allow-write \
  --title 'Release workflow (main + v* tags)'
gh secret set RELEASE_DEPLOY_KEY --env release < release_deploy_key
```

Delete the local key files afterwards. The rulesets allow deploy keys as a
class, so rotation needs no ruleset change.

The workflow uses the deploy key for Git pushes because the rulesets can grant
that key a bypass. It uses `GITHUB_TOKEN` to check GitHub release state, publish
the release and access GHCR.
