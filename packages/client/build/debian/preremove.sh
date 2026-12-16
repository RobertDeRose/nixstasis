#!/bin/bash

set -euo pipefail

action=("disable")
[[ -d /run/systemd/system/ ]] && action+=("--now")

systemctl "${action[@]}" nixstasis-registration.service
systemctl "${action[@]}" nixstasis-poll.path

# Debian passes remove, RPM passes the remaining package count.
if [[ ${1:-} == remove || ${1:-} == 0 ]] && [[ -f /lib/systemd/system/nixstasis-mini-sshd.service ]]; then
  systemctl "${action[@]}" nixstasis-mini-sshd.service
fi

if systemctl is-active nixstasis-poll.service &> /dev/null; then
  systemctl stop nixstasis-poll.service
fi
