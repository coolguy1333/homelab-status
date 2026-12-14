'use strict';
// The backup server's jobs and the backup plan (site side; the agent's picking and putting back is tested in
// test/agent/test_pbs_jobs.py): chosen times are checked like the agent checks them, the agent gets each host's
// update length, the Backups page and Schedule tab show times set by the plan, and a backup server job that runs
// while backups write to its datastore is an overlap (Backups timeline, Schedule tab / list_schedule, Overview).
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, env } = require('./fixtures');

Object.assign(process.env, env());
const { Infra } = require('../lib/infra');
const { validatePlan, planStarts, pbsTimeProblems } = require('../lib/backupplan');
const { backupView, jobsView, nightlyLength } = require('../lib/backups');
const { buildSchedule } = require('../lib/schedule');
const { attention } = require('../lib/overview');

const TZ = 'America/Chicago';
const H = 3600e3, MIN = 60e3;
const NOW = Date.parse('2026-12-14T04:15:00Z');   // Dec 13, 22:15 in Chicago
const at = hm => { const [h, m] = hm.split(':').map(Number); let t = Date.parse('2026-12-14T06:00:00Z') + (h * 60 + m) * MIN; if (t < NOW - 30 * MIN) t += 24 * H; return t; };   // next hh:mm Chicago
const PLAN = { guests: { all: true, exclude: [] }, storage: 'HOLY', frequency: { kind: 'every', hours: 2, minute: 0 }, mode: 'snapshot', retention: null, preUpdateBackup: true };
const TIMES = { GOD: '04:30', HELP: '05:00' };
const PBS_REPORT = {
  store: 'WD-8tb', backupLen: 27, preLens: { GOD: 34, HELP: 32 },
  jobs: [{ key: 'gc:WD-8tb', kind: 'gc', id: 'WD-8tb', schedule: '05:15', time: '04:00', len: 23 },
    { key: 'verify:v-bda203d3-391e', kind: 'verify', id: 'v-bda203d3-391e', schedule: '06:00', time: '06:30', len: 45 },
    { key: 'prune:keep-wd8tb', kind: 'prune', id: 'keep-wd8tb', schedule: '03:30', time: '03:30', len: 15 }],
};

function planJob(over = {}) {
  const runs = ['22:00', '00:00', '02:00', '06:00', '08:00', '10:00', '12:00', '14:00', '16:00', '18:00', '20:00'].map(at).sort((a, b) => a - b);
  return { id: 'hls-backup-1', source: 'cluster', comment: 'managed by homelab-status', schedule: '0,2,6,8,10,12,14,16,18,20,22:00', scheduleText: 'every 2 hours, on the hour, except 04:00',
    parsed: true, tz: TZ, nextRuns: runs.slice(0, 8), runs24: runs, storage: 'HOLY', storageType: 'pbs', datastore: 'WD-8tb', enabled: true, covers: [200],
    lastRun: { t: at('22:00') - 24 * H, end: at('22:00') - 24 * H + 12 * MIN, status: 'OK' }, ...over };
}
function pbsDetails(verifyAt = '06:00') {
  return { storage: 'HOLY', server: '192.168.10.245', datastore: 'WD-8tb', reachable: true, checkedAt: NOW, details: {
    gc: [{ store: 'WD-8tb', schedule: '04:00', scheduleText: 'daily at 04:00', next: at('04:00'), runs24: [at('04:00')], tz: TZ, last: NOW - 20 * H, lastStart: NOW - 20 * H - 5 * MIN }],
    jobs: [{ type: 'verify', id: 'v-bda203d3-391e', store: 'WD-8tb', schedule: verifyAt, scheduleText: `daily at ${verifyAt}`, next: at(verifyAt), runs24: [at(verifyAt)], tz: TZ,
      last: NOW - 22 * H + 27 * MIN, lastStart: NOW - 22 * H },
    { type: 'verify', id: 'v-other', store: 'other', schedule: '06:00', scheduleText: 'daily at 06:00', next: at('06:00'), runs24: [at('06:00')], tz: TZ }] } };
}
function agents({ verifyAt = '06:00', pbsTimes = { 'gc:WD-8tb': { orig: '05:15', set: '04:00' } } } = {}) {
  const run = (t, mins) => ({ kind: 'run', t, end: t + mins * MIN });
  return [
    { name: 'connector1', configured: true, online: true, receivedAt: NOW, runs: [run(NOW - 18 * H, 10), run(NOW - 42 * H, 1)],
      report: { host: { node: 'GOD' }, pbsHost: { name: 'HOLY' }, schedule: { updates: '04:30', tz: TZ, preUpdateBackup: true, updateNext: [at('04:30')] },
        containers: [{ vmid: 200, name: 'Connector1' }], backups: { jobs: [planJob()], pbs: [pbsDetails(verifyAt)] },
        managedBackups: { owner: true, enabled: true, pbsTimes, pbs: PBS_REPORT } } },
    { name: 'connector2', configured: true, online: true, receivedAt: NOW, runs: [run(NOW - 17 * H, 5)],
      report: { host: { node: 'HELP' }, schedule: { updates: '05:00', tz: TZ, preUpdateBackup: true, updateNext: [at('05:00')] },
        containers: [{ vmid: 203, name: 'Connector2' }], backups: { jobs: [planJob({ covers: [203] })], pbs: [pbsDetails(verifyAt)] } } },
  ];
}

