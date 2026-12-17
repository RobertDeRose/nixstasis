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

# Contract assertions below match unexpanded shell source.
# shellcheck disable=SC2016
set -eu

BUILD=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
ROOT_DIR="$BUILD/../../.."
ROOT="$BUILD/root-dir"
POSTINSTALL="$BUILD/debian/postinstall.sh"
PREREMOVE="$BUILD/debian/preremove.sh"
POLL_UNIT="$ROOT/lib/systemd/system/nixstasis-poll.service"
MINI_UNIT="$ROOT/lib/systemd/system/nixstasis-mini-sshd.service"
HELPER="$ROOT/usr/libexec/nixstasis/ssh-authorized-keys"
MINI_HELPER="$ROOT/usr/libexec/nixstasis/mini-ssh-authorized-keys"
DROPIN="$ROOT/etc/ssh/sshd_config.d/nixstasis-support.conf"
MINI_CONFIG="$ROOT/etc/ssh/nixstasis-mini-sshd.conf"
GORELEASER="$BUILD/../.goreleaser.yaml"
VERIFY="$BUILD/bin/verify_artifacts.sh"
DOCKERFILE="$BUILD/../Dockerfile"

#######################################
# Report a broken contract and exit.
# Globals:
#   None
# Arguments:
#   Error message
# Outputs:
#   Message to stderr
# Returns:
#   Exits with status 1.
#######################################
fail() {
  printf 'native packaging contract failed: %s\n' "$1" >&2
  exit 1
}

#######################################
# Check for literal text in a file.
# Globals:
#   None
# Arguments:
#   File path and required text
# Outputs:
#   Diagnostics to stderr
# Returns:
#   Zero on a match, exits with status 1 otherwise.
#######################################
require_literal() {
  grep -Fq -- "$2" "$1" || fail "$1 is missing: $2"
}

#######################################
# Check each directive from stdin as a complete, uncommented line.
# Globals:
#   None
# Arguments:
#   Configuration or unit file path
# Outputs:
#   Diagnostics to stderr
# Returns:
#   Zero if all lines match, exits with status 1 otherwise.
#######################################
require_lines() {
  while IFS= read -r line; do
    grep -Fxq -- "$line" "$1" || fail "$1 is missing: $line"
  done
}

#######################################
# Check source permissions with GNU or BSD stat.
# Globals:
#   None
# Arguments:
#   File path and expected octal mode without leading zero
# Outputs:
#   Diagnostics to stderr
# Returns:
#   Zero on a match, exits with status 1 otherwise.
#######################################
require_mode() {
  [ -f "$1" ] || fail "missing file: $1"
  mode=$(stat -c '%a' "$1" 2> /dev/null || stat -f '%Lp' "$1")
  [ "$mode" = "$2" ] || fail "$1 must be mode 0$2, got 0$mode"
}

for file in "$HELPER" "$MINI_HELPER" "$VERIFY"; do
  require_mode "$file" 755
  sh -n "$file"
done
for file in "$POSTINSTALL" "$PREREMOVE"; do
  require_mode "$file" 755
  bash -n "$file"
done
for file in "$DROPIN" "$MINI_CONFIG" "$POLL_UNIT" "$MINI_UNIT"; do
  require_mode "$file" 644
done

require_literal "$POSTINSTALL" 'groupadd --system "$group"'
require_literal "$POSTINSTALL" 'ensure_group nixstasis-ssh'
require_literal "$POSTINSTALL" \
  'useradd --system --no-create-home --home-dir /var/lib/empty'
require_literal "$POSTINSTALL" '--gid nixstasis-ssh nixstasis-ssh-authority'
require_literal "$POSTINSTALL" 'usermod --lock nixstasis-ssh-authority'
require_literal "$POSTINSTALL" 'usermod --append --groups nixstasis-ssh nixstasis'
require_literal "$POSTINSTALL" 'install -d -m 0750 -o nixstasis -g nixstasis-ssh /run/nixstasis'
require_literal "$POSTINSTALL" 'install -d -m 0750 -o nixstasis -g nixstasis /var/lib/nixstasis/scripts'
require_literal "$POSTINSTALL" 'if [ ! -e /etc/nixstasis/config.yaml ]; then'
require_literal "$POSTINSTALL" 'systemctl "${action[@]}" nixstasis-registration.service'
require_literal "$POSTINSTALL" 'systemctl "${action[@]}" nixstasis-poll.path'
if grep -q 'sed -i' "$POSTINSTALL"; then
  fail "postinstall must preserve existing configuration"
fi

for pin in FRP_VERSION FRP_LINUX_AMD64_SHA256 FRP_LINUX_ARM64_SHA256; do
  value=$(grep "^$pin=" "$ROOT_DIR/prod.env") || fail "missing $pin"
  for env in dev.env .env.example; do
    grep -Fxq "$value" "$ROOT_DIR/deploy/compose/$env" || fail "$env differs from prod.env for $pin"
  done
done
for helper in ssh-authorized-keys mini-ssh-authorized-keys; do
  require_literal "$POSTINSTALL" \
    "chown root:root /usr/libexec/nixstasis/$helper"
  require_literal "$POSTINSTALL" "chmod 0755 /usr/libexec/nixstasis/$helper"
  require_literal "$VERIFY" "exec usr/libexec/nixstasis/$helper"
