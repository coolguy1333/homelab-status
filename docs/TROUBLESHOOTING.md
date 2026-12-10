# Troubleshooting

## Sign-in problems

See the troubleshooting table in [CLOUDFLARE_ACCESS.md](CLOUDFLARE_ACCESS.md#troubleshooting). The common ones are a wrong `CF_ACCESS_AUD`, and opening the app on its LAN address (which never counts as signed in).

## Claude connector problems

See [Claude connector](CONFIGURATION.md#claude-connector-mcp). Most often Cloudflare blocks Claude (Bot Fight Mode, Block AI Bots) or an Access bypass is missing for `/mcp`, `/oauth/token`, `/oauth/register` or `/.well-known/`. `journalctl -u uptime-monitor | grep -E '\[mcp\]|\[oauth\]'` shows registrations, approvals and every tool call.

## I don't know the admin password

- It is printed in the log on first start.
- It is saved in `admin-password.txt` in the data folder:
  - plain Node / Windows: `data/admin-password.txt`
  - systemd install: `/var/lib/uptime-monitor/admin-password.txt`
  - Docker: `docker compose exec uptime-monitor cat /data/admin-password.txt`
- To set your own, set `ADMIN_PASSWORD` and restart. To get a new random one, delete `admin-password.txt` and restart.

## Ping checks fail

**"Reachable via TCP 443 (ICMP ping isn't available here)"** — not an error. When ICMP can't be used, ping monitors automatically fall back to TCP connects on ports 443, 80 and 53. The host counts as up if any connects or actively refuses; it's down only if all three time out or fail to resolve. It's a reachability check rather than a true ping, and response times are TCP connect times. This happens when:
- the app isn't allowed to send ICMP (WebManager, and Docker without `NET_RAW`), or
- the `ping` program isn't installed (Debian/Ubuntu: `apt install iputils-ping`, Alpine: `apk add iputils`; the Docker image already includes it).

If you want real ICMP pings, the user running the app must be allowed to send them:
- **Docker/Podman:** add `cap_add: [NET_RAW]` under the service in `docker-compose.yml` (or `--cap-add NET_RAW`).
- **systemd:** the provided unit already grants `CAP_NET_RAW`. If you wrote your own unit, add `AmbientCapabilities=CAP_NET_RAW`.
- **Linux in general:** allow unprivileged ICMP for all groups:
  `echo 'net.ipv4.ping_group_range = 0 2147483647' | sudo tee /etc/sysctl.d/99-ping.conf && sudo sysctl --system`

**Host is up but ping says "No reply"** — many devices and cloud servers block ICMP (Windows PCs do by default). Use a TCP monitor on an open port instead (e.g. 22, 80, 443, 3389).

## An "Other servers" card says Unreachable

The card says why. Fix it on the server that shows the message:

| Message | What to do |
|---|---|
| Peer token rejected | `PEER_TOKEN` differs between the two servers. Set the exact same value on both (no spaces or quotes). |
| Not an Uptime Monitor server (HTTP 404 / unexpected response) | The address in `PEERS` isn't an Uptime Monitor. Check the address, and that the other server runs a version with peer support. |
| Redirected to https://… | Use the address it names (usually `https://` instead of `http://`) in `PEERS`. |
| Connection refused / timed out / DNS lookup failed | The other server is down, the port is wrong, or this server can't reach it. Try `curl <address>/api/health` from this machine. |
| Server not responding (HTTP 502/503/504) | The other server is restarting or its proxy can't reach it. It usually recovers by itself. |

`PEERS` lists the *other* servers (not this one), and each server must be able to reach the others' addresses. To sync monitors too, the same `PEER_TOKEN` is needed on every server.

## HTTPS site shows "Self-signed TLS certificate" or "Unable to verify TLS certificate"

Internal services (Proxmox on `:8006`, routers, NAS web UIs) often use self-signed certificates. Edit the monitor and tick **Ignore TLS/SSL errors**.

## A website is "down" with "HTTP 403" or "HTTP 429"

Some sites block automated requests or rate-limit them. Try `HEAD`, a longer interval, or add that code to *Accepted status codes* if a response at all is enough to prove it's up (e.g. `200-399,403`).

## Keyword not found, but I can see it in my browser

The monitor reads the raw HTML; it doesn't run JavaScript. Pick text that is in the page source (View Source in your browser), not text added by scripts.

## "Port 3000 is already in use"

Set another port: `PORT=8080 node server.js`, or change the left side of the Compose port mapping (`"8080:3000"`).

## Can't reach the dashboard from another device

- Check `HOST` isn't `127.0.0.1`.
- Allow the port in the firewall (`ufw allow 3000/tcp`; on Windows allow Node.js on private networks).
- In Docker, make sure the port is published (`-p 3000:3000`).

## Signed out unexpectedly

The sign-in is Cloudflare Access's: its session length is set on the Access application (*Session duration*). When it runs out, the dashboard reloads and Access asks you to sign in again.

## Docker: "permission denied" writing to /data

You bind-mounted a host folder owned by root. Either use the named volume from `docker-compose.yml`, or `sudo chown 1000:1000 ./data`.

## The "This server" uptime is lower than expected

Every time the app is stopped for more than 45 seconds — including while you update it, or while the host reboots — that time counts as downtime, because the status page really was unavailable. Restarts under 45 seconds are not counted. The event log on the card shows each outage and its cause.

## Data files got corrupted

On startup, an unreadable file is renamed to `<name>.corrupt-<timestamp>` and a fresh one is created, so the app still starts. Restore from a backup, or fix the JSON by hand and rename it back while the app is stopped.

## "snapshot failed (CT is locked (backup))" or a container stopped after its nightly update

A Proxmox backup job was backing the container up when the nightly update reached it: the backup locks the
container, so it can't be snapshotted, and a reboot then leaves it stopped (it can't start while locked). Since
agent 1.24.0 the update waits for the backup (`backup_wait_min`, default 30 min), retries the snapshot, waits before
reboots and starts a container a reboot left stopped. The real fix is the schedule: the Overview warns when a host's
`update_time` falls on a backup job's start. Re-run `install.sh` with a time between backups (for `*/2:00` backups,
half past an even hour), or set `update_time` in `config.json` and `OnCalendar` in `/etc/systemd/system/hl-update.timer`,
then `systemctl daemon-reload && systemctl restart hl-update.timer`.

## A backup shows "1 byte" or "not verified"

A backup that is still being written to a Proxmox Backup Server is listed by Proxmox with no size, which it shows
as 1 byte, and it can't be verified yet. Since agent 1.25.0 such a backup isn't counted as the last one: the guest
shows **backing up** next to its previous backup instead. "not yet" under Verified means the backup server's verify
job hasn't reached that backup (it runs on its own schedule, listed under Backup jobs).

## Changing the nightly update time started an update run straight away

`hl-update.timer` is `Persistent=true`: restarting it after moving its time later in the day (e.g. 04:00 → 04:30
after 04:30 has passed) makes systemd "catch up" on today's slot. Since agent 1.25.0, `install.sh` marks the timer as just run when
it changes the time, so this no longer happens. If you edit the timer by hand, run
`touch /var/lib/systemd/timers/stamp-hl-update.timer` before `systemctl restart hl-update.timer`.
