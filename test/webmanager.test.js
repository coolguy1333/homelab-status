'use strict';
// WebManager status feed (lib/webmanager.js): polling, cleaning, no doubling with monitors and agents, attention,
// alerts, the API/MCP views, and that the token never leaves the environment.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const fx = require('./fixtures');

Object.assign(process.env, fx.env());
const { WebManagerFeed, clean, pollMsFrom, DEFAULT_POLL_MS } = require('../lib/webmanager');
const ov = require('../lib/overview');
const { Store } = require('../lib/store');
const { Infra } = require('../lib/infra');
const { createTools, ToolError } = require('../lib/mcp');

const TOKEN = 'wm-status-token-SECRET-0123456789abcdef0123456789';
const MIN = 60e3;
const T0 = Date.parse('2026-11-29T12:00:00Z');
const iso = t => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

const site = (id, name, host, extra = {}) => ({
  id, name, kind: 'static', status: 'ready', hostnames: [host], answering: true, down_since: null,
  uptime_30d: { percent: 99.9, checks: 1000, failures: 1, days: 30 }, last_error: null, source: null, app: null, ...extra,
});
const app = (extra = {}) => ({ container_status: 'running', restarts: 0, cpu_percent: 1.5, memory: { memory_used: '100MiB', memory_limit: '1GiB', memory_percent: 9.8 }, app_memory_mb: 512, app_cpus: 1, ...extra });
function feed({ host = 'wm1', role = 'primary', promoted = null, sites = [], now = T0, ...over } = {}) {
  return {
    schema: 1, generated_at: iso(now),
    server: {
      hostname: host, role, promoted_at: promoted ? iso(promoted) : null, version: '3.4.0', commit: 'abcdef123456',
      update: { state: 'current', message: null, checked_at: iso(now - MIN), auto_install: true }, replica_number: role === 'replica' ? 1 : null,
      cpu_percent: 12.5, memory_percent: 40, disk_percent: 50, disk_free_mb: 20000, watchdog_last_run_at: iso(now - MIN),
    },
    replication: role === 'replica' ? { database: { last_sync_at: iso(now - 30e3), last_error: null }, data: { last_sync_at: iso(now - MIN), last_error: null } } : null,
    failover: null, group: [],
    health: { checked_at: iso(now - MIN), counts: { ok: 2, info: 0, warn: 0, fail: 0 }, checks: [{ id: 'disk', title: 'Disk space', status: 'ok', detail: 'fine' }, { id: 'nginx', title: 'Nginx', status: 'ok', detail: '' }] },
    hosting: { site_web_server_up: true, apps_enabled: true, apps_ready: true, apps_message: null },
    sites, backups: { newest_created_at: iso(now - 3600e3), age_seconds: 3600, count: 7, last_failure: null },
    ...over,
  };
}
const resp = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const down = () => { const e = new Error('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; };

// A feed with a fake fetch: answers[url] is a body, a function returning one, or 'down'.
function makeFeed({ urls = ['http://10.0.0.12:8000', 'http://10.0.0.13:8000'], answers = {}, monitors = [], services = [], settings = {}, dir = fx.tmpDir('hs-wm-'), clock } = {}) {
  const calls = [];
  const alerts = [];
  const notifier = {
    wmUnreachable: (name, msg, ms) => alerts.push({ event: 'wm_unreachable', name, msg, ms }),
    wmRecovered: (name, ms) => alerts.push({ event: 'wm_recovered', name, ms }),
    wmAttention: (issue, resolved) => alerts.push({ event: resolved ? 'wm_problem_resolved' : 'wm_problem', key: issue.key, rule: issue.rule }),
  };
  const time = { now: T0 };
  const f = new WebManagerFeed(dir, {
    urls: urls.join(','), token: TOKEN, notifier, settings: () => settings, clock: clock || (() => time.now),
    context: () => ({ monitors, services }),
    fetch: async (u, opts) => {
      calls.push({ u, auth: opts.headers.Authorization });
      const base = u.replace(/\/status\/v1$/, '');
      let a = answers[base];
      if (typeof a === 'function') a = a();
      if (a === 'down' || a === undefined) down();
      if (a instanceof Response) return a;
      return resp(200, a);
    },
  });
  const pollAll = async () => { for (const u of f.urls) await f.poll(u); };
  return { f, calls, alerts, time, pollAll, dir, answers };
}

// The dashboard's copy of the attention rules (public/dashboard.js wmIssues / wmAttention), to check the mirror.
function dashboardRules() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.js'), 'utf8');
  const start = src.indexOf('  const WM_FAILOVER');
  const end = src.indexOf('  // ------------------------------------------------------------ attention items');
  assert.ok(start > 0 && end > start, 'wmIssues block found in dashboard.js');
  const duration = sec => { sec = Math.max(0, Math.round(sec)); const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60); return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : `${m}m ${sec % 60}s`; };
  return new Function('HOUR', 'duration', `${src.slice(start, end)}\nreturn { wmIssues, wmAttention };`)(3600e3, duration);
}
const shape = list => list.map(i => `${i.level} ${i.key || i.text.split(':')[0]}`).sort();

// ------------------------------------------------------------ polling
test('polls every 20 s by default; WEBMANAGER_POLL_MS overrides it, at least 10 s', async t => {
  assert.equal(DEFAULT_POLL_MS, 20000);
  assert.equal(pollMsFrom(undefined), 20000);
  assert.equal(pollMsFrom(''), 20000);
  assert.equal(pollMsFrom('5000'), 10000);
  assert.equal(pollMsFrom('30000'), 30000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { f, calls } = makeFeed({ urls: ['http://10.0.0.12:8000'], answers: { 'http://10.0.0.12:8000': feed() } });
  assert.equal(f.pollMs, 20000);
  const flush = () => new Promise(r => setImmediate(r));
  f.start();
  t.after(() => f.stop());
  t.mock.timers.tick(1500); await flush(); await flush();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(19999); await flush();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1); await flush(); await flush();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(20000); await flush(); await flush();
  assert.equal(calls.length, 3);
  assert.equal(calls[0].u, 'http://10.0.0.12:8000/status/v1');
  assert.equal(calls[0].auth, `Bearer ${TOKEN}`);
});

