'use strict';
// Usable for other homelabs: AUTH_MODE=password, the "How to reach your agents" setting, the HAProxy template.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { tmpDir } = require('./fixtures');

const ROOT = path.join(__dirname, '..');
const PASSWORD = 'admin-password-generalize-tests';
// A literal private IPv4 address (10/8, 172.16/12, 192.168/16, 100.64/10).
const PRIVATE_IPV4 = /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/;
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function startServer(extraEnv = {}) {
  const port = await freePort();
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmpDir('hs-gen-'), ADMIN_PASSWORD: PASSWORD, ...extraEnv };
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  const call = (method, p, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
      let b = '';
      res.on('data', c => { b += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch { /* not JSON */ } resolve({ status: res.statusCode, body: j, headers: res.headers }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await call('GET', '/api/health')).status === 200) break; } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 100));
  }
  return { call, env, log: () => log, stop: () => new Promise(r => { child.on('exit', r); child.kill('SIGTERM'); }) };
}

test('AUTH_MODE unset: Cloudflare Access only, as before (no password sign-in)', async t => {
  const s = await startServer();
  t.after(() => s.stop());
  const st = await s.call('GET', '/api/status');
  assert.equal(st.body.auth.mode, 'access');
  assert.equal(st.body.auth.password, false);
  assert.equal(st.body.locked, true);
  assert.equal((await s.call('POST', '/api/auth/login', { body: { password: PASSWORD } })).status, 404);
});

test('AUTH_MODE=password: the admin password signs in with an HttpOnly cookie, controls, and signs out', async t => {
  const s = await startServer({ AUTH_MODE: 'password' });
  t.after(() => s.stop());
  let st = await s.call('GET', '/api/status');
  assert.equal(st.body.auth.mode, 'password');
  assert.equal(st.body.locked, true);
  assert.equal((await s.call('POST', '/api/auth/login', { body: { password: 'wrong' } })).status, 401);
  assert.equal((await s.call('POST', '/api/auth/login', { body: { password: PASSWORD }, headers: { 'Content-Type': 'text/plain' } })).status, 415, 'JSON only (CSRF)');
  const ok = await s.call('POST', '/api/auth/login', { body: { password: PASSWORD } });
  assert.equal(ok.status, 200);
  const cookie = String(ok.headers['set-cookie']);
  assert.match(cookie, /^hs_session=[\w-]{40,}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000/);
  assert.ok(!cookie.includes(PASSWORD));
  const headers = { cookie: cookie.split(';')[0] };
  st = await s.call('GET', '/api/status', { headers });
  assert.equal(st.body.authed, true);
  assert.equal(st.body.canControl, true);
  assert.equal(st.body.user.method, 'password');
  const put = await s.call('PUT', '/api/settings', { body: { agentAccess: 'You can SSH to agent1 at 100.64.0.9.' }, headers });
  assert.equal(put.status, 200);
  assert.equal((await s.call('GET', '/api/infra', { headers })).body.agentAccess, 'You can SSH to agent1 at 100.64.0.9.');
  const sessions = fs.readFileSync(path.join(s.env.DATA_DIR, 'password-sessions.json'), 'utf8');
  assert.ok(!sessions.includes(cookie.split(';')[0].split('=')[1]), 'only hashes are stored');
  const out = await s.call('POST', '/api/auth/logout', { body: {}, headers });
  assert.match(String(out.headers['set-cookie']), /Max-Age=0/);
  st = await s.call('GET', '/api/status', { headers });
  assert.equal(st.body.authed, false);
  assert.equal(st.body.locked, true);
  // A wrong password ten times in a minute: blocked for a while.
  for (let i = 0; i < 10; i++) await s.call('POST', '/api/auth/login', { body: { password: 'nope' } });
  assert.equal((await s.call('POST', '/api/auth/login', { body: { password: PASSWORD } })).status, 429);
});

test('"How to reach your agents": the hand-off plan uses the setting, and the code names no addresses', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'dashboard.js'), 'utf8');
  // No hard-coded private, LAN or Tailscale (100.64/10) addresses: the setting supplies them.
  assert.doesNotMatch(src, PRIVATE_IPV4);
  const start = src.indexOf('  function rememberPlan(t) {');
  const end = src.indexOf('\n  }\n', start) + 4;
  const HANDOFF = /^#{1,3}\s*Handoff plan for Claude Code\s*$/im;
  const make = agentAccess => {
    const plans = new Map();
    const fn = new Function('st', 'plans', 'HANDOFF', `${src.slice(start, end)}\nreturn rememberPlan;`)({ data: { agentAccess } }, plans, HANDOFF);
    fn({ id: 't1', agentName: 'agent1', output: 'Found it.\n\n## Handoff plan for Claude Code\n1. Fix nginx.' });
    return plans.get('t1');
  };
  assert.equal(make(''), 'Fix this in my homelab.\n\nThe agent1 agent wrote this plan:\n\n1. Fix nginx.');
  assert.equal(make(' SSH to 100.64.0.9. '), 'Fix this in my homelab. SSH to 100.64.0.9.\n\nThe agent1 agent wrote this plan:\n\n1. Fix nginx.');
});

test('HAProxy template: rendered from the install arguments, sections left out without addresses', () => {
  const run = (...a) => execFileSync('bash', [path.join(ROOT, 'deploy', 'webmanager-failover', 'install-haproxy.sh'), ...a, '--print'], { encoding: 'utf8' });
  const all = run('--webmanager', '10.0.0.20,10.0.0.21', '--status', '10.0.0.30,10.0.0.31', '--status-host', 'status.example.com', '--proxmox', '10.0.0.2,10.0.0.3');
  assert.doesNotMatch(all, /__|#if|#endif/);
  assert.match(all, /server wm1 10\.0\.0\.20:8080 track chk_active\/wm1/);
  assert.match(all, /server um2 10\.0\.0\.31:8099 check/);
  assert.match(all, /acl host_upt hdr\(host\),field\(1,:\) -i status\.example\.com/);
  assert.match(all, /server pve2 10\.0\.0\.3:8006 check backup/);
  const one = run('--webmanager', '10.0.0.20,10.0.0.21:80');
  assert.match(one, /server wm2 10\.0\.0\.21:80 /);
  assert.doesNotMatch(one, /frontend uptime|frontend proxmox|host_upt/);
  assert.match(one, /listen stats/);
  assert.throws(() => run('--proxmox', '10.0.0.2'), /exactly two/);
  // Nothing of this homelab is left in the template.
  const tmpl = fs.readFileSync(path.join(ROOT, 'deploy', 'webmanager-failover', 'haproxy-connector.cfg.tmpl'), 'utf8');
  // No real host or container: only example.com names, and no container numbers at all.
  const hosts = (tmpl.match(/\b[a-z0-9.-]+\.(?:dev|club|cc|com|net|org|io|app)\b/gi) || []).filter((h) => !/(^|\.)example\.(?:com|net|org)$/i.test(h));
  assert.deepEqual(hosts, []);
  assert.doesNotMatch(tmpl, /\bCT ?\d{3}\b/);
  assert.doesNotMatch(tmpl, PRIVATE_IPV4);
});
