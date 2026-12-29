'use strict';
// The Schedule tab: every timed job in one list (lib/schedule.js), the calendar reader (lib/calendar.js), GitHub
// Actions schedules (lib/ci.js workflowCrons), the page's sorting/filtering/tick spacing (public/schedule-core.js),
// the API's sign-in and command rules, and the MCP tool list_schedule.
const test = require('node:test');
const assert = require('node:assert/strict');
const cal = require('../lib/calendar');
const { buildSchedule, cleanScan, noteHistory, filterJobs, isHousekeeping, overlaps, FREQUENT_MS } = require('../lib/schedule');
const { workflowCrons } = require('../lib/ci');
const SC = require('../public/schedule-core');

const TZ = 'America/Chicago';
const NOW = Date.UTC(2026, 11, 10, 18, 0);          // Thu Dec 10 2026, 12:00 in Chicago
const H = 3600e3, DAY = 24 * H;
const chi = t => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(t)).replace(',', '');

function agent(name, node, extra = {}) {
  return {
    name, receivedAt: NOW - 60e3,
    report: {
      agent: node, agentVersion: '1.26.0', host: { node },
      schedule: { updates: '04:30', tz: TZ, loops: [{ id: 'discovery', name: 'Discovery', everySec: 5400, last: NOW - 600e3 }], ...(extra.schedule || {}) },
      backups: { jobs: [], pbs: [], ...(extra.backups || {}) },
    },
  };
}
const scanJob = (o) => ({ id: 'host|timer:x.timer', kind: 'timer', type: 'timer', scope: 'host', name: 'x', where: 'pve1', host: 'pve1', schedule: '*-*-* 03:00:00', scheduleText: 'daily at 03:00', tz: TZ, enabled: true, nextRuns: [], runs: [], lastRuns: [], ...o });

// ------------------------------------------------------------ calendar
test('calendar: Proxmox/systemd events, cron and DST', () => {
  const daily = cal.parseCalendar('04:30');
  assert.equal(cal.describe(daily), 'daily at 04:30');
  const runs = cal.runsBetween(daily, NOW, NOW + 3 * DAY, TZ, 10);
  assert.deepEqual(runs.map(chi), ['Fri 04:30', 'Sat 04:30', 'Sun 04:30']);
  assert.equal(cal.describe(cal.parseCronSpec('*/5 * * * *')), 'every 5 minutes');
  assert.equal(cal.describe(cal.parseCronSpec('30 2 * * *')), 'daily at 02:30');
  assert.equal(cal.periodOf(cal.parseCronSpec('*/5 * * * *')), 5 * 60e3);
  assert.equal(cal.parseCronSpec('@daily') ? cal.describe(cal.parseCronSpec('@daily')) : null, 'daily at 00:00');
  // 02:30 doesn't exist on 8 Mar 2026 in Chicago (clocks jump 02:00 -> 03:00): that day's run is skipped or moved,
  // never two runs, and 04:30 stays 04:30 local on both sides of the change.
  const dst = cal.runsBetween(daily, Date.UTC(2026, 2, 6), Date.UTC(2026, 2, 11), TZ, 10);
  assert.ok(dst.every(t => chi(t).endsWith('04:30')), dst.map(chi).join());
  assert.deepEqual(cal.splitCalendarTz('mon..fri 02:00 Europe/Berlin'), ['mon..fri 02:00', 'Europe/Berlin']);
  assert.equal(cal.parseCalendar('this is not a calendar'), null);
});

