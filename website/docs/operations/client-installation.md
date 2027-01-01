# Client Installation

Install the Linux [client](../modules/client-cli.md) and choose a control plane before registration.
Full uses Phoenix and FRP by default. For [Nixstasis Lite](lite.md), prepare the device configuration
before installing a package that starts registration automatically.

## Choose an install method

Every method installs the `nixstasis` CLI and a matching `frpc` binary, so devices need no separate FRP package. The
browser terminal also needs an OpenSSH server and `sudo` on the device. The `.deb` and `.rpm` packages declare both as
dependencies; with the `.run` installer, install them yourself first. Pick the one that fits how the device is managed:

| Device                               | Use                                   |
|--------------------------------------|---------------------------------------|
| Debian, Ubuntu, and similar          | The `.deb` package.                   |
| Fedora, RHEL, and similar            | The `.rpm` package.                   |
| Other Linux with systemd             | The self-extracting `.run` installer. |
| Managed with Nix, or for development | The Nix flake package.                |

### deb and rpm packages

The packages install:

- `nixstasis` at `/usr/bin/nixstasis`
- `frpc` at `/usr/libexec/nixstasis/frpc`
- templates under `/usr/share/nixstasis/`
- the optional [Lite SSH daemon configuration, wrapper and service](../runtime-boundaries.md#lite)

If the device has no `/etc/nixstasis/config.yaml` yet, the package creates one from
`/usr/share/nixstasis/config.example.yaml`. An existing config is left alone.

The packages and the self-extracting installer share a post-install hook. On a running systemd host it reloads
systemd, then enables and starts `nixstasis-registration.service` and `nixstasis-poll.path`. Registration runs
only if `/etc/nixstasis/id` is absent. The path unit starts `nixstasis-poll.service` when that file
exists. Keep pending enrollment in a separate file so the watcher waits for the approved identity.
The dedicated Lite SSH service stays disabled until you [enable it](lite.md#native-ssh).

Without `systemctl`, the hook skips unit activation. If `systemctl` is installed but cannot reach the system
manager, `daemon-reload` fails and the hook exits before enabling either unit.

### Self-extracting `.run` installer

The installer does not install dependencies. Before running it, install `sudo` and an OpenSSH server, and make sure
`sshd` is running, so the installer can validate and reload it with the Nixstasis SSH configuration.

Run it with `sh`, because downloads from GitHub Releases lose their executable bit:

```sh
sudo sh nixstasis-<version>-linux-<arch>.run
```

It installs the same files as the packages: `/usr/bin/nixstasis`, `/usr/libexec/nixstasis/frpc`,
`/usr/share/nixstasis/*`, the systemd unit files, and `/etc/nixstasis/config.yaml` on a first install.

Running the installer again replaces the binaries, unit files and FRP template at
`/usr/share/nixstasis/frpc.toml`. It preserves `/etc/nixstasis/config.yaml` and uses the
[same registration service and polling path](#deb-and-rpm-packages) as the native packages.
Compare the preserved configuration with the supplied example before starting a new release.

To look inside an installer without installing anything:

```sh
sh nixstasis-<version>-linux-<arch>.run --noexec --target /tmp/nixstasis-installer
```

### Nix flake package

Build the client for the current system:

```sh
nix build .#client
```

Or for a specific Linux system:

```sh
nix build .#packages.x86_64-linux.client
nix build .#packages.aarch64-linux.client
```

The package puts `nixstasis` at `$out/bin/nixstasis`, links `frpc` at `$out/libexec/nixstasis/frpc`, and installs
templates under `$out/share/nixstasis/`. The `nixstasis` wrapper points its default `frpc` paths into the Nix store.
The build uses Go's standard JSON v2 packages and vendors Go modules with a fixed-output hash.

Unlike the other methods, the flake package does not touch `/etc`, create `/etc/nixstasis/config.yaml`, or install
systemd units. Manage the config and services with NixOS, Home Manager, or your own deployment tooling.

## Configure Lite

Follow [Configure the device](lite.md#configure-the-device) for the Lite configuration and approval
procedure. When switching control planes, [reset the device identity](lite.md#reset-the-device-identity).
Set `lite.team_name` to `ACCESS_TEAM` and `lite.zone` to `TUNNEL_ZONE`. See the
[zone limits](../reference/lite.md#device-configuration) for each access method.
See [Native SSH](lite.md#native-ssh) for the optional dedicated daemon and host key verification.

## Point the client at the server

Set these in `/etc/nixstasis/config.yaml`, or with the matching environment variable. The environment variable takes
precedence unless it is empty.

- **`api.url`** (`NIXSTASIS_API_URL`): the server's HTTPS address, such as `https://nixstasis.example.com`. On
  Full, the host is the server's `PHX_HOST`. The default
  is `https://localhost:4000`. It cannot include a username or password, a query string, or a fragment, and an invalid
  URL stops registration before any request is sent.
- **`api.allow_loopback_http`** (`NIXSTASIS_API_ALLOW_LOOPBACK_HTTP`): `false` by default. Turn it on only to test
  against a local HTTP mock. It allows plain HTTP to `localhost` (connected to as `127.0.0.1`) or a loopback IP, and
  skips any configured proxy. It never allows plain HTTP to a LAN or Compose address.
- **`frp.server_addr`** (`NIXSTASIS_FRP_SERVER_ADDR`) sets the FRPS host for Full remote access, usually
  the server's `PHX_HOST`. Set it on each Full device. The default is
  `nixstasis.example.com`. `frp.server_port` defaults to `7000`, matching the Compose `FRPS_BIND_PORT`.
- **`identity.interface`** (`NIXSTASIS_IDENTITY_INTERFACE`): the network interface whose MAC identifies the device.
  Leave it empty to use the interface that routes to the server. Set it when that interface has no MAC, for example
  when the route to the server goes through a VPN tunnel. A named interface that is missing, or has no MAC, stops the
  client with an error.
- **`identity.name_prefix`** (`NIXSTASIS_IDENTITY_NAME_PREFIX`): the device registers with this prefix, a hyphen and its
  MAC without colons, such as `atom-001122334455`. The default is `atom`. Use 1 to 32 ASCII letters, digits, `_`, `.` or
  `-`, starting with a letter or digit. Any other value stops the client with an error. Quote the prefix in YAML, as in
  `"0012"`, because a blank value or an unquoted number, boolean or date is also an error. The names of Full remote
  access routes always start with `atom-`.

  Set the prefix before the device first registers. Later changes depend on the control plane:

  - **Full** stores the new name when the device
    [registers again](secret-rotation.md#device-runtime-tokens). Heartbeats report it once the poller restarts. The name
    is also the device's product name, which alert rules, schemas and reports match exactly. Until you point them at the
    new name, alert rules for the old name no longer run for the device, and reports for the old name omit it, including
    its earlier telemetry. All-schema reports still include it.
  - **Lite** keeps the name from the first registration until you
    [reset the device identity](lite.md#reset-the-device-identity).

The client always checks the server's certificate and hostname. If your server uses a private CA, either add its
public certificate to the device's OS trust store, or point Go's `SSL_CERT_FILE` at a PEM bundle. The packaged systemd
services use the OS trust store, so either install the certificate there or set the variable in a unit override.

The client never follows redirects, not even to the same host, so it can never send its registration details or
credentials somewhere you did not configure. Set `api.url` to the final address.
