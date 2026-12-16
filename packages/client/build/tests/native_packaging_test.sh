#!/bin/sh

set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname "$0")/../../../.." && pwd)
CLIENT_DIR="$ROOT_DIR/packages/client"
POSTINSTALL="$CLIENT_DIR/build/debian/postinstall.sh"
POLL_UNIT="$CLIENT_DIR/build/root-dir/lib/systemd/system/nixstasis-poll.service"
HELPER="$CLIENT_DIR/build/root-dir/usr/libexec/nixstasis/ssh-authorized-keys"
DROPIN="$CLIENT_DIR/build/root-dir/etc/ssh/sshd_config.d/nixstasis-support.conf"
GORELEASER="$CLIENT_DIR/.goreleaser.yaml"
VERIFY="$CLIENT_DIR/build/bin/verify_artifacts.sh"
DOCKERFILE="$CLIENT_DIR/Dockerfile"

fail() {
  echo "native packaging contract failed: $1" >&2
  exit 1
}

require_literal() {
  file="$1"
  text="$2"
  grep -Fq -- "$text" "$file" || fail "$file is missing: $text"
}

require_file() {
  [ -f "$1" ] || fail "missing file: $1"
}

file_mode() {
  if stat -c '%a' "$1" >/dev/null 2>&1; then
    stat -c '%a' "$1"
  else
    stat -f '%Lp' "$1"
  fi
}

for file in "$POSTINSTALL" "$POLL_UNIT" "$HELPER" "$DROPIN" "$GORELEASER" "$VERIFY" "$DOCKERFILE"; do
  require_file "$file"
done

sh -n "$HELPER" "$VERIFY"
bash -n "$POSTINSTALL"

require_literal "$POSTINSTALL" 'groupadd --system "$group"'
require_literal "$POSTINSTALL" 'ensure_group nixstasis-ssh'
require_literal "$POSTINSTALL" 'useradd --system --no-create-home --home-dir /var/lib/empty'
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
require_literal "$POSTINSTALL" 'chown root:root /usr/libexec/nixstasis/ssh-authorized-keys'
require_literal "$POSTINSTALL" 'chmod 0644 /etc/ssh/sshd_config.d/nixstasis-support.conf'
require_literal "$POSTINSTALL" '"$sshd_bin" -t'
require_literal "$POSTINSTALL" 'systemctl reload sshd.service'
require_literal "$POSTINSTALL" 'systemctl reload ssh.service'
require_literal "$POSTINSTALL" 'systemctl daemon-reload'

require_literal "$POLL_UNIT" 'User=nixstasis'
require_literal "$POLL_UNIT" 'Group=nixstasis-ssh'
require_literal "$POLL_UNIT" 'SupplementaryGroups=nixstasis'
require_literal "$POLL_UNIT" 'RuntimeDirectory=nixstasis'
require_literal "$POLL_UNIT" 'RuntimeDirectoryMode=0750'

require_literal "$GORELEASER" 'openssh-server'
require_literal "$VERIFY" 'usr/libexec/nixstasis/ssh-authorized-keys'
require_literal "$VERIFY" 'etc/ssh/sshd_config.d/nixstasis-support.conf'
require_literal "$VERIFY" 'lib/systemd/system/nixstasis-poll.service'
require_literal "$HELPER" 'exec /usr/bin/nixstasis ssh-authorized-keys "$@"'
if grep -Fq 'NIXSTASIS_SSH_AUTHORITY_SOCKET' "$HELPER"; then
  fail "$HELPER must use the fixed trusted socket path"
fi

require_literal "$DOCKERFILE" 'passwd --lock nixstasis-ssh-authority'
require_literal "$DOCKERFILE" 'install -d -m 0750 -o nixstasis -g nixstasis-ssh /run/nixstasis'
require_literal "$DOCKERFILE" 'install -d -m 0750 -o nixstasis -g nixstasis /var/lib/nixstasis/scripts'
require_literal "$DOCKERFILE" 'usermod --append --groups nixstasis-ssh nixstasis'
if grep -Eq 'chown .*/usr/libexec/nixstasis/scripts' "$POSTINSTALL" "$DOCKERFILE"; then
  fail "packaged system scripts must remain root-owned"
fi

[ -x "$HELPER" ] || fail "helper must be executable in source tree"
[ "$(file_mode "$HELPER")" = 755 ] ||
  fail "helper must be mode 0755 in source tree"
[ "$(file_mode "$DROPIN")" = 644 ] ||
  fail "sshd drop-in must be mode 0644 in source tree"

MINI_CONFIG="$CLIENT_DIR/build/root-dir/etc/ssh/nixstasis-mini-sshd.conf"
MINI_HELPER="$CLIENT_DIR/build/root-dir/usr/libexec/nixstasis/mini-ssh-authorized-keys"
require_literal "$DOCKERFILE" 'COPY build/root-dir/etc/ssh/nixstasis-mini-sshd.conf /etc/ssh/nixstasis-mini-sshd.conf'
require_literal "$DOCKERFILE" '/usr/libexec/nixstasis/mini-ssh-authorized-keys'
require_literal "$DOCKERFILE" 'COPY build/root-dir/lib/systemd/system/ /lib/systemd/system/'
require_literal "$MINI_CONFIG" 'ListenAddress 127.0.0.1:2222'
require_literal "$MINI_CONFIG" 'AllowUsers nixstasis-support'
require_literal "$MINI_CONFIG" 'AuthorizedKeysFile none'
require_literal "$MINI_CONFIG" 'AuthorizedKeysCommand /usr/libexec/nixstasis/mini-ssh-authorized-keys %u %t %k'
require_literal "$MINI_HELPER" 'NIXSTASIS_SSH_AUTHORITY_SOCKET=/run/nixstasis/mini-ssh-authority.sock'
[ "$(file_mode "$MINI_HELPER")" = 755 ] || fail "Mini helper must be executable"
if grep -Fq 'nixstasis-mini-sshd.service' "$POSTINSTALL"; then
  fail "Mini SSH must require explicit activation"
fi

echo "native packaging contract passed"
