# Configuration

- [Environment variables](#environment-variables)
- [Monitor types](#monitor-types)
- [Monitor options](#monitor-options)
- [Status meanings](#status-meanings)
- [Notifications](#notifications)
- [Self-monitoring](#self-monitoring)
- [Peer servers (multi-server / federation)](#peer-servers-multi-server--federation)
- [Dashboard settings](#dashboard-settings)
- [Claude connector (MCP)](#claude-connector-mcp)
- [Data files and retention](#data-files-and-retention)

## Environment variables

Set them in your shell, in Docker/Compose, in `/etc/uptime-monitor.env` (systemd install), or in a `.env` file next to `server.js`. Real environment variables win over `.env`.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Port to listen on. |
| `HOST` | `0.0.0.0` | Address to bind to. `127.0.0.1` = only reachable from the same machine (e.g. via a reverse proxy). |
| `CF_ACCESS_TEAM_DOMAIN` | | Your Cloudflare Zero Trust team domain, e.g. `your-team.cloudflareaccess.com`. Sign-in is Cloudflare Access: see [CLOUDFLARE_ACCESS.md](CLOUDFLARE_ACCESS.md). |
| `CF_ACCESS_AUD` | | The Access application's *Application Audience (AUD) Tag* (several, comma-separated). Without both variables nobody is signed in. |
| `ADMIN_EMAILS` | | **Needed to control anything.** Comma-separated emails (`@example.com` = a whole domain). Only these Access users can send agents work, approve updates, run container and server actions, and change settings (see [Viewing and controlling](#viewing-and-controlling)). When set, it is also a second check on top of the Access policy: other emails are not signed in at all. Empty = whoever Access lets in can view, and nobody can control. |
| `AUTH_MODE` | `access` | `access`: sign-in is Cloudflare Access (above). `password`: for setups without Cloudflare Access, the dashboard shows a sign-in form for `ADMIN_PASSWORD`; that session (an HttpOnly cookie, 30 days) can view and control. See [BRING_YOUR_OWN.md](BRING_YOUR_OWN.md#sign-in-without-cloudflare-access). |
| `ADMIN_PASSWORD` | *(generated)* | API token for scripts (`Authorization: Bearer ...`). It can view everything, but is read-only (monitors, agents, servers and settings) unless `CONTROL_API_TOKEN=1`. When unset, the one in `DATA_DIR/admin-password.txt` is used; that file is created with a random token on first start. |
| `CONTROL_API_TOKEN` | `false` | `1` lets the `ADMIN_PASSWORD` token control too (monitors, agent work, approvals, container and server actions, settings), for scripts. The startup log warns while it is on. |
| `PUBLIC_URL` | | Public base URL (e.g. `https://status.example.com`). Required for the [Claude connector](#claude-connector-mcp) (OAuth issuer, `/mcp` address). |
| `MCP_ENABLED` | `true` | The Claude connector (`/mcp`, `/oauth/*`, `/.well-known/oauth-*`). `false` turns all of it off. |
| `MCP_REDIRECT_ALLOWLIST` | Claude's callbacks | Comma-separated OAuth redirect URIs clients may register. Default: `https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback`. |
| `DATA_DIR` | `./data` | Storage folder. Relative paths are relative to the app folder. Docker image default: `/data`. systemd install: `/var/lib/uptime-monitor`. |
| `SITE_TITLE` | `Uptime Monitor` | Site title used on first start. After that, change it in Settings. |
| `SERVER_NAME` | site title | Name other servers show for this one when you run several ([peer servers](#peer-servers-multi-server--federation)). After the first start, change it in Settings. |
| `PUBLIC_DASHBOARD` | `true` | Initial "public dashboard" setting used on first start (`false` = login required to see anything). After that, change it in Settings. |
| `NOTIFY_WEBHOOK_URL` | | One or more webhook URLs, comma-separated. Always used, in addition to the webhooks entered in Settings. |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` / `X-Forwarded-Proto` / `X-Forwarded-Host` headers. Enable only behind a reverse proxy. The client IP (used for login rate limits) is the last `X-Forwarded-For` entry, i.e. the one your proxy added. |
| `ALLOW_EMBED` | `false` | Allow embedding the dashboard in an iframe (removes `X-Frame-Options: DENY`). |
| `PEERS` | | Comma-separated base URLs of other Uptime Monitor instances to federate with. See [Peer servers](#peer-servers-multi-server--federation). |
| `PEER_TOKEN` | | Shared secret sent as `Authorization: Bearer <PEER_TOKEN>` between peers. Recommended whenever `PEERS` is set; use the same value on every server in the group. |
| `WEBMANAGER_STATUS_URLS` | | Comma-separated base URLs of your WebManager servers (e.g. `https://webmanager.example.com,https://wm-replica.example.com`). With `WEBMANAGER_STATUS_TOKEN`, shows the read-only [WebManager page](#webmanager-status-feed). |
| `WEBMANAGER_STATUS_TOKEN` | | The `WEBMANAGER_STATUS_TOKEN` set on those WebManager servers (secret). Only ever sent to them; never saved, logged or shown. |
| `WEBMANAGER_POLL_MS` | `20000` | How often each WebManager server is asked, in ms (at least 10000). |
| `GITHUB_CI_TOKEN` | | Fine-grained GitHub token (read-only) for the [Local CI page](#local-ci-github-actions) (secret). Only ever sent to the GitHub API; never saved, logged or shown. Unset = the page says "not set up". |
| `GITHUB_CI_POLL_MS` | `60000` | How often GitHub is asked, in ms (at least 30000). |
| `GITHUB_CI_RUNNER_CT` | `gh-runner` | The container the runners live in, as the agents report it: its name or ID, optionally `HOST/` first (e.g. `pve2/220`). Its CPU, memory and disk are shown on the Local CI page. |
| `GITHUB_CI_TIMEZONE` | `TZ`, else `UTC` | IANA time zone (e.g. `America/Chicago`) for the Local CI page's days and 14-day window, so "today" matches your clock. An unknown name falls back to UTC. |
| `GITHUB_CI_ADMIN_TOKEN` | | Fine-grained GitHub token with **Administration: Read and write** on all repositories, for the [CI scheduler](#ci-scheduler-one-queue-oldest-first) (secret). Used only to register one-shot runners and delete them; never saved, logged or shown. Unset = no scheduler (each repository's runner takes its own jobs). |
| `CI_BROKER_TOKEN` | | Shared secret between this server and `gh-runner-broker` on the runner machine (secret). Both this and `GITHUB_CI_ADMIN_TOKEN` must be set for the scheduler. |
| `GITHUB_CI_ORGS` | | Comma-separated GitHub organization logins (e.g. `example-org,another-org`) whose repositories the Local CI page and the scheduler cover too, next to your account's. See [Organizations](#organizations). Unset = only your account's repositories. |
| `GITHUB_CI_ORG_TOKEN_<ORG>` | `GITHUB_CI_TOKEN` | Read token for one organization in `GITHUB_CI_ORGS` (secret): fine-grained, resource owner that organization, read-only **Actions**, **Administration**, **Contents** and **Metadata** on all its repositories. `<ORG>` is the login upper-cased with anything not A-Z/0-9 turned into `_` (`example-org` → `GITHUB_CI_ORG_TOKEN_EXAMPLE_ORG`). |
| `GITHUB_CI_ORG_ADMIN_TOKEN_<ORG>` | `GITHUB_CI_ADMIN_TOKEN` | Admin token for one organization (secret): fine-grained, resource owner that organization, **Administration: Read and write** on all its repositories. Registers and deletes the scheduler's one-shot runners for its repositories. |
| `CI_MAX_CONCURRENT` | `16` | Most scheduled jobs at once ("Run now" may go 4 past it). |
| `CI_MAX_LOAD` | `12` | Start another job only while the runner machine's 1-minute load average is below this (runners still starting count as 1 each). |
| `CI_MIN_FREE_MB` | `1536` | ...and while at least this much memory + free swap is available there. |

**Changing the API token:** set `ADMIN_PASSWORD` and restart, or edit `admin-password.txt` and restart.

### Viewing and controlling

Signing in lets you **view** everything and manage monitors (add, edit, delete, check now). **Controlling** needs
more, because agent work runs as root on the Proxmox hosts:

- sending the agents messages (chats, Datacenter messages), cancelling, deleting or renaming them,
- approving or denying updates and reboots, the nightly update policy,
- container and host actions (start, shut down, reboot, snapshot, back up, update, run the nightly update),
- checking for and installing versions on the status servers (Servers page),
- adding, editing, pausing, checking and deleting monitors,
- saving settings, sending a test notification, revoking a connected Claude client, importing monitors.

Only a Cloudflare Access user whose email is in `ADMIN_EMAILS` can control. With `ADMIN_EMAILS` empty nobody can,
and the startup log says `Nobody can send agents work until ADMIN_EMAILS is set.` The API token can control only
with `CONTROL_API_TOKEN=1`. Everyone else gets `403` on those requests, and the dashboard hides those buttons and
shows one line saying why. `/api/status` answers `canControl: true|false` for the current sign-in.

## Monitor types

### Website (HTTP/HTTPS)

Requests the URL and checks the response.

Hostnames with only an HTTPS DNS record and no A/AAAA record (how WebManager's domains on Cloudflare are set up) are
reached the way a browser does: when the normal lookup finds no address, the record's address hints (or its target
name) are used, asked from the server's own DNS resolvers. TLS is still checked against the real hostname. TCP monitors
do the same. An answer counts only when it comes from the resolver and port the question was sent to, carries the
question's random id, and its question section is the same name and type; anything else is ignored. A resolver that
answers SERVFAIL or REFUSED is skipped for the next one (up to three).

- **Up** when the final status code (after redirects) is in *Accepted status codes* and, if set, the *keyword* check passes.
- Reports response time (whole request including redirects), HTTP status and, for HTTPS, **days until the TLS certificate expires** (highlighted under 30 and 14 days).
- If you type a URL without `http://` or `https://`, `https://` is added.
- Compressed responses (gzip, deflate, brotli) are decompressed before the keyword check.

### IP / host (ping)

Sends one ICMP echo request using the system `ping` command and reports round-trip time. Works with IPv4, IPv6 and hostnames. Useful for routers, switches, servers, Proxmox hosts, VMs, printers, etc.

Requires the `ping` command on the machine running the monitor (included in the Docker image and installed by `deploy/install.sh`). If the environment forbids ICMP (for example WebManager apps), the check falls back to TCP connects on ports 443/80/53; see [Troubleshooting](TROUBLESHOOTING.md#ping-checks-fail).

### TCP port

Opens a TCP connection to `host:port` and closes it again. You can type `192.168.1.10:22` in the target box; the port is filled in for you. Good for anything that listens on a port but has no web page: SSH (22), databases (3306, 5432), Minecraft (25565), SMB (445), RDP (3389), the Proxmox web UI (8006), DNS over TCP (53), etc.

## Monitor options

| Option | Default | Applies to | Description |
|---|---|---|---|
| Name | | all | Display name. |
| Target | | all | URL for websites; IP address or hostname for ping/TCP. |
| Port | | TCP | 1–65535. |
| Check every | 60 s | all | Interval between checks (10 s – 24 h). |
| Timeout | 10 s | all | How long to wait before a check fails (1–120 s). |
| Retries before "down" | 1 | all | Consecutive failures tolerated before the monitor is marked down and an alert is sent. `0` = alert on the first failure. With `1` and a 60 s interval, a site must fail twice in a row (about a minute) to be marked down. |
| Method | GET | HTTP | `GET` or `HEAD`. `HEAD` is lighter but ignores the keyword check. |
| Accepted status codes | `200-399` | HTTP | Comma-separated codes and ranges: `200`, `200-299`, `2xx`, `200-299,401`. |
| Keyword | | HTTP | Text that must appear in the response body (case-insensitive). |
| Keyword must be absent | off | HTTP | Invert: the check fails if the keyword **is** found (e.g. "maintenance"). |
| Follow redirects | on | HTTP | Follow up to 10 redirects. When off, a 301/302 is judged by *Accepted status codes*. |
| Ignore TLS/SSL errors | off | HTTP | Accept self-signed or expired certificates — handy for internal services like Proxmox (`https://192.168.1.10:8006`). |
| Paused | off | all | Stop checking without deleting history. |

## Status meanings

| Status | Meaning |
|---|---|
| 🟢 **Up** | Last check passed. |
| 🟠 **Pending** | Waiting for the first check, or failing but still within the allowed retries. |
| 🔴 **Down** | Failed more times in a row than *Retries* allows. An alert was sent. |
| ⚪ **Paused** | Not being checked. |

Uptime percentages count every individual check: `successful checks ÷ total checks`. The 90-day bars are rolling 24-hour windows ending now: green ≥ 99.9 %, amber ≥ 95 %, red below that, grey = no data.

## Notifications

Add webhook URLs in **Settings → Notification webhooks** (one per line) or with `NOTIFY_WEBHOOK_URL`. Use **Send test notification** to verify.

Alerts are sent when:

- a monitor goes **down** (after its retries),
- a monitor comes back **up** (includes how long it was down),
- an HTTPS certificate is about to expire (once each at 14, 7, 3 and 1 days left; resets when the certificate is renewed),
- the monitor server **restarts after an outage** (includes how long it was offline).

The format is chosen from the URL:

| Service | URL looks like | Sent as |
|---|---|---|
| Discord | `https://discord.com/api/webhooks/...` | `{"content": "..."}` |
| Slack | `https://hooks.slack.com/services/...` | `{"text": "..."}` |
| ntfy | `https://ntfy.sh/your-topic` (or your own ntfy server, URL containing `ntfy`) | plain text with Title / Priority / Tags headers |
| Anything else | any URL | JSON (below) |

Generic JSON payload:

```json
{
  "event": "monitor_down",
  "status": "down",
  "title": "🔴 NAS is DOWN",
  "text": "🔴 NAS is DOWN\nConnection refused",
  "monitor": { "id": "a1b2c3d4e5f6", "name": "NAS", "type": "tcp", "target": "192.168.1.20", "port": 445 },
  "message": "Connection refused",
  "time": "2026-09-25T03:54:55.852Z"
}
```

`event` is one of `monitor_down`, `monitor_up` (adds `downForMs`), `cert_expiring` (adds `cert`), `self_recovered` (adds `downForMs`), `test`. This works with Home Assistant webhooks, n8n, Node-RED, Gotify-style relays, etc.

## Self-monitoring

The **This server** card tracks the monitor's own availability:

- While running, it writes a heartbeat to `self.json` every **15 seconds**.
- On startup, if the last heartbeat is more than **45 seconds** old, the gap is recorded as an outage — whether the app was stopped, crashed, the machine rebooted, lost power, or the VM/container was paused. Quick restarts under 45 s are logged as "restart" but not counted as downtime.
- While running, if the process is frozen for more than 45 s (host suspended, VM paused), that gap is also recorded.
- Shown: current process uptime (live counter), start time, uptime % for 24 h/7 d/30 d/90 d, 90-day bars, restart and outage counts, and an event log. When logged in you also see host name, OS, Node version, host uptime, load and memory.

Because it can't alert while it is itself down, see [Monitoring the monitor](DEPLOYMENT.md#monitoring-the-monitor) for instant alerts.

## Peer servers (multi-server / federation)

Run Uptime Monitor on more than one machine and have every instance show all of them on one dashboard, each with its own uptime record. There's no central server and no single point of failure: every instance independently polls the others, so any one instance's dashboard shows the whole group even if some of the others are down.

**Setup**, on each server:

```ini
PEERS=https://status-eu.example.com,https://status-us.example.com   # the *other* servers, not itself
PEER_TOKEN=some-long-shared-secret                                   # same value on every server
```

- `PEERS` is the list of the *other* servers in the group (each one lists everyone else). Don't include a server's own address.
- `PEER_TOKEN` is a shared secret, the same on every server, sent as `Authorization: Bearer <PEER_TOKEN>`. Without it, `/api/peer-status` (what peers poll) is public and unauthenticated — it never exposes monitors or targets, only this server's own uptime numbers, but setting a token is still recommended.

Each instance polls every URL in `PEERS` every 20 seconds and shows the result in an **Other servers** panel: online/unreachable, uptime % (24h/7d/30d/90d) and 90-day bars, using the peer's own self-reported uptime record when it's reachable, and the last one it reported plus "last seen" when it isn't.

### Monitor sync

With `PEER_TOKEN` set on every server, the **monitor list is synced both ways** as well:

- Add, edit, pause or delete a monitor on any server and the others pick it up within about 20 seconds. The newest edit wins, so keep the servers' clocks accurate (NTP). Deletions are remembered for 90 days so a deleted monitor doesn't come back.
- Each server runs the checks itself and keeps its own history, so you see each monitor from every server's location. Check results are not shared.
- A monitor with the same type, target and port on two servers is treated as one monitor, and the two servers settle on the same id (history is kept).
- A new server with sync on starts empty instead of creating the three example monitors, and receives the group's monitors from its peers.
- Every server that checks a monitor sends its own alerts, so a monitor going down notifies once per server.
- Settings, webhooks and admin logins are **not** synced; each server keeps its own.

Without `PEER_TOKEN`, servers only exchange uptime and monitors are never shared (monitor targets are only sent to servers that present the token). The list travels between servers on every poll, so use `https://` peer URLs or a trusted network.

## Dashboard settings

In **Settings** (admin only):

- **Site title**
- **Public dashboard** — when off, visitors must log in to see anything. `/api/health` always stays public.
- **Show URLs / IP addresses to public visitors** — off by default, so a public status page doesn't reveal your internal IPs. Logged-in admins always see them.
- **How to reach your agents** (`agentAccess`, empty by default) — a sentence added to every "Copy plan" hand-off for Claude Code, e.g. how to SSH to your agent containers. Empty = no such sentence.
- **Alert on WebManager problems** (`webmanagerAlerts`, off by default; shown when the WebManager feed is set up) — also alerts once per change on the WebManager page's errors (failover, apps failing or restarting, sites down that no monitor checks). "Not answering" alerts are sent either way.
- **Export / Import monitors** — JSON file with your monitor definitions (not history). Import adds to the existing list.

## Claude connector (MCP)

Claude can read everything the dashboard shows through a **read-only** MCP server at `$PUBLIC_URL/mcp`
(Streamable HTTP, stateless, JSON responses). In Claude: **Settings → Connectors → Add custom connector**, URL
`https://<your-domain>/mcp`. Claude registers itself, sends you to the **Approve / Deny** page (behind Cloudflare
Access, naming the client and the host it returns to), and connects.

**Needs:** `PUBLIC_URL`, Cloudflare Access with the bypasses in [CLOUDFLARE_ACCESS.md](CLOUDFLARE_ACCESS.md#2-let-the-machines-through-bypass)
(`/mcp`, `/oauth/token`, `/oauth/register`, `/.well-known/`; **not** `/oauth/authorize`), and the npm dependency
installed (`npm ci --omit=dev`; um-update does it, it needs `npm` on the container). Cloudflare's **Block AI Bots**
and **Bot Fight Mode** block Claude's connector: turn them off for the zone, or add IP Access rules allowing
Anthropic's outbound ranges **160.79.104.0/21** and **153.61.208.0/20**.

**What it can see** (18 tools, all `readOnlyHint`): `get_overview` (the Overview's needs-attention list and counts,
version, HA role), `list_monitors`, `get_monitor`, `list_agents`, `list_containers`, `list_vms`, `list_approvals`,
`list_update_runs`, `get_update_run`, `get_backups`, `list_events`, `get_agent_logs`, `get_claude_usage`,
`list_services`, `get_ha_status`, `get_webmanager`, `get_local_ci`, `list_schedule` (every timed job, as on the Schedule tab). Details in [API.md](API.md#claude-connector-mcp). There are no write tools: it
can't approve, update, restart or ask the agents anything.

**What it never sees:** agent tokens, `ADMIN_PASSWORD`, `PEER_TOKEN`, `WEBMANAGER_STATUS_TOKEN`, webhook URLs, sign-in or OAuth data, and the
content of your chats and tasks with the agents (usage rows of chat questions are labelled "chat message", and the
agent log line that quotes a chat question is cut).

**Auth:** OAuth 2.1 run by this app: dynamic client registration, authorization code with PKCE (S256 only),
redirect URIs limited to `MCP_REDIRECT_ALLOWLIST`. Access tokens last 1 hour, refresh tokens 30 days and rotate on
every use; the previous refresh token keeps working for 2 minutes, so a failover right after a refresh doesn't
disconnect Claude. Only SHA-256 hashes are stored, in `oauth.json`, which um-ha copies to the replica like the other
files. Cloudflare Access cookies and `ADMIN_PASSWORD` are **not** accepted on `/mcp`.

**Limits and logs:** 60 calls per minute per client; lists return 50 items by default (at most 200) with `offset`
paging. Every tool call is logged as `[mcp] <tool> by <client> (<email>) <ms> ms`, never with arguments or results.

**Disconnect:** Settings → **Connected clients** → Revoke. That kills its tokens at once; Claude has to be
connected again. Removing an email from `ADMIN_EMAILS` also cuts its connector off. Removing someone from the
Access policy does **not** (the connector doesn't go through Access): revoke it here too.

## WebManager status feed

A read-only view of WebManager's status feed (`GET /status/v1`; see WebManager's README, "Status feed for monitors").
Set both on **both** status containers (CT 114 and CT 115 here), in the env file the app reads. um-ha copies the data
folder to the replica, but **not** the env file:

```bash
WEBMANAGER_STATUS_URLS=https://webmanager.example.com,https://wm-replica.example.com
WEBMANAGER_STATUS_TOKEN=<the WEBMANAGER_STATUS_TOKEN from /etc/webmanager/webmanager.env>
```

Each server is asked every 20 s (WebManager rebuilds its answer at most every 15 s), with a 10 s timeout and a 1 MB
limit. Only `"schema": 1` answers are read. The **WebManager** page (signed-in users only, never on the public page,
`/api/peer-status` or the monitor sync) shows a card per server, one table of sites and apps, and the health checks and
backups. Nothing is ever changed on WebManager.

Nothing is counted twice: sites come from the primary only (both servers hold the same sites); a site whose hostname
matches a monitor uses that monitor's up/down and uptime; and when an agent already reports a WebManager container's
service down, there is no second "not answering" item or alert. New monitors still come only from the agents'
discovery. Sites no monitor checks get a **No public monitor** badge.

Paused sites: when a site is paused (stopped) in WebManager, the monitors that check its hostnames are paused too
(marked `pausedBy: "webmanager"`), and unpaused when the site runs again. Only changes count (seen in the primary's
answer), so a monitor you unpause by hand isn't paused again, and a monitor you paused yourself is never unpaused.

Deleted sites and apps: when a site or app disappears from the primary's answer (two polls in a row), the monitors
that check its hostnames are deleted, also on the peer server. Hostnames another site still serves are left alone, so
moving a domain to a new site keeps its monitor. The deleted hostnames are dismissed, so the agents' tunnel discovery
doesn't add them back, and remembered in `webmanagerDismissed`: deploy a site on one of them again and it is
un-dismissed, so discovery adds its monitor again. Only dismissals a deletion made are undone: a hostname you had
dismissed yourself (by deleting its monitor) before its site was deleted, or that you dismiss yourself later, stays
dismissed. As a guard against a bad answer, an empty site list, or more than
half of the sites (and more than 3) gone at once, deletes nothing; the log says so.

Alerts: `wm_unreachable` after 2 minutes of failed polls and `wm_recovered` (with `downForMs`) when it answers again.
The answers are kept in `webmanager.json` (without the token).

## Local CI (GitHub Actions)

The **Local CI** page shows the GitHub Actions self-hosted runners of every repository you own, the job each one is
running, the queue, the last 50 finished jobs and 14-day stats (jobs and job-minutes per repository and per day, pass
rate, average queue wait, homelab vs GitHub-hosted minutes), plus the runner container's CPU, memory and disk from
the agents' reports. Jobs that run on GitHub-hosted runners (Windows builds, fork PRs, …) are shown too, marked
**GitHub-hosted**. It is read only and for signed-in users only (`/api/ci`; never on the public page, `/api/peer-status`
or the monitor sync).

Create a **fine-grained personal access token** (GitHub → Settings → Developer settings → Fine-grained tokens):
resource owner your account, **All repositories**, and these repository permissions, all **Read-only**:
**Actions**, **Administration** (needed to list runners), **Contents** (needed to read the workflow files for the
Schedule tab; without it each repository shows "the token needs Contents: Read-only") and **Metadata** (added
automatically). Then set it on
**both** status containers (CT 114 and CT 115 here) in `/etc/uptime-monitor.env`, which must stay identical on both,
and restart the app (um-ha restarts it on the primary):

```bash
GITHUB_CI_TOKEN=github_pat_...
```

How it polls: this server (never the browser) asks GitHub every 60 s, per repository, for its runners and its 30
newest workflow runs, and for the jobs of runs that are still queued or running. Repositories are listed with
`GET /user/repos?affiliation=owner` every 10 minutes, so new ones appear on their own; archived ones are skipped.
Every request sends `If-None-Match` with the last answer's ETag, and GitHub doesn't count a `304 Not Modified`
against the 5,000 requests/hour, so a quiet minute costs almost nothing (the page shows how many requests the last
check made and how many were unchanged). A rate-limit answer (403 with no requests left, a secondary limit, or 429)
stops polling until GitHub's reset time or `Retry-After`, and the page says **Rate limited until …**; it also pauses
by itself when fewer than 200 requests are left this hour. Only the app that runs polls: on the um-ha pair that is
the primary (the replica's app is stopped). A test boot by um-update has the token removed.

History: the jobs of each finished run are fetched **once** per run attempt and kept in `ci.json` (35 days, at most
10,000 jobs), so the stats cover only the runs this server has seen; nothing older is fetched. On the first start it
picks up the finished runs in each repository's newest 30 (the last 14 days), at most 40 runs per poll. The stats
count calendar days in `GITHUB_CI_TIMEZONE` (else `TZ`, else UTC). Pass rate = passed / (passed + failed, timed out or
startup failure); cancelled and neutral jobs
count neither way, and skipped jobs aren't counted at all. Job-minutes are the real run time (GitHub's billing
rounds each job up to a whole minute).

A token without **Administration** still shows jobs and the queue; the page says which repositories can't list
runners. A workflow GitHub still lists but whose file is no longer on the default branch is left off the Schedule
tab; the rest of that repository's workflows still show.

### Organizations

A fine-grained token has one resource owner, so the tokens above only see your account's repositories. To cover
repositories owned by organizations too, list them in `GITHUB_CI_ORGS` and give each one its own pair of tokens
(GitHub → Settings → Developer settings → Fine-grained tokens, **resource owner: the organization**, All
repositories; an organization may have to approve the token first):

```bash
GITHUB_CI_ORGS=example-org,another-org
GITHUB_CI_ORG_TOKEN_EXAMPLE_ORG=github_pat_...        # read-only Actions, Administration, Contents, Metadata
GITHUB_CI_ORG_ADMIN_TOKEN_EXAMPLE_ORG=github_pat_...  # Administration: Read and write
GITHUB_CI_ORG_TOKEN_ANOTHER_ORG=github_pat_...
GITHUB_CI_ORG_ADMIN_TOKEN_ANOTHER_ORG=github_pat_...
```

Each organization's repositories are listed with `GET /orgs/{org}/repos` (every page, archived ones skipped) every
10 minutes, and its runners, runs, jobs, scheduled workflows and one-shot runners use that organization's tokens.
They appear everywhere your own repositories do (the Local CI page, its queue, stats and Schedule rows, and the
`get_local_ci` tool), shown as `owner/name` once any organization is set. The scheduler keeps **one** queue, oldest
job first, across your account and every organization.

While an organization's own token is unset, `GITHUB_CI_TOKEN` / `GITHUB_CI_ADMIN_TOKEN` are tried in its place (a
classic token may cover the organization; a fine-grained one sees at most its public repositories and can't start
runners there), and the page says so. A missing, rejected or refused organization token is reported in plain words
for that organization only (on the Local CI page and in `get_local_ci` under `organizations`): your own repositories
keep working, and a job whose runner GitHub refuses waits (backing off up to 5 minutes) while the rest of the queue
starts. Repository-level self-hosted runners must be allowed in the organization (**Settings → Actions → Runners**).

### CI scheduler: one queue, oldest first

A personal GitHub account can only register runners per repository. Instead of an always-on runner per repository
(a busy repository's jobs wait behind each other while the others sit idle), this server schedules the jobs itself
when `GITHUB_CI_ADMIN_TOKEN` and `CI_BROKER_TOKEN` are set. The homelab runs it with **no always-on runners at
all**: the runner machine waits for jobs and starts a one-shot runner for each one. If neither status server can
be reached, jobs wait in GitHub's queue until one is back. The Local CI page lists every repository as a dropdown
with the runners scheduled for it.

- One queue for every repository, **oldest job first**. A job starts while fewer than `CI_MAX_CONCURRENT` (16) run
  and the runner machine has room (load under `CI_MAX_LOAD`, memory + swap over `CI_MIN_FREE_MB`), so light jobs fill
  all the places and heavy ones (browser tests) hold it near the core count. Each job gets a fresh one-shot runner
  registered for its repository just for that job; one repository can use every place.
- **Run now** on a queued job (control users) starts it straight away, past the limits.
- Inside one repository GitHub decides which of its queued jobs a new runner takes (normally the oldest), so the
  order between repositories is exact and inside one repository it is GitHub's.
- The runner machine never holds a GitHub token. Its broker (`deploy/ci-broker/gh-runner-broker`, a systemd service
  on CT 120) long-polls `POST /api/agent/ci/claim` with `CI_BROKER_TOKEN`, gets single-use just-in-time runner configs,
  runs each in a fresh folder (`RUNNER_SLOT` 100-199) and reports back. While it can reach this server it parks the
  always-on runners whenever they're idle; if it can't for 5 minutes it starts them all again, so CI never stops.
  A one-shot runner that got no job is stopped after 10 minutes and its registration deleted.

Set up: create the admin token (resource owner your account, All repositories, **Administration: Read and write**),
pick a random `CI_BROKER_TOKEN` (`openssl rand -hex 32`), put both in `/etc/uptime-monitor.env` on both status
containers, then on the runner machine as root: `cd deploy/ci-broker && echo "$CI_BROKER_TOKEN" | bash install.sh
https://status.example.com`. `/api/agent/` is already outside Cloudflare Access (the agents use it). Dependabot jobs use
the scheduler too once a repository has **Settings → Advanced Security → Dependabot on self-hosted runners** turned on
(the one-shot runners carry the `dependabot` label).

## Data files and retention

| File | Contents | Written |
|---|---|---|
| `monitors.json` | monitor definitions | on change |
| `settings.json` | dashboard settings, webhooks | on change |
| `history.json` | check results and events | every 30 s and on shutdown |
| `self.json` | heartbeat, outages, server events | every 15 s |
| `webmanager.json` | last WebManager status feed answer per server (no token), and each site's last status and hostnames | every poll |
| `ci.json` | Local CI: repositories, runners and running jobs from the last poll, finished jobs (35 days) and which run attempts were already fetched (no token) | every poll |
| `oauth.json` | Claude connector: registered clients, grants, SHA-256 hashes of codes and tokens | on connect, refresh, revoke |
| `admin-password.txt` | generated API token | first start |
| `infra.json` | agents' last reports, decisions, tasks, chats, nightly policy, and the backup plan (`backupPlan`: plan with any fixed backup server times in `pbsTimes`, on/off, revision, where each value came from, overwrite approvals) | on change (500 ms later) |

Retention: individual check results are kept for **24 hours**; hourly summaries for **90 days**; the last 100 status events per monitor. A monitor checked every 60 s uses roughly 200 KB of history (every 20 s, the default since 2.14: about 600 KB). Files are written atomically (temp file + rename), so a crash mid-write won't corrupt them. If a file is unreadable on startup it is renamed to `*.corrupt-<timestamp>` and a fresh one is started.

You can edit `monitors.json` by hand while the app is stopped.
