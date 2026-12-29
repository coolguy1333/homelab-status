# API

Everything the dashboard does goes through a small JSON API, so you can script it too.

## Authentication

Admin endpoints accept either:

- a Cloudflare Access sign-in: the `Cf-Access-Jwt-Assertion` header (or `CF_Authorization` cookie) that Access adds to every request it lets through (what the browser uses; see [CLOUDFLARE_ACCESS.md](CLOUDFLARE_ACCESS.md)), or
- an `Authorization: Bearer <ADMIN_PASSWORD>` header (handy for scripts), or
- a paired phone or tablet: `Authorization: Bearer <device token>` on the same paths under `/api/app/` (see
  [Paired devices](#paired-devices)).

**admin** endpoints need either. **control** endpoints (they add, edit, check or delete monitors, send agents work,
approve, act on containers or the status servers, or change settings) need a Cloudflare Access user listed in `ADMIN_EMAILS`, or the API token with
`CONTROL_API_TOKEN=1`. Anyone else signed in gets `403`. `/api/status` includes `canControl` for the current sign-in.

The site has no login or logout endpoints: Cloudflare Access does that (`/cdn-cgi/access/logout`).

Requests that change data must send `Content-Type: application/json` (this also protects against cross-site request forgery).

Read endpoints (`/api/status`, `GET /api/monitors/:id`) are public when *Public dashboard* is on; otherwise they need auth. Targets (URLs/IPs) are only included for admins, or when *Show URLs / IP addresses to public visitors* is on.

`/api/peer-status` uses a separate `Authorization: Bearer <PEER_TOKEN>` (not the admin password) — see [Peer servers](CONFIGURATION.md#peer-servers-multi-server--federation).

## Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/health` | — | Liveness check. Always public. |
| GET | `/api/peer-status` | peer token | What a federated peer polls (see [Peer servers](CONFIGURATION.md#peer-servers-multi-server--federation)): this server's own name, version and self-uptime. Public if `PEER_TOKEN` is unset, otherwise needs `Authorization: Bearer <PEER_TOKEN>` and also returns `monitors` and `deleted` (used for monitor sync). |
| GET | `/api/status` | view | Everything the dashboard shows: self uptime, counts, all monitors, peers. |
| GET | `/api/monitors` | view | All monitors (same objects as in `/api/status`). |
| GET | `/api/monitors/:id` | view | One monitor with 24 h response-time series, 90 daily buckets and recent events. |
| POST | `/api/monitors` | control | Create a monitor. |
| PUT | `/api/monitors/:id` | control | Update a monitor (send only the fields to change). |
| DELETE | `/api/monitors/:id` | control | Delete a monitor and its history. |
| POST | `/api/monitors/:id/check` | control | Run a check now; returns the updated monitor. |
| GET | `/api/settings` | admin | Current settings. |
| PUT | `/api/settings` | control | Update `title`, `webhooks` (array or newline-separated string), `publicDashboard`, `publicShowTargets`, `webmanagerAlerts`, `agentAccess` (≤ 1000 characters, the "How to reach your agents" sentence for hand-off plans). |
| POST | `/api/auth/login` | — | Only with `AUTH_MODE=password`: `{"password": "<ADMIN_PASSWORD>"}` sets the `hs_session` cookie (HttpOnly, SameSite=Lax, 30 days). Wrong: `401`; 10 wrong in a minute: `429`. |
| POST | `/api/auth/logout` | — | Only with `AUTH_MODE=password`: ends the session and clears the cookie. |
| POST | `/api/settings/test-notification` | control | Send a test message to all webhooks. |
| GET | `/api/oauth/clients` | admin | Claude connector: `{ enabled, url, reason, clients: [{ id, name, redirectHost, accounts, connectedAt, lastUsedAt }] }`. |
| DELETE | `/api/oauth/clients/:id` | control | Revoke a connected client (all its tokens stop working). |
| GET | `/api/overview` | admin | What needs attention and the counts, in one small answer (the same as the Claude connector's `get_overview`): `{ needs_attention: [...], counts, ... }`. The apps' first page. |
| POST | `/api/devices/code` | admin (a person) | A pairing code for the phone app: `{ code: "ABCD-EFGH", expiresAt }` (10 minutes, one use). Only a Cloudflare Access or password sign-in; the API token and paired devices get `403`. `409` with 10 devices of your own (50 in all) paired already. |
| GET | `/api/devices` | admin | Your own paired devices; everyone's if you may control. `{ devices: [{ id, name, platform, by, canControl, active, createdAt, lastUsedAt }], canPair }`. |
| DELETE | `/api/devices/:id` | the pairer, or control | Revoke a paired device: its token stops working at once. |
| POST | `/api/app/pair` | pairing code | `{"code", "name"?, "platform"?}` → `{ token, device, title, version }`. The token (`hsd_…`) is shown this once; only its hash is stored. Wrong: `401`; 10 wrong from one address in a minute: `429`. Each pairing is sent to the notification webhooks and email. |
| DELETE | `/api/app/self` | device token | The device unpairs itself. |
| any | `/api/app/<path>` | device token | The same as `/api/<path>`, signed in as the device (`Authorization: Bearer hsd_…`). An unknown token gets `401` with `revoked: true` (the app forgets it); `429` after 10 unknown tokens from one address in a minute (a known token is never throttled); `403` while the person who paired it may not sign in. A device not used for 90 days is dropped. Not reachable this way (`404`): `app`, `agent`, `auth`, `devices`, `peer-status`, `oauth`, `export`, `import`. |
| GET | `/api/export` | admin | Download monitors and settings as JSON. |
| POST | `/api/import` | control | `{"monitors": [...]}` — adds monitors (same fields as create). |
| GET | `/api/infra` | admin | Agents (reports, tasks, decisions, nightly `policy`, live update `progress`, plus `hostProgress` for a Proxmox host update running alongside it, agent 1.31+), internal services and chats, and `backups`: every backup job once (`jobs`: schedule, `scheduleText`, `nextRuns`, guests, retention, `lastRuns`) and the 24-hour `timeline` (agent 1.25+). |
| GET | `/api/schedule` | admin | Every job that runs on a timer (the **Schedule** tab), read only. Query: `range=6h\|24h\|7d` (default `24h`) or `from`/`to` (ISO 8601 or ms; at most 1 day back and 8 days long), `frequent=1` to also list the runs of jobs more often than every 15 minutes. Returns `{ generatedAt, from, to, tz, kinds, jobs: [{ id, name, kind (backup\|update\|pbs\|timer\|cron\|container\|ci\|homelab), kindLabel, where, host, guest, schedule (as written), scheduleText, tz, everySec, periodMs, enabled, housekeeping, frequent, heavy, nextRuns (10), runs [{t, len, overlap?}] (in the window), lastRun, lastRuns (10, {t, end, status}), unit, service, source, command, user, link }], overlaps: [{ machine, at, a, b, text? }], sources: [{ agent, host, version, scanned, scanAt, guestsScanned, guestsRunning, vmsSkipped, failed, truncated }], ci, webmanager, canSeeCommands }`. `command` and `user` are `null` unless you may control (`canSeeCommands`); agents redact passwords, tokens, keys and URL credentials before sending. Signed in only, whatever `PUBLIC_DASHBOARD` says. |
| PUT | `/api/backup-plan` | control | `{"plan": {guests, storage, frequency, mode, retention, preUpdateBackup, pbsTimes}}`: save the backup plan (it stays off). `pbsTimes` (optional): `{"verify:<id>" \| "prune:<id>" \| "gc:<datastore>": "HH:MM"}` fixed times for the backup server's jobs; 400 if one would run into the plan's backups, a host's pre-update backups or another fixed time. Answers with the plan view (also in `/api/infra` as `backupPlan`: the plan, where each value came from, guests, storages, update times, and the owner agent's `status`: managed and replaced jobs, hand edits (`drift`), the Turn-on `preview`, and `pbs`: the backup server's jobs on the plan's datastore with their times, lengths and what they are kept clear of). |
| POST | `/api/backup-plan/state` | control | `{"enabled": true|false}`: Turn on / Turn off. The agent that manages the backup server carries it out on its next sync. |
| POST | `/api/backup-plan/overwrite` | control | `{"job": "hls-backup-N"}`: put the plan back on a managed job that was edited in Proxmox. |
| POST | `/api/infra/:agent/actions` | control | `{"type", "vmid"}`. Container types: `start`, `shutdown`, `reboot`, `snapshot`, `backup`, `check`, `update`, `update-security`. Host types (no `vmid`): `update-all`, `update-all-security`, `check-updates`. Backup server types (no `vmid`, only the agent that manages it): `check-pbs-updates`, `pbs-update-all`, `pbs-update-security`. |
| GET | `/api/infra/:agent/logs` | admin | The newest lines (up to 1000) of that agent's `~/agent/logs/agent.log`: `{ "lines": [{ "t", "p" (process), "l" (info/warn/error), "m" }] }` (agent 1.9+). |
| GET | `/api/infra/:agent/events` | admin | The agent's event history kept by the dashboard (what Activity shows): up to 3000 events, 30 days. |
| GET | `/api/infra/:agent/runs/:id` | admin | One update run's full log (`/api/infra` lists the runs under each agent's `runs`). |
| POST | `/api/infra/:agent/policy` | control | `{"securityOnly": true}` makes that host's nightly run install security updates only (agent 1.9+). `{"pbs": "ask" \| "security"}` sets the backup server's nightly run (agent 1.17+). Fields left out keep their value. |
| POST | `/api/infra/:agent/decision` | control | `{"id", "decision": "approve" \| "deny", "packages"?: [...]}` for an item waiting for approval. |
| POST | `/api/infra/:agent/tasks` | control | `{"text", "chat"?}` asks one agent (`:agent` = `_all` asks every agent). |
| POST | `/api/infra/:agent/tasks/:id/cancel` | control | Cancel a message the agent has not picked up yet. |
| DELETE | `/api/infra/:agent/tasks/:id` | control | Delete a message and its answer (`/api/infra/_all/groups/:group` for a datacenter message). |
| POST / DELETE | `/api/infra/chats`, `/api/infra/chats/:id`, `/api/infra/chats/:id/rename` | control | Create (`{"scope", "title"?}`), delete and rename (`{"title"}`) chats. |
| GET | `/api/ci` | admin | Local CI (GitHub Actions): `{ enabled, pollMs, polledAt, error, limitedUntil, rate: { limit, remaining, reset }, lastCalls: { made, notModified }, runnerCt, historySince, repos, runners: [{ repo, name, status, busy, labels, job }], github, queue, recent, stats: { days, from, totals, byRepo, byDay }, orgs: [{ org, tokenSetting, ownSetting, fallback, repos, error, note, listedAt }] }` (`orgs`: `GITHUB_CI_ORGS`, empty when unset; `extra.orgs` says the same for the scheduler's admin tokens), or `{ enabled: false, setting: 'GITHUB_CI_TOKEN' }`. Signed in only, whatever `PUBLIC_DASHBOARD` says. |
| POST | `/api/ci/promote` | control | **Run now**: `{ job: <GitHub job id> }` starts a one-shot runner for that queued job's repository straight away. 409 if one is already starting for every waiting job of that repository. |
| POST | `/api/agent/ci/claim` | broker token | The runner machine's broker long-polls (`{ wait, version, fallback, parked, load1, cores, memFreeMb, swapFreeMb }`) for `{ helpers: [{ id, repo, name, slot, jit }], schedule, max }`. Each config is handed out once. |
| POST | `/api/agent/ci/report` | broker token | `{ id, state: running \| done \| idle \| failed, result }`. |
| GET | `/api/webmanager` | admin | WebManager's status feed: `{ enabled, pollMs, sitesFrom, servers: [{ id, url, name, reachable, error, fails, checkedAt, lastOkAt, sitesShown, data, fromGroup, agentDown }], sites: [{ …feed fields, monitor, restartsRoseAt }] }`, or `{ enabled: false }`. Signed in only, whatever `PUBLIC_DASHBOARD` says. |
| GET | `/api/servers` | admin | The two status servers (um-ha pair): versions, roles, auto-install. |
| POST | `/api/servers/control` | control | `{"action": "check" \| "install" \| "auto_on" \| "auto_off" \| "sync_now", "target": "self" \| "peer", "commit"?}`. |
| POST | `/api/agent/report`, `/api/agent/sync` | agent token | Used by the agents (report every 5 min; quick sync / long-poll for new work and live progress). |
| POST | `/api/agent/lease` | agent token | The datacenter-wide update lease: `{"op":"acquire","id","what","ttl"}` → `{granted, holder, what, until}`; `{"op":"release","id"}`. One agent updates or reboots at a time. |

## Monitor fields

```json
{
  "name": "Proxmox UI",
  "type": "http",               // "http" | "ping" | "tcp"
  "target": "https://192.168.1.10:8006",
  "port": null,                 // required for tcp
  "interval": 60,               // seconds, 10–86400
  "timeout": 10,                // seconds, 1–120
  "retries": 1,                 // 0–10
  "method": "GET",              // http: GET | HEAD
  "acceptedStatus": "200-399",  // http
  "keyword": "",                // http
  "invertKeyword": false,       // http
  "followRedirects": true,      // http
  "ignoreTls": true,            // http
  "paused": false
}
```

Validation errors return `400 {"error": "..."}`.

## Examples

```bash
PW='your-admin-password'
URL=http://localhost:3000

# health
curl -s $URL/api/health

# add a ping monitor (changing monitors with the token needs CONTROL_API_TOKEN=1 on the server)
curl -s -X POST $URL/api/monitors \
  -H "Authorization: Bearer $PW" -H 'Content-Type: application/json' \
  -d '{"name":"Router","type":"ping","target":"192.168.1.1","interval":30}'

# add a TCP monitor
curl -s -X POST $URL/api/monitors \
  -H "Authorization: Bearer $PW" -H 'Content-Type: application/json' \
  -d '{"name":"SSH on server","type":"tcp","target":"192.168.1.10","port":22}'

# pause a monitor
curl -s -X PUT $URL/api/monitors/<id> \
  -H "Authorization: Bearer $PW" -H 'Content-Type: application/json' \
  -d '{"paused":true}'

# list names and statuses (needs jq)
curl -s $URL/api/status | jq -r '.monitors[] | "\(.status)\t\(.name)"'
```

## `/api/status` response (abridged)

```json
{
  "title": "Uptime Monitor",
  "authed": false,
  "user": null,
  "auth": { "cloudflare": true, "team": "https://your-team.cloudflareaccess.com" },
  "version": "1.0.0",
  "counts": { "up": 4, "down": 1, "pending": 0, "paused": 0 },
  "self": {
    "status": "up",
    "startedAt": 1790308523589,
    "processUptime": 86400,
    "uptime": { "24h": 100, "7d": 99.93, "30d": 99.98, "90d": 99.99 },
    "restarts": 3,
    "lastDowntime": { "start": 1790200000000, "end": 1790200300000, "reason": "Stopped" },
    "daily": [{ "t": 1782532523589, "pct": 100 }, "..."],
    "events": [{ "t": 1790308523589, "status": "up", "msg": "Started again" }]
  },
  "monitors": [
    {
      "id": "a1b2c3d4e5f6",
      "name": "Website",
      "type": "http",
      "status": "up",
      "last": { "t": 1790308523589, "ok": true, "ms": 84.2, "msg": "HTTP 200" },
      "avgMs24h": 91.3,
      "uptime": { "24h": 100, "7d": 99.9, "30d": 99.95, "90d": null },
      "recent": [{ "t": 1790308523589, "ok": true, "ms": 84.2, "msg": "HTTP 200" }],
      "cert": { "validTo": "2026-12-01T00:00:00.000Z", "daysLeft": 67, "issuer": "Let's Encrypt" }
    }
  ],
  "peers": [
    {
      "url": "https://status-eu.example.com",
      "name": "EU",
      "reachable": true,
      "error": null,
      "checkedAt": 1790308523589,
      "version": "1.2.0",
      "self": { "status": "up", "uptime": { "24h": 100, "7d": 99.97, "30d": 100, "90d": 100 }, "...": "same shape as the top-level self" },
      "observedUptime": { "24h": 100, "7d": 100, "30d": 99.9, "90d": null }
    }
  ]
}
```

Times are Unix milliseconds. Uptime values are percentages, or `null` when there is no data for that window. `peers` is only present when `PEERS` is configured (see [Peer servers](CONFIGURATION.md#peer-servers-multi-server--federation)); `self` inside a peer entry is that peer's own last-reported self-uptime (kept even if `reachable` is currently `false`; only `uptime`, `daily`, `processUptime`, `restarts` and `downtimeCount30d` are kept, as plain numbers), and `observedUptime` is that peer's uptime as seen from this server's own polling. Like monitor targets, `url` is only included for admins or when *Show URLs / IP addresses to public visitors* is on; otherwise unnamed peers appear as "Server 1", "Server 2", ….

## Paired devices

The phone and tablet apps sign in with a pairing code instead of a password:

```bash
# 1. signed in on the dashboard (here: the session cookie of AUTH_MODE=password), ask for a code
curl -s -X POST -H 'Content-Type: application/json' -b "hs_session=$SESSION" -d '{}' https://status.example.com/api/devices/code
# {"code":"ABCD-EFGH","expiresAt":1766350000000}

# 2. the app trades it for its own token (no sign-in: the code is the proof)
curl -s -X POST -H 'Content-Type: application/json' -d '{"code":"ABCD-EFGH","name":"My phone","platform":"ios"}' \
  https://status.example.com/api/app/pair
# {"token":"hsd_…","device":{…},"title":"Homelab Status","version":"…"}

# 3. from then on: the normal API, under /api/app/
curl -s -H 'Authorization: Bearer hsd_…' https://status.example.com/api/app/overview
```

A device sees what the person who paired it sees, and can control only if that person could control when they
paired it and still can. `/api/app/status` says so in `canControl`. Behind Cloudflare Access, `api/app/` has to be
in the Bypass application ([CLOUDFLARE_ACCESS.md](CLOUDFLARE_ACCESS.md#phone-and-tablet-apps)).

## Claude connector (MCP)

Read-only MCP server for Claude (see [Configuration](CONFIGURATION.md#claude-connector-mcp)). These endpoints are
off when `MCP_ENABLED=false` or `PUBLIC_URL` is unset.

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/.well-known/oauth-protected-resource` (also `/mcp` suffix) | — | `{ resource: "$PUBLIC_URL/mcp", authorization_servers: ["$PUBLIC_URL"], ... }` |
| GET | `/.well-known/oauth-authorization-server` | — | Issuer `$PUBLIC_URL`, `code_challenge_methods_supported: ["S256"]`, grants `authorization_code` + `refresh_token`, `token_endpoint_auth_methods_supported: ["none"]`, scopes `read`, `offline_access`. |
| POST | `/oauth/register` | — | Dynamic client registration (JSON). `redirect_uris` must be in `MCP_REDIRECT_ALLOWLIST`; returns `201` with `client_id`. |
| GET | `/oauth/authorize` | Cloudflare Access | Authorization code + PKCE (S256 required). Shows the Approve / Deny page; then redirects to `redirect_uri` with `code`, `state`, `iss`. |
| POST | `/oauth/token` | — | `application/x-www-form-urlencoded`. `grant_type=authorization_code` (`code`, `redirect_uri`, `client_id`, `code_verifier`) or `refresh_token` (`refresh_token`, `client_id`). Errors: `401 invalid_client` (unknown client), `400 invalid_grant` (bad, expired or reused code/refresh token). |
| POST | `/mcp` | OAuth access token | MCP Streamable HTTP, stateless, JSON responses. Without a valid token: `401` with `WWW-Authenticate: Bearer resource_metadata="$PUBLIC_URL/.well-known/oauth-protected-resource"`. `GET`/`DELETE` answer `405`. 60 calls/minute per client (`429`). |

Tools (arguments in brackets are optional; lists take `limit` (default 50, max 200) and `offset`, and answer
`{ total, offset, items, next_offset? }`). Times are ISO 8601, percentages numbers 0–100.

| Tool | Arguments | Returns |
|---|---|---|
| `get_overview` | — | `needs_attention` [{level, area, text}] (the Overview logic), `counts` {monitors_up, monitors_down, agents_online, agents_total, containers_stopped, vms_running, vms_total, approvals_waiting, backup_problems}, `version`, `ha_role` |
| `list_monitors` | [status: up\|down\|paused] | id, name, type, status, uptime_24h, uptime_30d, last_check_at, response_ms, target |
| `get_monitor` | id | the above + `last_24h` (≤ 48 points {t, up_pct, avg_ms}) + last 20 `events` |
| `list_agents` | — | name, online, last_report_at, agent_version, host {name, cpu_pct, mem_pct, storage [{name, used_pct}]} |
| `list_containers` | [agent], [status: running\|stopped] | agent, vmid, name, status, cpu_pct, mem_pct, disk_pct, updates {total, security}, last_backup_at, failed_services (internal service checks of that container that are down) |
| `list_vms` | [agent], [status: running\|stopped] | agent, vmid, name, status, start_at_boot, uptime_s, cpu_pct, mem_pct, disk_bytes, guest_agent, last_backup_at, failed_services. VMs are monitored only (agent 1.19+) |
| `list_approvals` | [agent] | id, agent, kind, title, packages (≤ 50 {name, from, to}; `packages_total` when cut), since |
| `list_update_runs` | agent, [limit ≤ 40] | id, title, mode, started_at, finished_at, result (ok\|warnings\|problems), containers {done, total}, outcome {installed, held, rolled_back, failed} |
| `get_update_run` | agent, id, [log_lines: 100, ≤ 200] | the above + summary, containers_outcome [{vmid, name, outcome, detail}], log tail |
| `get_backups` | [agent] | jobs {id, schedule, storage, enabled}, last_backups per container {vmid, at, size, verified}, failed_runs, stale_backups (missing or > 26 h), unreachable_storage |
| `list_events` | [agent], [level], [since] | t, agent, level, message (newest first) |
| `get_agent_logs` | agent, [level], [limit: 100, ≤ 200] | lines {t, process, level, message} (oldest first) |
| `get_claude_usage` | [agent] | today / week / month {runs, input, output, cache_read, cache_write, cost} + last 15 runs {t, agent, kind, label, tokens, cost} |
| `list_services` | [agent], [status: up\|down\|stale] | agent, container, guest (container\|vm), vmid, ip, port, check, process, status, since, uptime_24h, last_check_at, response_ms |
| `get_ha_status` | — | role, epoch, last_sync_at, peer_reachable, peer_healthy (all `null` without um-ha). `last_sync_at` is when the replica last copied the primary's data: on the primary (or one handing over) it is the other server's last copy of this server's data, the same time the Servers page shows on the replica's card (`null` if the other server isn't a replica or hasn't copied yet); on a replica it is its own last copy |
| `get_webmanager` | [server], [status] | `enabled`, `sites_from`, `servers` [{name, url, reachable, error, consecutive_failures, role, version, update, cpu/memory/disk, replication, failover, health, backups, …}], `sites` (paged) [{id, name, hostnames, kind, status, up, uptime_30d, up_source (monitor\|webmanager), source, app}]. `server` = hostname or URL; `status` = up, down or a WebManager status |
| `get_local_ci` | [repo] | `enabled`, `polled_at`, `error`, `rate_limited_until`, `rate`, `repositories`, `runners` [{repo, name, status, busy, labels, job}], `github_hosted_running`, `queue` (with `waiting_s`), `recent` (paged; `duration_s`, `queue_wait_s`, `runner_kind` homelab\|github), `stats` {totals, by_repo, by_day}. `repo` = owner/name or name |
| `list_schedule` | [kind: backup\|update\|pbs\|timer\|cron\|container\|ci\|homelab], [host], [from], [to], [limit], [offset] | `from`, `to` (default now..+24 h; at most 1 day back, 8 days long), `time_zone`, `jobs` (paged, soonest first) [{id, name, kind, where, host, container {vmid, name}, schedule, schedule_text, time_zone, every_s, enabled, housekeeping, heavy, more_often_than_15_min, next_runs (5), runs_in_window (≤ 50) + runs_in_window_total, last_run / last_runs {at, duration_s, status}, unit, command, user}], `overlaps` [{host, at, a, b}] (heavy jobs at the same time on one host), `not_read` per agent (containers read, VMs not read, failures, older agents). `host` = host, container name or ID, repository or agent. `command`/`user` only for people who may control |