// ------------------------------------------------------------ the list
test('every source becomes a row of the right kind; a backup timer the Backups page lists is listed once', () => {
  const a = agent('agent1', 'pve1', {
    schedule: { preUpdateBackup: true },
    backups: { jobs: [{ id: 'backup-1', schedule: '02:00', scheduleText: 'daily at 02:00', enabled: true, storage: 'pbs' },
      { id: 'timer:pve-backup.timer', source: 'timer', schedule: '*-*-* 01:00:00', scheduleText: 'daily at 01:00', enabled: true }] },
  });
  const scan = cleanScan({ rev: '1', t: NOW - 60e3, jobs: [
    scanJob({ id: 'host|timer:apt-daily.timer', name: 'Daily apt download activities', unit: 'apt-daily.timer', schedule: '*-*-* 06,18:00', scheduleText: 'daily at 06:00 and 18:00' }),
    scanJob({ id: 'host|timer:pve-backup.timer', kind: 'backup', name: 'pve backup', unit: 'pve-backup.timer', command: 'vzdump --all' }),
    scanJob({ id: 'guest:200|cron:abc', kind: 'container', type: 'cron', scope: 'guest', name: 'poll.sh', where: 'web (200)', guest: { vmid: 200, name: 'web' }, schedule: '*/5 * * * *', scheduleText: 'every 5 minutes', periodMs: 300e3 }),
  ] });
  const ci = [{ repo: 'me/app', id: 7, name: 'Nightly', path: '.github/workflows/nightly.yml', state: 'active', crons: ['0 3 * * *'], runs: [{ t: NOW - 15 * H, end: NOW - 15 * H + 120e3, conclusion: 'success' }] }];
  const homelab = [{ id: 'monitor:m1', kind: 'homelab', type: 'monitor', name: 'Check: site', host: 'Homelab Status', everySec: 60, enabled: true }];
  const v = buildSchedule({ agents: [a], scans: { agent1: scan }, ci, homelab }, { now: NOW });
  const by = id => v.jobs.find(j => j.id === id);
  assert.equal(by('update:agent1').kind, 'update');
  assert.equal(by('preupdate:agent1').kind, 'backup');
  assert.equal(by('agent:agent1:discovery').kind, 'homelab');
  assert.equal(by('agent:agent1:discovery').scheduleText, 'every 90 minutes');
  assert.equal(by('agent1:host|timer:apt-daily.timer').kind, 'timer');
  assert.equal(by('agent1:guest:200|cron:abc').kind, 'container');
  assert.equal(by('ci:me/app:7').kind, 'ci');
  assert.equal(by('monitor:m1').kind, 'homelab');
  // vzdump timer: once (from the backup reader), not again from the scan
  assert.equal(v.jobs.filter(j => /pve-backup/.test(j.id)).length, 1);
  assert.ok(!by('agent1:host|timer:pve-backup.timer'));
  // kinds have labels, backup jobs link to the Backups page
  assert.equal(by('ci:me/app:7').kindLabel, 'CI');
  assert.equal(v.jobs.find(j => j.name === 'backup-1').link, '#backups');
  assert.equal(v.tz, TZ);
});

test('older agents: listed with what they send, and their calendar read by the server', () => {
  const a = agent('agent2', 'pve2', { backups: { jobs: [{ id: 'backup-9', schedule: 'sat 03:00', enabled: true }] } });
  a.report.agentVersion = '1.20.0';
  delete a.report.schedule.loops;
  const v = buildSchedule({ agents: [a], scans: {} }, { now: NOW, to: NOW + 7 * DAY });
  const b = v.jobs.find(j => j.name === 'backup-9');
  assert.equal(b.scheduleText, 'on Sat at 03:00');
  assert.deepEqual(b.runs.map(r => chi(r.t)), ['Sat 03:00']);       // in the host's zone
  const src = v.sources.find(s => s.agent === 'agent2');
  assert.equal(src.scanned, false);
  assert.equal(src.version, '1.20.0');
  // a calendar the server can't read gives no runs (never a guess)
  a.report.backups.jobs[0].schedule = 'weird thing';
  const v2 = buildSchedule({ agents: [a], scans: {} }, { now: NOW, to: NOW + 7 * DAY });
  assert.deepEqual(v2.jobs.find(j => j.name === 'backup-9').runs, []);
});