done
require_literal "$POSTINSTALL" \
  'chmod 0644 /etc/ssh/sshd_config.d/nixstasis-support.conf'
require_literal "$POSTINSTALL" 'chmod 0644 /etc/ssh/nixstasis-mini-sshd.conf'
require_literal "$POSTINSTALL" '"$sshd_bin" -t'
require_literal "$POSTINSTALL" 'systemctl reload sshd.service'
require_literal "$POSTINSTALL" 'systemctl reload ssh.service'
require_literal "$POSTINSTALL" 'systemctl daemon-reload'
if grep -Fq 'nixstasis-mini-sshd.service' "$POSTINSTALL"; then
  fail "Mini SSH must require explicit activation"
fi

require_literal "$GORELEASER" 'openssh-server'
require_literal "$GORELEASER" 'preremove: ./build/debian/preremove.sh'
require_literal "$VERIFY" 'etc/ssh/sshd_config.d/nixstasis-support.conf'
require_literal "$VERIFY" 'etc/ssh/nixstasis-mini-sshd.conf'
require_literal "$VERIFY" 'lib/systemd/system/nixstasis-mini-sshd.service'
require_literal "$VERIFY" 'lib/systemd/system/nixstasis-poll.service'
require_literal "$VERIFY" 'lib/systemd/system/nixstasis-poll.path'

require_lines "$POLL_UNIT" << 'EOF'
User=nixstasis
Group=nixstasis-ssh
SupplementaryGroups=nixstasis
RuntimeDirectory=nixstasis
RuntimeDirectoryMode=0750
EOF

require_lines "$MINI_UNIT" << 'EOF'
Type=simple
ExecStartPre=/usr/bin/install -d -o root -g root -m 0755 /run/sshd
ExecStartPre=/usr/sbin/sshd -t -f /etc/ssh/nixstasis-mini-sshd.conf
ExecStart=/usr/sbin/sshd -D -e -f /etc/ssh/nixstasis-mini-sshd.conf
Restart=on-failure
WantedBy=multi-user.target
EOF

require_lines "$MINI_CONFIG" << 'EOF'
ListenAddress 127.0.0.1:2222
PidFile /run/nixstasis-mini-sshd.pid
HostKey /etc/ssh/ssh_host_ed25519_key
AllowUsers nixstasis-support
AuthenticationMethods publickey
PubkeyAcceptedAlgorithms ssh-ed25519
AuthorizedKeysFile none
AuthorizedKeysCommand /usr/libexec/nixstasis/mini-ssh-authorized-keys %u %t %k
AuthorizedKeysCommandUser nixstasis-ssh-authority
DisableForwarding yes
EOF

for file in "$HELPER" "$MINI_HELPER"; do
  require_literal "$file" 'exec /usr/bin/nixstasis ssh-authorized-keys "$@"'
done
if grep -Fq 'NIXSTASIS_SSH_AUTHORITY_SOCKET' "$HELPER"; then
  fail "$HELPER must use the fixed trusted socket path"
fi
require_literal "$MINI_HELPER" \
  'export NIXSTASIS_SSH_AUTHORITY_SOCKET=/run/nixstasis/mini-ssh-authority.sock'

require_literal "$DOCKERFILE" 'passwd --lock nixstasis-ssh-authority'
require_literal "$DOCKERFILE" \
  'install -d -m 0750 -o nixstasis -g nixstasis-ssh /run/nixstasis'
require_literal "$DOCKERFILE" \
  'install -d -m 0750 -o nixstasis -g nixstasis /var/lib/nixstasis/scripts'
require_literal "$DOCKERFILE" \
  'usermod --append --groups nixstasis-ssh nixstasis'
config=/etc/ssh/nixstasis-mini-sshd.conf
require_literal "$DOCKERFILE" "COPY build/root-dir$config $config"
require_literal "$DOCKERFILE" '/usr/libexec/nixstasis/mini-ssh-authorized-keys'
require_literal "$DOCKERFILE" \
  'COPY build/root-dir/lib/systemd/system/ /lib/systemd/system/'
if grep -Eq 'chown .*/usr/libexec/nixstasis/scripts' \
  "$POSTINSTALL" "$DOCKERFILE"; then
  fail "packaged system scripts must remain root-owned"
fi

# Exercise both package managers without ever calling the host's systemctl.
require_literal "$PREREMOVE" \
  'systemctl "${action[@]}" nixstasis-mini-sshd.service'
stub=$(mktemp -d "${TMPDIR:-/tmp}/nixstasis-preremove.XXXXXX")
trap 'rm -rf -- "${stub:?}"' EXIT
trap 'exit 1' HUP INT TERM
PATH="$stub" "$PREREMOVE" remove
cat > "$stub/systemctl" << 'EOF'
#!/bin/sh
echo "$@"
EOF
chmod 0755 "$stub/systemctl"
for action in upgrade 1 remove 0; do
  calls=$(PATH="$stub" "$PREREMOVE" "$action")
  case $action in
    upgrade | 1) [ -z "$calls" ] || fail "services changed on upgrade" ;;
    remove | 0)
      printf '%s\n' "$calls" |
        grep -Eq '^disable (--now )?nixstasis-poll\.path$' ||
        fail "poll path left enabled on removal"
      printf '%s\n' "$calls" | grep -Fxq 'stop nixstasis-poll.service' ||
        fail "active poll service left running on removal"
      ;;
  esac
done

echo "native packaging contract passed"
