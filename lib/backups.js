'use strict';
// The Backups page's job list and 24-hour timeline, built from the agents' reports. Used by /api/infra (the
// dashboard renders it as is) and by the MCP get_backups tool, so both list a cluster-wide job once.
//
// Jobs come from the agents (agent 1.25+): Proxmox's backup jobs (cluster-wide or limited to one node), old
// /etc/pve/vzdump.cron lines, cron entries and systemd timers that run vzdump or proxmox-backup-client, and the
// backup server's own jobs (GC, verify, prune, sync). Each has its raw schedule, plain words for it (null when
// the agent's parser couldn't read it: then only Proxmox's own next run is known, never a guessed time), its next
// runs, the runs in the next 26 h, and the last run per host.
const { hostOf, pbsServers, overlapText } = require('./overview');

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const MANAGED_COMMENT = 'managed by homelab-status';
const MIN_RUN_MS = 3 * 60e3;   // a run with no known duration is drawn this long

const KEEP_ORDER = ['keep-last', 'keep-hourly', 'keep-daily', 'keep-weekly', 'keep-monthly', 'keep-yearly'];
// prune-backups as Proxmox gives it ({ "keep-last": "3" } or "keep-last=3,keep-daily=7") -> "last 3, daily 7".
function keepText(keep) {
  if (!keep) return null;
  if (typeof keep === 'string') keep = Object.fromEntries(keep.split(',').filter(x => x.includes('=')).map(x => x.split('=')));
  if (typeof keep !== 'object') return null;
  if (String(keep['keep-all']) === '1') return 'keep all';
  const parts = KEEP_ORDER.filter(k => keep[k] != null && keep[k] !== '' && Number(keep[k]) !== 0).map(k => `${k.slice(5)} ${keep[k]}`);
  return parts.length ? parts.join(', ') : null;
}

// Where a job's backups are thinned out: its own prune-backups, else its storage's, else (PBS storage with
// keep-all) the backup server's prune job for that datastore.
function retention(j, pbsJobs) {
  if (j.source === 'timer' || (j.source === 'cron' && !j.storage)) return null;   // not a Proxmox storage: nothing to say
  const own = keepText(j.keep);
  if (own) return { text: own, from: 'job' };
  const st = keepText(j.storageKeep);
  if (st && st !== 'keep all') return { text: st, from: `storage ${j.storage}` };
  if (j.storageType === 'pbs') {
    const prune = pbsJobs.filter(p => p.type === 'prune' && (!j.datastore || p.store === j.datastore));
    if (prune.length) return { text: prune.map(p => `${p.keep || 'prune job'} (prune job ${p.id} on the backup server, ${p.schedule})`).join('; '), from: 'backup server' };
    return { text: 'kept until the backup server prunes them', from: 'backup server' };
  }
  return st ? { text: st, from: `storage ${j.storage}` } : { text: 'not set (all kept)', from: null };
}

const dur = r => (r && r.t && r.end && r.end >= r.t ? r.end - r.t : null);

function sourceLabel(src) {
  return { cluster: 'Proxmox job (cluster)', node: 'Proxmox job (one node)', 'vzdump.cron': 'old vzdump.cron', cron: 'cron entry', timer: 'systemd timer', pbs: 'backup server' }[src] || src;
}

// One entry per job: a cluster-wide job once, with each host's guests and last run.
// The datastore a backup lands on, as one label for both sides ("pbs1 (store1)"): backup jobs writing to a backup
// server storage and that server's own jobs share it, so the overlap checks can put them side by side.
const targetOf = (p, store) => (p && store ? `${p.storage} (${store})` : null);

// The times the backup plan set on the backup server's jobs (agent 1.27+, owner agent): { "gc:store1": {orig, set} }.
function planPbsTimes(agents) {
  for (const a of agents) {
    const mb = a.report && a.report.managedBackups;
    if (mb && mb.owner) return { enabled: Boolean(mb.enabled), times: mb.pbsTimes || {}, pbs: mb.pbs || null };
  }
  return { enabled: false, times: {}, pbs: null };
}

