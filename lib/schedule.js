'use strict';
// The Schedule tab: one list of everything that runs on a timer across the homelab, and its timeline. Read only.
//
// Sources (each row says which):
//   - the agents' backup jobs, the backup server's jobs (GC, verify, prune, sync) and each host's nightly update
//     (what every agent reports; lib/backups.js lists the backup jobs once, cluster-wide jobs included),
//   - the pre-update backups when the backup plan does them (agent 1.26+),
//   - every systemd timer and cron entry on each Proxmox host, the backup server and inside each running container
//     (agent 1.26+: its schedule scan, sent when discovery runs; older agents simply don't send one),
//   - the agents' own loops (discovery, service checks, backups refresh, report),
//   - Homelab Status's own timed work (each monitor's check, the CI poller, the WebManager feed, ...),
//   - GitHub Actions workflows with "on: schedule" in the repositories lib/ci.js polls.
// WebManager's status feed has no list of its scheduled jobs (only its watchdog's last run and newest backup), so
// those aren't shown; its container's own systemd timers are, through the agents' scan.
//
// Commands can only come from the agents' scan, which redacts secrets before sending; this view is for signed-in
// admins only (the server checks).
const cal = require('./calendar');
const { jobsView, nightlyLength } = require('./backups');
const { hostOf, overlapText } = require('./overview');

const KINDS = { backup: 'Backup', update: 'Update', pbs: 'Backup server', timer: 'System timer', cron: 'Cron', container: 'Container', ci: 'CI', homelab: 'Homelab Status' };
const FREQUENT_MS = 15 * 60e3;          // jobs that run more often than this are left off the timeline by default
const MAX_RUNS = 3000;                  // per job and range (a timeline can't show more anyway)
const BAND_RUNS = 500;                  // opts.bands: a frequent job with more runs than this is sent as one band
const MIN_RUN_MS = 3 * 60e3;            // a heavy run with no known duration is drawn (and checked for overlaps) this long
const SCAN_MAX_JOBS = 1500;

