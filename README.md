# Homelab Status

Status and control panel for the homelab. It replaces [Uptime-Monitor](https://github.com/coolguy1333/Uptime-Monitor)
and keeps its features (monitors, webhook alerts, peers). Sign-in is Cloudflare Access in front of the domain, and
Claude can read everything the dashboard shows through a read-only connector at `$PUBLIC_URL/mcp`.

| Page | What it shows |
|---|---|
| **Overview** | A "needs attention" list, key numbers, a card per Proxmox host, and recent activity |
| **CTs & VMs** | Every LXC on both hosts with CPU, memory, disk, services, updates, and backups. Row actions: start, shut down, reboot, snapshot, back up now, update now. VMs are listed below them, monitored only: status, uptime, CPU, memory, backups and services (via the QEMU guest agent, or a ping and common ports checked from the LAN); the agents never update, snapshot, start or stop them |
| **Updates** | A live progress bar while an update runs, approvals (host updates and reboots, held-back updates), the nightly schedule per host (everything low-risk, or **security updates only**), run history, "run now", and per-container "security only" / "update all" |
| **Backups** | Every backup job, listed once: Proxmox's jobs (cluster-wide or one node), old `vzdump.cron` lines, cron entries and systemd timers that back up, and the backup server's own GC/verify/prune/sync jobs. Each shows its schedule in plain words and as written, the next 5 runs (date and time, in the hosts' time zone), the guests by name, mode, storage, retention and how long its last run took. A 24-hour timeline (a short one on Overview) shows backup runs, each host's nightly update and the backup server's jobs, with overlaps marked. It says whether your own Proxmox jobs run the backups or Homelab Status does (the **Plan** card, below). Also the last backup per container (age, size, PBS verification; a backup still being written shows as "backing up"), failed runs, and snapshots |
| **Schedule** | Everything that runs on a timer, in one list: backup jobs and the backup plan, each host's nightly update and pre-update backups, the backup server's GC/prune/verify/sync, systemd timers and cron (root's crontab, `/etc/crontab`, `/etc/cron.d`, the `cron.daily/weekly/monthly` folders) on each host, the backup server and inside every running LXC container (agent 1.26+; VMs are not read), GitHub Actions `on: schedule` workflows, and Homelab Status's own intervals (monitors, CI polling, the agents' loops). Sort by any column, filter by kind, host or container and search; system housekeeping (apt-daily, logrotate, fstrim, man-db…) is hidden unless you ask. A 6-hour, 24-hour or 7-day timeline, grouped by kind or host, marks heavy jobs (backups, updates, backup-server GC/prune/verify) that run at the same time on the same host, and backup-server jobs that run while backups write to their datastore. Tap a job for its command or unit and its next and last 10 runs. Times in the hosts' time zone or UTC; filters stay in the URL. Read only; commands are shown to people who can control only, after the agent removed passwords, tokens and keys |
| **Uptime** | Public monitors (tunnel hostnames and WebManager sites are added automatically) and internal services found inside containers and VMs, checked on the LAN |
| **Local CI** | GitHub Actions on the self-hosted runners: every runner (online/offline, busy, the job it runs now), the queue and wait times, the last 50 jobs (homelab or GitHub-hosted), 14-day stats (jobs, job-minutes, pass rate, queue wait) and the runner container's CPU, memory and disk. With `GITHUB_CI_ADMIN_TOKEN` + `CI_BROKER_TOKEN`: one queue for all repositories, oldest first, as many jobs as the runner machine has room for, and **Run now**. `GITHUB_CI_ORGS` adds organizations' repositories, each with its own tokens. Needs `GITHUB_CI_TOKEN` ([docs/CONFIGURATION.md](docs/CONFIGURATION.md#local-ci-github-actions)) |
| **Ask agents** | A chat inbox: questions and fix requests to one host's agent, or to every agent at once (**Datacenter**, one combined answer). Follow-ups remember the conversation; messages can be copied, asked again, cancelled or deleted |
| **Activity** | Everything the agents did or noticed |
| **Logs** | Each update run step by step (apt output included) with a live view while it runs, and the agents' own log (search, filter, copy, download) |

How it works: an agent on each Proxmox host (agent1 on pve1, agent2 on pve2) reports to this app every
5 minutes. It pings and port-checks the internal services and core servers every 20 seconds (as often as the public
sites are checked), and looks for new services, tunnel hostnames and WebManager sites every 1–2 hours (and right away
when a guest starts or stops). What disappears is cleaned up on its own: a service that is no longer found shows as
stale for 2 days and then goes, and a tunnel hostname no agent has reported for a day loses its monitor (never more than
half of them at once, and not while an agent has gone quiet). Auto-added monitors follow their WebManager site's name.
CPU use comes from Proxmox's `/cluster/resources`. These are plain
scripts: Claude only runs when you ask it something in a chat. Each night it snapshots, risk-checks (built-in rules), updates, and health-checks every container, and rolls back if
something broke. Updates and backups take turns: a run that starts while a backup is running waits for it, each
container waits for its own backup lock before its snapshot and before a reboot (up to `backup_wait_min`, 30 min), and
the Overview warns when a host's update time falls on a backup job's start. Only one host updates at a time, and each half of an HA pair is updated only while the other half is
healthy, so a site with a replica never goes fully down for updates. Security updates always go in. Risky updates and anything touching the host wait for **Approve**.
Infrastructure pages require a Cloudflare Access sign-in ([docs/CLOUDFLARE_ACCESS.md](docs/CLOUDFLARE_ACCESS.md)), or the admin
password with `AUTH_MODE=password`. Setting it up for your own homelab (one host or two, with or without a backup server
and HA pairs): [docs/BRING_YOUR_OWN.md](docs/BRING_YOUR_OWN.md).


## Backup plan (optional, off by default)

**Backups > Plan** (people who can control only) lets Homelab Status run the backups instead of your hand-made
Proxmox jobs. It is prefilled from those jobs, and each field says where its value came from: the guests (all,
VMs included, or the ones you tick), storage, how often (every N hours or fixed times), mode, retention, and
"back up a container right before its nightly update". Nothing changes until you press **Turn on**:

- The agent that manages the backup server (`pbs_updates`) creates Proxmox backup jobs `hls-backup-N`
  (comment "managed by homelab-status"), leaving out runs that would meet a host's nightly update (with
  updates at 04:30 and 05:00, "every 2 hours" skips 04:00). Only then does it **disable** (never delete) your
  jobs whose guests the plan covers, and it records which ones.
- **Turn off** enables exactly those jobs again, then removes only its own jobs. A job it didn't create is never
  changed or removed, even if it has the same name or comment.
- It keeps its jobs in step when you change the plan, add or remove guests, or move an update time. If someone
  edits a managed job in Proxmox, the card shows what changed and leaves it alone until you press **Overwrite
  with the plan**.
- With "back up right before its nightly update" on, each agent backs up a container (plan storage and mode)
  just before its snapshot and update, unless a backup of it finished in the last 2 hours. If that backup fails,
  a warning is logged and the update goes ahead as before.
- **The backup server's own jobs** (agent 1.27.0): while the plan is on, the same agent times garbage collection,
  verify and prune on the plan's datastore so that none of them runs during a plan backup, a host's pre-update
  backups or another of them. Each job's length is the longest of its last 14 runs plus a margin (15 min or a
  quarter, whichever is more); the backup runs and each host's update (with its pre-update backups) are measured
  the same way. A job keeps its time while it is free; when a clash appears (new frequency, update time or a
  longer run) it moves to the nearest free quarter hour, and every move is logged ("Backup plan: moved verify job
  … from 06:00 to 06:30"). The times it replaced are put back when the plan is turned off. Jobs on other
  datastores, schedules that aren't "once a day at one time" and times changed by hand on the backup server are
  left alone; nothing is ever deleted. The plan card lists them, and you can give any of them a fixed time (it
  must miss the backups, the pre-update backups and your other fixed times). The Backups page and Schedule tab
  mark a time set by the plan, and a backup server job that runs while backups write to its datastore shows as
  an overlap there, in `list_schedule`, `get_backups` and the Overview.

With the plan off (or never saved), everything works as before. Needs agent 1.25.0 (1.27.0 for the backup
server's jobs).
## Where it runs

Production runs on two dedicated containers with automatic failover: CT 114 status1 (pve1) and
CT 115 status2 (pve2). See [deploy/uptime-ha/README.md](deploy/uptime-ha/README.md). They deploy
`main` from GitHub automatically within 5 minutes.

## Deploy on WebManager (app)

Add this repository as a source, choose **Deploy as an app**, then set the variables:

| Variable | Value |
|---|---|
| `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` | Your Cloudflare Access team domain and the Access application's AUD tag ([docs/CLOUDFLARE_ACCESS.md](docs/CLOUDFLARE_ACCESS.md)) |
| `PUBLIC_URL` | `https://<your-domain>`: also the address of the Claude connector (`/mcp`) |
| `ADMIN_EMAILS` | **needed to control anything**: the Access users (`you@gmail.com`, or `@example.com` for a domain) who may send agents work, approve updates, run container and server actions and change settings. Empty = everyone Access lets in can view, nobody can control |
| `ADMIN_PASSWORD` | Long random string (API token for scripts: read-only for agents and servers) |
| `CONTROL_API_TOKEN` | optional: `1` lets the API token control too, for scripts (off by default; logs a warning when on) |
| `AGENT_TOKENS` | `agent1:<token>,agent2:<token>`. Each token is in `/home/agent/agent/config.json` on its connector |
| `PUBLIC_DASHBOARD` | `false` (default): everything requires signing in |
| `GITHUB_CI_TOKEN` | optional: fine-grained GitHub token, read-only **Actions**, **Administration**, **Contents** and **Metadata** on all repositories, for the **Local CI** page. Same value on both status containers |
| `GITHUB_CI_ORGS` | optional: organizations whose repositories Local CI shows and schedules too, each with its own `GITHUB_CI_ORG_TOKEN_<ORG>` and `GITHUB_CI_ORG_ADMIN_TOKEN_<ORG>` ([docs/CONFIGURATION.md](docs/CONFIGURATION.md#organizations)) |
| `NOTIFY_WEBHOOK_URL` | optional Discord/Slack/ntfy for alerts (agent offline, rollbacks, approvals) |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASSWORD` / `SMTP_FROM` / `ALERT_EMAILS` | optional email alerts (monitor down/up, agent offline, update needs approval, update finished or failed, errors). Works with Cloudflare Email Sending (`smtp.mx.cloudflare.net`, port 465, user `api_token`), or any SMTP relay; at most 30 mails an hour. `ALERT_EMAILS` is comma separated. Settings → Send test also sends a test email |

Then point each agent at the site (on each connector, as root):

```bash
bash /root/hl-agent-src/install.sh agent1 192.168.1.10 200 04:30 https://status.example.com   # on agent1
bash /root/hl-agent-src/install.sh agent2 192.168.1.11 203 05:00 https://status.example.com   # on agent2
```

The fourth argument is the nightly update time (`HH:MM`, default `04:00`). Put it **between backups**, not on a
backup job's start: with backups every 2 hours on the hour (`*/2:00`), use half past an even hour (`04:30`) or an
odd hour (`05:00`). A run that does meet a backup waits for it (`backup_wait_min` in `config.json`, default 30 min),
and the Overview shows a warning naming both times. Each host gets its own time so they don't queue on the update
lease.

You can list several URLs (for example the app on WebManager and on wm-replica). The agent reports to all of them.

## Agent (`agent/`)

`install.sh` installs `hl_agent.py`, `CLAUDE.md`, the systemd timers (`hl-report`, `hl-update`), and an nftables
firewall. The firewall allows the connector to reach only its own Proxmox host, DNS, and the internet. Agents only
make outbound HTTPS calls. Reports require `https://` and a per-agent bearer token.

```bash
su - agent -c 'python3 ~/agent/hl_agent.py show'              # what would be reported
su - agent -c 'python3 ~/agent/hl_agent.py update --dry-run'  # what tonight's run would do
journalctl -u hl-report -u hl-update -n 50
```

## Apps (`ios/`, `android/`)

Native apps for iPhone, iPad, Android phones and Android tablets: Overview, CTs & VMs (start, shut down, reboot,
snapshot, back up, update), Updates (approve / deny), Uptime, Backups, Schedule, WebManager, Local CI, Ask agents,
Activity, Logs and Servers. They talk to your own server and nothing else. Both have home screen widgets
(Status, Uptime, Updates) and optional notifications (sites down, problems, approvals waiting), checked by the
phone in the background about every 15 minutes or when the system allows; both show a short summary outside the
app's lock.

Pair one from the dashboard: **Settings → Phone app → Show a pairing code**, then type the site's address and the
code into the app. The phone gets its own token (revocable in Settings) and never sees a password. Behind
Cloudflare Access add `api/app/` to the Bypass application
([docs/CLOUDFLARE_ACCESS.md](docs/CLOUDFLARE_ACCESS.md#phone-and-tablet-apps)). Building them:
[ios/README.md](ios/README.md), [android/README.md](android/README.md).

## Releases

Versions (`vMAJOR.MINOR.PATCH`) and GitHub releases are made by [release-please](https://github.com/googleapis/release-please)
(`.github/workflows/release.yml`):

- Start every commit message and PR title with `fix:` (patch) or `feat:` (minor); `feat!:` or a `BREAKING CHANGE:`
  footer for breaking changes (major). Other types (`docs:`, `chore:`, `ci:`, `refactor:`, `test:`, `perf:`, `build:`)
  are allowed but don't make a release. A check on each PR enforces this.
- Merge PRs with a **merge commit** (not squash), so every commit on the branch reaches `main` as written.
- release-please keeps one open release PR with the next version and the changelog. Merge it when you want to ship:
  that bumps `package.json`, tags `vX.Y.Z` and publishes the release.
- The agent's own `VERSION` in `agent/hl_agent.py` is separate and still bumped by hand.