// ------------------------------------------------------------ chosen times and the clash checks
test('pbsTimes: kept when given, checked, and left out when empty', () => {
  assert.equal(validatePlan(PLAN, ['HOLY']).pbsTimes, undefined);
  assert.deepEqual(validatePlan({ ...PLAN, pbsTimes: { 'verify:v-1': '07:00', 'gc:WD-8tb': '' } }, ['HOLY']).pbsTimes, { 'verify:v-1': '07:00' });
  assert.equal(validatePlan({ ...PLAN, pbsTimes: { 'gc:WD-8tb': '' } }, ['HOLY']).pbsTimes, undefined);
  for (const [p, re] of [[{ 'sync:x': '07:00' }, /not a backup server job/], [{ 'verify:v-1': '7pm' }, /not a time/], [['07:00'], /must be an object/]]) {
    assert.throws(() => validatePlan({ ...PLAN, pbsTimes: p }, ['HOLY']), e => e.status === 400 && re.test(e.message), JSON.stringify(p));
  }
});

test('planStarts leaves out the runs the agent leaves out (04:00 for updates at 04:30 / 05:00)', () => {
  assert.deepEqual(planStarts(PLAN, TIMES).map(m => m / 60), [0, 2, 6, 8, 10, 12, 14, 16, 18, 20, 22]);
  assert.deepEqual(planStarts({ ...PLAN, frequency: { kind: 'times', times: ['01:00', '05:30'] } }, TIMES), [60]);
  assert.deepEqual(planStarts({ ...PLAN, frequency: { kind: 'times', times: ['05:30'] } }, TIMES), [330]);   // all skipped: none are
});

