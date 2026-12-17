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

# Disable units installed under a filesystem root on final removal.
# Globals:
#   None
# Arguments:
#   Root prefix (empty on the host), Debian action or RPM installation count
# Outputs:
#   systemctl diagnostics
# Returns:
#   Zero on success or skipped removal, nonzero on systemctl failure.
preremove() {
  local root=$1
  # Preserve the operator's Mini SSH choice on upgrade.
  case $2 in
    remove | 0) ;;
    *) return 0 ;;
  esac
  command -v systemctl > /dev/null 2>&1 || return 0

  local -a action=("disable")
  [[ -d "$root/run/systemd/system" ]] && action+=("--now")

  systemctl "${action[@]}" nixstasis-registration.service
  systemctl "${action[@]}" nixstasis-poll.path
  if [[ -f "$root/lib/systemd/system/nixstasis-mini-sshd.service" ]]; then
    systemctl "${action[@]}" nixstasis-mini-sshd.service
  fi

  if systemctl is-active --quiet nixstasis-poll.service; then
    systemctl stop nixstasis-poll.service
  fi
}

preremove "" "${1:-}"
