'use strict';
// Backup plan: Homelab Status runs the backups instead of hand-made Proxmox jobs (off until turned on).
//
// The plan is stored on the dashboard (infra.json, backupPlan) and goes to every agent with each sync answer.
// Only the agent that manages the backup server (pbs_owner) writes Proxmox backup jobs from it; every agent
// uses it for the "back up a container right before its nightly update" step. See agent/hl_agent.py
// (apply_backup_plan, plan_jobs) for what Turn on / Turn off do in Proxmox.
const { MANAGED_COMMENT } = require('./backups');

const EVERY_HOURS = [1, 2, 3, 4, 6, 8, 12, 24];
const MODES = ['snapshot', 'suspend', 'stop'];
const KEEP_KEYS = ['keepLast', 'keepHourly', 'keepDaily', 'keepWeekly', 'keepMonthly', 'keepYearly'];
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

const int = (v, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : null; };
const vmidList = v => [...new Set((Array.isArray(v) ? v : []).map(x => int(x, 100, 999999999)).filter(x => x != null))].sort((a, b) => a - b);

// A plan from the dashboard, checked and normalised. Throws 400 with a readable message.
function validatePlan(p, storages = null) {
  if (!p || typeof p !== 'object') throw httpError(400, 'plan must be an object');
  const g = p.guests || {};
  const guests = g.all ? { all: true, exclude: vmidList(g.exclude) } : { all: false, vmids: vmidList(g.vmids) };
  if (!guests.all && !guests.vmids.length) throw httpError(400, 'Choose at least one guest, or "all guests"');
  const storage = String(p.storage || '').trim();
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(storage)) throw httpError(400, 'Choose a backup storage');
  if (storages && storages.length && !storages.includes(storage)) throw httpError(400, `Storage ${storage} is not a backup storage on these hosts`);
  const f = p.frequency || {};
  let frequency;
  if (f.kind === 'times') {
    const times = [...new Set((Array.isArray(f.times) ? f.times : String(f.times || '').split(/[\s,]+/)).map(t => String(t).trim()).filter(Boolean))];
    for (const t of times) if (!TIME_RE.test(t)) throw httpError(400, `"${t}" is not a time (HH:MM, 24-hour)`);
    if (!times.length || times.length > 12) throw httpError(400, 'Give between 1 and 12 times');
    frequency = { kind: 'times', times: times.sort() };
  } else {
    const hours = int(f.hours, 1, 24);
    if (!EVERY_HOURS.includes(hours)) throw httpError(400, `Every N hours: N must be one of ${EVERY_HOURS.join(', ')}`);
    const minute = int(f.minute ?? 0, 0, 59);
    if (minute == null) throw httpError(400, 'Minute must be 0-59');
    frequency = { kind: 'every', hours, minute };
  }
  const mode = MODES.includes(p.mode) ? p.mode : null;
  if (!mode) throw httpError(400, `Mode must be ${MODES.join(', ')}`);
  let retention = null;
  if (p.retention && typeof p.retention === 'object') {
    retention = {};
    for (const k of KEEP_KEYS) {
      if (p.retention[k] == null || p.retention[k] === '') continue;
      const n = int(p.retention[k], 0, 10000);
      if (n == null) throw httpError(400, `${k} must be a whole number`);
      if (n) retention[k] = n;
    }
    if (!Object.keys(retention).length) retention = null;
  }
  const notificationMode = ['notification-system', 'legacy-sendmail', 'auto'].includes(p.notificationMode) ? p.notificationMode : null;
  // Times chosen for the backup server's jobs (GC, verify, prune) on the plan's datastore; the rest are automatic.
  let pbsTimes = null;
  if (p.pbsTimes != null) {
    if (typeof p.pbsTimes !== 'object' || Array.isArray(p.pbsTimes)) throw httpError(400, 'pbsTimes must be an object');
    const set = Object.entries(p.pbsTimes).filter(([, v]) => v != null && String(v).trim() !== '');
    if (set.length > 20) throw httpError(400, 'Too many backup server jobs');
    pbsTimes = {};
    for (const [k, v] of set) {
      if (!PBS_KEY_RE.test(k)) throw httpError(400, `"${k}" is not a backup server job`);
      const t = String(v).trim();
      if (!TIME_RE.test(t)) throw httpError(400, `"${t}" is not a time (HH:MM, 24-hour)`);
      pbsTimes[k] = t;
    }
    if (!Object.keys(pbsTimes).length) pbsTimes = null;
  }
  return { guests, storage, frequency, mode, retention, preUpdateBackup: p.preUpdateBackup !== false, notificationMode, ...(pbsTimes ? { pbsTimes } : {}) };
}