test('a chosen time must miss the backups, the pre-update backups and the other chosen times', () => {
  const p = t => pbsTimeProblems({ ...PLAN, pbsTimes: t }, TIMES, PBS_REPORT);
  assert.deepEqual(p({ 'verify:v-bda203d3-391e': '06:30', 'gc:WD-8tb': '03:00' }), []);
  assert.deepEqual(p({ 'verify:v-bda203d3-391e': '06:00' }), ['verify job v-bda203d3-391e at 06:00 (about 45 min) would run into the backups at 06:00']);
  assert.match(p({ 'gc:WD-8tb': '05:15' })[0], /HELP's pre-update backups at 05:00/);
  assert.match(p({ 'gc:WD-8tb': '03:00', 'prune:keep-wd8tb': '03:15' }).join(' '), /garbage collection on WD-8tb at 03:00 .* would run into prune job keep-wd8tb at 03:15/);
  // Only automatic jobs at that time: fine, the agent moves them out of the way.
  assert.deepEqual(p({ 'gc:WD-8tb': '03:30' }), []);
  // Pre-update backups off: 05:15 is free.
  assert.deepEqual(pbsTimeProblems({ ...PLAN, preUpdateBackup: false, pbsTimes: { 'gc:WD-8tb': '05:15' } }, TIMES, PBS_REPORT), []);
  assert.match(p({ 'verify:nope': '07:00' })[0], /not a job on the plan's datastore/);
  assert.match(pbsTimeProblems({ ...PLAN, pbsTimes: { 'gc:WD-8tb': '03:00' } }, TIMES, null)[0], /not reported/);
});

test('saving: a clashing time is refused, a free one goes to the agents with each host\'s update length', () => {
  const infra = new Infra(tmpDir(), null);
  infra.tokens = new Map([['connector1', 't1'], ['connector2', 't2']]);
  for (const a of agents()) infra.data.agents[a.name] = { receivedAt: NOW, report: a.report };
  infra.runLogs = { connector1: { a: { id: 'a', kind: 'run', t: 1000, end: 1000 + 10 * MIN }, b: { id: 'b', kind: 'run', t: 5000, end: 5000 + 2 * MIN },
    c: { id: 'c', kind: 'run', target: 'pbs', t: 9000, end: 9000 + 60 * MIN } } };
  assert.throws(() => infra.saveBackupPlan({ ...PLAN, pbsTimes: { 'verify:v-bda203d3-391e': '06:00' } }, 'me'),
    e => e.status === 400 && /would run into the backups at 06:00/.test(e.message));
  const v = infra.saveBackupPlan({ ...PLAN, pbsTimes: { 'verify:v-bda203d3-391e': '07:00' } }, 'me');
  assert.deepEqual(v.plan.pbsTimes, { 'verify:v-bda203d3-391e': '07:00' });
  assert.equal(v.sources.pbsTimes, 'Set by me.');
  const out = infra.outbox('connector1').backupPlan;
  assert.deepEqual(out.plan.pbsTimes, { 'verify:v-bda203d3-391e': '07:00' });
  assert.deepEqual(out.updateLengths, { GOD: 10 * MIN, HELP: 30 * MIN });   // the longest nightly run; none known: 30 min
});

test('nightlyLength: the longest of the newest 14 nightly runs, not the backup server\'s', () => {
  const run = (mins, o = {}) => ({ kind: 'run', t: 1, end: 1 + mins * MIN, ...o });
  assert.equal(nightlyLength([run(1), run(10), run(5)]), 10 * MIN);
  assert.equal(nightlyLength([...Array(14).fill(run(1)), run(50)]), 1 * MIN);
  assert.equal(nightlyLength([run(99, { target: 'pbs' })]), 30 * MIN);
  assert.equal(nightlyLength([run(600)]), 4 * H);
});

// ------------------------------------------------------------ shown as set by the plan
test('Backups page: a job whose time the plan set says so, with the old time', () => {
  const jobs = jobsView(agents());
  const gc = jobs.find(j => j.key === 'pbs:192.168.10.245:gc:WD-8tb');
  assert.deepEqual(gc.planSet, { orig: '05:15', set: '04:00' });
  assert.equal(gc.target, 'HOLY (WD-8tb)');
  assert.equal(jobs.find(j => j.id === 'v-bda203d3-391e').planSet, null);
  assert.equal(jobs.find(j => j.id === 'hls-backup-1').target, 'HOLY (WD-8tb)');
  const row = backupView(agents(), NOW).timeline.rows.find(r => r.kind === 'pbs' && /Garbage/.test(r.label));
  assert.match(row.sub, /set by the backup plan/);
  const sched = buildSchedule({ agents: agents() }, { now: NOW });
  const sr = sched.jobs.find(j => j.id === 'backup:pbs:192.168.10.245:gc:WD-8tb');
  assert.match(sr.name, /\(time set by the backup plan\)$/);
  assert.ok(sr.detail.some(d => /it was 05:15 and goes back when the plan is turned off/.test(d)));
});

// ------------------------------------------------------------ overlaps between backup server jobs and backups
test('Backups timeline: verify at 06:00 overlaps the 06:00 plan backup on the same datastore; at 06:30 it does not', () => {
  const tl = backupView(agents(), NOW).timeline;
  const ov = tl.overlaps.filter(o => o.pbs);
  assert.equal(ov.length, 1, JSON.stringify(tl.overlaps));
  assert.match(ov[0].text, /^Verify job v-bda203d3-391e on the backup server \(06:00\) overlaps backup job "managed by homelab-status" \(06:00\), which writes to HOLY \(WD-8tb\)$/);
  assert.ok(tl.rows.find(r => r.kind === 'pbs' && /v-bda203d3/.test(r.label)).runs.some(r => r.overlap));
  assert.ok(!tl.rows.some(r => /v-other/.test(r.label) && r.runs.some(x => x.overlap)));   // another datastore
  assert.deepEqual(backupView(agents({ verifyAt: '06:30' }), NOW).timeline.overlaps.filter(o => o.pbs), []);
  // GC at 05:03 meets HELP's pre-update backups (from 05:00, as long as its longest update run).
  const late = agents();
  late[0].report.backups.pbs[0].details.gc[0] = { ...late[0].report.backups.pbs[0].details.gc[0], schedule: '05:03', runs24: [at('05:03')] };
  late[1].report.backups.pbs = late[0].report.backups.pbs;
  assert.match(backupView(late, NOW).timeline.overlaps.filter(o => o.pbs).map(o => o.text).join(' | '), /overlaps the pre-update backups of HELP/);
});

test('Schedule tab / list_schedule: the same overlap, and backups writing side by side are not one', () => {
  const v = buildSchedule({ agents: agents() }, { now: NOW });
  const ds = v.overlaps.filter(o => o.datastore);
  assert.equal(ds.length, 1, JSON.stringify(v.overlaps.map(o => [o.machine, o.a.name, o.b && o.b.name])));
  assert.equal(ds[0].machine, 'HOLY (WD-8tb)');
  assert.match(ds[0].text, /^Verify job v-bda203d3-391e runs on HOLY \(WD-8tb\) while managed by homelab-status \(backup plan\) writes to it$/);
  assert.ok(v.jobs.find(j => /v-bda203d3/.test(j.name)).runs.some(r => r.overlap));
  // Moved to 06:30: nothing heavy overlaps any more.
  const after = buildSchedule({ agents: agents({ verifyAt: '06:30' }) }, { now: NOW });
  assert.deepEqual(after.overlaps.filter(o => o.datastore), []);
  // GOD's and HELP's pre-update backups both write to HOLY: not an overlap with each other.
  assert.ok(!after.overlaps.some(o => o.a.id.startsWith('preupdate:') && o.b && o.b.id.startsWith('preupdate:')));
});

test('Overview: the overlap is a warning in "needs attention"', () => {
  const items = attention({ agents: agents(), services: [], core: [], servers: null, monitors: [], now: NOW });
  const it = items.find(i => /on the backup server/.test(i.text));
  assert.ok(it, JSON.stringify(items));
  assert.equal(it.level, 'warn');
  assert.equal(it.area, 'backups');
  assert.ok(!attention({ agents: agents({ verifyAt: '06:30' }), services: [], core: [], servers: null, monitors: [], now: NOW }).some(i => /on the backup server/.test(i.text)));
});

test('the dashboard shows the same overlap warning and the plan\'s backup server times', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'dashboard.js'), 'utf8');
  assert.ok(src.includes('.filter(o => o.pbs)'));
  assert.ok(src.includes('data-pf="pbstime"'));
  assert.ok(src.includes('time set by the backup plan'));
});
