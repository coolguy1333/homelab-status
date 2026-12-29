'use strict';
// The Overview page's "Needs attention" list and counts, computed on the server for the MCP connector.
// Mirrors attention() in public/dashboard.js: change both together.
const HOUR = 3600e3;
const PROGRESS_STALE = 20 * 60e3;

function ago(t, now = Date.now()) {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

const hostOf = a => (a.report && a.report.host && a.report.host.node) || a.name;
const pbsNameOf = a => (a.report && a.report.pbsHost && a.report.pbsHost.name) || 'the backup server';
// A vzdump run that ended with "WARNINGS: n" backed everything up: a warning, not a failure.
const runState = t => (t.status === 'OK' ? 'ok' : t.status === 'running' ? 'running' : /^WARNINGS?:/i.test(t.status || '') ? 'warn' : 'failed');

function backupState(c, now = Date.now()) {
  const b = c.backup || {};
  if (!b.covered) return b.last ? 'uncovered' : 'none';
  if (!b.last) return 'missing';
  const age = now - b.last.t;
  return age < 26 * HOUR ? 'ok' : age < 72 * HOUR ? 'old' : 'stale';
}

function containersOf(agents) {
  const out = [];
  for (const a of agents) for (const c of ((a.report || {}).containers || [])) out.push({ ...c, host: hostOf(a), agent: a.name });
  return out;
}

// VMs (agent 1.19+): monitored only (status, uptime, backups, services), never updated by the agents.
function vmsOf(agents) {
  const out = [];
  for (const a of agents) for (const v of ((a.report || {}).vms || [])) out.push({ ...v, host: hostOf(a), agent: a.name });
  return out;
}

// Backup servers (PBS) as the agents see them; both agents see the same one, keep the freshest.
function pbsServers(agents) {
  const m = new Map();
  for (const a of agents) for (const p of ((a.report && a.report.backups && a.report.backups.pbs) || [])) {
    const k = `${p.server}/${p.datastore}`;
    if (!m.has(k) || (m.get(k).checkedAt || 0) < (p.checkedAt || 0)) m.set(k, { ...p, seenBy: a.name });
  }
  return [...m.values()];
}

const waitingApprovals = a => ((a.report && a.report.pending) || []).filter(p => !(a.decisions || {})[p.id]);

// The dashboard's duration() and ago() (public/app.js), so the server items read the same as the dashboard's.
function duration(sec) {
  sec = Math.max(0, Math.round(sec));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}
function shortAgo(t, now = Date.now()) {
  if (!t) return '—';
  const s = (now - t) / 1000;
  if (s < 5) return 'just now';
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  const [a, b] = duration(s).split(' ');
  return `${a}${b && !/^0/.test(b) ? ` ${b}` : ''} ago`;
}

// servers: um-ha's /cluster answer ({ self, peer }) or null when um-ha isn't running here.
// Mirrors serverProblems() in public/dashboard.js (same names and texts): change both together. The replica's
// syncedAt is when it last copied this server's data (the primary's own syncedAt is always null).
function serverProblems(servers, now = Date.now()) {
  if (!servers) return [];
  const out = [];
  const me = servers.self || {}, peer = servers.peer || {};
  const name = x => x.hostname || x.ip || 'server';
  if (!peer.reachable) out.push({ level: 'error', text: `Standby status server ${name(peer)} is not answering — no failover until it is back${peer.lastSeen ? ` (last seen ${shortAgo(peer.lastSeen, now)})` : ''}` });
  else if (peer.role === 'replica' && (!peer.syncedAt || peer.time - peer.syncedAt > 60e3)) out.push({ level: 'warn', text: `${name(peer)} has not copied this server's data for ${peer.syncedAt ? duration((peer.time - peer.syncedAt) / 1000) : 'a while'}` });
  for (const x of [me, peer.reachable ? peer : null].filter(Boolean)) {
    if (x.update && x.update.state === 'error') out.push({ level: 'warn', text: `Status site update on ${name(x)}: ${x.update.message || 'failed'}` });
  }
  return out;
}

// WebManager status feed (the view from lib/webmanager.js). Raw issues, each { level, key, scope, rule, label, text };
// webmanagerAttention() folds them into at most one item per server and one per site.
// Mirrors wmIssues() / wmAttention() in public/dashboard.js: change both together.
const WM_FAILOVER = ['promoted', 'primary_down', 'two_primaries'];
function wmFailoverText(fo) {
  if (fo.kind === 'promoted') return `was promoted to primary${fo.from ? ` (failover from ${fo.from})` : ''}`;
  if (fo.kind === 'primary_down') { const who = fo.primary || fo.other_name; return `reports the primary${who ? ` ${who}` : ''} is down`; }
  return `two servers say they are primary${fo.other_name ? ` (also ${fo.other_name})` : ''}`;
}
function webmanagerIssues(wm, now = Date.now()) {
  const out = [];
  if (!wm || !wm.enabled) return out;
  const add = (level, scope, label, rule, text) => out.push({ level, key: `${scope}|${rule}`, scope, rule, label, text });
  const failovers = new Set();
  let primaries = 0;
  for (const s of wm.servers || []) {
    const scope = `server:${s.url}`;
    const label = `WebManager ${s.name}`;
    if (!s.reachable) {
      // An agent that already reports this container's service down covers it (no second item).
      if (s.fails >= 2 && !(s.agentDown || []).length) add('error', scope, label, 'unreachable', `status feed not answering${s.error ? ` (${s.error})` : ''}`);
      continue;
    }
    const d = s.data || {};
    const sv = d.server || {};
    if (sv.update && sv.update.state === 'error') add('warn', scope, label, 'update', `update failed${sv.update.message ? `: ${sv.update.message}` : ''}`);
    const fo = d.failover;
    if (fo && WM_FAILOVER.includes(fo.kind) && !failovers.has(fo.kind)) { failovers.add(fo.kind); add('error', scope, label, 'failover', wmFailoverText(fo)); }
    if (sv.role === 'primary' && ++primaries === 2 && !failovers.has('two_primaries')) { failovers.add('two_primaries'); add('error', scope, label, 'failover', 'two servers say they are primary'); }
    if (d.replication) {
      const ref = d.generated_at || s.checkedAt || now;
      const last = d.replication.database && d.replication.database.last_sync_at;
      if (!last || ref - last > 10 * 60e3) add('warn', scope, label, 'replica-sync', last ? `replica last synced ${ago(last, ref)}` : 'replica has not synced yet');
    }
    if (sv.disk_percent != null && sv.disk_percent > 90) add('warn', scope, label, 'disk', `disk is ${Math.round(sv.disk_percent)}% full`);
    const failed = ((d.health && d.health.checks) || []).filter(c => c.status === 'fail');
    if (failed.length) add('warn', scope, label, 'health', `${failed.length} failed health check${failed.length > 1 ? 's' : ''}: ${failed.slice(0, 3).map(c => c.title || c.id).join(', ')}`);
    const newest = d.backups && d.backups.newest_created_at;
    if (newest && now - newest > 26 * HOUR) add('warn', scope, label, 'backup', `newest backup ${ago(newest, now)}`);
  }
  for (const site of wm.sites || []) {
    const scope = `site:${site.id}`;
    const label = `WebManager site ${site.name}`;
    const app = site.app;
    // A site with a matching monitor: the monitor reports up/down, the feed adds nothing for that.
    if (!site.monitor && site.answering === false && site.status !== 'stopped') add('error', scope, label, 'down', `not answering${site.down_since ? ` since ${ago(site.down_since, now).replace(' ago', '')}` : ''}`);
    const rose = site.restartsRoseAt && now - site.restartsRoseAt < HOUR;
    if (site.status === 'error' || (app && app.container_status === 'restarting') || rose) {
      add('error', scope, label, 'app', site.status === 'error' ? `status error${site.last_error ? `: ${site.last_error}` : ''}`
        : app.container_status === 'restarting' ? 'app is restarting' : `app restarted (${app.restarts} restart${app.restarts === 1 ? '' : 's'})`);
    }
    if (app && app.memory_pct != null && app.memory_pct > 90) add('warn', scope, label, 'memory', `app memory at ${Math.round(app.memory_pct)}% of its limit`);
    const src = site.source;
    if (src && src.update_state === 'failed') add('warn', scope, label, 'source-failed', `source update failed${src.update_error ? `: ${src.update_error}` : ''}`);
    else if (src && src.pending_commit && src.pending_commit !== src.current_commit) add('info', scope, label, 'source-pending', `source update waiting (${String(src.pending_commit).slice(0, 7)})`);
  }
  return out;
}
function webmanagerAttention(wm, now = Date.now()) {
  const order = { error: 0, warn: 1, info: 2 };
  const by = new Map();
  for (const i of webmanagerIssues(wm, now)) {
    const g = by.get(i.scope) || { level: i.level, label: i.label, parts: [] };
    if (order[i.level] < order[g.level]) g.level = i.level;
    g.parts.push(i.text);
    by.set(i.scope, g);
  }
  return [...by.values()].map(g => ({ level: g.level, area: 'webmanager', text: `${g.label}: ${g.parts.join('; ')}` }));
}

// Nightly update time that falls on a backup job's start (or less than backup_wait_min after it; agent 1.24+).
function overlapText(host, ov) {
  const jobs = ov.slice(0, 3).map(o => `${o.job} (${o.schedule}, starts ${o.backupAt}${o.weekday ? ` on ${o.weekday}` : ''})`).join(', ');
  return `Nightly updates on ${host} at ${ov[0].updateTime} overlap backup job${ov.length > 1 ? 's' : ''} ${jobs}: move update_time between backups`;
}

// { level: error|warn|info, area, text }, most severe first.
function attention({ agents, services, core, servers, monitors, webmanager = null, now = Date.now() }) {
  const items = [];
  const push = (level, text, area) => items.push({ level, area, text });
  for (const a of agents) {
    if (!a.configured) continue;
    if (!a.receivedAt) push('error', `Agent ${a.name} has never reported`, 'agents');
    else if (!a.online) push('error', `Agent ${a.name} (${hostOf(a)}) offline — last report ${ago(a.receivedAt, now)}`, 'agents');
    const r = a.report || {};
    if (r.host && r.host.unreachable) push('error', `${a.name} cannot reach Proxmox host ${r.host.ip}`, 'agents');
    // A reboot approval is folded into its "needs a reboot" entry below (one entry, not two saying the same).
    const allWaiting = waitingApprovals(a);
    const waiting = allWaiting.filter(p => p.kind !== 'host-reboot' && p.kind !== 'pbs-reboot');
    const hostRebootAsk = allWaiting.some(p => p.kind === 'host-reboot');
    const pbsRebootAsk = allWaiting.some(p => p.kind === 'pbs-reboot');
    if (waiting.length) push('warn', `${waiting.length} item${waiting.length > 1 ? 's' : ''} waiting for your approval on ${hostOf(a)}`, 'updates');
    for (const p of [a.progress, a.hostProgress].filter(Boolean)) {
      const stale = now - Math.max(p.u || 0, p.at || 0) > PROGRESS_STALE;
      const pbs = p.target === 'pbs';
      push(stale ? 'warn' : 'info', stale ? `${pbs ? `Update of backup server ${pbsNameOf(a)}` : `${p.kind === 'host' ? 'Host update' : 'Update run'} on ${hostOf(a)}`} has not reported progress for a while`
        : `Updating on ${pbs ? pbsNameOf(a) : hostOf(a)}${p.kind === 'run' ? `: ${p.done}/${p.total} containers` : ''}`, 'updates');
    }
    if ((r.host && r.host.rebootRequired) || hostRebootAsk) push(hostRebootAsk ? 'warn' : 'info', `${hostOf(a)} needs a reboot to finish updates${hostRebootAsk ? ' (waiting for your approval)' : ''}`, 'updates');
    if ((r.pbsHost && r.pbsHost.rebootRequired) || pbsRebootAsk) push(pbsRebootAsk ? 'warn' : 'info', `Backup server ${(r.pbsHost && r.pbsHost.name) || pbsNameOf(a)} needs a reboot to finish updates${pbsRebootAsk ? ' (waiting for your approval)' : ''}`, 'updates');
    for (const s of (r.host && r.host.storage) || []) if (s.total && s.used / s.total >= 0.9) push('warn', `${hostOf(a)} storage ${s.name} is ${Math.round(s.used / s.total * 100)}% full`, 'agents');
    const recent = ((r.backups && r.backups.tasks) || []).filter(t => now - t.t < 24 * HOUR);
    const failed = recent.filter(t => runState(t) === 'failed');
    const warned = recent.filter(t => runState(t) === 'warn');
    if (failed.length) push('error', `${failed.length} backup run${failed.length > 1 ? 's' : ''} failed on ${hostOf(a)} in the last 24 h`, 'backups');
    if (warned.length) push('warn', `${warned.length} backup run${warned.length > 1 ? 's' : ''} on ${hostOf(a)} finished with warnings in the last 24 h`, 'backups');
    const ov = (r.schedule && r.schedule.backupOverlap) || [];
    if (ov.length) push('warn', overlapText(hostOf(a), ov), 'updates');
  }
  // A backup server job (GC, verify, prune) while backups write to the same datastore, in the next 24 hours (the
  // dashboard shows the same). Required here, not at the top: lib/backups.js requires this file.
  const pbsOv = require('./backups').backupView(agents.filter(a => a.report), now).timeline.overlaps.filter(o => o.pbs);
  if (pbsOv.length) push('warn', `${pbsOv[0].text}${pbsOv.length > 1 ? ` (and ${pbsOv.length - 1} more)` : ''}`, 'backups');
  for (const it of serverProblems(servers, now)) push(it.level, it.text, 'servers');
  for (const c of core) {
    if (c.status === 'down') push('error', `${c.name} (${c.role || 'server'}) is DOWN — no ping, no ports — since ${ago(c.since, now).replace(' ago', '')}`, 'core');
    else if (c.status === 'degraded') push('error', `${c.name}: answers ping but its main service (${/PBS|backup/i.test(c.role || '') ? 'PBS :8007' : 'Proxmox :8006'}) does not`, 'core');
  }
  for (const p of pbsServers(agents)) {
    if (!p.reachable) push('error', `Backup server ${p.storage} (${p.server}) is not reachable`, 'backups');
    if (p.verifyFailed) push('error', `${p.verifyFailed} backup(s) on ${p.storage} failed verification`, 'backups');
    if (p.total && p.used / p.total >= 0.85) push('warn', `Backup datastore ${p.datastore} is ${Math.round(p.used / p.total * 100)}% full`, 'backups');
    const dd = p.details;
    if (dd) {
      for (const g of dd.gc || []) if (g.state && !/^ok$/i.test(g.state)) push('warn', `Backup server garbage collection on ${g.store}: ${g.state}`, 'backups');
      for (const j of dd.jobs || []) if (j.state && !/^ok$/i.test(j.state)) push('warn', `Backup server ${j.type} job ${j.id}: ${j.state}`, 'backups');
    }
  }
  for (const c of containersOf(agents)) {
    if (c.onboot && c.status !== 'running') push('error', `${c.name} (${c.vmid}) on ${c.host} is ${c.status}`, 'containers');
    const rep = (agents.find(x => x.name === c.agent) || {}).report || {};
    const bstale = rep.backups && (rep.backups.backupStale || (rep.backups.unreachableStorage || []).length);
    const lu = c.lastUpdate;
    if (lu && (lu.result === 'rolled-back' || lu.result === 'failed') && now - lu.t < 48 * HOUR) push('error', `${c.name}: last update ${lu.result}`, 'updates');
    const bs = backupState(c, now);
    if (!bstale && (bs === 'missing' || bs === 'stale')) push('warn', `${c.name}: ${bs === 'missing' ? 'no backup yet' : `last backup ${ago(c.backup.last.t, now)}`}`, 'backups');
    if (c.maxdisk && c.disk / c.maxdisk >= 0.9) push('warn', `${c.name} disk is ${Math.round(c.disk / c.maxdisk * 100)}% full`, 'containers');
  }
  for (const v of vmsOf(agents)) {
    if (v.onboot && v.status !== 'running') push('error', `VM ${v.name} (${v.vmid}) on ${v.host} is ${v.status}`, 'containers');
    // Backups are watched the same way as a container's (only a VM in a backup job can be missing one).
    const rep = (agents.find(x => x.name === v.agent) || {}).report || {};
    const bstale = rep.backups && (rep.backups.backupStale || (rep.backups.unreachableStorage || []).length);
    const bs = backupState(v, now);
    if (!bstale && (bs === 'missing' || bs === 'stale')) push('warn', `VM ${v.name}: ${bs === 'missing' ? 'no backup yet' : `last backup ${ago(v.backup.last.t, now)}`}`, 'backups');
  }
  const mDown = monitors.filter(m => m.status === 'down');
  if (mDown.length) push('error', `${mDown.length} public site${mDown.length > 1 ? 's' : ''} down: ${mDown.slice(0, 3).map(m => m.name).join(', ')}${mDown.length > 3 ? '…' : ''}`, 'monitors');
  const sDown = services.filter(s => s.status === 'down' && !s.stale);
  if (sDown.length) push('error', `${sDown.length} internal service${sDown.length > 1 ? 's' : ''} down: ${sDown.slice(0, 3).map(s => `${s.container}${s.port ? `:${s.port}` : ' (no ping)'}`).join(', ')}`, 'services');
  for (const it of webmanagerAttention(webmanager, now)) push(it.level, it.text, 'webmanager');
  const order = { error: 0, warn: 1, info: 2 };
  return items.sort((x, y) => order[x.level] - order[y.level]);
}

module.exports = { attention, overlapText, serverProblems, webmanagerIssues, webmanagerAttention, backupState, runState, containersOf, vmsOf, pbsServers, waitingApprovals, hostOf, ago };
