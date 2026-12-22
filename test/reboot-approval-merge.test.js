const test = require('node:test');
const assert = require('node:assert');
const { attention } = require('../lib/overview');

const agent = (pending, report = {}) => ({
  name: 'c1', configured: true, online: true, receivedAt: Date.now(), decisions: {},
  report: { host: { node: 'pve1', rebootRequired: true }, pending, ...report },
});
const run = agents => attention({ agents, services: [], core: [], servers: null, monitors: [] });

test('a reboot approval and "needs a reboot" are one entry', () => {
  const items = run([agent([{ id: 'host-reboot-1', kind: 'host-reboot', summary: 'x' }])]);
  const t = items.map(i => i.text);
  assert.strictEqual(t.filter(x => /reboot/.test(x)).length, 1);
  assert.ok(!t.some(x => /waiting for your approval on/.test(x)));
  assert.match(t.find(x => /reboot/.test(x)), /waiting for your approval/);
});

test('other approvals still count separately', () => {
  const items = run([agent([{ id: 'host-reboot-1', kind: 'host-reboot' }, { id: 'u1', kind: 'host-update' }])]);
  assert.ok(items.some(i => /^1 item waiting for your approval on/.test(i.text)));
});

test('a decided reboot approval leaves the plain reboot note', () => {
  const a = agent([{ id: 'host-reboot-1', kind: 'host-reboot' }]);
  a.decisions['host-reboot-1'] = { decision: 'approve' };
  const items = run([a]);
  assert.ok(items.some(i => i.level === 'info' && /needs a reboot to finish updates$/.test(i.text)));
});