// ------------------------------------------------------------ the backup server's jobs and the plan
// The same rules as the agent (agent/hl_agent.py plan_run_minutes, plan_busy, windows_clash), so the Backups page
// can refuse a chosen time that the agent would have to move straight away.
const PBS_KEY_RE = /^(gc|verify|prune):[A-Za-z0-9_.-]{1,64}$/;
const UPDATE_WINDOW_MIN = 60;
const SLOT_MAX_MIN = 120;
const DEFAULT_PRE_MIN = 45;
const mod = x => ((x % 1440) + 1440) % 1440;
const hm = t => { const m = String(t || '').match(/^(\d{1,2}):(\d{2})$/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const fmtHm = x => `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
const windowsClash = (a, al, b, bl) => mod(a - b) < bl || mod(b - a) < al;

// The plan's run start times (minutes after midnight) once the runs that meet a nightly update are left out.
function planStarts(plan, updateTimes) {
  const f = (plan && plan.frequency) || {};
  let starts, slot;
  if (f.kind === 'times') {
    starts = [...new Set((f.times || []).map(hm).filter(x => x != null))].sort((a, b) => a - b);
    slot = UPDATE_WINDOW_MIN;
  } else {
    const hours = Number(f.hours) || 24, minute = Number(f.minute) || 0;
    starts = [];
    for (let h = 0; h < 24; h += hours) starts.push(h * 60 + minute);
    slot = Math.min(hours * 60, SLOT_MAX_MIN);
  }
  const skip = new Set();
  for (const ut of Object.values(updateTimes || {})) {
    const u = hm(ut);
    if (u == null) continue;
    for (const st of starts) if (mod(u - st) < slot || mod(st - u) < UPDATE_WINDOW_MIN) skip.add(st);
  }
  const keep = starts.filter(x => !skip.has(x));
  return keep.length ? keep : starts;
}

const pbsJobWords = j => (j.kind === 'gc' ? `garbage collection on ${j.id}` : `${j.kind} job ${j.id}`);

// What writes to the plan's datastore each day: { start, len, what } (pbs: the agent's report, for the lengths).
function planBusy(plan, updateTimes, pbs) {
  const busy = planStarts(plan, updateTimes).map(st => ({ start: st, len: pbs.backupLen, what: `the backups at ${fmtHm(st)}` }));
  if (plan.preUpdateBackup !== false) {
    for (const [host, ut] of Object.entries(updateTimes || {}).sort()) {
      if (hm(ut) == null) continue;
      busy.push({ start: hm(ut), len: (pbs.preLens || {})[host] || DEFAULT_PRE_MIN, what: `${host}'s pre-update backups at ${ut}` });
    }
  }
  return busy;
}

