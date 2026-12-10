'use strict';
// lib/backups.js: the Backups page's job list (a cluster job once) and the 24-hour timeline.
const test = require('node:test');
const assert = require('node:assert/strict');
const { backupView, jobsView, keepText } = require('../lib/backups');

const H = 3600e3;
const NOW = Date.parse('2026-12-10T12:10:00Z');   // 06:10 in Chicago
const runsEvery2h = from => Array.from({ length: 13 }, (_, i) => from + i * 2 * H);
const firstRun = Date.parse('2026-12-10T14:00:00Z'); // 08:00 Chicago

function job(over = {}) {
  return {
    id: 'backup-a3e86d23-5112', source: 'cluster', schedule: '*/2:00', scheduleText: 'every 2 hours, on the hour', parsed: true,
    tz: 'America/Chicago', nextRuns: runsEvery2h(firstRun).slice(0, 8), runs24: runsEvery2h(firstRun - 2 * H).slice(0, 13),
    storage: 'HOLY', storageType: 'pbs', datastore: 'WD-8tb', storageKeep: { 'keep-all': '1' }, mode: 'snapshot', enabled: true,
    guests: 'all except 301,302,207', covers: [212, 214], coverNames: { 212: 'WebManager', 214: 'UptimeMonitor' },
    lastRun: { t: NOW - 6 * 60e3, end: NOW - 3 * 60e3, status: 'OK' }, ...over,
  };
}
function agent(name, node, jobs, schedule = {}, extra = {}) {
  return { name, configured: true, online: true, runs: [], report: { host: { node }, backups: { jobs, ...extra }, schedule } };
}
const pbs = { storage: 'HOLY', server: '192.168.10.245', datastore: 'WD-8tb', reachable: true, checkedAt: NOW,
  details: { gc: [{ store: 'WD-8tb', schedule: '05:15', scheduleText: 'daily at 05:15', next: NOW + 23 * H, runs24: [NOW + 23 * H], tz: 'America/Chicago' }],
    jobs: [{ type: 'prune', id: 'keep-wd8tb', store: 'WD-8tb', schedule: '03:30', keep: 'last 12, daily 14, weekly 8, monthly 6', next: NOW + 21 * H, runs24: [NOW + 21 * H] },
      { type: 'verify', id: 'v-1', store: 'WD-8tb', schedule: '06:00', last: NOW - 5 * 60e3, lastStart: NOW - 10 * 60e3, next: NOW + 24 * H - 10 * 60e3, runs24: [NOW + 24 * H - 10 * 60e3] }] } };

test('a cluster job reported by both agents is listed once, with both hosts and their guests', () => {
  const god = agent('connector1', 'GOD', [job()]);
  const help = agent('connector2', 'HELP', [job({ covers: [213], coverNames: { 213: 'WebManager2' }, lastRun: { t: NOW - 6 * 60e3, end: NOW - 2 * 60e3, status: 'OK' } })]);
  const jobs = jobsView([god, help]).filter(j => j.source === 'cluster');
  assert.equal(jobs.length, 1);
  const j = jobs[0];
  assert.deepEqual(j.hosts, ['GOD', 'HELP']);
  assert.deepEqual(j.guestList.map(g => `${g.name}@${g.host}`), ['WebManager@GOD', 'WebManager2@HELP', 'UptimeMonitor@GOD']);
  assert.equal(j.scheduleText, 'every 2 hours, on the hour');
  assert.equal(j.lastRuns.length, 2);
  assert.equal(j.lastDuration, 4 * 60e3);
  assert.equal(j.nextRuns[0], firstRun);
});

test('node jobs, cron and timer backups stay per host', () => {
  const t = { id: 'timer:host-config-backup.timer', source: 'timer', schedule: '*-*-* 01:15:00', scheduleText: 'daily at 01:15', covers: [], enabled: true, nextRuns: [NOW + 19 * H] };
  const jobs = jobsView([agent('connector1', 'GOD', [t]), agent('connector2', 'HELP', [t])]);
  assert.equal(jobs.filter(j => j.source === 'timer').length, 2);
  assert.equal(jobsView([agent('connector1', 'GOD', [job({ source: 'node', node: 'GOD' })]), agent('connector2', 'HELP', [])]).length, 1);
});