test('housekeeping and jobs more often than every 15 minutes', () => {
  for (const n of ['apt-daily.timer', 'apt-daily-upgrade.timer', 'logrotate.timer', 'fstrim.timer', 'man-db.timer', 'e2scrub_all.timer', 'systemd-tmpfiles-clean.timer'])
    assert.ok(isHousekeeping({ unit: n, name: n }), n);
  for (const n of ['certbot.timer', 'pve-backup.timer', 'backup-db.sh']) assert.ok(!isHousekeeping({ unit: n, name: n }), n);
  const scan = cleanScan({ t: NOW, jobs: [scanJob({ id: 'host|cron:p', type: 'cron', kind: 'cron', name: 'poll', schedule: '*/5 * * * *', scheduleText: 'every 5 minutes', parsed: true, periodMs: 300e3 })] });
  const a = agent('agent1', 'pve1');
  const v = buildSchedule({ agents: [a], scans: { agent1: scan } }, { now: NOW });
  const poll = v.jobs.find(j => j.name === 'poll');
  assert.equal(poll.frequent, true);
  assert.deepEqual(poll.runs, []);                                   // not drawn unless asked
  assert.equal(poll.nextRuns.length, 10);
  assert.ok(poll.periodMs < FREQUENT_MS);
  const v2 = buildSchedule({ agents: [a], scans: { agent1: scan } }, { now: NOW, frequent: true });
  assert.equal(v2.jobs.find(j => j.name === 'poll').runs.length, 289);   // every 5 min from 12:00 to 12:00 the next day, both ends
});

// ------------------------------------------------------------ overlaps
test('overlaps: heavy jobs of any kind on the same host or guest, never the pre-update backup with its update', () => {
  const a = agent('agent1', 'pve1', {
    schedule: { preUpdateBackup: true },
    backups: {
      jobs: [{ id: 'backup-1', schedule: '04:30', scheduleText: 'daily at 04:30', enabled: true }],
      pbs: [{ storage: 'pbs', server: '10.0.0.5', datastore: 'main', checkedAt: NOW, details: {
        gc: [{ store: 'main', schedule: '01:00', scheduleText: 'daily at 01:00', tz: TZ }],
        jobs: [{ type: 'prune', id: 'p1', store: 'main', schedule: '01:00', scheduleText: 'daily at 01:00', tz: TZ },
          { type: 'sync', id: 's1', store: 'main', schedule: '01:00', scheduleText: 'daily at 01:00', tz: TZ }] } }],
    },
  });
  const b = agent('agent2', 'pve2');     // pve2's 04:30 update: another host, not an overlap with pve1's backup
  const scan = cleanScan({ t: NOW, jobs: [
    scanJob({ id: 'guest:200|cron:dump', kind: 'container', type: 'cron', scope: 'guest', name: 'pg dump', guest: { vmid: 200, name: 'db' }, schedule: '0 4 * * *', scheduleText: 'daily at 04:00' }),
  ] });
  const v = buildSchedule({ agents: [a, b], scans: { agent1: scan } }, { now: NOW });
  const pairs = v.overlaps.map(o => `${o.machine}: ${[o.a.kind, o.b && o.b.kind].sort().join('+')}`);
  assert.ok(pairs.includes('pve1: backup+update'), pairs.join('; '));            // backup job vs nightly update
  assert.ok(pairs.includes('pbs: pbs+pbs'), pairs.join('; '));                  // GC vs prune on the backup server
  assert.ok(!v.overlaps.some(o => [o.a.id, o.b && o.b.id].includes('preupdate:agent1') && [o.a.id, o.b && o.b.id].includes('update:agent1')));
  assert.ok(!v.overlaps.some(o => o.machine === 'pve2'));                       // different hosts
  assert.ok(!v.overlaps.some(o => /sync/i.test(`${o.a.name}${o.b && o.b.name}`)));  // a sync job is not heavy
  assert.ok(!v.overlaps.some(o => /pg dump/.test(`${o.a.name}${o.b && o.b.name}`))); // a container cron job is not heavy
  // the runs in an overlap are marked for the timeline
  assert.ok(v.jobs.find(j => j.id === 'update:agent1').runs.some(r => r.overlap));
});

