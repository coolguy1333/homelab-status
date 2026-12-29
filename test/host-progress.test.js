'use strict';
// A Proxmox host update is reported next to the agent's other update, so the dashboard can show both.
const test = require('node:test');
const assert = require('node:assert');
const { tmpDir, env } = require('./fixtures');

Object.assign(process.env, env());
const { Infra } = require('../lib/infra');

test('an agent can report a backup server update and a host update at once', () => {
  const infra = new Infra(tmpDir(), null);
  infra.data.agents.agent1 = { receivedAt: Date.now(), report: {} };
  const view = () => infra.agentStates().find(a => a.name === 'agent1');
  infra.applyResults('agent1', { progress: { kind: 'pbs', target: 'pbs' }, hostProgress: { kind: 'host', title: 'Host update: pve1' } });
  assert.strictEqual(view().progress.target, 'pbs');
  assert.strictEqual(view().hostProgress.title, 'Host update: pve1');
  infra.applyResults('agent1', { progress: null, hostProgress: null });
  assert.strictEqual(view().hostProgress, null);
});