test('both env vars are needed; otherwise the module is idle', () => {
  const dir = fx.tmpDir('hs-wm-');
  for (const opts of [{}, { urls: 'http://10.0.0.12:8000' }, { token: TOKEN }]) {
    const f = new WebManagerFeed(dir, opts);
    assert.equal(f.enabled, false);
    assert.deepEqual(f.view(), { enabled: false });
    f.start();
    assert.equal(f.timers.size, 0);
  }
  assert.equal(fs.existsSync(path.join(dir, 'webmanager.json')), false);
});

test('parses a schema 1 answer over HTTP and rejects other schemas, oversized and non-JSON bodies', async t => {
  const seen = [];
  const body = feed({ sites: [site(1, 'x'.repeat(500), 'blog.example.com', { owner_email: 'owner@example.com', app: app({ cpu_percent: 12.34, env: { SECRET: 'x' } }) })] });
  body.server.cpu_percent = 250;
  body.server.disk_percent = 'lots';
  body.server.hostname = 'wm1\u0000evil';
  body.repository_url = 'git@github.com:secret/repo.git';
  body.sites[0].hostnames.push('Not A Host!', 'WWW.Example.com');
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    const r = req.url.split('/')[1];
    const send = (status, b) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(typeof b === 'string' ? b : JSON.stringify(b)); };
    if (r === 'ok') return send(200, body);
    if (r === 'v2') return send(200, { ...feed(), schema: 2 });
    if (r === 'big') return send(200, JSON.stringify({ schema: 1, pad: 'x'.repeat(1.2 * 1024 * 1024) }));
    if (r === 'html') return send(200, '<html>login</html>');
    if (r === 'auth') return send(401, { error: 'A valid status token is needed.' });
    return send(404, 'nope');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const urls = ['ok', 'v2', 'big', 'html', 'auth', 'none'].map(p => `${base}/${p}`);
  const f = new WebManagerFeed(fx.tmpDir('hs-wm-'), { urls: urls.join(','), token: TOKEN });
  for (const u of urls) await f.poll(u);
  assert.ok(seen.every(h => h === `Bearer ${TOKEN}`));
  const st = u => f.state.get(`${base}/${u}`);
  const d = st('ok').data;
  assert.equal(st('ok').error, null);
  assert.equal(d.server.cpu_percent, 100, 'clamped');
  assert.equal(d.server.disk_percent, null, 'wrong type dropped');
  assert.equal(d.server.hostname, 'wm1 evil', 'control characters removed');
  assert.equal(d.sites[0].name.length, 120);
  assert.deepEqual(d.sites[0].hostnames, ['blog.example.com', 'www.example.com']);
  assert.equal(d.sites[0].app.cpu_percent, 12.3);
  assert.equal(d.sites[0].app.memory_pct, 19.5, 'memory against the app\'s own 512 MB limit');
  const all = JSON.stringify(d);
  for (const unknown of ['owner_email', 'repository_url', 'SECRET', 'env']) assert.ok(!all.includes(unknown), unknown);
  assert.match(st('v2').error, /schema 2/);
  assert.equal(st('v2').data, null);
  assert.match(st('big').error, /too large/i);
  assert.match(st('html').error, /not JSON/);
  assert.match(st('auth').error, /token rejected/);
  assert.match(st('none').error, /HTTP 404/);
  for (const u of urls) assert.ok(!String(f.state.get(u).error).includes(TOKEN));
  assert.throws(() => clean({ schema: '1', server: {} }), /schema "1"/);
});

// ------------------------------------------------------------ no doubling
test('a site both servers report shows once, from the primary, and after a failover from the new primary', async () => {
  const A = 'http://10.0.0.12:8000', B = 'http://10.0.0.13:8000';
  const answers = {
    [A]: feed({ host: 'wm1', role: 'primary', sites: [site(1, 'Blog', 'blog.example.com'), site(2, 'Shop', 'shop.example.com')] }),
    [B]: feed({ host: 'wm2', role: 'replica', sites: [site(1, 'Blog (replica copy)', 'blog.example.com'), site(2, 'Shop (replica copy)', 'shop.example.com')],
      group: [{ hostname: 'wm1', reachable: true, role: 'primary', version: '3.4.0', last_seen: 'just now', update_state: 'current' }, { hostname: 'wm9', reachable: true, role: 'replica' }] }),
  };
  const { f, pollAll } = makeFeed({ answers });
  await pollAll();
  let v = f.view();
  assert.equal(v.servers.length, 2, 'one card per server, group entries add none');
  assert.deepEqual(v.sites.map(s => s.name), ['Blog', 'Shop']);
  assert.equal(v.sitesFrom.server, 'wm1');
  assert.deepEqual(v.servers.map(s => s.sitesShown), [true, false]);
  assert.equal(ov.webmanagerAttention(v, T0).length, 0);

  // Failover: wm1 is gone, wm2 is promoted.
  answers[A] = 'down';
  answers[B] = feed({ host: 'wm2', role: 'primary', promoted: T0, sites: [site(1, 'Blog on wm2', 'blog.example.com'), site(2, 'Shop on wm2', 'shop.example.com')],
    failover: { kind: 'promoted', from: 'wm1', primary: 'wm2', other_name: 'wm1', error: null },
    group: [{ hostname: 'wm1', reachable: false, role: 'primary', version: '3.4.0', last_seen: '2 minutes ago', update_state: 'current' }] });
  await pollAll();
  v = f.view();
  assert.deepEqual(v.sites.map(s => s.name), ['Blog on wm2', 'Shop on wm2']);
  assert.equal(v.sitesFrom.server, 'wm2');
  assert.equal(v.servers.length, 2);
  const card = v.servers[0];
  assert.equal(card.reachable, false);
  assert.equal(card.name, 'wm1', 'keeps its last known name');
  assert.deepEqual({ by: card.fromGroup.by, last_seen: card.fromGroup.last_seen }, { by: 'wm2', last_seen: '2 minutes ago' });

  // The old primary comes back still saying "primary" (never promoted): the newer promotion wins.
  answers[A] = feed({ host: 'wm1', role: 'primary', sites: [site(1, 'Blog on old wm1', 'blog.example.com')] });
  await pollAll();
  v = f.view();
  assert.equal(v.sitesFrom.server, 'wm2');
  assert.equal(v.sites.length, 2);
  const items = ov.webmanagerIssues(v, T0).filter(i => i.rule === 'failover').map(i => i.text);
  assert.deepEqual(items, ['was promoted to primary (failover from wm1)', 'two servers say they are primary'], 'each failover fact once, not once per server');
});