test('overlaps(): sweep over durations, per machine', () => {
  const row = (id, t, len, m = 'pve1', o = {}) => ({ id, name: id, kind: 'backup', heavy: true, enabled: true, machines: [m], _runs: [t], len, ...o });
  const out = overlaps([row('a', 0, 60 * 60e3), row('b', 30 * 60e3, 60e3), row('c', 2 * H, 60e3), row('d', 10 * 60e3, 60e3, 'pve2'), row('e', 5 * 60e3, 60e3, 'pve1', { heavy: false })], -1, DAY);
  assert.deepEqual(out.map(o => [o.a.id, o.b.id]), [['a', 'b']]);
  // no known duration: drawn and checked as a few minutes, so two jobs at the same minute still count
  const same = overlaps([row('x', 0, 0), row('y', 60e3, 0)], -1, DAY);
  assert.equal(same.length, 1);
});

// ------------------------------------------------------------ 7 days, CI, history, filters
test('7-day range: backup and update runs every day, CI cron in UTC', () => {
  const a = agent('agent1', 'pve1', { backups: { jobs: [{ id: 'backup-1', schedule: '02:00', scheduleText: 'daily at 02:00', enabled: true }] } });
  const ci = [{ repo: 'me/app', id: 7, name: 'Nightly', path: '.github/workflows/n.yml', state: 'active', crons: ['30 5 * * 1-5'] }];
  const v = buildSchedule({ agents: [a], scans: {}, ci }, { now: NOW, to: NOW + 7 * DAY });
  assert.equal(v.jobs.find(j => j.name === 'backup-1').runs.length, 7);
  assert.equal(v.jobs.find(j => j.id === 'update:agent1').runs.length, 7);
  const w = v.jobs.find(j => j.kind === 'ci');
  assert.equal(w.tz, 'UTC');
  assert.match(w.scheduleText, /UTC/);
  // Fri 11 Dec 05:30 UTC is 23:30 Thursday in Chicago
  assert.equal(new Date(w.nextRuns[0]).toISOString(), '2026-12-11T05:30:00.000Z');
  assert.equal(w.runs.length, 5);                                    // weekdays only
  // a disabled workflow has no next runs
  ci[0].state = 'disabled_manually';
  const v2 = buildSchedule({ agents: [a], scans: {}, ci }, { now: NOW });
  assert.equal(v2.jobs.find(j => j.kind === 'ci').enabled, false);
  assert.deepEqual(v2.jobs.find(j => j.kind === 'ci').nextRuns, []);
});

test('noteHistory: last runs build up to 10 per job; jobs that are gone are dropped', () => {
  const hist = { gone: [{ t: 1 }] };
  const view = t => ({ jobs: [{ id: 'backup:x', kind: 'backup', lastRun: { t }, lastRuns: [{ t, end: t + 60e3, status: 'OK' }] }] });
  for (let i = 0; i < 12; i++) assert.equal(noteHistory(hist, view(NOW + i * DAY)), true);
  assert.equal(noteHistory(hist, view(NOW + 11 * DAY)), false);      // nothing new
  assert.equal(hist['backup:x'].length, 10);
  assert.equal(hist['backup:x'][9].t, NOW + 11 * DAY);
  assert.ok(!hist.gone);
  // fed back into the list
  const a = agent('agent1', 'pve1', { backups: { jobs: [{ id: 'backup-1', schedule: '02:00', scheduleText: 'daily at 02:00', enabled: true }] } });
  const id = buildSchedule({ agents: [a] }, { now: NOW }).jobs.find(j => j.name === 'backup-1').id;
  const v = buildSchedule({ agents: [a], history: { [id]: [{ t: NOW - DAY, end: NOW - DAY + 600e3, status: 'OK' }] } }, { now: NOW });
  const j = v.jobs.find(x => x.id === id);
  assert.equal(j.lastRun.t, NOW - DAY);
  assert.equal(j.lastDuration, 600e3);
});

