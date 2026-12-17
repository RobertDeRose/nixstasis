#!/bin/bash
#
# Disable managed systemd units on final package removal.
# Globals:
#   None
# Arguments:
#   Debian action or RPM count of remaining installations
# Outputs:
#   systemctl diagnostics
# Returns:
#   Zero on success or skipped removal, nonzero on systemctl failure.

set -euo pipefail

# Leave running services and the operator's Mini SSH choice intact on upgrade.
case ${1:-} in
  remove | 0) ;;
  *) exit 0 ;;
esac
command -v systemctl > /dev/null 2>&1 || exit 0

action=("disable")
[[ -d /run/systemd/system/ ]] && action+=("--now")

systemctl "${action[@]}" nixstasis-registration.service
systemctl "${action[@]}" nixstasis-poll.path

if [[ -f /lib/systemd/system/nixstasis-mini-sshd.service ]]; then
  systemctl "${action[@]}" nixstasis-mini-sshd.service
fi

if systemctl is-active --quiet nixstasis-poll.service; then
  systemctl stop nixstasis-poll.service
fi
