'use strict';
// Overview "needs attention": a nightly update time that falls on a backup job's start (agent 1.24+ reports it).
const test = require('node:test');
const assert = require('node:assert');
const { attention, overlapText } = require('../lib/overview');

const agent = (schedule) => ({
  name: 'connector1', configured: true, online: true, receivedAt: Date.now(),
  report: { host: { node: 'GOD', storage: [] }, containers: [], schedule },
});
const run = agents => attention({ agents, services: [], core: [], servers: null, monitors: [] });

test('an overlap shows as a warning naming both times', () => {
  const ov = [{ job: 'backup-a3e86d23-5112', schedule: '*/2:00', updateTime: '04:00', backupAt: '04:00', weekday: null }];
  const items = run([agent({ updates: '04:00', backupWaitMin: 30, backupOverlap: ov })]);
  const it = items.find(i => /overlap/.test(i.text));
  assert.ok(it, JSON.stringify(items));
  assert.strictEqual(it.level, 'warn');
  assert.strictEqual(it.area, 'updates');
  assert.match(it.text, /GOD at 04:00/);
  assert.match(it.text, /\*\/2:00, starts 04:00/);
  assert.strictEqual(it.text, overlapText('GOD', ov));
});

test('no overlap, or an older agent without the field: nothing new', () => {
  assert.deepStrictEqual(run([agent({ updates: '04:30', backupOverlap: [] })]), []);
  assert.deepStrictEqual(run([agent({ updates: '04:00' })]), []);
});

test('the dashboard has the same text', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'dashboard.js'), 'utf8');
  assert.ok(src.includes("overlap backup job${ov.length > 1 ? 's' : ''} ${jobs}: move update_time between backups"));
});