test('a site with a matching monitor uses the monitor\'s status, with no second attention item or alert when it is down', async () => {
  const A = 'http://10.0.0.12:8000';
  const monitors = [{ id: 'm1', name: 'Blog (blog.example.com)', type: 'http', target: 'https://blog.example.com/', autoHost: 'blog.example.com', status: 'up', uptime30d: 97.25 },
    { id: 'm2', name: 'Docs', type: 'http', target: 'https://docs.example.com/health', autoHost: null, status: 'up', uptime30d: 100 }];
  const sites = up => [site(1, 'Blog', 'blog.example.com', { answering: up }), site(2, 'Docs', 'docs.example.com', { answering: up }), site(3, 'Hidden', 'hidden.example.com', { answering: up })];
  const settings = { webmanagerAlerts: true };
  const { f, alerts, answers } = makeFeed({ urls: [A], answers: { [A]: feed({ sites: sites(true) }) }, monitors, settings });
  await f.poll(A);
  let v = f.view();
  assert.deepEqual(v.sites.map(s => s.monitor && s.monitor.id), ['m1', 'm2', null], 'matched by autoHost and by the target\'s host');
  assert.equal(v.sites[0].monitor.uptime30d, 97.25);
  assert.equal(alerts.length, 0, 'first evaluation only records the state');

  monitors[0].status = 'down';
  monitors[1].status = 'down';
  answers[A] = feed({ sites: sites(false) });
  await f.poll(A);
  v = f.view();
  assert.equal(v.sites[0].monitor.status, 'down');
  const issues = ov.webmanagerIssues(v, T0);
  assert.deepEqual(issues.map(i => i.key), ['site:3|down'], 'only the site no monitor checks');
  assert.deepEqual(alerts, [{ event: 'wm_problem', key: 'site:3|down', rule: 'down' }]);
  // The same in the dashboard's copy, and one Overview item for the whole thing.
  assert.deepEqual(shape(dashboardRules().wmIssues(v, T0)), shape(issues));
  const all = ov.attention({ agents: [], services: [], core: [], servers: null, monitors: [], webmanager: v, now: T0 });
  assert.equal(all.filter(i => i.area === 'webmanager').length, 1);
});

test('wm_unreachable stays quiet while an agent already reports that container\'s service down', async () => {
  const A = 'http://10.0.0.12:8000';
  const services = [{ agent: 'agent1', container: 'WebManager', vmid: 112, ip: '10.0.0.12', port: 8000, status: 'down', stale: false, since: T0 - MIN }];
  const { f, alerts, time } = makeFeed({ urls: [A], answers: { [A]: 'down' }, services });
  for (let i = 0; i < 10; i++) { await f.poll(A); time.now += 30e3; }
  assert.equal(alerts.length, 0);
  const v = f.view();
  assert.equal(v.servers[0].agentDown.length, 1);
  assert.equal(v.servers[0].fails, 10);
  assert.deepEqual(ov.webmanagerIssues(v, T0), [], 'no second "unreachable" item');
  // Matched by container name too (once the feed has told us its hostname).
  const g = makeFeed({ urls: [A], answers: { [A]: feed({ host: 'WebManager' }) }, services: [{ ...services[0], ip: '10.0.9.9' }] });
  await g.f.poll(A);
  g.answers[A] = 'down';
  for (let i = 0; i < 6; i++) { await g.f.poll(A); g.time.now += 30e3; }
  assert.equal(g.alerts.length, 0);
});

test('wm_unreachable after 2 minutes of failed polls, then wm_recovered once', async () => {
  const A = 'http://10.0.0.12:8000';
  const { f, alerts, time, answers } = makeFeed({ urls: [A], answers: { [A]: feed() } });
  await f.poll(A);
  answers[A] = 'down';
  await f.poll(A);                       // t = 0: first failure
  time.now += 60e3; await f.poll(A);     // 1 min
  time.now += 59e3; await f.poll(A);     // 1:59
  assert.equal(alerts.length, 0);
  assert.equal(f.view().servers[0].error, 'Connection refused - is it running, and is the port right?');
  time.now += 1e3; await f.poll(A);      // 2:00
  assert.deepEqual(alerts.map(a => a.event), ['wm_unreachable']);
  assert.equal(alerts[0].name, 'wm1');
  assert.equal(alerts[0].ms, 120e3);
  time.now += 20e3; await f.poll(A);
  assert.equal(alerts.length, 1, 'once');
  answers[A] = feed();
  time.now += 20e3; await f.poll(A);
  assert.deepEqual(alerts.map(a => a.event), ['wm_unreachable', 'wm_recovered']);
  assert.equal(alerts[1].ms, 160e3);
  time.now += 20e3; await f.poll(A);
  assert.equal(alerts.length, 2, 'recovered once');
});