// System housekeeping: hidden by default (a toggle shows it). Names of timers/services (without .timer/.service),
// cron programs and cron.daily scripts. Certificate renewals are NOT housekeeping: the owner wants to see those.
const HOUSEKEEPING = new RegExp('^(?:' + [
  'apt-daily(?:-upgrade)?', 'apt-compat', 'apt-listchanges', 'apt-show-versions', 'dpkg(?:-db-backup)?', 'logrotate', 'man-db', 'mandb',
  'fstrim', 'e2scrub(?:_all(?:_cron)?|_reap)?', 'systemd-[a-z0-9-]+', 'motd-news', 'phpsessionclean', 'sessionclean',
  'sysstat-(?:collect|summary|rotate)', 'sysstat', 'debian-sa1', 'ua-timer', 'update-notifier-[a-z0-9-]+', 'plocate-updatedb', 'plocate',
  'mlocate', 'updatedb(?:\\.mlocate)?', 'locate', 'fwupd-refresh', 'snapd\\.[a-z0-9.-]+', 'anacron', 'exim4-base', 'pve-daily-update',
  'proxmox-backup-daily-update', 'popularity-contest', 'shadow', 'passwd', 'sa-update', 'spamassassin(?:-maintenance)?', 'ntpsec-rotate-stats',
  'logwatch', 'rsyslog', 'lvm2-[a-z0-9-]+', 'mdcheck_[a-z]+', 'mdmonitor-oneshot', 'xfs_scrub_all', 'zfs-scrub-[a-z0-9-]+', 'btrfs-[a-z0-9-]+',
  'apport-autoreport', 'apt', 'bsdmainutils', 'calendar', 'cracklib-runtime', 'dpkg-statoverride', 'aptitude', 'ntp', 'quota', 'pve-ha-crm',
].join('|') + ')$', 'i');
const PBS_HEAVY = ['gc', 'garbage', 'prune', 'verify'];

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v, max) => (typeof v === 'string' && v ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').slice(0, max) : null);
const arr = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const times = (v, max) => arr(v, max).filter(t => num(t) && t > 0);

function baseName(s) { return String(s || '').replace(/\.(timer|service)$/, '').replace(/\s.*$/, '').split('/').pop(); }

function isHousekeeping(row) {
  if (row.housekeeping != null) return row.housekeeping;
  if (row.type === 'cron-dir') {
    const scripts = row.scripts || [];
    return scripts.length === 0 || scripts.every(s => HOUSEKEEPING.test(s));
  }
  const names = [row.unit, row.service, row.type === 'cron' ? row.name : null].filter(Boolean).map(baseName);
  return names.length > 0 && names.some(n => HOUSEKEEPING.test(n));
}

// ------------------------------------------------------------ the agents' scan as stored (bounded, typed)
function cleanRun(r) {
  if (!r || typeof r !== 'object' || !num(r.t)) return null;
  return { t: r.t, end: num(r.end) && r.end >= r.t ? r.end : null, status: str(r.status, 60), ...(r.dayOnly ? { dayOnly: true } : {}) };
}
function cleanScanJob(j) {
  if (!j || typeof j !== 'object' || !str(j.id, 300)) return null;
  const kind = KINDS[j.kind] ? j.kind : 'timer';
  const guest = j.guest && typeof j.guest === 'object' && Number.isInteger(j.guest.vmid) ? { vmid: j.guest.vmid, name: str(j.guest.name, 80) } : null;
  return {
    id: str(j.id, 300), kind, type: str(j.type, 20) || 'timer', scope: str(j.scope, 10) || 'host',
    name: str(j.name, 160) || str(j.unit, 160) || 'job', unit: str(j.unit, 160), service: str(j.service, 160), source: str(j.source, 200),
    where: str(j.where, 120), host: str(j.host, 80), guest,
    schedule: str(j.schedule, 300), scheduleText: str(j.scheduleText, 300), parsed: j.parsed === true, tz: str(j.tz, 60),
    everySec: num(j.everySec), randomSec: num(j.randomSec), periodMs: num(j.periodMs),
    enabled: j.enabled !== false, unitFileState: str(j.unitFileState, 30),
    command: str(j.command, 500), user: str(j.user, 40), scripts: arr(j.scripts, 40).map(s => str(s, 80)).filter(Boolean),
    nextRuns: times(j.nextRuns, 10), runs: times(j.runs, 200),
    lastRun: cleanRun(j.lastRun), lastRuns: arr(j.lastRuns, 10).map(cleanRun).filter(Boolean),
    backupId: str(j.backupId, 200),
  };
}
// What an agent's report carries in scheduleScan (agent 1.26+): kept per agent (DATA_DIR/schedule.json).
function cleanScan(sc) {
  if (!sc || typeof sc !== 'object' || !Array.isArray(sc.jobs)) return null;
  return {
    rev: str(String(sc.rev ?? ''), 40), t: num(sc.t), hostTz: str(sc.hostTz, 60), guestsOn: sc.guestsOn !== false,
    guestsScanned: num(sc.guestsScanned) || 0, guestsRunning: num(sc.guestsRunning) || 0, vmsSkipped: num(sc.vmsSkipped) || 0,
    failed: arr(sc.failed, 50).map(f => f && typeof f === 'object' ? { where: str(f.where, 120), vmid: num(f.vmid), error: str(f.error, 200) } : null).filter(Boolean),
    truncated: sc.truncated === true, dropped: arr(sc.dropped, 200).filter(Number.isInteger),
    jobs: sc.jobs.slice(0, SCAN_MAX_JOBS).map(cleanScanJob).filter(Boolean),
  };
}

// ------------------------------------------------------------ runs
// A row's runs between from and to: from its schedule when the server can read it (spec + tz), else from evenly
// spaced runs (everySec / periodMs, counted from a known run), else the runs the source listed.
function runsFor(row, from, to, max = MAX_RUNS) {
  if (row._spec && row.tz) return cal.runsBetween(row._spec, from - 1, to, row.tz, max);
  const known = [...new Set([...(row.runs || []), ...(row.nextRuns || [])])].filter(t => t > from - (row.len || 0) && t <= to).sort((a, b) => a - b);
  const period = row.periodMs || (row.everySec ? row.everySec * 1000 : null);
  if (!period) return known.slice(0, max);
  let anchor = [...(row.runs || []), ...(row.nextRuns || [])].filter(t => t >= from).sort((a, b) => a - b)[0];
  if (!anchor) {
    const last = (row.lastRun && row.lastRun.t) || null;
    anchor = last ? last + Math.ceil(Math.max(1, from - last) / period) * period : null;
    if (anchor && anchor - period >= from) anchor -= period;
  }
  if (!anchor) return known.slice(0, max);
  const out = new Set(known.filter(t => t < anchor));
  for (let t = anchor; t <= to && out.size < max; t += period) out.add(t);
  return [...out].sort((a, b) => a - b).slice(0, max);
}
const periodMs = row => row.periodMs || (row.everySec ? row.everySec * 1000 : null) || (row._spec ? cal.periodOf(row._spec) : null);

function medianDuration(runs) {
  const d = (runs || []).map(r => (r.end && r.t ? r.end - r.t : null)).filter(x => x != null && x >= 0).sort((a, b) => a - b);
  return d.length ? d[Math.floor(d.length / 2)] : null;
}

// ------------------------------------------------------------ building the rows
const updateLength = runs => nightlyLength(runs);

function rowsFromBackups(agents) {
  const rows = [];
  const hostTz = new Map(agents.map(a => [hostOf(a), (a.report && a.report.schedule && a.report.schedule.tz) || null]));
  for (const j of jobsView(agents)) {
    const isPbs = j.source === 'pbs';
    const type = isPbs ? String(j.key.split(':')[2] || '') : 'job';
    const hosts = [...new Set(j.hosts || [])];
    // Older agents send the calendar without reading it: the server reads it with the same rules (a form it
    // doesn't know gives no runs, never a guess).
    const own = j.schedule && !j.scheduleText ? cal.parseCalendar(cal.splitCalendarTz(j.schedule)[0]) : null;
    const tz = j.tz || cal.splitCalendarTz(j.schedule || '')[1] || hostTz.get(hosts[0]) || null;
    rows.push({
      id: `backup:${j.key}`, kind: isPbs ? 'pbs' : 'backup', type: isPbs ? `pbs-${type}` : j.source === 'timer' || j.source === 'cron' ? j.source : 'job',
      name: j.managed ? `${j.name} (backup plan)` : j.planSet ? `${j.name} (time set by the backup plan)` : j.name, where: hosts.join(', ') || j.where || null,
      host: hosts.length > 1 ? 'All hosts' : hosts[0] || null, machines: hosts,
      schedule: j.schedule, scheduleText: j.scheduleText || (own ? cal.describe(own) : null), tz, enabled: j.enabled,
      command: j.command || null, source: j.sourceLabel, link: '#backups',
      nextRuns: j.nextRuns || [], runs: j.runs24 || [],
      lastRuns: (j.lastRuns || []).map(r => ({ t: r.t, end: r.end, status: r.status, host: r.host })),
      heavy: !isPbs || PBS_HEAVY.some(k => type.startsWith(k)), housekeeping: false,
      len: Math.max(MIN_RUN_MS, j.lastDuration || 0), managed: j.managed || false,
      detail: [j.guests ? `Guests: ${j.guests}` : null, j.storage ? `Storage: ${j.storage}` : null, j.mode ? `Mode: ${j.mode}` : null,
        j.retention ? `Retention: ${j.retention.text}` : null,
        j.planSet ? `Time set by the backup plan to keep it clear of backups and updates; it was ${j.planSet.orig || '—'} and goes back when the plan is turned off` : null].filter(Boolean),
      // The datastore it writes to (backups) or works on (backup server jobs): checked for overlaps too.
      targets: j.target ? [j.target] : [], planSet: j.planSet || null,
      // The server reads the schedule itself for the 7-day range (Proxmox/PBS calendar events), unless the agent
      // couldn't: then only the runs it listed (never a guess).
      _spec: own || (j.parsed && j.schedule ? cal.parseCalendar(cal.splitCalendarTz(j.schedule)[0]) : null),
      backupKey: j.key, sourceId: j.id,
    });
  }
  return rows;
}

function rowsFromAgent(a, scan, runList, planTarget = null) {
  const r = a.report || {};
  const sch = r.schedule || {};
  const host = hostOf(a);
  const rows = [];
  if (sch.updates) {
    const len = updateLength(runList);
    const nightly = (runList || []).filter(x => x.kind === 'run' && x.target !== 'pbs').slice(0, 10)
      .map(x => ({ t: x.t, end: x.end || null, status: x.level === 'error' ? 'problems' : x.level === 'warn' ? 'warnings' : 'OK' }));
    const spec = cal.parseCalendar(sch.updates);
    const base = {
      kind: 'update', where: host, host, machines: [host], tz: sch.tz || null, schedule: sch.updates,
      scheduleText: spec ? cal.describe(spec) : `daily at ${sch.updates}`, enabled: true, nextRuns: sch.updateNext || [], runs: sch.updateNext || [],
      _spec: spec && sch.tz ? spec : null, heavy: true, housekeeping: false, len, link: '#updates', agent: a.name,
    };
    rows.push({ ...base, id: `update:${a.name}`, type: 'update', name: `Nightly update on ${host}`,
      command: `hl-update.timer → hl_agent.py update${sch.securityOnly ? ' (security updates only)' : ''}`, lastRuns: nightly.reverse() });
    if (sch.preUpdateBackup) {
      rows.push({ ...base, id: `preupdate:${a.name}`, kind: 'backup', type: 'pre-update-backup', name: `Pre-update backups on ${host}`,
        scheduleText: `${base.scheduleText}, each container right before its update`, link: '#backups', lastRuns: [],
        command: 'vzdump of each container to the backup plan\'s storage, right before its snapshot', pairOf: `update:${a.name}`,
        targets: planTarget ? [planTarget] : [] });
    }
  }
  for (const l of arr(sch.loops, 20)) {
    if (!l || !num(l.everySec)) continue;
    rows.push({
      id: `agent:${a.name}:${str(l.id, 40)}`, kind: 'homelab', type: 'loop', name: `${str(l.name, 100)} (${a.name})`, where: `agent ${a.name} on ${host}`,
      host: 'Homelab Status', everySec: l.everySec, scheduleText: `every ${spanWords(l.everySec)}`, schedule: null, enabled: true,
      lastRun: num(l.last) ? { t: l.last, end: null, status: null } : null, lastRuns: num(l.last) ? [{ t: l.last, end: null, status: null }] : [],
      command: str(l.what, 300), housekeeping: false, heavy: false, agent: a.name,
    });
  }
  for (const j of (scan && scan.jobs) || []) {
    rows.push({ ...j, id: `${a.name}:${j.id}`, agent: a.name, scanAt: scan.t, len: medianDuration(j.lastRuns) || 0,
      host: j.host || host, machines: [j.guest ? `${j.host || host}/${j.guest.vmid}` : j.host || host],
      heavy: j.kind === 'backup', link: j.kind === 'backup' ? '#backups' : null,
      // Cron lines are read here too: the agent lists at most 120 runs, too few for a week of a 5-minute job.
      // (Timers keep the agent's runs: systemd's own next run includes its random delay.)
      _spec: j.type === 'cron' && j.parsed && j.tz && j.schedule ? cal.parseCronSpec(j.schedule) : null });
  }
  return rows;
}

function spanWords(sec) {
  for (const [size, unit] of [[86400, 'day'], [3600, 'hour'], [60, 'minute']]) {
    if (sec >= size && sec % size === 0) { const n = sec / size; return `${n === 1 ? '' : `${n} `}${unit}${n === 1 ? '' : 's'}`; }
  }
  return `${sec} seconds`;
}

// GitHub Actions workflows with "on: schedule" (lib/ci.js scheduledWorkflows()): cron in UTC.
function rowsFromCi(list) {
  const rows = [];
  for (const w of list || []) {
    const specs = (w.crons || []).map(c => cal.parseCronSpec(c));
    const ok = specs.length && specs.every(Boolean);
    const words = ok ? specs.map(cal.describe) : [];
    rows.push({
      id: `ci:${w.repo}:${w.id}`, kind: 'ci', type: 'workflow', name: w.name || w.path, where: w.repo, host: 'GitHub', machines: [w.repo],
      schedule: (w.crons || []).join('; '), scheduleText: ok && words.every(Boolean) ? `${words.join(' and ')} (UTC; GitHub may start it late)` : null,
      tz: 'UTC', enabled: w.state === 'active', command: w.path, link: w.url || null,
      lastRuns: (w.runs || []).slice(0, 10).map(r => ({ t: r.t, end: r.end || null, status: r.conclusion || r.status || null, url: r.url || null })).reverse(),
      _specs: ok ? specs : null, heavy: false, housekeeping: false, len: medianDuration(w.runs) || 0,
    });
  }
  return rows;
}

// ------------------------------------------------------------ overlaps between heavy jobs on the same host or guest
// A backup server datastore (row.targets, e.g. "pbs1 (store1)") counts too: there a backup server job (GC, verify,
// prune) overlapping anything that writes to the datastore is an overlap; backups writing side by side are not.
function overlaps(rows, from, to) {
  const byMachine = new Map();
  const targets = new Set();
  for (const r of rows) {
    if (!r.heavy || !r.enabled) continue;
    const places = [...new Set([...(r.machines || []), ...(r.targets || [])])];
    for (const m of r.targets || []) targets.add(m);
    for (const m of places) for (const t of r._runs || []) {
      if (t + (r.len || 0) <= from || t > to) continue;
      if (!byMachine.has(m)) byMachine.set(m, []);
      byMachine.get(m).push({ r, t, end: t + Math.max(MIN_RUN_MS, r.len || 0) });
    }
  }
  const out = [];
  const seen = new Set();
  for (const [machine, runs] of byMachine) {
    runs.sort((a, b) => a.t - b.t);
    for (let i = 0; i < runs.length; i++) {
      for (let j = i + 1; j < runs.length && runs[j].t < runs[i].end; j++) {
        const a = runs[i], b = runs[j];
        if (a.r.id === b.r.id || a.r.pairOf === b.r.id || b.r.pairOf === a.r.id) continue;   // a pre-update backup is part of its update
        const onStore = targets.has(machine) && (a.r.targets || []).includes(machine) && (b.r.targets || []).includes(machine);
        if (onStore && (a.r.kind === 'pbs') === (b.r.kind === 'pbs')) continue;   // two writers, or two server jobs (seen on the server itself)
        const key = `${machine}|${[a.r.id, b.r.id].sort().join('|')}|${Math.floor(b.t / 60e3)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const [srv, wr] = a.r.kind === 'pbs' ? [a, b] : [b, a];
        out.push({ machine, at: b.t, a: { id: a.r.id, name: a.r.name, kind: a.r.kind, t: a.t, end: a.end }, b: { id: b.r.id, name: b.r.name, kind: b.r.kind, t: b.t, end: b.end },
          ...(onStore ? { datastore: true, text: `${srv.r.name} runs on ${machine} while ${wr.r.name} write${wr.r.type === 'pre-update-backup' ? '' : 's'} to it` } : {}) });
      }
    }
  }
  return out.sort((x, y) => x.at - y.at);
}

// The agents' own overlap warning (agent 1.24+: a backup starting less than backup_wait_min before the nightly
// update) is kept as it is: the update waits for the backup, so the durations alone may not show it.
function agentOverlaps(agents, rows, from, to) {
  const out = [];
  for (const a of agents) {
    const sch = (a.report && a.report.schedule) || {};
    const ov = sch.backupOverlap || [];
    if (!ov.length) continue;
    const upd = rows.find(r => r.id === `update:${a.name}`);
    if (!upd) continue;
    const text = overlapText(hostOf(a), ov);
    for (const t of upd._runs || []) {
      if (t < from || t > to) continue;
      const b = rows.find(r => r.kind === 'backup' && r.sourceId && ov.some(o => o.job === r.sourceId));
      out.push({ machine: hostOf(a), at: t, text, a: { id: upd.id, name: upd.name, kind: 'update', t, end: t + upd.len }, ...(b ? { b: { id: b.id, name: b.name, kind: 'backup' } } : {}) });
    }
  }
  return out;
}

// ------------------------------------------------------------ the view
// ctx: { agents (infra.agentStates()), scans {agent: cleanScan}, runLists {agent: infra.runList()}, ci (scheduled
// workflows), homelab (rows from server.js), history {row id: [run]} }. opts: { now, from, to, frequent,
// bands (send frequent jobs with very many runs as band: { from, to, count } instead of every run) }.
function buildSchedule(ctx, opts = {}) {
  const now = opts.now || Date.now();
  const from = opts.from || now;
  const to = opts.to || now + 24 * 3600e3;
  const agents = (ctx.agents || []).filter(a => a.report);
  let rows = rowsFromBackups(agents);
  const planTarget = (rows.find(r => r.managed && r.enabled && r.targets && r.targets.length) || { targets: [] }).targets[0] || null;
  const backupIds = new Map();   // "agent|timer:x" of jobs the Backups page already lists
  for (const a of agents) for (const j of ((a.report.backups && a.report.backups.jobs) || [])) if (j.source === 'timer' || j.source === 'cron') backupIds.set(`${a.name}|${j.id}`, true);
  for (const a of agents) {
    const scan = (ctx.scans || {})[a.name] || null;
    for (const r of rowsFromAgent(a, scan, (ctx.runLists || {})[a.name] || [], planTarget)) {
      // A timer or cron entry that makes backups is already a backup job (from the agent's backup reader): once.
      const short = r.scope === 'host' ? String(r.id).split('|').slice(1).join('|') : null;
      if (short && backupIds.has(`${a.name}|${short}`)) continue;
      rows.push(r);
    }
  }
  rows.push(...rowsFromCi(ctx.ci));
  rows.push(...(ctx.homelab || []));

  const hist = ctx.history || {};
  for (const r of rows) {
    r.kindLabel = KINDS[r.kind] || r.kind;
    r.housekeeping = isHousekeeping(r);
    r.enabled = r.enabled !== false;
    if (r._specs && r._specs.length === 1) { r._spec = r._specs[0]; }
    // Last runs: the source's own, plus what this server has seen before (backup and backup-server jobs report
    // only their newest run; the history fills up to 10 over time).
    const seenRuns = new Map();
    for (const x of [...(hist[r.id] || []), ...(r.lastRuns || []), ...(r.lastRun ? [r.lastRun] : [])]) if (x && x.t) seenRuns.set(`${x.t}|${x.host || ''}`, x);
    r.lastRuns = [...seenRuns.values()].sort((a, b) => a.t - b.t).slice(-10);
    r.lastRun = r.lastRuns[r.lastRuns.length - 1] || null;
    const dur = medianDuration(r.lastRuns);
    if (!r.len && dur) r.len = dur;
    const p = periodMs(r);
    r.periodMs = p || null;
    r.frequent = Boolean(p && p < FREQUENT_MS);
    // Multiple cron lines (GitHub workflows): merge their runs.
    const runsIn = (a, b, n) => (r._specs && r._specs.length > 1
      ? [...new Set(r._specs.flatMap(s => cal.runsBetween(s, a - 1, b, r.tz, n)))].sort((x, y) => x - y).slice(0, n)
      : runsFor(r, a, b, n));
    r.nextRuns = r.enabled ? runsIn(now, now + 400 * 864e5, 10).filter(t => t > now - 60e3).slice(0, 10) : [];
    r._runs = r.enabled && (!r.frequent || opts.frequent) ? runsIn(from - (r.len || 0), to, MAX_RUNS) : [];
  }
  const ov = [...overlaps(rows, from, to)];
  for (const o of agentOverlaps(agents, rows, from, to)) {
    if (!ov.some(x => x.machine === o.machine && Math.abs(x.at - o.at) < 3600e3 && [x.a.id, x.b && x.b.id].includes(o.a.id))) ov.push(o);
  }
  ov.sort((x, y) => x.at - y.at);
  const marks = new Map();
  for (const o of ov) for (const s of [o.a, o.b].filter(Boolean)) marks.set(`${s.id}|${s.t || o.at}`, true);

  const jobs = rows.map(r => {
    const band = Boolean(opts.bands && r.frequent && r.periodMs && r._runs.length > BAND_RUNS && !r._runs.some(t => marks.has(`${r.id}|${t}`)));
    const runs = band ? [] : r._runs.map(t => ({ t, len: r.len || 0, ...(marks.has(`${r.id}|${t}`) ? { overlap: true } : {}) }));
    const out = {
      id: r.id, name: r.name, kind: r.kind, kindLabel: r.kindLabel, type: r.type || null, where: r.where || null, host: r.host || null,
      guest: r.guest || null, agent: r.agent || null, schedule: r.schedule || null, scheduleText: r.scheduleText || null, tz: r.tz || null,
      everySec: r.everySec || null, randomSec: r.randomSec || null, periodMs: r.periodMs, frequent: r.frequent, enabled: r.enabled,
      heavy: Boolean(r.heavy), housekeeping: r.housekeeping, nextRuns: r.nextRuns, lastRun: r.lastRun, lastRuns: r.lastRuns,
      lastDuration: medianDuration(r.lastRuns), runs,
      ...(band ? { band: { from: r._runs[0], to, count: Math.floor((to - r._runs[0]) / r.periodMs) + 1 } } : {}), unit: r.unit || null, service: r.service || null, source: r.source || null,
      command: r.command || null, user: r.user || null, scripts: r.scripts && r.scripts.length ? r.scripts : null, link: r.link || null,
      detail: r.detail || null, scanAt: r.scanAt || null, unitFileState: r.unitFileState || null,
    };
    return out;
  });
  const tz = (agents.map(a => a.report.schedule && a.report.schedule.tz).find(Boolean)) || (jobs.find(j => j.tz && j.kind !== 'ci') || {}).tz || null;
  const sources = agents.map(a => {
    const sc = (ctx.scans || {})[a.name];
    return {
      agent: a.name, host: hostOf(a), version: a.report.agentVersion || null,
      scanned: Boolean(sc), scanAt: sc ? sc.t : null, guestsOn: sc ? sc.guestsOn : null, guestsScanned: sc ? sc.guestsScanned : 0,
      guestsRunning: sc ? sc.guestsRunning : 0, vmsSkipped: sc ? sc.vmsSkipped : ((a.report.vms || []).length), failed: sc ? sc.failed : [],
      truncated: sc ? sc.truncated : false,
    };
  });
  return { generatedAt: now, from, to, tz, jobs, overlaps: ov, sources, kinds: KINDS };
}

// Runs this server has seen (row id -> runs), so rows whose source reports only the newest run build up a history.
function noteHistory(history, view, keep = 10) {
  let changed = false;
  for (const j of view.jobs) {
    if (!j.lastRun || !['backup', 'pbs', 'homelab', 'update'].includes(j.kind) || j.type === 'monitor') continue;
    const h = history[j.id] || (history[j.id] = []);
    for (const r of j.lastRuns) {
      if (!h.some(x => x.t === r.t && (x.host || '') === (r.host || ''))) { h.push({ t: r.t, end: r.end || null, status: r.status || null, ...(r.host ? { host: r.host } : {}) }); changed = true; }
    }
    h.sort((a, b) => a.t - b.t);
    if (h.length > keep) { h.splice(0, h.length - keep); changed = true; }
  }
  const ids = new Set(view.jobs.map(j => j.id));
  for (const id of Object.keys(history)) if (!ids.has(id)) { delete history[id]; changed = true; }
  return changed;
}

// Filters shared by the API and the MCP tool: kind, host (host, container or repo), from/to (runs in that window).
function filterJobs(jobs, { kind, host, q } = {}) {
  const h = host ? String(host).toLowerCase() : '';
  const words = q ? String(q).toLowerCase().split(/\s+/).filter(Boolean) : [];
  return jobs.filter(j => (!kind || j.kind === kind)
    && (!h || [j.host, j.where, j.guest && j.guest.name, j.guest && String(j.guest.vmid), j.agent].some(x => x && String(x).toLowerCase() === h))
    && (!words.length || words.every(w => [j.name, j.where, j.schedule, j.scheduleText, j.unit, j.command, j.kindLabel].some(x => x && String(x).toLowerCase().includes(w)))));
}

const everyText = sec => `every ${spanWords(sec)}`;

module.exports = { buildSchedule, cleanScan, noteHistory, filterJobs, isHousekeeping, runsFor, overlaps, everyText, KINDS, FREQUENT_MS };
