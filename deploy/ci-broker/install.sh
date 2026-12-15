#!/bin/bash
# Install or update gh-runner-broker on the runner machine (CT 120). Run as root there, from this folder:
#   bash install.sh https://status.example.com        (reads CI_BROKER_TOKEN from stdin the first time)
# The token must match CI_BROKER_TOKEN in /etc/uptime-monitor.env on the status servers.
set -euo pipefail
site=${1:?usage: install.sh <site url>}
install -m 0755 gh-runner-broker /usr/local/sbin/gh-runner-broker
install -m 0644 gh-runner-broker.service /etc/systemd/system/gh-runner-broker.service
if [ ! -s /etc/gh-runner-broker.env ]; then
  read -r token
  [ -n "$token" ] || { echo "no token on stdin" >&2; exit 1; }
  umask 077
  printf 'SITE_URL=%s\nCI_BROKER_TOKEN=%s\n' "$site" "$token" > /etc/gh-runner-broker.env
fi
chmod 600 /etc/gh-runner-broker.env
install -d -o runner -g runner /home/runner/jit /home/runner/jit-template
systemctl daemon-reload
systemctl enable --now gh-runner-broker >/dev/null
systemctl restart gh-runner-broker
echo "gh-runner-broker installed; logs: journalctl -u gh-runner-broker -f"