test('no alerts at startup for old state (webmanager.json is loaded on start)', async () => {
  const A = 'http://10.0.0.12:8000';
  const dir = fx.tmpDir('hs-wm-');
  const errSite = [site(1, 'App', 'app.example.com', { kind: 'app', status: 'error', app: app() })];
  const first = makeFeed({ urls: [A], dir, answers: { [A]: feed({ sites: errSite }) } });
  await first.f.poll(A);
  first.answers[A] = 'down';
  await first.f.poll(A);
  first.time.now += 10 * MIN;
  await first.f.poll(A);                 // still failing, not alerted yet in this made-up history
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'webmanager.json'), 'utf8'));
  saved.servers[A].alerted = false;
  saved.servers[A].downSince = T0 - 60 * MIN;
  fs.writeFileSync(path.join(dir, 'webmanager.json'), JSON.stringify(saved));

  // Restart: the saved data shows right away; nothing old is alerted.
  const second = makeFeed({ urls: [A], dir, answers: { [A]: 'down' }, settings: { webmanagerAlerts: true } });
  second.time.now = T0 + 11 * MIN;
  assert.equal(second.f.view().sites.length, 1, 'loaded from webmanager.json');
  await second.f.poll(A);
  assert.equal(second.alerts.length, 0);
  second.answers[A] = feed({ sites: errSite });
  second.time.now += 20e3;
  await second.f.poll(A);
  assert.deepEqual(second.alerts, [], 'an app error that already existed is not alerted after a restart');
});

// ------------------------------------------------------------ attention
test('attention items for each rule, at most one per server and one per site, mirrored by the dashboard', async () => {
  const A = 'http://10.0.0.12:8000', B = 'http://10.0.0.13:8000', C = 'http://10.0.0.14:8000';
  const now = T0;
  const sites = restarts => [
    site(1, 'Broken', 'broken.example.com', { kind: 'app', status: 'error', last_error: 'build failed', app: app() }),
    site(2, 'Looping', 'loop.example.com', { kind: 'app', app: app({ container_status: 'restarting' }) }),
    site(3, 'Flaky', 'flaky.example.com', { kind: 'app', app: app({ restarts }) }),
    site(4, 'Hungry', 'hungry.example.com', { kind: 'app', app: app({ memory: { memory_used: '480MiB', memory_limit: '512MiB', memory_percent: 93.8 } }) }),
    site(5, 'Stale', 'stale.example.com', { source: { repository: 'stale', branch: 'main', current_commit: 'aaaaaaa', pending_commit: 'bbbbbbb', update_state: 'failed', update_error: 'merge conflict' } }),
    site(6, 'Waiting', 'wait.example.com', { source: { repository: 'wait', branch: 'main', current_commit: 'aaaaaaa', pending_commit: 'ccccccc', update_state: 'available' } }),
    site(7, 'Fine', 'fine.example.com'),
  ];
  const primary = feed({ host: 'wm1', role: 'primary', promoted: now - 3600e3, sites: sites(2), failover: { kind: 'promoted', from: 'wm2' } });
  primary.server.update = { state: 'error', message: 'tests failed', checked_at: iso(now), auto_install: true };
  primary.server.disk_percent = 95;
  primary.health.checks.push({ id: 'certs', title: 'TLS certificates', status: 'fail', detail: 'expired' });
  primary.backups.newest_created_at = iso(now - 30 * 3600e3);
  const replica = feed({ host: 'wm2', role: 'replica', failover: { kind: 'primary_down', primary: 'wm1' } });
  replica.replication.database.last_sync_at = iso(now - 15 * MIN);
  const { f, answers, time } = makeFeed({ urls: [A, B, C], answers: { [A]: primary, [B]: replica, [C]: 'down' } });
  await f.poll(A); await f.poll(B); await f.poll(C); await f.poll(C);
  answers[A] = { ...primary, sites: sites(3) };   // Flaky restarted once more
  time.now += 20e3;
  await f.poll(A);
  const v = f.view();
  const issues = ov.webmanagerIssues(v, time.now);
  const rules = issues.map(i => `${i.scope.replace(/^server:http:\/\/10\.0\.0\.(\d+):8000$/, 'srv$1')} ${i.rule} ${i.level}`).sort();
  assert.deepEqual(rules, [
    'site:1 app error',             // status error
    'site:2 app error',             // container restarting
    'site:3 app error',             // restarts rising
    'site:4 memory warn',           // above 90 % of its limit
    'site:5 source-failed warn',
    'site:6 source-pending info',
    'srv12 backup warn',            // newest backup older than 26 h
    'srv12 disk warn',
    'srv12 failover error',         // promoted
    'srv12 health warn',
    'srv12 update warn',
    'srv13 failover error',         // primary_down
    'srv13 replica-sync warn',      // older than 10 min
    'srv14 unreachable error',      // 2+ failed polls
  ]);
  const items = ov.webmanagerAttention(v, time.now);
  assert.equal(items.length, 9, 'one per server (3) and per site with problems (6)');
  assert.ok(items.every(i => i.area === 'webmanager'));
  assert.equal(items.find(i => i.text.startsWith('WebManager wm1:')).level, 'error');
  assert.match(items.find(i => i.text.startsWith('WebManager wm1:')).text, /update failed: tests failed; was promoted to primary.*disk is 95% full; 1 failed health check: TLS certificates; newest backup/);

  // Two primaries (no promotion reported): one item.
  const g = makeFeed({ urls: [A, B], answers: { [A]: feed({ host: 'wm1' }), [B]: feed({ host: 'wm2' }) } });
  await g.pollAll();
  assert.deepEqual(ov.webmanagerIssues(g.f.view(), T0).map(i => `${i.rule} ${i.text}`), ['failover two servers say they are primary']);

  // The dashboard's attention() mirrors these rules.
  const dash = dashboardRules();
  assert.deepEqual(shape(dash.wmIssues(v, time.now)), shape(issues));
  assert.deepEqual(dash.wmAttention(v, time.now).map(i => i.level), items.map(i => i.level));
});

