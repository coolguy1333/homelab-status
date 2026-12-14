#!/usr/bin/env bash
# Install / upgrade the homelab agent automation on a connector container. Run as root in the connector.
#   bash install.sh <name> <proxmox-host-ip> <own-vmid> [update-time HH:MM] [site-url ...]
#   e.g. bash install.sh connector1 192.168.1.10 200 04:00 https://status.example.com
#   bash install.sh --print-claude-md [config.json]   print the CLAUDE.md this config renders (installs nothing)
# Re-running keeps the existing token and config, and updates the scripts, units, and firewall.
#
# CLAUDE.md is rendered from CLAUDE.md.tmpl with config.json (see docs/BRING_YOUR_OWN.md):
#   pbs.server / pbs.name / pbs.datastore   the backup server sections (left out without pbs.server)
#   ha_pairs                                high-availability pairs (section left out when empty)
#   status_url                              the status site's address, shown with the pair marked "status_site"
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
A=/home/agent/agent

# render_claude_md <config.json> <template>: prints CLAUDE.md. "<!-- if pbs -->" / "<!-- if ha_pairs -->" ...
# "<!-- endif -->" blocks are left out when those values are missing.
render_claude_md() {
python3 - "$1" "$2" <<'PYEOF'
import json, re, sys
cfg_path, tmpl_path = sys.argv[1:3]
cfg = json.load(open(cfg_path))
pbs = cfg.get("pbs") or {}
server, name, store = (str(pbs.get(k) or "").strip() for k in ("server", "name", "datastore"))
pairs = cfg.get("ha_pairs") or []
status_url = str(cfg.get("status_url") or "").strip()

def bullet(p):
    if isinstance(p, str):
        return "- " + p
    about = ([f"`{status_url}`"] if p.get("status_site") and status_url else []) + ([str(p["about"])] if p.get("about") else [])
    return f"- **{p.get('name') or 'HA pair'}**" + (f" ({', '.join(about)})" if about else "") + f": {p.get('text', '')}"

on = {"pbs": bool(server), "ha_pairs": bool(pairs)}
out, keep = [], [True]
for line in open(tmpl_path).read().split("\n"):
    m = re.fullmatch(r"<!-- if (\w+) -->", line.strip())
    if m:
        keep.append(keep[-1] and on.get(m.group(1), False))
    elif line.strip() == "<!-- endif -->":
        keep.pop()
    elif keep[-1]:
        out.append(line)
text = "\n".join(out)
subs = {
    "__NAME__": str(cfg.get("name", "")), "__HOST__": str(cfg.get("host", "")), "__SELF_VMID__": str(cfg.get("self_vmid", "")),
    "__PBS_NAME_Q__": f' "{name}"' if name else "", "__PBS_DATASTORE_S__": f" Datastore: `{store}`." if store else "",
    "__PBS_REACH__": "the backup server, " if server else "", "__PBS__": server,
}
for k in sorted(subs, key=len, reverse=True):
    text = text.replace(k, subs[k])
sys.stdout.write(text.replace("__HA_PAIRS__", "\n".join(bullet(p) for p in pairs)))
PYEOF
}

if [ "${1:-}" = "--print-claude-md" ]; then
  render_claude_md "${2:-$A/config.json}" "$HERE/CLAUDE.md.tmpl"
  exit 0
fi

