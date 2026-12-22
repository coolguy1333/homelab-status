# Bring your own homelab

Homelab Status was built for one homelab (two Proxmox hosts, a Proxmox Backup Server, WebManager and the status
site itself as high-availability pairs), but none of that is required. This page shows what each piece needs and
how to leave out what you don't have.

## The pieces

| Piece | What it is | Needed? |
|---|---|---|
| **Status site** (`server.js`) | The dashboard, uptime monitors, alerts and the read-only Claude connector | Yes |
| **Agent** (`agent/`) | One per Proxmox host, in a small LXC "connector" container on that host | For the infrastructure pages (Containers, Updates, Backups, Ask agents, ...) |
| **Proxmox Backup Server** | Backups the agents read and check | Optional |
| **HA pairs** (`deploy/uptime-ha`, `deploy/webmanager-failover`) | A primary + replica for the status site and/or WebManager | Optional |
| **WebManager status feed** | A read-only WebManager page ([CONFIGURATION.md](CONFIGURATION.md#webmanager-status-feed)) | Optional |

## One host or two

- **One Proxmox host:** one agent. Set `AGENT_TOKENS=agent1:<token>` on the status site. "One host updates at a
  time" and the HA-pair guard simply never wait for anyone.
- **Two (or more) hosts:** one agent per host, each with its own name and token
  (`AGENT_TOKENS=agent1:<token1>,agent2:<token2>`). Only one host updates at a time (the site hands out a lease),
  and each agent only ever touches its own host.

Each agent manages only the host it runs on. Its CLAUDE.md says so (and that another host may have its own agent).

## What each agent needs

- A Debian LXC container on the host it manages, with Python 3, `ssh`, `ping` and `nft` (the installer adds nftables).
- A user `agent` with an SSH key that the host's root accepts (best restricted with `from="<container IP>"`).
- Claude Code installed for the `agent` user if you want to chat with it (monitoring and nightly updates are plain
  scripts and work without Claude).
- Outbound HTTPS to the status site. The installer's firewall lets the container reach only its own host, its own LAN
  subnet, DNS and the internet.

Install it (as root in the container, from a copy of `agent/`):

```bash
bash install.sh <name> <proxmox-host-ip> <own-vmid> [HH:MM nightly updates] [status-site-url ...]
bash install.sh agent1 192.168.1.10 105 04:30 https://status.example.com
```

The time (`HH:MM`, 24-hour, default `04:00`) is when the nightly update starts. Choose it **between your backup
jobs' runs**, not on one: a backup locks each container while it backs it up, and a container can't be snapshotted
or rebooted then. With backups every 2 hours on the hour (schedule `*/2:00`), use half past an even hour, e.g.
`04:30`. If a run does find a backup going, it waits for it (see `backup_wait_min`), and the Overview's
**Needs attention** names the update time and the backup job's start time that overlap. With two hosts, give each its
own time (e.g. `04:30` and `05:00`).

It prints the `AGENT_TOKENS` entry for the status site. Re-running it keeps the token and every setting in
`/home/agent/agent/config.json`, and re-renders `CLAUDE.md` from it. To see what `CLAUDE.md` a config gives
without installing anything:

```bash
bash install.sh --print-claude-md /home/agent/agent/config.json
```

## config.json

The installer writes `name`, `host`, `self_vmid`, `update_time`, `token` and `site_urls`. Everything else is
optional; leave a key out and its feature (and its part of `CLAUDE.md`) is left out.

```json
{
  "name": "agent1",
  "host": "192.168.1.10",
  "self_vmid": 105,
  "update_time": "04:00",
  "token": "<written by install.sh>",
  "site_urls": ["https://status.example.com"],

  "core": [
    {"name": "pve1", "ip": "192.168.1.10", "role": "Proxmox host", "ports": [8006, 22]},
    {"name": "pbs1", "ip": "192.168.1.20", "role": "PBS backup server", "ports": [8007, 22]}
  ],

  "pbs": {
    "server": "192.168.1.20",
    "name": "pbs1",
    "datastore": "tank",
    "token_id": "monitor@pbs!agent1",
    "secret": "<read-only API token secret>",
    "fingerprint": "<the server certificate's SHA-256 fingerprint, aa:bb:...>"
  },
  "pbs_updates": true,

  "status_url": "status.example.com",
  "ha_pairs": [
    {"name": "Status site", "status_site": true, "about": "this dashboard",
     "text": "CT 150 `status1` on pve1 (preferred primary) and CT 151 `status2` on pve2, run by um-ha."},
    {"name": "WebManager", "text": "CT 160 `wm1` on pve1 (preferred primary) and CT 161 `wm2` on pve2, run by wm-ha."},
    "Rolling back a snapshot of a primary also rolls back its data: let the replica take over first."
  ]
}
```

| Key | What it does |
|---|---|
| `core` | Servers every agent pings and port-checks every 20 s (the **Core servers** cards). Empty for a new install. |
| `pbs.server` | Your Proxmox Backup Server. Without it, the backup server sections of `CLAUDE.md` are left out. |
| `pbs.name`, `pbs.datastore` | Shown in `CLAUDE.md` (`Proxmox Backup Server "pbs1"`, `Datastore: tank`). |
| `pbs.token_id`, `pbs.secret`, `pbs.fingerprint` | A read-only PBS API token, for the backup details on the Backups page. |
| `pbs_updates` | `true` on exactly one agent: that agent also handles the backup server's package updates (it needs root SSH to it). |
| `ha_pairs` | Your high-availability pairs, one bullet each in `CLAUDE.md` so the agent doesn't "fix" a stopped replica. An entry is a string (a plain bullet) or `{name, about?, status_site?, text}`. Empty = no HA section. |
| `standby_markers` | Active/standby apps of your own (not `um-ha`/`wm-ha`) that the nightly update must treat as an HA pair: `[{"name": "myapp", "file": "/etc/myapp/peer", "health": "http://{ip}:8080/api/health"}]`. `file` is a file inside each container whose first line is the partner's IP; while it exists, the container is only updated when the partner answers `health` (200) or is at least up (SSH port open). `health` is optional. Empty = none. |
| `status_url` | The status site's address, shown with the pair that has `"status_site": true`. |
| `exclude_vmids` | Containers the agent never updates or restarts. |
| `keep_snapshots` | Automatic update snapshots kept per container (default 3). |
| `lan_subnet` | Your servers' LAN (for example `192.168.1.0/24`). install.sh always lets the agent reach it, even if the container had no route yet; without it only the subnet detected on eth0 is allowed. Run install.sh again after changing it. |
| `update_time` | When the nightly update starts (`HH:MM`; set by `install.sh`'s fourth argument, which also writes `hl-update.timer`). Put it between backups. |
| `backup_wait_min` | How long (minutes, default 30) the nightly update waits for a running backup: at the start of the run (any backup on the host), before each container's snapshot and before a reboot the update needs (that container's backup lock). A snapshot that still hits a lock is tried 3 more times, 60 s apart; after that the container gets security updates only, with no rollback snapshot. A reboot whose lock never clears is left for later. |
| `check_every` | Seconds between the agent's checks of internal services and core servers (default 20, at least 20). |
| `discover_every_min` | Minutes between discovery runs (services, tunnel hostnames, WebManager sites and the Schedule tab's scan of timed jobs): default 90, kept between 60 and 120. Discovery also runs right away when a container or VM starts or stops. |
| `schedule_scan_guests` | `false` stops the Schedule tab's scan from looking inside containers (`pct exec`, read only, 20 s per container). On by default. VMs are never read. |

## With or without a backup server

- **Without:** leave `pbs` out. The Backups page still shows Proxmox's own backup jobs and the last backup of each
  container; `CLAUDE.md` doesn't mention a backup server.
- **With:** set `pbs.server` (and a read-only API token for the details). For its package updates, give one agent
  root SSH to it and `"pbs_updates": true`.

## Backup plan

Off by default. If you turn it on (Backups > Plan), the agent with `pbs_updates` on creates and owns the backup
jobs (`pvesh create /cluster/backup`, comment "managed by homelab-status") and disables the jobs of yours they
replace; Turn off puts yours back. Its runs skip each host's `update_time`. Without a backup-server agent, the
card says nobody would create the jobs. The pre-update backup (each agent, before a container's snapshot) uses
the plan's storage and mode; it needs nothing in `config.json`. From agent 1.27.0 the same agent also moves
the backup server's GC, verify and prune on the plan's datastore out of the way of the backups (with
`proxmox-backup-manager` over its root SSH; it reads lengths and times with the `pbs` API token, which needs
the Audit role) and puts their old times back when the plan is turned off.

## With or without HA

- **Without:** run one status site (Docker, systemd via `deploy/install.sh`, or as a WebManager app) and leave
  `ha_pairs` out.
- **With:** `deploy/uptime-ha/install.sh` on two containers (see its README). It pulls updates from your copy of
  this repository (`UM_REPO`, default: the origin of the checkout you install from), and its "don't promote while cut
  off" check pings your default gateway unless `GATEWAY` is set in `/etc/um-ha.conf`. For WebManager pairs,
  `deploy/webmanager-failover` works the same way (`WM_REPO` only if WebManager isn't cloned yet). On the tunnel
  connectors, `deploy/webmanager-failover/install-haproxy.sh` renders the HAProxy config from your addresses.
  Then list the pairs in each agent's `ha_pairs`.

## Sign-in without Cloudflare Access

Sign-in is Cloudflare Access by default ([CLOUDFLARE_ACCESS.md](CLOUDFLARE_ACCESS.md)). Without it, set
`AUTH_MODE=password`: the dashboard shows a sign-in form, `ADMIN_PASSWORD` signs you in (an HttpOnly cookie for 30
days), and that admin can view and control everything. Put the site behind HTTPS (a reverse proxy) and use a long
password. The Claude connector works too: open the connect link while signed in.

## Hand-off plans

When an agent can't finish something, its answer ends with a plan for Claude Code on your PC. Put how to reach
your agents in **Settings → How to reach your agents** (for example "You can SSH to agent1 over Tailscale at
100.64.0.5 and from there reach the Proxmox host as root via the agent user's key."), and it's added to every copied plan.