// ------------------------------------------------------------ MCP
function mcpSetup(feedOpts) {
  const dir = fx.tmpDir();
  fx.writeFixtures(dir);
  const store = new Store(dir);
  const infra = new Infra(dir, null);
  const w = makeFeed({ ...feedOpts, dir });
  const tools = createTools({ store, infra, webmanager: w.f, version: '9.9.9', umHaUrl: 'http://127.0.0.1:1', fetch: async () => { throw new Error('no um-ha'); } });
  return { ...w, run: (name, a = {}) => tools.find(t => t.name === name).run(a), dir };
}

test('get_webmanager: filters, paging, ISO times; disabled answers enabled:false', async () => {
  const A = 'http://10.0.0.12:8000', B = 'http://10.0.0.13:8000';
  const many = Array.from({ length: 120 }, (_, i) => site(i + 1, `Site ${i + 1}`, `s${i + 1}.example.com`, { answering: i % 10 !== 0 }));
  const m = mcpSetup({ urls: [A, B], answers: { [A]: feed({ host: 'wm1', sites: many }), [B]: feed({ host: 'wm2', role: 'replica', sites: many }) } });
  await m.pollAll();
  let r = await m.run('get_webmanager');
  assert.equal(r.enabled, true);
  assert.equal(r.sites_from, 'wm1');
  assert.equal(r.servers.length, 2);
  assert.equal(r.sites.total, 120, 'sites once, not once per server');
  assert.equal(r.sites.items.length, 50);
  assert.equal(r.sites.next_offset, 50);
  assert.match(r.servers[0].checked_at, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.match(r.servers[1].replication.database.last_sync_at, /Z$/);
  assert.equal(r.servers[0].role, 'primary');
  r = await m.run('get_webmanager', { offset: 100, limit: 50 });
  assert.equal(r.sites.items.length, 20);
  assert.equal(r.sites.next_offset, undefined);
  r = await m.run('get_webmanager', { status: 'down', limit: 200 });
  assert.equal(r.sites.total, 12);
  assert.ok(r.sites.items.every(s => s.up === 'down' && s.up_source === 'webmanager'));
  r = await m.run('get_webmanager', { status: 'ready' });
  assert.equal(r.sites.total, 120);
  r = await m.run('get_webmanager', { server: 'WM2' });
  assert.deepEqual(r.servers.map(s => s.name), ['wm2']);
  r = await m.run('get_webmanager', { server: `${B}/` });
  assert.deepEqual(r.servers.map(s => s.name), ['wm2']);
  await assert.rejects(m.run('get_webmanager', { server: 'nope' }), ToolError);
  await assert.rejects(m.run('get_webmanager', { limit: 201 }), ToolError);
  await assert.rejects(m.run('get_webmanager', { other: 1 }), ToolError);

  const dir = fx.tmpDir();
  fx.writeFixtures(dir);
  const off = createTools({ store: new Store(dir), infra: new Infra(dir, null), webmanager: new WebManagerFeed(dir, {}), version: '1', umHaUrl: 'http://127.0.0.1:1' });
  r = await off.find(t => t.name === 'get_webmanager').run({});
  assert.equal(r.enabled, false);
  assert.equal(r.sites.total, 0);
});

test('the token never appears in MCP output or webmanager.json', async () => {
  const A = 'http://10.0.0.12:8000';
  const m = mcpSetup({ urls: [A], answers: { [A]: feed({ sites: [site(1, 'Blog', 'blog.example.com')] }) } });
  await m.f.poll(A);
  m.answers[A] = resp(401, { error: `bad token ${TOKEN}` });   // even if a server echoed it back
  await m.f.poll(A);
  for (const name of ['get_webmanager', 'get_overview']) assert.ok(!JSON.stringify(await m.run(name)).includes(TOKEN), name);
  assert.ok(!JSON.stringify(m.f.view()).includes(TOKEN));
  const file = fs.readFileSync(path.join(m.dir, 'webmanager.json'), 'utf8');
  assert.ok(file.includes('Blog'));
  assert.ok(!file.includes(TOKEN));
  assert.ok(!fs.readFileSync(path.join(m.dir, 'settings.json'), 'utf8').includes(TOKEN));
});

// ------------------------------------------------------------ the real server
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test('/api/webmanager is for signed-in users only; signed-out and peer endpoints never include the data; no token anywhere', async t => {
  const MARK = 'WMSITE-MARKER-blog';
  const wm = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); return res.end('{}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(feed({ host: 'wm-host-MARK', sites: [site(1, MARK, 'blog-mark.example.com')] })));
  });
  await new Promise(r => wm.listen(0, '127.0.0.1', r));
  t.after(() => wm.close());
  const wmUrl = `http://127.0.0.1:${wm.address().port}`;
  const port = await freePort();
  const dataDir = fx.tmpDir('hs-wm-srv-');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir,
      ADMIN_PASSWORD: 'api-token-wm-tests', PUBLIC_DASHBOARD: 'true', PEER_TOKEN: 'peer-token-wm', PEERS: 'http://127.0.0.1:9',
      WEBMANAGER_STATUS_URLS: wmUrl, WEBMANAGER_STATUS_TOKEN: TOKEN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  t.after(() => new Promise(r => { child.on('exit', r); child.kill('SIGTERM'); }));
  const call = (p, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, headers }, res => {
      let b = '';
      res.on('data', c => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: b }));
    }).on('error', reject);
  });
  const asToken = { authorization: 'Bearer api-token-wm-tests' };
  let r;
  for (let i = 0; i < 100; i++) {
    try { r = await call('/api/webmanager', asToken); if (r.status === 200 && r.text.includes(MARK)) break; } catch { /* starting */ }
    await new Promise(res => setTimeout(res, 100));
  }
  assert.equal(r.status, 200, log);
  const body = JSON.parse(r.text);
  assert.equal(body.enabled, true);
  assert.equal(body.sites[0].name, MARK);
  assert.equal(body.sites[0].monitor, null, 'no monitor: shows the "No public monitor" badge');
  assert.ok(!r.text.includes(TOKEN));

  assert.equal((await call('/api/webmanager')).status, 401);
  for (const [p, h] of [['/api/status', {}], ['/api/monitors', {}], ['/api/peer-status', { authorization: 'Bearer peer-token-wm' }], ['/api/status', asToken], ['/api/settings', asToken], ['/api/export', asToken]]) {
    const x = await call(p, h);
    assert.equal(x.status, 200, p);
    for (const secret of [MARK, 'wm-host-MARK', TOKEN]) assert.ok(!x.text.includes(secret), `${p} must not include ${secret}`);
  }
  // Not turned into monitors either (the agents' discovery does that).
  assert.ok(!(await call('/api/monitors', asToken)).text.includes('blog-mark'));
  const file = fs.readFileSync(path.join(dataDir, 'webmanager.json'), 'utf8');
  assert.ok(file.includes(MARK) && !file.includes(TOKEN));
  for (const f of fs.readdirSync(dataDir)) assert.ok(!fs.readFileSync(path.join(dataDir, f), 'utf8').includes(TOKEN), f);
  assert.ok(!log.includes(TOKEN));
  assert.match(log, /Status feed: polling 1 server\(s\) every 20 s/);
});