test('cleanScan: bounded and typed; unknown kinds become timers', () => {
  assert.equal(cleanScan(null), null);
  assert.equal(cleanScan({ jobs: 'x' }), null);
  const sc = cleanScan({ t: NOW, guestsScanned: '3', failed: [{ where: 'x (1)', error: 'timed out' }, 'junk'],
    jobs: [{ id: 'a', kind: 'rootkit', name: 'n'.repeat(500), nextRuns: [1, 'x', 2], command: 'c'.repeat(2000), guest: { vmid: 'no' } }, { name: 'no id' }] });
  assert.equal(sc.jobs.length, 1);
  assert.equal(sc.jobs[0].kind, 'timer');
  assert.equal(sc.jobs[0].name.length, 160);
  assert.equal(sc.jobs[0].command.length, 500);
  assert.deepEqual(sc.jobs[0].nextRuns, [1, 2]);
  assert.equal(sc.jobs[0].guest, null);
  assert.equal(sc.guestsScanned, 0);
  assert.equal(sc.failed.length, 1);
});

test('filterJobs (API/MCP): kind, host or container, repo, search words', () => {
  const jobs = [
    { name: 'apt', kind: 'timer', host: 'pve1', where: 'pve1' },
    { name: 'poll.sh', kind: 'container', host: 'pve1', where: 'web (200)', guest: { vmid: 200, name: 'web' }, command: '/opt/poll.sh' },
    { name: 'Nightly', kind: 'ci', host: 'GitHub', where: 'me/app' },
  ];
  assert.deepEqual(filterJobs(jobs, { kind: 'ci' }).map(j => j.name), ['Nightly']);
  assert.deepEqual(filterJobs(jobs, { host: 'PVE1' }).map(j => j.name), ['apt', 'poll.sh']);
  assert.deepEqual(filterJobs(jobs, { host: '200' }).map(j => j.name), ['poll.sh']);
  assert.deepEqual(filterJobs(jobs, { host: 'web' }).map(j => j.name), ['poll.sh']);
  assert.deepEqual(filterJobs(jobs, { host: 'me/app' }).map(j => j.name), ['Nightly']);
  assert.deepEqual(filterJobs(jobs, { q: 'opt poll' }).map(j => j.name), ['poll.sh']);
});

// ------------------------------------------------------------ GitHub Actions workflow files
test('workflowCrons: block, list-at-same-indent, quoted "on" and flow forms; other workflows have none', () => {
  assert.deepEqual(workflowCrons(`name: x\non:\n  push:\n  schedule:\n    - cron: '30 5 * * 1'\n    - cron: "0 0 * * *"\njobs: {}\n`), ['30 5 * * 1', '0 0 * * *']);
  assert.deepEqual(workflowCrons(`"on":\n  schedule:\n  - cron: 15 3 * * *\n  workflow_dispatch:\n`), ['15 3 * * *']);
  assert.deepEqual(workflowCrons(`on: { schedule: [ { cron: '0 4 * * 0' } ], push: {} }\n`), ['0 4 * * 0']);
  assert.deepEqual(workflowCrons(`on:\n  push:\n    branches: [main]\njobs:\n  a:\n    steps:\n      - run: echo "cron: 1 2 3 4 5"\n`), []);
  assert.deepEqual(workflowCrons(`on: [push]\n`), []);
});

