#!/usr/bin/env bash
# Renders haproxy-connector.cfg.tmpl for a tunnel connector and installs it as /etc/haproxy/haproxy.cfg.
#   bash install-haproxy.sh [--webmanager IP1,IP2[:PORT]] [--status IP1,IP2] [--status-host HOST] [--proxmox IP1,IP2] [--print] [--force]
#     --webmanager  the two WebManager servers (wm-ha pair), primary first; port 8080 unless given
#     --status      the two Homelab Status servers (um-ha pair); app :3000, um-ha :8099
#     --status-host the status site's hostname, routed from :8081 to the status servers (only with both above)
#     --proxmox     two Proxmox hosts for the web UI on :8006, the first preferred
#     --print       only print the rendered config
#     --force       replace an existing /etc/haproxy/haproxy.cfg (kept as haproxy.cfg.bak)
# Sections without addresses are left out. An existing haproxy.cfg is never changed without --force: the
# rendered file is written next to it as haproxy.cfg.new so you can diff it.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WM="" UM="" SH="" PVE="" PRINT=0 FORCE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --webmanager) WM=${2:?}; shift 2 ;;
    --status) UM=${2:?}; shift 2 ;;
    --status-host) SH=${2:?}; shift 2 ;;
    --proxmox) PVE=${2:?}; shift 2 ;;
    --print) PRINT=1; shift ;;
    --force) FORCE=1; shift ;;
    *) echo "unknown option $1" >&2; exit 1 ;;
  esac
done
OUT=$(python3 - "$HERE/haproxy-connector.cfg.tmpl" "$WM" "$UM" "$SH" "$PVE" <<'PYEOF'
import ipaddress, re, sys
tmpl, wm, um, sh, pve = sys.argv[1:6]

def pair(v, what, port=None):
    if not v:
        return None
    if ":" in v.rsplit(",", 1)[-1]:
        v, port = v.rsplit(":", 1)
    ips = [x.strip() for x in v.split(",") if x.strip()]
    if len(ips) != 2:
        sys.exit(f"{what}: give exactly two addresses, comma-separated")
    for ip in ips:
        if not re.fullmatch(r"[A-Za-z0-9.-]+", ip):
            sys.exit(f"{what}: {ip!r} is not an address")
    return ips, port

w, u, p = pair(wm, "--webmanager", "8080"), pair(um, "--status"), pair(pve, "--proxmox")
if sh and not re.fullmatch(r"[A-Za-z0-9.-]+", sh):
    sys.exit("--status-host: not a hostname")
on = {"webmanager": bool(w), "status": bool(u), "proxmox": bool(p), "status_host": bool(w and u and sh)}
out, keep = [], [True]
for line in open(tmpl).read().split("\n"):
    m = re.fullmatch(r"#if (\w+)", line.strip())
    if m:
        keep.append(keep[-1] and on[m.group(1)])
    elif line.strip() == "#endif":
        keep.pop()
    elif keep[-1]:
        out.append(line)
text = "\n".join(out)
subs = {"__STATUS_HOST__": sh, "__UM_HA_PORT__": "8099", "__UM_PORT__": "3000"}
if w: subs.update({"__WM1__": w[0][0], "__WM2__": w[0][1], "__WM_PORT__": w[1]})
if u: subs.update({"__UM1__": u[0][0], "__UM2__": u[0][1]})
if p: subs.update({"__PVE1__": p[0][0], "__PVE2__": p[0][1]})
for k in sorted(subs, key=len, reverse=True):
    text = text.replace(k, subs[k])
sys.stdout.write(text)
PYEOF
)
if [ "$PRINT" = 1 ]; then printf '%s' "$OUT"; exit 0; fi
[ "$(id -u)" = 0 ] || { echo "run as root (or use --print)" >&2; exit 1; }
command -v haproxy >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq haproxy >/dev/null
CFG=/etc/haproxy/haproxy.cfg
printf '%s' "$OUT" > "$CFG.new"
haproxy -c -q -f "$CFG.new"
# Already rendered (or hand-made) for the connectors: never touched without --force.
if [ -f "$CFG" ] && [ "$FORCE" != 1 ] && grep -qE '^frontend (webmanager|uptime|proxmox)' "$CFG"; then
  echo "$CFG already exists and was left alone. Rendered: $CFG.new  (diff -u $CFG $CFG.new; --force replaces it)"
  exit 0
fi
if [ -f "$CFG" ]; then
  [ -f "$CFG.dist" ] || cp "$CFG" "$CFG.dist"   # the stock file, the first time
  cp "$CFG" "$CFG.bak"
fi
mv "$CFG.new" "$CFG"
systemctl enable -q haproxy
systemctl reload haproxy 2>/dev/null || systemctl restart haproxy
echo "installed $CFG"