// ------------------------------------------------------------ paused sites pause their monitors
test('a site paused ("stopped") in WebManager is reported once per change, from the primary only, also after a restart', async () => {
  const A = 'http://10.0.0.12:8000', B = 'http://10.0.0.13:8000';
  const dir = fx.tmpDir('hs-wm-');
  const changes = [];
  const mk = answers => {
    const w = makeFeed({ urls: [A, B], dir, answers });
    w.f.onPausedChange = list => changes.push(...list.map(c => `${c.site.id}:${c.paused ? 'pause' : 'unpause'}`));
    return w;
  };
  const sites = st1 => [site(1, 'Blog', 'blog.example.com', { status: st1 }), site(2, 'Shop', 'shop.example.com')];
  const w = mk({ [A]: feed({ sites: sites('stopped') }), [B]: feed({ host: 'wm2', role: 'replica', sites: sites('running') }) });
  await w.pollAll();
  assert.deepEqual(changes, ['1:pause', '2:unpause'], 'first look; the replica\'s copy is ignored');
  await w.pollAll();
  assert.deepEqual(changes.length, 2, 'no change, nothing reported');
  w.answers[A] = feed({ sites: sites('running') });
  await w.pollAll();
  assert.deepEqual(changes.slice(2), ['1:unpause']);
  // Restart: the last status per site comes from webmanager.json, so nothing is reported again.
  const again = mk({ [A]: feed({ sites: sites('running') }), [B]: 'down' });
  await again.pollAll();
  assert.equal(changes.length, 3);
  again.answers[A] = feed({ sites: sites('stopped') });
  await again.pollAll();
  assert.deepEqual(changes.slice(3), ['1:pause']);
});