// ------------------------------------------------------------ the page (public/schedule-core.js)
test('sorting: every column, both directions, missing values last', () => {
  const jobs = [
    { name: 'b', kind: 'cron', kindLabel: 'Cron', where: 'pve1', nextRuns: [3], lastRun: { t: 1 }, enabled: true, scheduleText: 'daily' },
    { name: 'a', kind: 'timer', kindLabel: 'System timer', where: 'pve2', nextRuns: [], lastRun: null, enabled: false, scheduleText: null },
    { name: 'C', kind: 'backup', kindLabel: 'Backup', where: 'pve1', nextRuns: [1], lastRun: { t: 5 }, enabled: true, scheduleText: 'every hour' },
  ];
  const names = (k, d) => SC.sortJobs(jobs, k, d).map(j => j.name).join('');
  assert.equal(names('next', 'asc'), 'Cba');
  assert.equal(names('next', 'desc'), 'bCa');                        // no next run: last either way
  assert.equal(names('name', 'asc'), 'abC');                         // case-insensitive
  assert.equal(names('name', 'desc'), 'Cba');
  assert.equal(names('kind', 'asc'), 'Cba');                         // by label: Backup, Cron, System timer
  assert.equal(names('last', 'desc'), 'Cba');
  assert.equal(names('enabled', 'asc'), 'bCa');
  assert.equal(names('bogus', 'asc'), 'Cba');                        // unknown key: next run
  assert.notEqual(SC.sortJobs(jobs, 'name', 'asc'), jobs);          // never sorts in place
});

