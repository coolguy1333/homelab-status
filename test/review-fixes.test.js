'use strict';
// Fixes from the 2026-12 review: peer sync keeps where a monitor came from and who paused it, a bad redirect
// fails at once with its own message, and a monitor edited while its check ran is checked again right away.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { mergeMonitors } = require('../lib/sync');
const { runCheck } = require('../lib/checks');
const { Scheduler } = require('../lib/scheduler');

const base = { type: 'http', target: 'https://blog.example.com/', port: null, interval: 20, timeout: 3, retries: 0, method: 'GET',
  acceptedStatus: '200-499', keyword: '', invertKeyword: false, ignoreTls: false, followRedirects: true, paused: false };
// Like validateMonitor: only the form's fields survive.
const validate = r => ({ monitor: Object.fromEntries(Object.keys(base).concat('name').map(k => [k, r[k]])), errors: [] });

test('peer sync keeps autoHost, autoBy and pausedBy on updated and on new monitors', () => {
  const now = Date.now();
  const local = { ...base, id: 'aaaaaaaaaaaa', name: 'Blog', paused: true, pausedBy: 'webmanager', autoHost: 'blog.example.com', autoBy: 'agent1', createdAt: now - 1000, updatedAt: now - 1000 };
  const store = { monitors: [local], tombstones: {}, saveMonitors() {}, saveTombstones() {}, hist: () => ({}), deleteHistory() {} };
  const scheduler = { schedule() {}, remove() {}, reset() {} };
  const fresh = { ...local, id: 'bbbbbbbbbbbb', target: 'https://shop.example.com/', autoHost: 'shop.example.com', name: 'Shop' };
  mergeMonitors({ store, scheduler, validate }, [{ ...local, name: 'Blog renamed', updatedAt: now }, fresh], {});
  const [a, b] = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'].map(id => store.monitors.find(m => m.id === id));
  assert.equal(a.name, 'Blog renamed');
  assert.deepEqual([a.autoHost, a.autoBy, a.pausedBy], ['blog.example.com', 'agent1', 'webmanager']);
  assert.deepEqual([b.autoHost, b.autoBy, b.pausedBy], ['shop.example.com', 'agent1', 'webmanager']);
});

test('a redirect to an invalid address fails straight away, not as a timeout', async t => {
  const srv = http.createServer((req, res) => { res.writeHead(302, { Location: 'http://[bad' }); res.end(); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const started = Date.now();
  const r = await runCheck({ ...base, target: `http://127.0.0.1:${srv.address().port}/` });
  assert.equal(r.ok, false);
  assert.match(r.msg, /Invalid redirect/);
  assert.ok(Date.now() - started < 2000, 'did not wait for the timeout');
});

test('a monitor edited while its check runs is checked again at once, not an interval later', async t => {
  const srv = http.createServer((req, res) => setTimeout(() => res.end('ok'), 150));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const m = { ...base, id: 'cccccccccccc', name: 'x', interval: 86400, target: `http://127.0.0.1:${srv.address().port}/` };
  const store = { monitors: [m], hist: () => ({}), record() {}, historyDirty: false };
  const s = new Scheduler(store, { notify() {} });
  const delays = [];
  const real = s.schedule.bind(s);
  s.schedule = (mon, delay) => { delays.push(delay); };
  const p = s.run(m.id);
  store.monitors[0] = { ...m, target: `http://127.0.0.1:${srv.address().port}/other` };
  await p;
  assert.deepEqual(delays, [200]);
  void real;
});