test('the server pauses the matching monitors and unpauses only the ones it paused', async t => {
  let blogStatus = 'stopped';
  const wm = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(feed({ sites: [site(1, 'Blog', 'blog.example.com', { status: blogStatus }), site(2, 'Shop', 'shop.example.com', { status: 'stopped' })] })));
  });
  await new Promise(r => wm.listen(0, '127.0.0.1', r));
  t.after(() => wm.close());
  const dataDir = fx.tmpDir('hs-wm-pause-');
  const mon = (id, name, target, extra = {}) => ({ id, name, type: 'http', target, port: null, interval: 20, timeout: 10, retries: 1, method: 'GET', acceptedStatus: '200-499', keyword: '', paused: false, createdAt: 1, updatedAt: 1, ...extra });
  fs.writeFileSync(path.join(dataDir, 'monitors.json'), JSON.stringify([
    mon('aaaaaaaaaaa1', 'Blog (blog.example.com)', 'https://blog.example.com/', { autoHost: 'blog.example.com' }),
    mon('aaaaaaaaaaa2', 'Blog health', 'https://blog.example.com/health'),
    mon('aaaaaaaaaaa3', 'Shop', 'https://shop.example.com/', { paused: true }),      // paused by hand
    mon('aaaaaaaaaaa4', 'Other', 'https://other.example.com/'),
  ]));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: 'api-token-wm-tests',
      WEBMANAGER_STATUS_URLS: `http://127.0.0.1:${wm.address().port}`, WEBMANAGER_STATUS_TOKEN: TOKEN, WEBMANAGER_POLL_MS: '10000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  t.after(() => new Promise(r => { child.on('exit', r); child.kill('SIGTERM'); }));
  const monitors = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/monitors', headers: { authorization: 'Bearer api-token-wm-tests' } }, res => {
      let b = '';
      res.on('data', c => { b += c; });
      res.on('end', () => { try { resolve(Object.fromEntries(JSON.parse(b).map(m => [m.id, m.config]))); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
  const waitFor = async (ok, ms) => {
    for (let i = 0; i < ms / 100; i++) { try { const m = await monitors(); if (ok(m)) return m; } catch { /* starting */ } await new Promise(r => setTimeout(r, 100)); }
    throw new Error(`timed out\n${log}`);
  };
  let m = await waitFor(x => x.aaaaaaaaaaa1 && x.aaaaaaaaaaa1.paused, 8000);
  assert.equal(m.aaaaaaaaaaa1.pausedBy, 'webmanager');
  assert.equal(m.aaaaaaaaaaa2.paused, true, 'every monitor of that site');
  assert.equal(m.aaaaaaaaaaa3.paused, true);
  assert.equal(m.aaaaaaaaaaa3.pausedBy, undefined, 'already paused by hand: left alone');
  assert.equal(m.aaaaaaaaaaa4.paused, false);
  assert.match(log, /Paused monitor "Blog \(blog\.example\.com\)": site "Blog" is paused/);
  blogStatus = 'running';
  m = await waitFor(x => !x.aaaaaaaaaaa1.paused, 15000);
  assert.equal(m.aaaaaaaaaaa1.pausedBy, undefined);
  assert.equal(m.aaaaaaaaaaa2.paused, false);
  assert.equal(m.aaaaaaaaaaa3.paused, true, 'paused by hand stays paused');
});

// ------------------------------------------------------------ deleted sites delete their monitors
test('a site deleted in WebManager is reported after two missing answers, without hostnames another site serves', async () => {
  const A = 'http://10.0.0.12:8000', B = 'http://10.0.0.13:8000';
  const dir = fx.tmpDir('hs-wm-');
  const deleted = [];
  let served = null;
  const mk = answers => {
    const w = makeFeed({ urls: [A, B], dir, answers });
    w.f.onSitesDeleted = (list, hosts) => { deleted.push(...list.map(d => `${d.site.id}:${d.site.name}:${d.site.hostnames.join('+')}`)); served = hosts; };
    return w;
  };
  const blog = site(1, 'Blog', 'blog.example.com');
  const shop = site(2, 'Shop', 'shop.example.com');
  const old = site(3, 'Old', 'moved.example.com', { hostnames: ['moved.example.com', 'old-only.example.com'] });
  const w = mk({ [A]: feed({ sites: [blog, shop, old] }), [B]: feed({ host: 'wm2', role: 'replica', sites: [] }) });
  await w.pollAll();
  assert.deepEqual(deleted, [], 'first look only learns the sites');
  assert.deepEqual([...served].sort(), ['blog.example.com', 'moved.example.com', 'old-only.example.com', 'shop.example.com']);
  // Blog and Old deleted; moved.example.com now belongs to a new site. The replica's empty copy is ignored.
  w.answers[A] = feed({ sites: [shop, site(4, 'New', 'moved.example.com')] });
  await w.pollAll();
  assert.deepEqual(deleted, [], 'one missing answer is not enough');
  // Restart in between: what was seen is kept in webmanager.json.
  const again = mk({ [A]: feed({ sites: [shop, site(4, 'New', 'moved.example.com')] }), [B]: 'down' });
  await again.pollAll();
  await again.pollAll();
  assert.deepEqual(deleted.sort(), ['1:Blog:blog.example.com', '3:Old:old-only.example.com']);
  await again.pollAll();
  assert.equal(deleted.length, 2, 'reported once');
  // A site missing from one answer and back in the next is not deleted.
  again.answers[A] = feed({ sites: [site(4, 'New', 'moved.example.com')] });
  await again.pollAll();
  again.answers[A] = feed({ sites: [shop, site(4, 'New', 'moved.example.com')] });
  await again.pollAll();
  await again.pollAll();
  assert.equal(deleted.length, 2);
});

test('an empty or mostly empty site list from WebManager deletes nothing', async () => {
  const A = 'http://10.0.0.12:8000';
  const deleted = [];
  const w = makeFeed({ urls: [A], answers: { [A]: feed({ sites: [1, 2, 3, 4, 5].map(i => site(i, `S${i}`, `s${i}.example.com`)) }) } });
  w.f.onSitesDeleted = list => deleted.push(...list);
  await w.pollAll();
  w.answers[A] = feed({ sites: [] });
  for (let i = 0; i < 3; i++) await w.pollAll();
  assert.deepEqual(deleted, [], 'empty list');
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    w.answers[A] = feed({ sites: [site(5, 'S5', 's5.example.com')] });
    for (let i = 0; i < 3; i++) await w.pollAll();
  } finally { console.warn = warn; }
  assert.deepEqual(deleted, [], '4 of 5 gone at once');
  assert.equal(warned.length, 1);
  assert.match(warned[0], /4 of 5 sites are missing/);
  // From the new list on, single deletions work again.
  w.answers[A] = feed({ sites: [site(5, 'S5', 's5.example.com'), site(6, 'S6', 's6.example.com')] });
  await w.pollAll();
  w.answers[A] = feed({ sites: [site(6, 'S6', 's6.example.com')] });
  await w.pollAll();
  await w.pollAll();
  assert.deepEqual(deleted.map(d => d.site.id), [5]);
});

test('the server deletes the monitors of a deleted site, keeps moved hostnames, and un-dismisses a hostname served again', async t => {
  let sites = [site(1, 'Blog', 'blog.example.com'), site(2, 'Shop', 'shop.example.com'), site(3, 'Old', 'moved.example.com')];
  const wm = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(feed({ sites })));
  });
  await new Promise(r => wm.listen(0, '127.0.0.1', r));
  t.after(() => wm.close());
  const dataDir = fx.tmpDir('hs-wm-delete-');
  const mon = (id, name, target, extra = {}) => ({ id, name, type: 'http', target, port: null, interval: 20, timeout: 10, retries: 1, method: 'GET', acceptedStatus: '200-499', keyword: '', paused: false, createdAt: 1, updatedAt: 1, ...extra });
  fs.writeFileSync(path.join(dataDir, 'monitors.json'), JSON.stringify([
    mon('bbbbbbbbbbb1', 'Blog (blog.example.com)', 'https://blog.example.com/', { autoHost: 'blog.example.com' }),
    mon('bbbbbbbbbbb2', 'Blog health', 'https://blog.example.com/health'),
    mon('bbbbbbbbbbb3', 'Shop', 'https://shop.example.com/'),
    mon('bbbbbbbbbbb4', 'Moved (moved.example.com)', 'https://moved.example.com/', { autoHost: 'moved.example.com' }),
  ]));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: 'api-token-wm-tests',
      WEBMANAGER_STATUS_URLS: `http://127.0.0.1:${wm.address().port}`, WEBMANAGER_STATUS_TOKEN: TOKEN, WEBMANAGER_POLL_MS: '10000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  t.after(() => new Promise(r => { child.on('exit', r); child.kill('SIGTERM'); }));
  const ids = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/monitors', headers: { authorization: 'Bearer api-token-wm-tests' } }, res => {
      let b = '';
      res.on('data', c => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b).map(m => m.id).sort()); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
  const settings = () => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')); } catch { return {}; } };
  const waitFor = async (ok, ms) => {
    for (let i = 0; i < ms / 100; i++) { try { if (await ok()) return; } catch { /* starting */ } await new Promise(r => setTimeout(r, 100)); }
    throw new Error(`timed out\n${log}`);
  };
  await waitFor(() => /Status feed: polling/.test(log) && fs.existsSync(path.join(dataDir, 'webmanager.json'))
    && JSON.parse(fs.readFileSync(path.join(dataDir, 'webmanager.json'), 'utf8')).siteHosts?.['1'], 8000);
  // Blog and Old deleted; moved.example.com now served by a new site.
  sites = [site(2, 'Shop', 'shop.example.com'), site(4, 'New', 'moved.example.com')];
  await waitFor(async () => (await ids()).length === 2, 30000);
  assert.deepEqual(await ids(), ['bbbbbbbbbbb3', 'bbbbbbbbbbb4']);
  assert.match(log, /Deleted monitor "Blog \(blog\.example\.com\)": site "Blog" was deleted in WebManager/);
  let s = settings();
  assert.deepEqual(s.autoDismissed, ['blog.example.com'], 'the tunnel discovery won\'t add it back');
  assert.deepEqual(s.webmanagerDismissed, ['blog.example.com']);
  const tombstones = JSON.parse(fs.readFileSync(path.join(dataDir, 'tombstones.json'), 'utf8'));
  assert.ok(tombstones.bbbbbbbbbbb1 && tombstones.bbbbbbbbbbb2, 'the deletion reaches the peer server');
  // Blog deployed again: its hostname is no longer dismissed.
  sites = [...sites, site(5, 'Blog', 'blog.example.com')];
  await waitFor(() => (settings().webmanagerDismissed || []).length === 0, 15000);
  s = settings();
  assert.deepEqual(s.autoDismissed, []);
});

