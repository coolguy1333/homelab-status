'use strict';
// Monitors added for the agents' tunnel hostnames: renamed after their WebManager site, and removed again once no
// agent has reported the hostname for a day (with guards against removing them because discovery broke).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { tmpDir } = require('./fixtures');

const TOKEN = 'api-token-auto-tests';
const A1 = 'agent-token-auto-1';
const A2 = 'agent-token-auto-2';
const DAY = 86400e3;

const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

function mon(id, host, extra = {}) {
  return { id, name: host, type: 'http', target: `https://${host}/`, port: null, interval: 600, timeout: 10, retries: 0,
    method: 'GET', acceptedStatus: '200-499', keyword: '', invertKeyword: false, ignoreTls: false, followRedirects: true,
    paused: false, createdAt: 1, updatedAt: 1, autoHost: host, autoBy: 'connector1', ...extra };
}

async function startServer({ monitors, seen }) {
  const dir = tmpDir('hs-auto-');
  fs.writeFileSync(path.join(dir, 'monitors.json'), JSON.stringify(monitors));
  if (seen) fs.writeFileSync(path.join(dir, 'auto-seen.json'), JSON.stringify(seen));
  const port = await freePort();
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir,
    ADMIN_PASSWORD: TOKEN, AGENT_TOKENS: `connector1:${A1},connector2:${A2}`, UM_HA_URL: 'http://127.0.0.1:9',
  };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  const call = (method, p, token, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, path: p, method,
      headers: { authorization: `Bearer ${token}`, ...(data ? { 'Content-Type': 'application/json' } : {}) } }, res => {
      let b = '';
      res.on('data', c => { b += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch { /* not JSON */ } resolve({ status: res.statusCode, body: j }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await call('GET', '/api/health', TOKEN)).status === 200) break; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  const report = (token, pub) => call('POST', '/api/agent/report', token, { public: pub, containers: [], events: [] });
  const hosts = async () => (await call('GET', '/api/monitors', TOKEN)).body.map(m => m.name).sort();
  return { report, hosts, dir, log: () => log, stop: () => new Promise(r => { child.on('exit', r); child.kill('SIGTERM'); }) };
}

test('a hostname no agent reported for a day loses its auto monitor; paused, new and hand-made ones stay', async t => {
  const now = Date.now();
  const s = await startServer({
    monitors: [mon('a00000000001', 'a.example.com'), mon('a00000000002', 'b.example.com'), mon('a00000000003', 'c.example.com', { paused: true }),
      mon('a00000000004', 'd.example.com'), mon('a00000000005', 'e.example.com', { autoHost: undefined, autoBy: undefined }),
      mon('a00000000006', 'f.example.com', { name: 'My F' }), mon('a00000000007', 'g.example.com')],
    seen: { hosts: { 'a.example.com': now - 2 * DAY, 'b.example.com': now - 2 * DAY, 'c.example.com': now - 2 * DAY,
      'e.example.com': now - 2 * DAY, 'f.example.com': now, 'g.example.com': now }, agents: { connector1: now, connector2: now }, reports: { connector1: now, connector2: now } },
  });
  t.after(() => s.stop());
  const r = await s.report(A1, [{ host: 'b.example.com', name: 'Bee' }, { host: 'f.example.com' }, { host: 'g.example.com' }]);
  assert.equal(r.status, 200);
  // a: gone a day -> removed. b: reported again, renamed after its site. c: paused. d: no record yet (a day's grace).
  // e: not auto-added.
  assert.deepEqual(await s.hosts(), ['Bee (b.example.com)', 'My F', 'c.example.com', 'd.example.com', 'e.example.com', 'g.example.com']);
  const seen = JSON.parse(fs.readFileSync(path.join(s.dir, 'auto-seen.json'), 'utf8'));
  assert.ok(seen.hosts['d.example.com'] > now - 60e3, 'd gets its grace period');
  assert.equal(seen.hosts['a.example.com'], undefined);

  // The site renamed in WebManager: the monitor follows. A name you gave the monitor yourself is kept.
  await s.report(A1, [{ host: 'b.example.com', name: 'Renamed site' }, { host: 'f.example.com', name: 'Eff' }, { host: 'g.example.com' }]);
  const names = await s.hosts();
  assert.ok(names.includes('Renamed site (b.example.com)'), names.join(', '));
  assert.ok(names.includes('My F'), names.join(', '));
});

test('nothing is removed when most auto monitors vanish at once, or another agent has gone quiet', async t => {
  const now = Date.now();
  const monitors = ['a', 'b', 'c', 'd'].map((x, i) => mon(`b0000000000${i}`, `${x}.example.com`));
  const old = Object.fromEntries(['a', 'b', 'c', 'd'].map(x => [`${x}.example.com`, now - 2 * DAY]));
  const s1 = await startServer({ monitors, seen: { hosts: old, agents: { connector1: now, connector2: now }, reports: { connector1: now, connector2: now } } });
  t.after(() => s1.stop());
  await s1.report(A1, [{ host: 'd.example.com' }]);   // 3 of 4 gone: looks like broken discovery
  assert.equal((await s1.hosts()).length, 4);
  assert.match(s1.log(), /not removing them all at once/);

  const s2 = await startServer({ monitors, seen: { hosts: { ...old, 'b.example.com': now, 'c.example.com': now, 'd.example.com': now },
    agents: { connector1: now, connector2: now - 3 * 3600e3 }, reports: { connector1: now, connector2: now } } });
  t.after(() => s2.stop());
  await s2.report(A1, [{ host: 'b.example.com' }, { host: 'c.example.com' }, { host: 'd.example.com' }]);
  assert.equal((await s2.hosts()).length, 4, 'connector2 quiet for 3 h: a.example.com may only be on its tunnel');

  // An agent whose list went empty 2 h ago (cloudflared down?) holds removals for 48 h.
  const s3 = await startServer({ monitors, seen: { hosts: { ...old, 'b.example.com': now, 'c.example.com': now, 'd.example.com': now },
    agents: { connector1: now - 2 * 3600e3, connector2: now }, reports: { connector1: now, connector2: now } } });
  t.after(() => s3.stop());
  await s3.report(A1, []);
  assert.equal((await s3.hosts()).length, 4);

  // An agent that hasn't reported at all in the last hour holds them too.
  const s4 = await startServer({ monitors, seen: { hosts: { ...old, 'b.example.com': now, 'c.example.com': now, 'd.example.com': now },
    agents: { connector1: now, connector2: now }, reports: { connector1: now } } });
  t.after(() => s4.stop());
  await s4.report(A1, [{ host: 'b.example.com' }, { host: 'c.example.com' }, { host: 'd.example.com' }]);
  assert.equal((await s4.hosts()).length, 4, 'connector2 never reported');
});
