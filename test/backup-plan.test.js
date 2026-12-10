'use strict';
// Backups > Plan: checking a plan, the prefill from the jobs that exist now (and where each value came from),
// saving it (off by default), turning it on/off and what the agents get with their sync answer.
// What Turn on / Turn off do in Proxmox is tested on the agent: test/agent/test_managed_backups.py.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, env } = require('./fixtures');

Object.assign(process.env, env());
const { Infra } = require('../lib/infra');
const { validatePlan, prefill, frequencyFromSchedule, retentionFrom } = require('../lib/backupplan');

// The owner's jobs: one cluster job for all but three guests, one for those three (both every 2 hours to HOLY).
const JOBS = [
  { id: 'backup-a3e86d23-5112', source: 'cluster', schedule: '*/2:00', storage: 'HOLY', mode: 'snapshot', enabled: true,
    all: 1, exclude: '301,302,207', notificationMode: 'notification-system' },
  { id: 'backup-aa3a71ea-b226', source: 'cluster', schedule: '*/2:00', storage: 'HOLY', mode: 'snapshot', enabled: true, vmid: '301,302,207' },
];
function agents() {
  return [
    { name: 'connector1', report: { host: { node: 'GOD' }, pbsHost: { name: 'HOLY' }, schedule: { updates: '04:30' },
      containers: [{ vmid: 200, name: 'connector' }, { vmid: 212, name: 'WebManager' }], vms: [{ vmid: 302, name: 'win' }],
      backups: { jobs: [{ ...JOBS[0], covers: [200, 212] }, { ...JOBS[1], covers: [302] }], pbs: [{ storage: 'HOLY' }] } } },
    { name: 'connector2', report: { host: { node: 'HELP' }, schedule: { updates: '05:00' },
      containers: [{ vmid: 207, name: 'steve' }, { vmid: 213, name: 'WebManager2' }, { vmid: 220, name: 'gh-runner' }],
      backups: { jobs: [{ ...JOBS[0], covers: [213] }, { ...JOBS[1], covers: [207] }, { id: 'cron', source: 'cron', schedule: '0 3 * * *', storage: 'usb' }] } } },
  ];
}

test('prefill: from the current Proxmox jobs, a cluster job counted once, with where each value came from', () => {
  const p = prefill(agents());
  assert.deepEqual(p.plan.guests, { all: true, exclude: [220] });   // gh-runner isn't in any job now
  assert.equal(p.plan.storage, 'HOLY');
  assert.deepEqual(p.plan.frequency, { kind: 'every', hours: 2, minute: 0 });
  assert.equal(p.plan.mode, 'snapshot');
  assert.equal(p.plan.retention, null);
  assert.equal(p.plan.preUpdateBackup, true);
  assert.equal(p.plan.notificationMode, 'notification-system');
  assert.deepEqual(p.from, ['backup-a3e86d23-5112', 'backup-aa3a71ea-b226']);   // not the cron line, each job once
  assert.match(p.sources.guests, /left out: 220/);
  assert.match(p.sources.frequency, /\(\*\/2:00\)/);
  assert.match(p.sources.storage, /^From backup-a3e86d23-5112, backup-aa3a71ea-b226\.$/);
  assert.match(p.sources.retention, /unchanged/);
  assert.equal(p.sources.preUpdateBackup, 'On by default in the plan.');
  assert.deepEqual(p.guests.map(g => [g.vmid, g.type]), [[200, 'ct'], [207, 'ct'], [212, 'ct'], [213, 'ct'], [220, 'ct'], [302, 'vm']]);
});

test('prefill with no jobs gives defaults and says so; managed and disabled jobs are not "yours"', () => {
  const a = agents();
  for (const x of a) x.report.backups.jobs = x.report.backups.jobs.map(j => ({ ...j, enabled: j.id === 'cron', comment: undefined }));
  assert.equal(prefill(a).from.length, 0);
  a[0].report.backups.jobs = [{ id: 'hls-backup-1', source: 'cluster', comment: 'managed by homelab-status', schedule: '*/6:00', storage: 'HOLY', covers: [200] }];
  const p = prefill(a);
  assert.deepEqual(p.from, []);
  assert.match(p.sources.all, /defaults/);
});

test('schedules and retention the prefill understands', () => {
  assert.deepEqual(frequencyFromSchedule('*/2:00'), { kind: 'every', hours: 2, minute: 0 });
  assert.deepEqual(frequencyFromSchedule('*/6:15'), { kind: 'every', hours: 6, minute: 15 });
  assert.deepEqual(frequencyFromSchedule('04:30'), { kind: 'times', times: ['04:30'] });
  assert.deepEqual(frequencyFromSchedule('1,13:00'), { kind: 'times', times: ['01:00', '13:00'] });
  assert.deepEqual(frequencyFromSchedule('daily'), { kind: 'times', times: ['00:00'] });
  assert.equal(frequencyFromSchedule('mon..fri 02:00'), null);   // can't be put in the plan: a default, flagged
  assert.equal(frequencyFromSchedule('*/5:00'), null);
  assert.deepEqual(retentionFrom('keep-last=12,keep-daily=14'), { keepLast: 12, keepDaily: 14 });
  assert.deepEqual(retentionFrom({ 'keep-weekly': '8', 'keep-all': '1' }), { keepWeekly: 8 });
  assert.equal(retentionFrom(null), null);
});

