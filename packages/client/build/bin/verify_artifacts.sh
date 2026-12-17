#!/bin/sh
#
# Verify native client payloads and any self-extracting installers.
# Globals:
#   DIST_DIR, VERIFY_INSTALLERS, TMPDIR
# Arguments:
#   None
# Outputs:
#   Contract result to stdout and diagnostics to stderr
# Returns:
#   Zero when all required artifacts pass, nonzero on failure.

set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname "$0")" && pwd)
CLIENT_DIR=$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)
DIST_DIR="${DIST_DIR:-dist}"
VERIFY_INSTALLERS="${VERIFY_INSTALLERS:-false}"

#######################################
# Report an artifact failure and exit.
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
  printf '%s\n' "$1" >&2
  exit 1
}

#######################################
# List packaged paths with their file modes.
# Globals:
#   None
# Arguments:
#   Archive, Debian package or RPM path
# Outputs:
#   Verbose member listing to stdout
# Returns:
#   Zero on success, nonzero on inspection failure.
#######################################
list_members() {
  case $1 in
    *.tar.gz) tar -tvzf "$1" ;;
    *.deb)
      if command -v dpkg-deb > /dev/null 2>&1; then
        dpkg-deb -c "$1"
      elif command -v bsdtar > /dev/null 2>&1; then
        data=$(bsdtar -tf "$1" | grep '^data\.tar') ||
          fail "missing data archive in deb: $1"
        case $data in
          data.tar.gz) bsdtar -xOf "$1" "$data" | tar -tvzf - ;;
          data.tar.xz) bsdtar -xOf "$1" "$data" | tar -tvJf - ;;
          data.tar.zst) bsdtar -xOf "$1" "$data" | tar --zstd -tvf - ;;
          data.tar) bsdtar -xOf "$1" "$data" | tar -tvf - ;;
          *) fail "unsupported deb data archive: $data" ;;
        esac
      else
        fail "dpkg-deb or bsdtar is required to inspect deb artifacts"
      fi
      ;;
    *.rpm)
      if command -v rpm > /dev/null 2>&1; then
        rpm -qplv "$1"
      elif command -v bsdtar > /dev/null 2>&1; then
        bsdtar -tvf "$1"
      else
        fail "rpm or bsdtar is required to inspect RPM artifacts"
      fi
      ;;
  esac
}

#######################################
# Check the shared payload in an archive listing or extracted installer.
# Globals:
#   None
# Arguments:
#   Source type (archive or installer), then listing or extraction directory
# Outputs:
#   Diagnostics to stderr
# Returns:
#   Zero if the payload passes, exits with status 1 otherwise.
#######################################
verify_members() {
  while read -r kind member; do
    if [ "$1" = installer ]; then
      [ -f "$2/$member" ] || fail "missing installer member: $member"
      if [ "$kind" = exec ] && [ ! -x "$2/$member" ]; then
        fail "installer member is not executable: $member"
      fi
    else
      # All supported tools print mode first and regular file path last.
      mode=$(printf '%s\n' "$2" | awk -v path="$member" '
        /^-/ {
          sub(/^(\.\/|\/)/, "", $NF)
          if ($NF == path) print $1
        }
      ')
      [ -n "$mode" ] || fail "missing packaged path: $member"
      if [ "$kind" = exec ]; then
        case $mode in
          -??x??x??x*) ;;
          *) fail "packaged member is not executable: $member" ;;
        esac
      fi
    fi
  done << 'EOF'
exec usr/bin/nixstasis
exec usr/libexec/nixstasis/frpc
exec usr/libexec/nixstasis/ssh-authorized-keys
exec usr/libexec/nixstasis/mini-ssh-authorized-keys
file usr/share/nixstasis/frpc.toml
file usr/share/nixstasis/config.example.yaml
file etc/ssh/nixstasis-mini-sshd.conf
file etc/ssh/sshd_config.d/nixstasis-support.conf
file lib/systemd/system/nixstasis-mini-sshd.service
file lib/systemd/system/nixstasis-poll.service
file lib/systemd/system/nixstasis-poll.path
file lib/systemd/system/nixstasis-registration.service
EOF
}

#######################################
# Run installer extraction or cleanup with the required privileges.
# Globals:
#   None
# Arguments:
#   Command and arguments
# Outputs:
#   Command output
# Returns:
#   Command status, or exits with status 1 if sudo is unavailable.
#######################################
as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  else
    command -v sudo > /dev/null 2>&1 ||
      fail "sudo is required to inspect self-extracting installers"
    sudo "$@"
  fi
}

"$CLIENT_DIR/build/tests/native_packaging_test.sh"
[ -d "$DIST_DIR" ] || fail "missing directory: $DIST_DIR"

# Each unmatched glob fails the file check, requiring all three formats.
for package in "$DIST_DIR"/*.tar.gz "$DIST_DIR"/*.deb "$DIST_DIR"/*.rpm; do
  [ -f "$package" ] || fail "missing artifact: $package"
  case ${package##*/} in
    *nixstasis*) ;;
    *) fail "artifact name must use nixstasis naming: $package" ;;
  esac
  listing=$(list_members "$package")
  verify_members archive "$listing"
done

RUN_COUNT=0
for installer in "$DIST_DIR"/makeself/*/*/*.run; do
  [ -e "$installer" ] || continue
  RUN_COUNT=$((RUN_COUNT + 1))
  case ${installer##*/} in
    *nixstasis*) ;;
    *) fail "installer name must use nixstasis naming: $installer" ;;
  esac

  (
    extract_dir=$(mktemp -d "${TMPDIR:-/tmp}/nixstasis-installer-verify.XXXXXX")
    trap 'as_root rm -rf -- "${extract_dir:?}"' EXIT
    trap 'exit 1' HUP INT TERM
    as_root sh "$installer" --noexec --target "$extract_dir" > /dev/null
    verify_members installer "$extract_dir"
    [ ! -e "$extract_dir/postinstall.sh" ] ||
      fail "installer must not contain root file: postinstall.sh"
    for member in entrypoint.sh usr/libexec/nixstasis/postinstall.sh \
      usr/libexec/nixstasis/cleanup.sh; do
      [ -f "$extract_dir/$member" ] || fail "missing installer member: $member"
    done
  )
done
if [ "$VERIFY_INSTALLERS" = true ]; then
  [ "$RUN_COUNT" -gt 0 ] ||
    fail "no self-extracting installer artifacts found in $DIST_DIR"
fi