test('filters: kind chips, host, search, housekeeping hidden by default, frequent jobs off the timeline only', () => {
  const jobs = [
    { id: 1, name: 'apt-daily', kind: 'timer', host: 'pve1', where: 'pve1', housekeeping: true, frequent: false },
    { id: 2, name: 'poll', kind: 'container', host: 'pve1', where: 'web (200)', guest: { vmid: 200, name: 'web' }, housekeeping: false, frequent: true, command: '/opt/poll.sh' },
    { id: 3, name: 'backup-1', kind: 'backup', host: 'pve2', where: 'pve2', housekeeping: false, frequent: false },
  ];
  const f = SC.parseParams('#schedule');
  assert.deepEqual(f, { kinds: [], host: '', q: '', hk: false, freq: false, range: '24h', group: 'kind', tz: 'host' });
  assert.deepEqual(SC.filterJobs(jobs, f).map(j => j.id), [2, 3]);           // housekeeping hidden
  assert.deepEqual(SC.filterJobs(jobs, f, true).map(j => j.id), [3]);        // frequent: table yes, timeline no
  assert.deepEqual(SC.filterJobs(jobs, { ...f, hk: true }).map(j => j.id), [1, 2, 3]);
  assert.deepEqual(SC.filterJobs(jobs, { ...f, freq: true }, true).map(j => j.id), [2, 3]);
  assert.deepEqual(SC.filterJobs(jobs, { ...f, kinds: ['backup', 'container'] }).map(j => j.id), [2, 3]);
  assert.deepEqual(SC.filterJobs(jobs, { ...f, host: 'pve2' }).map(j => j.id), [3]);
  assert.deepEqual(SC.filterJobs(jobs, { ...f, q: 'opt/poll' }).map(j => j.id), [2]);
  // kept in the URL and read back the same
  const g = { kinds: ['cron', 'ci'], host: 'web (200)', q: 'a&b c', hk: true, freq: true, range: '7d', group: 'host', tz: 'utc' };
  const hash = SC.buildHash(g);
  assert.match(hash, /^#schedule\?/);
  assert.deepEqual(SC.parseParams(hash), g);
  assert.equal(SC.buildHash(f), '#schedule');                       // defaults leave the URL clean
  assert.equal(SC.parseParams('#schedule?range=1y&group=x&tz=mars').range, '24h');   // junk falls back
  assert.deepEqual(SC.hostOptions(jobs), ['pve1', 'pve2', 'web (200)']);
});

test('tick spacing: labels never overlap and stay inside, at phone and desktop widths', () => {
  const start = Date.UTC(2026, 11, 13, 22, 15);
  for (const [span, labelPx] of [[6 * H, 40], [24 * H, 40], [7 * DAY, 52]]) {
    for (const w of [150, 200, 230, 320, 400, 600, 750, 1100, 1600]) {
      for (const tz of ['UTC', TZ, 'Asia/Kolkata', 'Australia/Adelaide']) {
        const { ticks, step } = SC.ticks(start, start + span, w, tz);
        const px = ticks.map(x => (x.pos / 100) * w);
        assert.ok(ticks.length >= 2, `${span / H}h ${w}px ${tz}: ${ticks.length} labels`);
        for (let i = 1; i < px.length; i++) assert.ok(px[i] - px[i - 1] >= labelPx, `${span / H}h ${w}px ${tz}: ${ticks.map(t => t.label).join('|')}`);
        assert.ok(px[0] >= labelPx / 2 && px[px.length - 1] <= w - labelPx / 2, `${w}px ${tz}: label off the edge`);
        if (span <= DAY) assert.ok(ticks.every(t => /^\d\d:\d\d$/.test(t.label)));
        assert.ok(step >= 15 * 60e3);
      }
    }
  }
  // the phone bug: 24 h at ~200 px used to print "18:0020:0000:00..."
  assert.ok(SC.ticks(start, start + DAY, 200, TZ).ticks.length <= 4);
  // 7 days: day names at midnight
  const week = SC.ticks(start, start + 7 * DAY, 750, TZ).ticks;
  assert.ok(week.filter(t => /^[A-Z][a-z]{2} \d+$/.test(t.label)).length >= 5, week.map(t => t.label).join('|'));
  // half-hour zones still land on round local hours
  assert.ok(SC.ticks(start, start + DAY, 1100, 'Asia/Kolkata').ticks.every(t => /:(00|30)$/.test(t.label)));
});

test('timeline bars: runs too close to tell apart become one band, overlaps stay their own', () => {
  const every = (ms, len = 0) => Array.from({ length: Math.floor(DAY / ms) }, (_, i) => ({ t: NOW + i * ms, len }));
  const busy = SC.bars({ runs: every(20e3) }, NOW, NOW + DAY, 1000);
  assert.equal(busy.length, 1);
  assert.equal(busy[0].count, 4320);
  assert.ok(busy[0].left === 0 && busy[0].width > 99 && busy[0].width <= 100.4);
  const hourly = SC.bars({ runs: every(H) }, NOW, NOW + DAY, 1000);
  assert.equal(hourly.length, 24);
  assert.ok(hourly.every(b => b.count === 1));
  const runs = every(20e3);
  runs[2000].overlap = true;
  const marked = SC.bars({ runs }, NOW, NOW + DAY, 1000);
  assert.deepEqual(marked.map(b => b.overlap), [false, true, false]);
  assert.equal(marked.reduce((n, b) => n + b.count, 0), 4320);
  assert.equal(SC.bars({ runs: [], band: { from: NOW, to: NOW + DAY, count: 9 } }, NOW, NOW + DAY, 1000)[0].count, 9);
  assert.deepEqual(SC.bars({ runs: [] }, NOW, NOW + DAY, 1000), []);
});

test('bands: a frequent job with very many runs is sent as one band to the end of the range, only when asked', () => {
  const homelab = [{ id: 'monitor:m1', kind: 'homelab', type: 'monitor', name: 'Check: site', host: 'Homelab Status', everySec: 20, enabled: true, lastRuns: [{ t: NOW - 5e3 }] },
    { id: 'monitor:m2', kind: 'homelab', type: 'monitor', name: 'Check: slow', host: 'Homelab Status', everySec: 600, enabled: true, lastRuns: [{ t: NOW - 5e3 }] }];
  const view = extra => buildSchedule({ agents: [], homelab: homelab.map(x => ({ ...x })) }, { now: NOW, from: NOW, to: NOW + 7 * DAY, ...extra }).jobs;
  const [plain] = view({ frequent: true });
  assert.ok(plain.runs.length === 3000 && !plain.band);
  const [fast, slow] = view({ frequent: true, bands: true });
  assert.equal(fast.runs.length, 0);
  assert.equal(fast.band.to, NOW + 7 * DAY);
  assert.equal(fast.band.count, 7 * DAY / 20e3);
  assert.ok(slow.band || slow.runs.length);
  assert.ok(view({ bands: true }).every(j => !j.band && !j.runs.length));
});