test('un-dismissing a hostname served again only undoes dismissals a WebManager deletion made, never yours', async t => {
  // mine.example.com: dismissed by hand before its site was deleted. manual.example.com: dismissed by a deletion, then
  // its monitor deleted by hand (dismissed by you now). shop.example.com: dismissed only by the deletion.
  let sites = [site(1, 'Mine', 'mine.example.com'), site(2, 'Shop', 'shop.example.com'), site(3, 'Keep', 'keep.example.com')];
  const wm = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(feed({ sites })));
  });
  await new Promise(r => wm.listen(0, '127.0.0.1', r));
  t.after(() => wm.close());
  const dataDir = fx.tmpDir('hs-wm-undismiss-');
  const mon = (id, name, target, extra = {}) => ({ id, name, type: 'http', target, port: null, interval: 20, timeout: 10, retries: 1, method: 'GET', acceptedStatus: '200-499', keyword: '', paused: false, createdAt: 1, updatedAt: 1, ...extra });
  fs.writeFileSync(path.join(dataDir, 'monitors.json'), JSON.stringify([
    mon('ccccccccccc1', 'Mine health', 'https://mine.example.com/health'),
    mon('ccccccccccc2', 'Shop (shop.example.com)', 'https://shop.example.com/', { autoHost: 'shop.example.com' }),
    mon('ccccccccccc3', 'Manual (manual.example.com)', 'https://manual.example.com/', { autoHost: 'manual.example.com' }),
  ]));
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ autoDismissed: ['mine.example.com', 'manual.example.com'], webmanagerDismissed: ['manual.example.com'] }));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: 'api-token-wm-tests',
      WEBMANAGER_STATUS_URLS: `http://127.0.0.1:${wm.address().port}`, WEBMANAGER_STATUS_TOKEN: TOKEN, WEBMANAGER_POLL_MS: '10000', CONTROL_API_TOKEN: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  t.after(() => new Promise(r => { child.on('exit', r); child.kill('SIGTERM'); }));
  const call = (method, p) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { authorization: 'Bearer api-token-wm-tests' } }, res => {
      let b = '';
      res.on('data', c => { b += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(b) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });
  const settings = () => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')); } catch { return {}; } };
  const waitFor = async (ok, ms) => {
    for (let i = 0; i < ms / 100; i++) { try { if (await ok()) return; } catch { /* starting */ } await new Promise(r => setTimeout(r, 100)); }
    throw new Error(`timed out\n${log}`);
  };
  await waitFor(() => fs.existsSync(path.join(dataDir, 'webmanager.json'))
    && JSON.parse(fs.readFileSync(path.join(dataDir, 'webmanager.json'), 'utf8')).siteHosts?.['1'], 8000);
  // You delete the Manual monitor by hand: now it's your dismissal, not WebManager's.
  assert.equal((await call('DELETE', '/api/monitors/ccccccccccc3')).status, 200);
  let s = settings();
  assert.deepEqual(s.webmanagerDismissed, [], 'dismissed by hand: WebManager no longer un-dismisses it');
  assert.ok(s.autoDismissed.includes('manual.example.com'));
  // Mine and Shop deleted in WebManager.
  sites = [site(3, 'Keep', 'keep.example.com')];
  await waitFor(async () => (await call('GET', '/api/monitors')).body.length === 0, 30000);
  s = settings();
  assert.deepEqual(s.autoDismissed.sort(), ['manual.example.com', 'mine.example.com', 'shop.example.com']);
  assert.deepEqual(s.webmanagerDismissed, ['shop.example.com'], 'mine.example.com was already dismissed by you');
  // All three served again: only shop.example.com is un-dismissed.
  sites = [site(3, 'Keep', 'keep.example.com'), site(4, 'Mine', 'mine.example.com'), site(5, 'Shop', 'shop.example.com'), site(6, 'Manual', 'manual.example.com')];
  await waitFor(() => (settings().webmanagerDismissed || []).length === 0, 15000);
  assert.deepEqual(settings().autoDismissed.sort(), ['manual.example.com', 'mine.example.com']);
});