// Why the times chosen in plan.pbsTimes can't be used: each must be clear of the plan's backup runs, the hosts'
// pre-update backups and the other chosen times. (A job left automatic simply moves out of a chosen time's way.)
// pbs: the owner agent's report (managedBackups.pbs). [] = fine.
function pbsTimeProblems(plan, updateTimes, pbs) {
  const times = (plan && plan.pbsTimes) || {};
  if (!Object.keys(times).length) return [];
  if (!pbs || !Array.isArray(pbs.jobs) || !pbs.backupLen) return ['The agent has not reported the backup server\'s jobs yet: try again in a few minutes, or leave the times automatic.'];
  const jobs = new Map(pbs.jobs.map(j => [j.key, j]));
  const busy = planBusy(plan, updateTimes, pbs);
  const out = [];
  for (const [key, t] of Object.entries(times)) {
    const j = jobs.get(key);
    if (!j) { out.push(`${key} is not a job on the plan's datastore`); continue; }
    if (!j.time) { out.push(`${pbsJobWords(j)} runs "${j.schedule || 'never'}", not once a day at one time: change it on the backup server`); continue; }
    const st = hm(t), len = j.len || 30;
    const hit = busy.filter(b => windowsClash(st, len, b.start, b.len)).map(b => b.what);
    for (const [k2, t2] of Object.entries(times)) {
      const o = jobs.get(k2);
      if (k2 !== key && o && windowsClash(st, len, hm(t2), o.len || 30)) hit.push(`${pbsJobWords(o)} at ${t2}`);
    }
    if (hit.length) out.push(`${pbsJobWords(j)} at ${t} (about ${len} min) would run into ${hit.slice(0, 3).join(', ')}`);
  }
  return out;
}

// "*/2:00" -> { kind: 'every', hours: 2, minute: 0 }; "04:30" / "1,13:00" -> times; anything else null.
function frequencyFromSchedule(sched) {
  const s = String(sched || '').trim().toLowerCase();
  let m = s.match(/^\*\/(\d{1,2}):(\d{1,2})$/);
  if (m && EVERY_HOURS.includes(Number(m[1])) && Number(m[2]) < 60) return { kind: 'every', hours: Number(m[1]), minute: Number(m[2]) };
  if (s === 'hourly') return { kind: 'every', hours: 1, minute: 0 };
  if (s === 'daily') return { kind: 'times', times: ['00:00'] };
  m = s.match(/^((?:\d{1,2},)*\d{1,2}):(\d{1,2})$/);
  if (m) {
    const hrs = m[1].split(',').map(Number), min = Number(m[2]);
    if (hrs.every(h => h < 24) && min < 60) return { kind: 'times', times: hrs.map(h => `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`).sort() };
  }
  return null;
}

const KEEP_FROM = { 'keep-last': 'keepLast', 'keep-hourly': 'keepHourly', 'keep-daily': 'keepDaily', 'keep-weekly': 'keepWeekly', 'keep-monthly': 'keepMonthly', 'keep-yearly': 'keepYearly' };
function retentionFrom(keep) {
  if (!keep) return null;
  if (typeof keep === 'string') keep = Object.fromEntries(keep.split(',').filter(x => x.includes('=')).map(x => x.split('=')));
  const out = {};
  for (const [k, v] of Object.entries(keep)) if (KEEP_FROM[k] && Number(v) > 0) out[KEEP_FROM[k]] = Number(v);
  return Object.keys(out).length ? out : null;
}

// Every guest the agents report, and the Proxmox jobs (made by hand: not managed ones), cluster jobs once.
function inventory(agents) {
  const guests = new Map();
  const jobs = new Map();
  const storages = new Set();
  for (const a of agents) {
    const r = a.report || {};
    const host = (r.host && r.host.node) || a.name;
    for (const c of r.containers || []) guests.set(c.vmid, { vmid: c.vmid, name: c.name, host, type: 'ct' });
    for (const v of r.vms || []) guests.set(v.vmid, { vmid: v.vmid, name: v.name, host, type: 'vm' });
    for (const j of (r.backups && r.backups.jobs) || []) {
      if (!['cluster', 'node', undefined].includes(j.source)) continue;   // cron / timer / backup-server jobs aren't Proxmox jobs
      const key = j.node ? `${host}:${j.id}` : j.id;
      const e = jobs.get(key) || { ...j, covers: [] };
      e.covers = [...new Set([...e.covers, ...(j.covers || [])])];
      jobs.set(key, e);
      if (j.storage) storages.add(j.storage);
    }
    for (const s of (r.backups && r.backups.pbs) || []) if (s.storage) storages.add(s.storage);
  }
  return { guests: [...guests.values()].sort((x, y) => x.vmid - y.vmid), jobs: [...jobs.values()], storages: [...storages].sort() };
}

