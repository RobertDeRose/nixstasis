# Self-Extracting Installer

Client releases include a `.run` installer for each architecture, for systemd Linux hosts that don't use deb or rpm
packages. Each one carries the client, a matching `frpc`, configuration templates, systemd units and the
installer script. The original plan is in the [design record](design.md).

## What changed for users

Run the downloaded installer with `sh`. It installs into the standard Linux locations, and keeps your existing
`/etc/nixstasis/config.yaml`. You can also unpack it without running anything, to look
inside. Step-by-step instructions are in [Client Installation](../../operations/client-installation.md).

## How it fits in

The installer is built from the same GoReleaser output, and downloads FRP the same way. It is offered alongside the
deb, rpm, and tar packages, not instead of them, and installs the same systemd layout.

## Running it

The shared post-install hook preserves existing configuration. On a running systemd host it reloads systemd,
then enables and starts `nixstasis-registration.service` and `nixstasis-poll.path`.
See [Client installation](../../operations/client-installation.md) for activation requirements.

## Differences from the design

- GoReleaser builds the artifacts through mise.
- The installer always preserves an existing configuration. It has no `--force-config` option.
- Verification checks the archive contents and executable bits. It does not validate a file manifest.
- The client and gateway builds use the version and checksums in `prod.env`.

## Not included

- Installers are not signed, and there is no uninstall command.
- It is for Linux only, not macOS or Windows.

## Tests

- `packages/client/build/bin/verify_artifacts.sh` with `VERIFY_INSTALLERS=true` unpacks each `.run` file without
  running it, and checks the required files and the executable bits on the client and `frpc`.
- `.github/workflows/release_client.yml` runs that check before uploading release artifacts.

## Related pages

- [Client Installation](../../operations/client-installation.md)
- `packages/client/README.md`
- [`packages/client/build/bin/verify_artifacts.sh`](../../../../packages/client/build/bin/verify_artifacts.sh)
- [`packages/client/build/makeself/entrypoint.sh`](../../../../packages/client/build/makeself/entrypoint.sh)