test('validatePlan checks every field', () => {
  const ok = { guests: { all: true, exclude: ['207', 207, 'x'] }, storage: 'HOLY', frequency: { kind: 'every', hours: '2', minute: 0 }, mode: 'snapshot' };
  const v = validatePlan(ok, ['HOLY']);
  assert.deepEqual(v.guests, { all: true, exclude: [207] });
  assert.equal(v.preUpdateBackup, true);
  assert.deepEqual(validatePlan({ ...ok, frequency: { kind: 'times', times: '13:00, 01:00' } }).frequency, { kind: 'times', times: ['01:00', '13:00'] });
  assert.equal(validatePlan({ ...ok, preUpdateBackup: false }).preUpdateBackup, false);
  assert.deepEqual(validatePlan({ ...ok, retention: { keepLast: '12', keepDaily: '' } }).retention, { keepLast: 12 });
  const bad = [
    [{ ...ok, storage: 'usb' }, /not a backup storage/],
    [{ ...ok, storage: '' }, /storage/],
    [{ ...ok, guests: { all: false, vmids: [] } }, /at least one guest/],
    [{ ...ok, frequency: { kind: 'every', hours: 5 } }, /must be one of/],
    [{ ...ok, frequency: { kind: 'every', hours: 2, minute: 60 } }, /Minute/],
    [{ ...ok, frequency: { kind: 'times', times: ['25:00'] } }, /not a time/],
    [{ ...ok, mode: 'rsync' }, /Mode/],
    [{ ...ok, retention: { keepLast: -1 } }, /whole number/],
  ];
  for (const [p, re] of bad) assert.throws(() => validatePlan(p, ['HOLY']), e => e.status === 400 && re.test(e.message), JSON.stringify(p));
});

function infraWithAgents(dir = tmpDir()) {
  const infra = new Infra(dir, null);
  infra.tokens = new Map([['connector1', 't1'], ['connector2', 't2']]);
  for (const a of agents()) infra.data.agents[a.name] = { receivedAt: Date.now(), report: a.report };
  return infra;
}

test('plan is off by default: nothing goes to the agents until it is saved, and saving keeps it off', () => {
  const infra = infraWithAgents();
  const v = infra.backupPlanView();
  assert.equal(v.saved, false);
  assert.equal(v.enabled, false);
  assert.equal(v.owner, 'connector1');
  assert.equal(v.plan.storage, 'HOLY');
  assert.equal(infra.outbox('connector1').backupPlan, undefined);
  assert.throws(() => infra.setBackupPlanEnabled(true, 'me'), /Save the plan first/);

  const saved = infra.saveBackupPlan({ ...v.plan, mode: 'stop' }, 'owner@example.com');
  assert.equal(saved.enabled, false);
  assert.equal(saved.sources.storage, v.sources.storage);         // unchanged: still says where it came from
  assert.equal(saved.sources.mode, 'Set by owner@example.com.');
  const out = infra.outbox('connector2').backupPlan;
  assert.equal(out.enabled, false);
  assert.deepEqual(out.updateTimes, { GOD: '04:30', HELP: '05:00' });
  assert.equal(out.plan.mode, 'stop');
});

test('turn on / off bumps the revision every agent sees; overwrite only names managed jobs', () => {
  const dir = tmpDir();
  const infra = infraWithAgents(dir);
  infra.saveBackupPlan(infra.backupPlanView().plan, 'me');
  const r1 = infra.outbox('connector1').backupPlan.rev;
  infra.setBackupPlanEnabled(true, 'me');
  const on = infra.outbox('connector1').backupPlan;
  assert.equal(on.enabled, true);
  assert.ok(on.rev > r1);
  assert.equal(infra.outbox('connector2').backupPlan.enabled, true);
  assert.throws(() => infra.overwriteManagedJob('backup-a3e86d23-5112', 'me'), /Not a job Homelab Status manages/);
  infra.overwriteManagedJob('hls-backup-1', 'me');
  assert.ok(infra.outbox('connector1').backupPlan.overwrite['hls-backup-1'] > 0);
  infra.setBackupPlanEnabled(false, 'me');
  assert.equal(infra.outbox('connector1').backupPlan.enabled, false);
  // kept across a restart
  infra.saveNow();
  const again = new Infra(dir, null);
  assert.equal(again.data.backupPlan.enabled, false);
  assert.equal(again.data.backupPlan.plan.storage, 'HOLY');
});