function jobsView(agents) {
  const servers = pbsServers(agents);
  const pbsJobs = servers.flatMap(p => (p.details && p.details.jobs) || []);
  const plan = planPbsTimes(agents);
  const byKey = new Map();
  for (const a of agents) {
    const r = a.report || {};
    const host = hostOf(a);
    for (let j of (r.backups && r.backups.jobs) || []) {
      const source = j.source || (j.node ? 'node' : 'cluster');
      const key = source === 'cluster' ? `cluster:${j.id}` : `${a.name}:${j.id}`;
      let e = byKey.get(key);
      if (!e) {
        e = {
          key, id: j.id, source, sourceLabel: sourceLabel(source), name: j.comment || (source === 'cluster' ? j.id : `${j.where || j.id} on ${host}`), comment: j.comment || null,
          managed: j.comment === MANAGED_COMMENT, enabled: j.enabled !== false,
          schedule: j.schedule || null, scheduleText: j.scheduleText || null, parsed: j.parsed !== false && !!j.scheduleText,
          tz: j.tz || null, nextRuns: [], runs24: [], storage: j.storage || null, mode: j.mode || null,
          guests: j.guests || null, guestList: [], hosts: [], lastRuns: [], node: j.node || null,
          where: j.where || null, command: j.command || null,
          retention: retention(j, pbsJobs),
          target: j.storageType === 'pbs' ? targetOf(servers.find(p => p.storage === j.storage), j.datastore || (servers.find(p => p.storage === j.storage) || {}).datastore) : null,
        };
        byKey.set(key, e);
      }
      e.hosts.push(host);
      // Agents before 1.25 send only Proxmox's next run and no words for the schedule.
      if (!j.nextRuns && j.nextRun) j = { ...j, nextRuns: [j.nextRun] };
      if (!('scheduleText' in j)) e.oldAgent = true;
      // The same job is scheduled the same way everywhere: keep the most complete list of runs.
      if ((j.nextRuns || []).length > e.nextRuns.length) e.nextRuns = j.nextRuns.slice();
      if ((j.runs24 || []).length > e.runs24.length) e.runs24 = j.runs24.slice();
      if (!e.scheduleText && j.scheduleText) { e.scheduleText = j.scheduleText; e.parsed = true; }
      const names = j.coverNames || {};
      for (const v of j.covers || []) if (!e.guestList.some(g => g.vmid === v)) e.guestList.push({ vmid: v, name: names[String(v)] || null, host });
      if (j.lastRun && j.lastRun.t) e.lastRuns.push({ host, t: j.lastRun.t, end: j.lastRun.end || null, status: j.lastRun.status || null, duration: dur(j.lastRun) });
    }
  }
  for (const p of servers) {
    const d = p.details || {};
    const add = (key, x, planKey) => {
      if (byKey.has(key)) return;
      const set = plan.times[planKey];
      byKey.set(key, {
        target: targetOf(p, x.store), planKey,
        planSet: set ? { orig: set.orig || null, set: set.set || null } : null,
        key, id: x.id, source: 'pbs', sourceLabel: sourceLabel('pbs'), name: x.name, comment: null, managed: false, enabled: true,
        schedule: x.schedule || null, scheduleText: x.scheduleText || null, parsed: !!x.scheduleText, tz: x.tz || null,
        nextRuns: x.nextRuns && x.nextRuns.length ? x.nextRuns : x.next ? [x.next] : [], runs24: x.runs24 || [],
        storage: `${p.server || ''} ${x.store || ''}`.trim(), mode: null, guests: null, guestList: [], hosts: [p.storage], node: null,
        where: p.server || null, command: null, retention: x.keep ? { text: x.keep, from: 'job' } : null,
        lastRuns: x.last ? [{ host: p.storage, t: x.lastStart || null, end: x.last, status: x.state || null, duration: x.lastStart ? x.last - x.lastStart : null }] : [],
      });
    };
    for (const g of d.gc || []) add(`pbs:${p.server}:gc:${g.store}`, { ...g, id: `gc ${g.store}`, name: `Garbage collection (${g.store})`, last: g.last, state: g.state }, `gc:${g.store}`);
    for (const j of d.jobs || []) add(`pbs:${p.server}:${j.type}:${j.id}`, { ...j, name: `${j.type[0].toUpperCase()}${j.type.slice(1)} job ${j.id}` }, `${j.type}:${j.id}`);
  }
  for (const e of byKey.values()) {
    e.guestList.sort((x, y) => x.vmid - y.vmid);
    e.lastRuns.sort((x, y) => (y.t || 0) - (x.t || 0));
    e.lastDuration = e.lastRuns.reduce((m, r) => (r.duration != null && r.duration > (m || 0) ? r.duration : m), null);
  }
  const order = { cluster: 0, node: 1, 'vzdump.cron': 2, cron: 3, timer: 4, pbs: 5 };
  return [...byKey.values()].sort((x, y) => (order[x.source] ?? 9) - (order[y.source] ?? 9) || String(x.name).localeCompare(String(y.name)));
}