test('retention: the job, else its storage, else the backup server\'s prune job', () => {
  const withPbs = a => { a.report.backups.pbs = [pbs]; return a; };
  assert.equal(jobsView([withPbs(agent('c1', 'GOD', [job({ keep: { 'keep-last': '3', 'keep-daily': '7' } })]))])[0].retention.text, 'last 3, daily 7');
  assert.equal(jobsView([withPbs(agent('c1', 'GOD', [job({ storageKeep: 'keep-last=5' })]))])[0].retention.from, 'storage HOLY');
  const r = jobsView([withPbs(agent('c1', 'GOD', [job()]))])[0].retention;
  assert.equal(r.from, 'backup server');
  assert.match(r.text, /last 12, daily 14, weekly 8, monthly 6 \(prune job keep-wd8tb on the backup server, 03:30\)/);
  assert.equal(keepText({ 'keep-all': '1' }), 'keep all');
});

test('the backup server\'s own jobs are listed once and drawn on the timeline', () => {
  const a1 = agent('c1', 'GOD', [job()], {}, { pbs: [pbs] });
  const a2 = agent('c2', 'HELP', [job()], {}, { pbs: [pbs] });
  const v = backupView([a1, a2], NOW);
  const own = v.jobs.filter(j => j.source === 'pbs');
  assert.deepEqual(own.map(j => j.name).sort(), ['Garbage collection (WD-8tb)', 'Prune job keep-wd8tb', 'Verify job v-1']);
  assert.equal(own.find(j => j.id === 'v-1').lastRuns[0].duration, 5 * 60e3);
  assert.equal(v.timeline.rows.filter(r => r.kind === 'pbs').length, 3);
});

test('an unreadable schedule shows only Proxmox\'s next run, never guessed times', () => {
  const odd = job({ schedule: 'mon..fri 8..17,22:0/15 something', scheduleText: null, parsed: false, nextRuns: [firstRun], runs24: [] });
  const [j] = jobsView([agent('c1', 'GOD', [odd])]);
  assert.equal(j.parsed, false);
  assert.deepEqual(j.nextRuns, [firstRun]);
  const tl = backupView([agent('c1', 'GOD', [odd])], NOW).timeline;
  assert.deepEqual(tl.rows[0].runs.map(r => r.t), [firstRun]);
});

test('timeline: 24 h of backup runs, each host\'s update, overlaps marked like the overlap warning', () => {
  const ov = [{ job: 'backup-a3e86d23-5112', schedule: '*/2:00', updateTime: '04:00', backupAt: '04:00', weekday: null }];
  const upd = Date.parse('2026-12-11T10:00:00Z');   // 04:00 Chicago tomorrow
  const god = agent('connector1', 'GOD', [job()], { updates: '04:00', backupWaitMin: 30, backupOverlap: ov, updateNext: [upd] });
  const help = agent('connector2', 'HELP', [job()], { updates: '05:00', backupWaitMin: 30, backupOverlap: [], updateNext: [upd + H] });
  const tl = backupView([god, help], NOW).timeline;
  assert.equal(tl.end - tl.start, 24 * H);
  const b = tl.rows.find(r => r.kind === 'backup');
  assert.equal(b.runs.length, 12);                          // 08:00 .. 06:00 tomorrow
  assert.ok(b.runs.every(r => r.t >= NOW - r.len && r.t < NOW + 24 * H));
  const marked = b.runs.filter(r => r.overlap);
  assert.deepEqual(marked.map(r => r.t), [upd]);            // only the 04:00 run that meets GOD's update
  const g = tl.rows.find(r => r.key === 'update:connector1');
  assert.match(g.runs[0].overlap, /Nightly updates on GOD at 04:00 overlap backup job backup-a3e86d23-5112 \(\*\/2:00, starts 04:00\)/);
  assert.equal(tl.rows.find(r => r.key === 'update:connector2').runs[0].overlap, undefined);
  assert.equal(tl.overlaps.length, 1);
});

test('disabled jobs are listed but not drawn', () => {
  const v = backupView([agent('c1', 'GOD', [job({ enabled: false })])], NOW);
  assert.equal(v.jobs[0].enabled, false);
  assert.equal(v.timeline.rows.length, 0);
});

test('an agent before 1.25 (only nextRun, no words) still shows its next run', () => {
  const old = { id: 'backup-1', schedule: '02:00', storage: 'pbs', enabled: true, covers: [200], nextRun: firstRun };
  const [j] = jobsView([agent('c1', 'GOD', [old])]);
  assert.deepEqual(j.nextRuns, [firstRun]);
  assert.equal(j.oldAgent, true);
  assert.equal(backupView([agent('c1', 'GOD', [old])], NOW).timeline.rows[0].runs[0].t, firstRun);
});
