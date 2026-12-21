#!/bin/sh
#
# Check native service, SSH and package lifecycle contracts without installing.
# Globals:
#   TMPDIR
# Arguments:
#   None
# Outputs:
#   Result to stdout and diagnostics to stderr
# Returns:
#   Zero if all checks pass, nonzero on failure.

set -eu

BUILD=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
ROOT_DIR="$BUILD/../../.."
ROOT="$BUILD/root-dir"
POSTINSTALL="$BUILD/debian/postinstall.sh"
PREREMOVE="$BUILD/debian/preremove.sh"
POLL_UNIT="$ROOT/lib/systemd/system/nixstasis-poll.service"
LITE_UNIT="$ROOT/lib/systemd/system/nixstasis-lite-sshd.service"
HELPER="$ROOT/usr/libexec/nixstasis/ssh-authorized-keys"
LITE_HELPER="$ROOT/usr/libexec/nixstasis/lite-ssh-authorized-keys"
DROPIN="$ROOT/etc/ssh/sshd_config.d/nixstasis-support.conf"
LITE_CONFIG="$ROOT/etc/ssh/nixstasis-lite-sshd.conf"
VERIFY="$BUILD/bin/verify_artifacts.sh"

fail() {
  printf 'native packaging contract failed: %s\n' "$1" >&2
  exit 1
}

# Check each directive from stdin as a complete, uncommented line.
require_lines() {
  while IFS= read -r line; do
    grep -Fxq -- "$line" "$1" || fail "$1 is missing: $line"
  done
}

# Check source permissions with GNU or BSD stat.
require_mode() {
  [ -f "$1" ] || fail "missing file: $1"
  mode=$(stat -c '%a' "$1" 2> /dev/null || stat -f '%Lp' "$1")
  [ "$mode" = "$2" ] || fail "$1 must be mode 0$2, got 0$mode"
}

for file in "$HELPER" "$LITE_HELPER" "$VERIFY"; do
  require_mode "$file" 755
  sh -n "$file"
done
for file in "$POSTINSTALL" "$PREREMOVE"; do
  require_mode "$file" 755
  bash -n "$file"
done
for file in "$DROPIN" "$LITE_CONFIG" "$POLL_UNIT" "$LITE_UNIT"; do
  require_mode "$file" 644
done

grep -Fq 'if [ ! -e /etc/nixstasis/config.yaml ]; then' "$POSTINSTALL" ||
  fail "postinstall must install the default only for a missing configuration"
if grep -q 'sed -i' "$POSTINSTALL"; then
  fail "postinstall must preserve existing configuration"
fi

for pin in FRP_VERSION FRP_LINUX_AMD64_SHA256 FRP_LINUX_ARM64_SHA256; do
  value=$(grep "^$pin=" "$ROOT_DIR/prod.env") || fail "missing $pin"
  for env in dev.env .env.example; do
    grep -Fxq "$value" "$ROOT_DIR/deploy/compose/$env" || fail "$env differs from prod.env for $pin"
  done
done

require_lines "$POLL_UNIT" << 'EOF'
User=nixstasis
Group=nixstasis-ssh
SupplementaryGroups=nixstasis
RuntimeDirectory=nixstasis
RuntimeDirectoryMode=0750
EOF

require_lines "$LITE_UNIT" << 'EOF'
Type=simple
ExecStartPre=/usr/bin/install -d -o root -g root -m 0755 /run/sshd
ExecStartPre=/usr/sbin/sshd -t -f /etc/ssh/nixstasis-lite-sshd.conf
ExecStart=/usr/sbin/sshd -D -e -f /etc/ssh/nixstasis-lite-sshd.conf
Restart=on-failure
WantedBy=multi-user.target
EOF

require_lines "$DROPIN" << 'EOF'
Match User nixstasis-support
    AuthorizedKeysFile none
    AuthorizedKeysCommand /usr/libexec/nixstasis/ssh-authorized-keys %u %t %k
    AuthorizedKeysCommandUser nixstasis-ssh-authority
EOF

require_lines "$LITE_CONFIG" << 'EOF'
ListenAddress 127.0.0.1:2222
PidFile /run/nixstasis-lite-sshd.pid
HostKey /etc/ssh/ssh_host_ed25519_key
AllowUsers nixstasis-support
AuthenticationMethods publickey
PubkeyAcceptedAlgorithms ssh-ed25519
AuthorizedKeysFile none
AuthorizedKeysCommand /usr/libexec/nixstasis/lite-ssh-authorized-keys %u %t %k
AuthorizedKeysCommandUser nixstasis-ssh-authority
DisableForwarding yes
EOF