// How long a host's nightly update takes: the longest of its newest 14 finished runs (default 30 min, at most 4 h).
// runs: newest first (infra.runList / the summary's runs). The agent keeps the backup server's jobs clear of this.
const UPDATE_RUNS = 14;
function nightlyLength(runs) {
  const done = (runs || []).filter(r => r.kind === 'run' && r.target !== 'pbs' && r.t && r.end && r.end > r.t).slice(0, UPDATE_RUNS);
  return done.length ? Math.min(Math.max(...done.map(r => r.end - r.t)), 4 * HOUR) : 30 * 60e3;
}
const updateLength = a => nightlyLength(a.runs);

// The next 24 hours: each backup job's runs, each host's nightly update and the backup server's own jobs.
// An update that the agent reports as overlapping a backup job (agent 1.24+: schedule.backupOverlap) is marked,
// with the overlap warning's text, and so is that job's run it meets.
function timeline(agents, jobs, now = Date.now()) {
  const start = now, end = now + DAY;
  const rows = [];
  const tz = (jobs.find(j => j.tz) || {}).tz || null;
  // Where the pre-update backups go: the storage of the backup plan's job.
  const planTarget = (jobs.find(j => j.managed && j.enabled && j.target) || {}).target || null;
  for (const j of jobs) {
    if (!j.enabled) continue;
    const len = Math.max(MIN_RUN_MS, j.lastDuration || 0);
    const runs = (j.runs24 && j.runs24.length ? j.runs24 : j.nextRuns || []).filter(t => t + len > start && t < end).map(t => ({ t, len }));
    if (!runs.length) continue;
    rows.push({ kind: j.source === 'pbs' ? 'pbs' : 'backup', key: j.key, label: j.name, sub: j.planSet ? `${j.scheduleText || j.schedule} · set by the backup plan` : j.scheduleText || j.schedule, runs, target: j.target || null });
  }
  const overlaps = [];
  for (const a of agents) {
    const r = a.report || {};
    const sch = r.schedule || {};
    const host = hostOf(a);
    const len = updateLength(a);
    const ov = sch.backupOverlap || [];
    const wait = (sch.backupWaitMin ?? 30) * 60e3;
    const runs = (sch.updateNext || []).filter(t => t + len > start && t < end).map(t => ({ t, len }));
    if (!runs.length) continue;
    if (ov.length) {
      const text = overlapText(host, ov);
      for (const u of runs) {
        u.overlap = text;
        for (const o of ov) {
          const row = rows.find(x => x.kind === 'backup' && jobs.find(j => j.key === x.key && j.id === o.job));
          for (const b of (row ? row.runs : [])) if (b.t <= u.t && u.t - b.t < Math.max(wait, 60e3)) b.overlap = text;
        }
        overlaps.push({ host, at: u.t, text });
      }
    }
    rows.push({ kind: 'update', key: `update:${a.name}`, label: `Nightly update on ${host}`, sub: `daily at ${sch.updates}`, runs,
      target: sch.preUpdateBackup ? planTarget : null, preUpdate: Boolean(sch.preUpdateBackup) });
  }
  // The backup server's jobs against everything that writes to the same datastore at that time: backup runs, and
  // the hosts' nightly updates while the backup plan backs each container up before its update.
  for (const pr of rows.filter(r => r.kind === 'pbs' && r.target)) {
    for (const br of rows.filter(r => r.kind !== 'pbs' && r.target === pr.target)) {
      for (const p of pr.runs) {
        for (const b of br.runs) {
          if (!(b.t < p.t + p.len && p.t < b.t + b.len)) continue;
          const text = `${pr.label} on the backup server (${hhmm(p.t, tz)}) overlaps ${br.kind === 'update' ? `the pre-update backups of ${br.label.replace(/^Nightly update on /, '')}` : `backup job "${br.label}"`} (${hhmm(b.t, tz)}), which write${br.kind === 'update' ? '' : 's'} to ${pr.target}`;
          p.overlap = p.overlap || text;
          b.overlap = b.overlap || text;
          overlaps.push({ host: pr.target, at: Math.max(p.t, b.t), text, pbs: true });
        }
      }
    }
  }
  const order = { backup: 0, update: 1, pbs: 2 };
  rows.sort((x, y) => order[x.kind] - order[y.kind]);
  overlaps.sort((x, y) => x.at - y.at);
  return { start, end, rows, overlaps };
}

function hhmm(t, tz) {
  try { return new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(tz ? { timeZone: tz } : {}) }); } catch { return new Date(t).toISOString().slice(11, 16); }
}

function backupView(agents, now = Date.now()) {
  const jobs = jobsView(agents);
  const tz = (jobs.find(j => j.tz) || {}).tz || null;
  return { jobs, timeline: timeline(agents, jobs, now), tz };
}

module.exports = { backupView, jobsView, timeline, keepText, retention, nightlyLength, planPbsTimes, MANAGED_COMMENT };
