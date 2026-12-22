'use strict';
// Phone and tablet apps paired with a code (lib/devices.js) and the /api/app/ alias they use.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { tmpDir } = require('./fixtures');
const { DeviceStore, normCode } = require('../lib/devices');

// Just enough of lib/auth.js: Cloudflare Access with an admin list.
function fakeAuth({ mode = 'access', admins = ['owner@example.com'], allowed = null } = {}) {
  const a = {
    mode, hash: Buffer.from('first-password'), access: mode === 'access' ? { team: 't' } : null, admins,
    isAllowedEmail(email) { return allowed ? allowed.includes(email) : (!a.admins.length || a.admins.includes(email)); },
    canControl(user) {
      if (!user) return false;
      if (user.method === 'password') return a.mode === 'password';
      if (user.method === 'device') return user.control === true;
      return user.method === 'cloudflare' && a.admins.length > 0 && a.isAllowedEmail(user.email);
    },
  };
  return a;
}
const owner = { method: 'cloudflare', email: 'owner@example.com', name: 'Owner' };
const bearer = token => ({ headers: { authorization: `Bearer ${token}` } });

test('a code pairs one device, once, and only its hash is stored', () => {
  const dir = tmpDir('hs-dev-');
  const d = new DeviceStore(dir, { auth: fakeAuth() });
  const { code, expiresAt } = d.createCode(owner);
  assert.match(code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  assert.ok(expiresAt > Date.now());
  const r = d.pair(code.toLowerCase().replace('-', ' '), { name: 'My\u0000 phone', platform: 'ios' }, '1.1.1.1');
  assert.match(r.token, /^hsd_[\w-]{43}$/);
  assert.equal(r.device.name, 'My  phone');
  assert.equal(r.device.canControl, true);
  assert.throws(() => d.pair(code, {}, '1.1.1.1'), e => e.status === 401);

  const raw = fs.readFileSync(path.join(dir, 'devices.json'), 'utf8');
  assert.ok(!raw.includes(r.token), 'the token itself is never written');
  assert.equal(fs.statSync(path.join(dir, 'devices.json')).mode & 0o777, 0o600);

  const u = d.userFrom(bearer(r.token), '1.1.1.1');
  assert.equal(u.method, 'device');
  assert.equal(u.email, 'owner@example.com');
  assert.equal(u.control, true);
  assert.equal(d.userFrom(bearer('hsd_wrong'), '1.1.1.1'), null);
  assert.equal(d.userFrom({ headers: {} }, '1.1.1.1'), null);

  // A new process reads the same devices back.
  const again = new DeviceStore(dir, { auth: fakeAuth() });
  assert.equal(again.userFrom(bearer(r.token), '1.1.1.1').deviceId, r.device.id);
  assert.equal(again.revoke(r.device.id), true);
  assert.equal(again.revoke(r.device.id), false);
  assert.equal(again.userFrom(bearer(r.token), '1.1.1.1'), null);
});

test('codes expire after ten minutes', () => {
  let now = 1e12;
  const d = new DeviceStore(tmpDir('hs-dev-'), { auth: fakeAuth(), now: () => now });
  const { code } = d.createCode(owner);
  now += 10 * 60e3 + 1;
  assert.throws(() => d.pair(code, {}, '2.2.2.2'), e => e.status === 401);
});

test('guessing: ten wrong codes from one address lock that address out, and only it', () => {
  const d = new DeviceStore(tmpDir('hs-dev-'), { auth: fakeAuth() });
  const { code } = d.createCode(owner);
  for (let i = 0; i < 10; i++) assert.throws(() => d.pair('BBBB-BBBB', {}, '4.4.4.4'), e => e.status === 401);
  assert.throws(() => d.pair(code, {}, '4.4.4.4'), e => e.status === 429, 'even the right code, from that address');
  // A handful of junk requests does not stop someone else pairing.
  assert.equal(d.pair(code, {}, '5.5.5.5').device.name, 'Phone');
});

test('guessing from many addresses: 2000 wrong codes void the waiting codes', () => {
  const d = new DeviceStore(tmpDir('hs-dev-'), { auth: fakeAuth() });
  const { code } = d.createCode(owner);
  for (let i = 0; i < 2000; i++) assert.throws(() => d.pair('AAAA-AAAA', {}, `10.${i >> 8}.${i & 255}.1`), e => e.status === 401);
  assert.throws(() => d.pair(code, {}, '9.9.9.9'), e => e.status === 401);
});

test('a paired phone is never locked out or told it is revoked by wrong tokens from its address', () => {
  const d = new DeviceStore(tmpDir('hs-dev-'), { auth: fakeAuth() });
  const r = d.pair(d.createCode(owner).code, {}, '6.6.6.6');
  const wrong = d.check(bearer('hsd_wrong'), '6.6.6.6');
  assert.equal(wrong.status, 401);
  assert.equal(wrong.revoked, true);
  for (let i = 0; i < 12; i++) d.check(bearer('hsd_wrong'), '6.6.6.6');
  assert.equal(d.check(bearer('hsd_wrong'), '6.6.6.6').status, 429);
  assert.equal(d.check(bearer('hsd_wrong'), '6.6.6.6').revoked, undefined);
  assert.equal(d.check(bearer(r.token), '6.6.6.6').user.deviceId, r.device.id);
  assert.equal(d.check({ headers: {} }, '6.6.6.6').revoked, undefined, 'no token is not "revoked"');
});

test('ninety days unused, a device is dropped; used ones stay', () => {
  let now = 1e12;
  const d = new DeviceStore(tmpDir('hs-dev-'), { auth: fakeAuth(), now: () => now });
  const idle = d.pair(d.createCode(owner).code, { name: 'idle' }, 'x');
  const used = d.pair(d.createCode(owner).code, { name: 'used' }, 'x');
  now += 60 * 24 * 3600e3;
  assert.ok(d.check(bearer(used.token), 'x').user);
  now += 31 * 24 * 3600e3;
  assert.equal(d.check(bearer(idle.token), 'x').revoked, true);
  assert.ok(d.check(bearer(used.token), 'x').user);
  assert.deepEqual(d.list().map(x => x.name), ['used']);
});

test('ten devices a person; the code is not used up by a full list; pairing is announced', () => {
  const said = [];
  const d = new DeviceStore(tmpDir('hs-dev-'), { auth: fakeAuth({ admins: [] }), onPair: x => said.push(x.name) });
  const other = { method: 'cloudflare', email: 'other@example.com' };
  const spare = d.createCode(owner).code;
  for (let i = 0; i < 9; i++) d.pair(d.createCode(owner).code, { name: `p${i}` }, 'x');
  d.pair(spare, { name: 'p9' }, 'x');
  assert.throws(() => d.createCode(owner), e => e.status === 409);
  assert.equal(d.pair(d.createCode(other).code, { name: 'theirs' }, 'x').device.by, 'other@example.com');
  assert.equal(said.length, 11);
  assert.equal(said[10], 'theirs');
});

test('only people pair devices: not the API token, not another device', () => {
  const d = new DeviceStore(tmpDir('hs-dev-'), { auth: fakeAuth() });
  assert.equal(d.canPair(owner), true);
  assert.equal(d.canPair({ method: 'password', name: 'admin' }), true);
  assert.equal(d.canPair({ method: 'token' }), false);
  assert.equal(d.canPair({ method: 'device', control: true }), false);
  assert.equal(d.canPair(null), false);
});

test('a device can do what its pairer could then and still can now', () => {
  const auth = fakeAuth({ admins: ['owner@example.com'], allowed: ['owner@example.com', 'viewer@example.com'] });
  const d = new DeviceStore(tmpDir('hs-dev-'), { auth });
  const viewer = { method: 'cloudflare', email: 'viewer@example.com' };
  auth.canControl = u => u.method === 'cloudflare' && u.email === 'owner@example.com';
  const own = d.pair(d.createCode(owner).code, { name: 'a' }, 'x');
  const view = d.pair(d.createCode(viewer).code, { name: 'b' }, 'x');
  assert.equal(d.userFrom(bearer(own.token), 'x').control, true);
  assert.equal(d.userFrom(bearer(view.token), 'x').control, false);

  // The viewer is made an admin later: the device stays view only (it was paired view only).
  auth.canControl = () => true;
  assert.equal(d.userFrom(bearer(view.token), 'x').control, false);
  // The owner loses control: so does their phone. Taken off the list: the phone is out.
  auth.canControl = () => false;
  assert.equal(d.userFrom(bearer(own.token), 'x').control, false);
  auth.isAllowedEmail = () => false;
  assert.equal(d.userFrom(bearer(own.token), 'x'), null);
  assert.equal(d.list().every(r => r.active === false), true);
});

test('a device paired with the password stops working when the server moves to Cloudflare Access', () => {
  const auth = fakeAuth({ mode: 'password' });
  const d = new DeviceStore(tmpDir('hs-dev-'), { auth });
  const r = d.pair(d.createCode({ method: 'password', name: 'admin' }).code, {}, 'x');
  assert.equal(d.userFrom(bearer(r.token), 'x').control, true);
  // The password changes: the device is out (and is not told "revoked": a rollback brings it back).
  auth.hash = Buffer.from('second-password');
  assert.equal(d.check(bearer(r.token), 'x').status, 403);
  auth.hash = Buffer.from('first-password');
  assert.ok(d.check(bearer(r.token), 'x').user);
  auth.mode = 'access';
  assert.equal(d.userFrom(bearer(r.token), 'x'), null);
});

test('normCode ignores case, spaces and dashes', () => {
  assert.equal(normCode(' abcd-ef gh '), 'ABCDEFGH');
});

// ---- the real server, AUTH_MODE=password
const PASSWORD = 'device-tests-password';
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function startServer() {
  const port = await freePort();
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmpDir('hs-devsrv-'), AUTH_MODE: 'password', ADMIN_PASSWORD: PASSWORD, AGENT_TOKENS: 'agent1:agent-token-device-tests' };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: 'ignore' });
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
    try { if ((await call('GET', '/api/health')).status === 200) break; } catch { /* not listening yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  return { call, stop: () => new Promise(r => { child.on('exit', r); child.kill('SIGTERM'); }) };
}

test('server: pair with a code, use /api/app/, revoke', async t => {
  const s = await startServer();
  t.after(() => s.stop());
  const login = await s.call('POST', '/api/auth/login', { body: { password: PASSWORD } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const cookie = { cookie: String(login.headers['set-cookie']).split(';')[0] };

  // No sign-in, no code.
  assert.equal((await s.call('POST', '/api/devices/code', { body: {} })).status, 401);
  assert.equal((await s.call('GET', '/api/devices')).status, 401);
  // The API token is not a person.
  assert.equal((await s.call('POST', '/api/devices/code', { body: {}, headers: { authorization: `Bearer ${PASSWORD}` } })).status, 403);

  const code = await s.call('POST', '/api/devices/code', { body: {}, headers: cookie });
  assert.equal(code.status, 200, JSON.stringify(code.body));
  assert.equal((await s.call('POST', '/api/app/pair', { body: { code: 'ZZZZ-ZZZZ' } })).status, 401);
  const pair = await s.call('POST', '/api/app/pair', { body: { code: code.body.code, name: 'Test phone', platform: 'ios' } });
  assert.equal(pair.status, 200, JSON.stringify(pair.body));
  assert.equal((await s.call('POST', '/api/app/pair', { body: { code: code.body.code } })).status, 401, 'one use');
  const dev = { authorization: `Bearer ${pair.body.token}` };

  const st = await s.call('GET', '/api/app/status', { headers: dev });
  assert.equal(st.status, 200);
  assert.equal(st.body.authed, true);
  assert.equal(st.body.canControl, true);
  assert.equal((await s.call('GET', '/api/app/overview', { headers: dev })).status, 200);
  assert.equal((await s.call('GET', '/api/app/infra', { headers: dev })).status, 200);

  // The token only works under /api/app/, and not on the paths that make sign-ins or have their own credentials.
  assert.equal((await s.call('GET', '/api/infra', { headers: dev })).status, 401);
  assert.equal((await s.call('GET', '/api/app/status')).status, 401);
  const nope = await s.call('GET', '/api/app/status', { headers: { authorization: 'Bearer hsd_nope' } });
  assert.equal(nope.status, 401);
  assert.equal(nope.body.revoked, true);
  // Dot segments never reach a route (a proxy's path rule for /api/app/ would have matched them as written).
  for (const p of ['/api/app/%2e%2e/settings', '/api/app/..%2fsettings', '/api/app/..\\settings', '/api/app/%2E%2E%5Csettings', '/api/app/./status']) {
    assert.equal((await s.call('GET', p, { headers: { authorization: `Bearer ${PASSWORD}` } })).status, 400, p);
  }
  for (const p of ['/api/app/devices', '/api/app/app/status', '/api/app/export', '/api/app/agent/report', '/api/app/oauth/clients', '/api/app/peer-status']) {
    assert.equal((await s.call('GET', p, { headers: dev })).status, 404, p);
  }
  assert.equal((await s.call('POST', '/api/app/devices/code', { body: {}, headers: dev })).status, 404);

  const list = await s.call('GET', '/api/devices', { headers: cookie });
  assert.equal(list.body.devices.length, 1);
  assert.equal(list.body.devices[0].name, 'Test phone');
  assert.ok(!JSON.stringify(list.body).includes(pair.body.token) && !('hash' in list.body.devices[0]));

  // The API token sees no one's devices (it is not a person and, here, may not control).
  assert.equal((await s.call('GET', '/api/devices', { headers: { authorization: `Bearer ${PASSWORD}` } })).body.devices.length, 0);

  assert.equal((await s.call('DELETE', `/api/devices/${list.body.devices[0].id}`, { headers: cookie })).status, 200);
  assert.equal((await s.call('GET', '/api/app/status', { headers: dev })).status, 401);

  // The app's own "Unpair this device".
  const code2 = await s.call('POST', '/api/devices/code', { body: {}, headers: cookie });
  const pair2 = await s.call('POST', '/api/app/pair', { body: { code: code2.body.code, name: 'Second' } });
  const dev2 = { authorization: `Bearer ${pair2.body.token}` };
  assert.equal((await s.call('DELETE', '/api/app/self', { headers: dev2 })).status, 200);
  assert.equal((await s.call('GET', '/api/app/status', { headers: dev2 })).body.revoked, true);
  assert.equal((await s.call('GET', '/api/devices', { headers: cookie })).body.devices.length, 0);
});