NAME=${1:?name}; HOST=${2:?proxmox host ip}; VMID=${3:?own vmid}; UPDATE_AT=${4:-04:00}; shift 4 || true
SITES=("$@")
# It goes into a systemd unit and config.json: only a plain 24-hour HH:MM.
[[ $UPDATE_AT =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || { echo "nightly update time must be HH:MM (e.g. 04:30), got: $UPDATE_AT"; exit 1; }
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }

install -d -o agent -g agent -m 700 "$A" "$A/logs"
install -o agent -g agent -m 755 "$HERE/hl_agent.py" "$A/hl_agent.py"

# config.json: keep the token if one exists; set the host, vmid, and (if given) site URLs.
python3 - "$A/config.json" "$NAME" "$HOST" "$VMID" "$UPDATE_AT" "${SITES[@]}" <<'EOF'
import json, os, secrets, sys
path, name, host, vmid, update_at, *sites = sys.argv[1:]
try:
    cfg = json.load(open(path))
except FileNotFoundError:
    cfg = {}
cfg.update({"name": name, "host": host, "self_vmid": int(vmid), "update_time": update_at})
cfg.setdefault("token", secrets.token_urlsafe(32))
cfg.setdefault("site_urls", [])
if sites:
    cfg["site_urls"] = sites
cfg.setdefault("keep_snapshots", 3)
cfg.setdefault("exclude_vmids", [])
# Servers every agent pings and port-checks (Core servers on the dashboard). Empty for a new install; an existing
# config.json keeps its list. Example: [{"name": "pve1", "ip": "192.168.1.10", "role": "Proxmox host", "ports": [8006, 22]}]
cfg.setdefault("core", [])
fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(cfg, f, indent=2)
os.replace(path + ".tmp", path)
EOF
chown agent:agent "$A/config.json"; chmod 600 "$A/config.json"
rm -f "$A/CLAUDE.md"   # never write through a link someone left there
render_claude_md "$A/config.json" "$HERE/CLAUDE.md.tmpl" > "$A/CLAUDE.md"
chown agent:agent "$A/CLAUDE.md"

cat > /etc/systemd/system/hl-report.service <<EOF
[Unit]
Description=Homelab agent: report status ($NAME)
After=network-online.target
[Service]
Type=oneshot
User=agent
WorkingDirectory=$A
Environment=HOME=/home/agent PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/python3 $A/hl_agent.py report
# Tasks and approved actions it starts must outlive this run.
KillMode=process
TimeoutStartSec=10min
EOF
cat > /etc/systemd/system/hl-report.timer <<EOF
[Unit]
Description=Homelab agent: report every 5 minutes
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
AccuracySec=30s
[Install]
WantedBy=timers.target
EOF
cat > /etc/systemd/system/hl-poll.service <<EOF
[Unit]
Description=Homelab agent: instant pickup of dashboard requests ($NAME)
After=network-online.target
Wants=network-online.target
[Service]
User=agent
WorkingDirectory=$A
Environment=HOME=/home/agent PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/python3 $A/hl_agent.py poll
# Tasks it starts must survive a restart of this service.
KillMode=process
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/hl-update.service <<EOF
[Unit]
Description=Homelab agent: nightly container updates ($NAME)
After=network-online.target
[Service]
Type=oneshot
User=agent
WorkingDirectory=$A
Environment=HOME=/home/agent PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/python3 $A/hl_agent.py update
KillMode=process
TimeoutStartSec=8h
EOF
OLD_UPDATE_AT=$(sed -n 's/^OnCalendar=\*-\*-\* \([0-9:]*\):00$/\1/p' /etc/systemd/system/hl-update.timer 2>/dev/null)
cat > /etc/systemd/system/hl-update.timer <<EOF
[Unit]
Description=Homelab agent: nightly updates at $UPDATE_AT
[Timer]
OnCalendar=*-*-* $UPDATE_AT:00
Persistent=true
[Install]
WantedBy=timers.target
EOF

# ---- firewall: this container may reach only its Proxmox host, DNS, and the internet.
command -v nft >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nftables >/dev/null
DNS=$(awk '/^nameserver/{print $2}' /etc/resolv.conf | grep -E '^[0-9.]+$' | paste -sd, -)
# This container's own LAN subnet (e.g. 192.168.1.0/24). Tunnels (cloudflared, playit) on the connectors
# forward to services there, so the subnet stays reachable; every other private network is blocked.
LAN=$(ip -4 -o route show scope link dev eth0 2>/dev/null | awk '{print $1}' | grep -E '^[0-9.]+/[0-9]+$' | head -1)
# config.json "lan_subnet" (the servers' LAN, e.g. 192.168.1.0/24) is always allowed, even if eth0 had no
# route yet when this ran. Without it, only the detected subnet is allowed.
LAN_FIXED=$(python3 -c 'import json,sys; print(str(json.load(open(sys.argv[1])).get("lan_subnet") or "").strip())' \
  "$A/config.json" 2>/dev/null | grep -E '^[0-9.]+/[0-9]+$' || true)
LAN_RULE=""; LAN_SEEN=""
for net in $LAN_FIXED $LAN; do
  case " $LAN_SEEN " in *" $net "*) continue ;; esac
  LAN_SEEN="$LAN_SEEN $net"
  LAN_RULE="${LAN_RULE:+$LAN_RULE
    }ip daddr $net accept"
done
DNS_RULES=""
[ -n "$DNS" ] && DNS_RULES="ip daddr { $DNS } meta l4proto { udp, tcp } th dport 53 accept"
cat > /etc/nftables.conf <<EOF
#!/usr/sbin/nft -f
# Managed by homelab agent install.sh. Egress: own LAN subnet ($LAN) + DNS + internet; other private networks blocked.
flush ruleset
table inet hl {
  set private4 { type ipv4_addr; flags interval; elements = { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 100.64.0.0/10 } }
  chain output {
    type filter hook output priority 0; policy accept;
    oif lo accept
    ct state established,related accept
    ip daddr $HOST tcp dport { 22, 8006 } accept
    $LAN_RULE
    $DNS_RULES
    udp dport { 67, 68 } accept
    ip daddr @private4 counter reject with icmp type admin-prohibited
    ip6 daddr fc00::/7 counter reject
  }
  chain input {
    type filter hook input priority 0; policy drop;
    iif lo accept
    ct state established,related accept
    ct state invalid drop
    meta l4proto { icmp, ipv6-icmp } accept
    udp dport 41641 accept
    udp sport { 67, 68 } accept
  }
}
EOF
nft -c -f /etc/nftables.conf
systemctl enable -q nftables
systemctl restart nftables

# Let the agent user ping container IPs (uptime checks) without raw-socket privileges.
G=$(id -g agent)
echo "net.ipv4.ping_group_range = $G $G" > /etc/sysctl.d/90-hl-agent-ping.conf
sysctl -q -p /etc/sysctl.d/90-hl-agent-ping.conf || true

systemctl daemon-reload
# A new update time later in the day would make the Persistent timer "catch up" and start an update run right
# away (its last run is before today's new slot). Mark it as just run, so the next run is at the new time.
if [ -n "$OLD_UPDATE_AT" ] && [ "$OLD_UPDATE_AT" != "$UPDATE_AT" ]; then
  touch /var/lib/systemd/timers/stamp-hl-update.timer 2>/dev/null || true
  systemctl restart hl-update.timer
fi
systemctl enable -q --now hl-report.timer hl-update.timer hl-poll.service
systemctl restart hl-poll.service
echo "installed $NAME (host $HOST, vmid $VMID, updates at $UPDATE_AT)"
echo "AGENT_TOKENS entry: $NAME:$(python3 -c "import json;print(json.load(open('$A/config.json'))['token'])")"