// A first plan from the jobs that exist now, and where each value came from.
function prefill(agents) {
  const { guests, jobs } = inventory(agents);
  const own = jobs.filter(j => j.enabled !== false && j.comment !== MANAGED_COMMENT);
  const sources = {};
  const names = list => list.map(j => j.id).join(', ');
  if (!own.length) {
    return {
      plan: { guests: { all: true, exclude: [] }, storage: '', frequency: { kind: 'times', times: ['01:00'] }, mode: 'snapshot', retention: null, preUpdateBackup: true, notificationMode: null },
      sources: { all: 'No Proxmox backup jobs were found: these are defaults. Choose a storage.' }, guests, from: [],
    };
  }
  const covered = new Set(own.flatMap(j => j.covers || []));
  const uncovered = guests.filter(g => !covered.has(g.vmid)).map(g => g.vmid);
  const all = uncovered.length < guests.length / 2;
  const plan = {
    guests: all ? { all: true, exclude: uncovered } : { all: false, vmids: [...covered].sort((a, b) => a - b) },
    preUpdateBackup: true,
  };
  sources.guests = all
    ? `Every guest your jobs back up now (${names(own)})${uncovered.length ? `; not backed up now, so left out: ${uncovered.join(', ')}` : ': that is all of them, VMs included'}.`
    : `The ${covered.size} guests your jobs back up now (${names(own)}).`;
  const count = key => { const m = new Map(); for (const j of own) if (j[key]) m.set(j[key], [...(m.get(j[key]) || []), j]); return [...m.entries()].sort((x, y) => y[1].length - x[1].length); };
  const st = count('storage');
  plan.storage = st.length ? st[0][0] : '';
  sources.storage = st.length ? `From ${names(st[0][1])}${st.length > 1 ? ` (other jobs use ${st.slice(1).map(x => x[0]).join(', ')})` : ''}.` : 'No job names a storage: choose one.';
  const sc = count('schedule');
  const freq = sc.length && frequencyFromSchedule(sc[0][0]);
  plan.frequency = freq || { kind: 'times', times: ['01:00'] };
  sources.frequency = freq ? `From ${names(sc[0][1])} (${sc[0][0]}).` : `Your schedule${sc.length ? ` (${sc[0][0]})` : ''} can't be put into "every N hours" or fixed times: this is a default, check it.`;
  const md = count('mode');
  plan.mode = md.length ? md[0][0] : 'snapshot';
  sources.mode = md.length ? `From ${names(md[0][1])}.` : 'Proxmox\'s default.';
  const withKeep = own.find(j => retentionFrom(j.keep));
  plan.retention = withKeep ? retentionFrom(withKeep.keep) : null;
  sources.retention = withKeep ? `From ${withKeep.id}.` : 'Your jobs set no retention: backups are kept until the storage or the backup server prunes them (unchanged).';
  plan.notificationMode = (own.find(j => j.notificationMode) || {}).notificationMode || null;
  sources.preUpdateBackup = 'On by default in the plan.';
  return { plan, sources, guests, from: own.map(j => j.id) };
}

module.exports = { validatePlan, prefill, inventory, frequencyFromSchedule, retentionFrom, planStarts, planBusy, pbsTimeProblems, pbsJobWords, windowsClash, EVERY_HOURS, MODES, KEEP_KEYS };
