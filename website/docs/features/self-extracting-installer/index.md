# Self-Extracting Installer

Client releases include a `.run` installer for each supported Linux architecture. It supplies the client,
a matching `frpc`, configuration templates, SSH helpers and systemd units for hosts managed without
deb or rpm packages. See [Client Installation](../../operations/client-installation.md) for prerequisites,
installation and inspection with `--noexec`. The installer has no uninstall command.

## How it works

GoReleaser bundles the same client payload and post-install hook used by the native packages.
The entrypoint runs the hook after extraction and removes temporary files from the filesystem root.
Running the installer again replaces managed binaries, templates and units while preserving
`/etc/nixstasis/config.yaml`.

## Differences from the design

The [design](design.md) proposed a separate checksum manifest and a configuration overwrite option.
The installer uses the GoReleaser payload directly and seeds the configuration only if missing.
The client workflow verifies the installers with the native packages and stages them in
`release-client`. The [Release workflow](../../development/releasing.md) publishes those files after approval.
On a running systemd host the hook reloads systemd, then enables and starts the registration
service and polling path. The path starts polling when `/etc/nixstasis/id` exists.
Lite SSH requires [explicit setup](../../operations/lite.md#native-ssh).

## Tests

- `packages/client/build/tests/native_packaging_test.sh` exercises the shared post-install hook with stubbed tools.
- The client release workflow runs `packages/client/build/bin/verify_artifacts.sh` with
  `VERIFY_INSTALLERS=true` before upload. It extracts each installer without running the entrypoint
  and checks required files, executable bits and hook locations.

## Related pages

- [Client Installation](../../operations/client-installation.md)
- `packages/client/README.md`
- [`packages/client/build/bin/verify_artifacts.sh`](../../../../packages/client/build/bin/verify_artifacts.sh)
- [`packages/client/build/makeself/entrypoint.sh`](../../../../packages/client/build/makeself/entrypoint.sh)