# Intercept exec in Bash and observe the socket exported to a child process.
check_helper() {
  invocation=$(
    bash -s -- "$1" << 'EOF'
unset NIXSTASIS_SSH_AUTHORITY_SOCKET
exec() {
  printf '%s\n' "$@"
  sh -c 'echo "${NIXSTASIS_SSH_AUTHORITY_SOCKET-default}"'
}
source "$1" nixstasis-support ssh-ed25519 AAAA
EOF
  )
  [ "$invocation" = "/usr/bin/nixstasis
ssh-authorized-keys
nixstasis-support
ssh-ed25519
AAAA
$2" ] || fail "unexpected authorization command or socket from $1: $invocation"
}

check_helper "$HELPER" default
check_helper "$LITE_HELPER" /run/nixstasis/lite-ssh-authority.sock

require_lines "$BUILD/../.goreleaser.yaml" << 'EOF'
      - openssh-server
EOF

# The image provisions accounts without postinstall.
require_lines "$BUILD/../Dockerfile" << 'EOF'
    groupadd --system nixstasis-ssh && \
    useradd --system --no-create-home --home-dir /var/lib/empty --shell /usr/sbin/nologin --gid nixstasis-ssh -G nixstasis-ssh nixstasis-ssh-authority && \
    passwd --lock nixstasis-ssh-authority && \
    usermod --append --groups nixstasis-ssh nixstasis && \
    install -d -m 0750 -o nixstasis -g nixstasis /var/lib/nixstasis/scripts && \
    install -d -m 0750 -o nixstasis -g nixstasis-ssh /run/nixstasis && \
EOF
if grep -Eq 'chown .*/usr/libexec/nixstasis/scripts' "$POSTINSTALL" "$BUILD/../Dockerfile"; then
  fail "packaged system scripts must remain root-owned"
fi

# Exercise both package managers without ever calling the host's systemctl.
stub=$(mktemp -d "${TMPDIR:-/tmp}/nixstasis-packaging.XXXXXX")
trap 'rm -rf -- "${stub:?}"' EXIT
trap 'exit 1' HUP INT TERM
# Redirect file writes and existence checks into the fixture. Only stubbed
# commands are on PATH, so no host accounts, permissions or services change.
mkdir -p "$stub/etc/sudoers.d" "$stub/bin"
sed 's|/etc/|"$stub"/etc/|g; s|/run/systemd/|"$stub"/run/systemd/|g' "$POSTINSTALL" > "$stub/install.sh"
for tool in groupadd useradd usermod install chmod chown cp mkdir sshd; do
  printf '%s\n' '#!/bin/sh' 'echo "${0##*/} $*"' > "$stub/bin/$tool"
  chmod 0755 "$stub/bin/$tool"
done
for existing in 0 1; do
  stub="$stub" existing="$existing" bash -s > "$stub/calls" << 'EOF'
PATH="$stub/bin"
getent() { [ "$existing" = 1 ]; }
systemctl() {
  echo "systemctl $*"
  # Exercise the alternate service name on the existing-account path.
  [[ "$existing" = 0 || "$*" != "is-active --quiet sshd.service" ]]
}
source "$stub/install.sh"
EOF
  if [ "$existing" = 0 ]; then
    require_lines "$stub/calls" << 'EOF'
systemctl reload sshd.service
groupadd --system nixstasis-ssh
useradd --system --no-create-home --home-dir /var/lib/empty --shell /usr/sbin/nologin --gid nixstasis-ssh nixstasis-ssh-authority
EOF
  else
    require_lines "$stub/calls" << 'EOF'
systemctl reload ssh.service
usermod --home /var/lib/empty --shell /usr/sbin/nologin --gid nixstasis-ssh nixstasis-ssh-authority
EOF
  fi
  require_lines "$stub/calls" << 'EOF'
usermod --append --groups nixstasis-ssh nixstasis
usermod --append --groups nixstasis-ssh nixstasis-ssh-authority
usermod --lock nixstasis-ssh-authority
install -d -m 0750 -o nixstasis -g nixstasis-ssh /run/nixstasis
install -d -m 0750 -o nixstasis -g nixstasis /var/lib/nixstasis/scripts
chmod 0755 /usr/libexec/nixstasis/ssh-authorized-keys
chmod 0755 /usr/libexec/nixstasis/lite-ssh-authorized-keys
sshd -t
systemctl daemon-reload
systemctl enable nixstasis-registration.service
systemctl enable nixstasis-poll.path
EOF
  require_lines "$stub/calls" << EOF
chown root:root /usr/libexec/nixstasis/ssh-authorized-keys $stub/etc/ssh/sshd_config.d/nixstasis-support.conf
chmod 0644 $stub/etc/ssh/sshd_config.d/nixstasis-support.conf
chown root:root /usr/libexec/nixstasis/lite-ssh-authorized-keys $stub/etc/ssh/nixstasis-lite-sshd.conf
chmod 0644 $stub/etc/ssh/nixstasis-lite-sshd.conf
EOF
done

PATH="$stub" "$PREREMOVE" remove
cat > "$stub/systemctl" << 'EOF'
#!/bin/sh
echo "$@"
if [ "$1" = is-active ]; then
  exit "$POLL_STATUS"
fi
EOF
chmod 0755 "$stub/systemctl"
for action in upgrade 1; do
  calls=$(PATH="$stub" POLL_STATUS=0 "$PREREMOVE" "$action")
  [ -z "$calls" ] || fail "services changed on upgrade"
done

# Load the package entry point with a no-op action, then run in a fixture.
# Globals:
#   PREREMOVE, stub
# Arguments:
#   Fixture root, package action, status of the poll service
# Outputs:
#   Calls captured by the systemctl stub
run_removal() {
  bash -s -- "$PREREMOVE" "$stub" "$@" << 'EOF'
PATH="$2"
source "$1" upgrade
POLL_STATUS="$5" preremove "$3" "$4"
EOF
}

mkdir -p "$stub/offline" "$stub/live/run/systemd/system" "$stub/live/lib/systemd/system"
touch "$stub/live/lib/systemd/system/nixstasis-lite-sshd.service"
for action in remove 0; do
  calls=$(run_removal "$stub/live" "$action" 0)
  [ "$calls" = "disable --now nixstasis-registration.service
disable --now nixstasis-poll.path
disable --now nixstasis-lite-sshd.service
is-active --quiet nixstasis-poll.service
stop nixstasis-poll.service" ] || fail "unexpected live removal ($action): $calls"

  calls=$(run_removal "$stub/offline" "$action" 3)
  [ "$calls" = "disable nixstasis-registration.service
disable nixstasis-poll.path
is-active --quiet nixstasis-poll.service" ] || fail "unexpected offline removal ($action): $calls"
done

echo "native packaging contract passed"
