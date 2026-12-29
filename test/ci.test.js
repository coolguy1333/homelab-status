'use strict';
// Local CI (lib/ci.js): GitHub polling with ETags, rate limits, no token, the stats maths, the token never leaving
// the server, the MCP tool, and the dashboard page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const fx = require('./fixtures');

const { LocalCI, ciOrgsFromEnv, computeStats, runnerKind, MAX_HISTORY_FETCHES } = require('../lib/ci');
const { createTools } = require('../lib/mcp');

const TOKEN = 'github_pat_SECRET_ci_token_0123456789abcdefABCDEF';
const T0 = Date.parse('2026-12-04T15:00:00Z');
const MIN = 60e3;
const iso = t => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
const OWNER = 'octo';

// ------------------------------------------------------------ fixtures: what the GitHub REST API answers
function gh(now = T0) {
  const repos = [
    { name: 'site', full_name: `${OWNER}/site`, private: false, archived: false, html_url: `https://github.com/${OWNER}/site` },
    { name: 'secret-app', full_name: `${OWNER}/secret-app`, private: true, archived: false, html_url: `https://github.com/${OWNER}/secret-app` },
    { name: 'old', full_name: `${OWNER}/old`, private: false, archived: true, html_url: `https://github.com/${OWNER}/old` },
  ];
  const runner = (id, name, status, busy) => ({ id, name, os: 'Linux', status, busy, labels: [{ name: 'self-hosted' }, { name: 'Linux' }, { name: 'homelab' }] });
  const run = (id, status, conclusion, extra = {}) => ({
    id, name: 'CI', display_title: `commit ${id}`, head_branch: 'main', event: 'push', run_attempt: 1, pull_requests: [],
    status, conclusion, created_at: iso(now - 10 * MIN), updated_at: iso(now - MIN), html_url: `https://github.com/${OWNER}/site/actions/runs/${id}`, ...extra,
  });
  const job = (id, runId, status, conclusion, extra = {}) => ({
    id, run_id: runId, run_attempt: 1, workflow_name: 'CI', name: `test ${id}`, head_branch: 'main', status, conclusion,
    created_at: iso(now - 10 * MIN), started_at: status === 'queued' ? null : iso(now - 8 * MIN), completed_at: status === 'completed' ? iso(now - 2 * MIN) : null,
    runner_name: null, runner_group_name: null, labels: ['homelab'], html_url: `https://github.com/${OWNER}/site/actions/runs/${runId}/job/${id}`, ...extra,
  });
  return {
    '/user/repos': repos,
    [`/repos/${OWNER}/site/actions/runners`]: { total_count: 2, runners: [runner(1, 'homelab-site-1', 'online', true), runner(2, 'homelab-site-2', 'offline', false)] },
    [`/repos/${OWNER}/secret-app/actions/runners`]: { total_count: 1, runners: [runner(3, 'homelab-secret-app-1', 'online', false)] },
    [`/repos/${OWNER}/site/actions/runs`]: { total_count: 3, workflow_runs: [
      run(100, 'in_progress', null, { pull_requests: [{ number: 46 }], head_branch: 'ci/homelab-runner', event: 'pull_request' }),
      run(101, 'queued', null),
      run(102, 'completed', 'success'),
      run(90, 'completed', 'failure', { updated_at: iso(now - 20 * 864e5) }),   // older than 14 days: never fetched
    ] },
    [`/repos/${OWNER}/secret-app/actions/runs`]: { total_count: 0, workflow_runs: [] },
    [`/repos/${OWNER}/site/actions/runs/100/jobs`]: { total_count: 3, jobs: [
      job(1000, 100, 'in_progress', null, { runner_name: 'homelab-site-1', runner_group_name: 'Default', labels: ['homelab'] }),
      job(1001, 100, 'in_progress', null, { name: 'windows build', runner_name: 'GitHub Actions 7', runner_group_name: 'GitHub Actions', labels: ['windows-latest'] }),
      job(1002, 100, 'completed', 'success', { runner_name: 'homelab-site-1', runner_group_name: 'Default' }),
    ] },
    [`/repos/${OWNER}/site/actions/runs/101/jobs`]: { total_count: 1, jobs: [job(1010, 101, 'queued', null)] },
    [`/repos/${OWNER}/site/actions/runs/102/jobs`]: { total_count: 2, jobs: [
      job(1020, 102, 'completed', 'success', { runner_name: 'homelab-site-2', runner_group_name: 'Default' }),
      job(1021, 102, 'completed', 'failure', { runner_name: 'GitHub Actions 3', runner_group_name: 'GitHub Actions', labels: ['ubuntu-22.04'] }),
    ] },
  };
}

// A fake fetch over the fixtures, with ETags (the same body = the same ETag, answered 304 to If-None-Match).
function fakeGitHub(answers, { remaining = 4999, reset = T0 / 1000 + 3600, override = null } = {}) {
  const calls = [];
  const fetch = async (url, opts) => {
    const u = new URL(url);
    const key = u.pathname;
    calls.push({ path: key, query: u.search, auth: opts.headers.Authorization, inm: opts.headers['If-None-Match'] || null });
    const rate = { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': String(reset) };
    if (override) { const r = override(key, opts, rate, u); if (r) return r; }
    if (!(key in answers)) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: rate });
    const body = JSON.stringify(answers[key]);
    const etag = `W/"${require('crypto').createHash('sha1').update(body).digest('hex')}"`;
    if (opts.headers['If-None-Match'] === etag) return new Response(null, { status: 304, headers: { ...rate, etag } });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', etag, ...rate } });
  };
  return { fetch, calls };
}

function makeCi(opts = {}) {
  const dir = opts.dir || fx.tmpDir('hs-ci-');
  const time = { now: opts.now || T0 };
  const fake = fakeGitHub(opts.answers || gh(time.now), opts.fake || {});
  const ci = new LocalCI(dir, { token: 'token' in opts ? opts.token : TOKEN, orgs: opts.orgs, fetch: fake.fetch, clock: () => time.now, apiUrl: 'https://api.github.test' });
  return { ci, dir, time, ...fake };
}

// ------------------------------------------------------------ polling
test('a poll lists runners with their current job, GitHub-hosted jobs, the queue and finished jobs; archived repos are skipped', async () => {
  const { ci, calls } = makeCi();
  await ci.poll();
  const v = ci.view();
  assert.equal(v.enabled, true);
  assert.equal(v.error, null);
  assert.deepEqual(v.repos.map(r => r.repo), [`${OWNER}/site`, `${OWNER}/secret-app`]);
  assert.ok(!calls.some(c => c.path.includes('/old/')), 'archived repo never polled');
  assert.ok(calls.every(c => c.auth === `Bearer ${TOKEN}`));
  assert.deepEqual(v.runners.map(r => [r.name, r.status, r.busy]), [
    ['homelab-secret-app-1', 'online', false], ['homelab-site-1', 'online', true], ['homelab-site-2', 'offline', false]]);
  const busy = v.runners.find(r => r.name === 'homelab-site-1');
  assert.equal(busy.job.id, 1000);
  assert.equal(busy.job.pr, 46);
  assert.equal(busy.job.branch, 'ci/homelab-runner');
  assert.equal(busy.job.kind, 'homelab');
  assert.match(busy.job.url, /^https:\/\/github\.com\//);
  assert.deepEqual(v.github.map(j => [j.id, j.kind, j.runner]), [[1001, 'github', 'GitHub Actions 7']]);
  assert.deepEqual(v.queue.map(j => [j.id, j.kind]), [[1010, 'homelab']]);
  assert.equal(Math.round(v.queue[0].waitSec), 600);
  // Finished run 102 went into the history; the 20-day-old run 90 was never fetched.
  assert.deepEqual(v.recent.map(j => [j.id, j.conclusion, j.kind]).sort(), [[1020, 'success', 'homelab'], [1021, 'failure', 'github']]);
  assert.equal(v.recent[0].durationSec, 360);
  assert.equal(v.recent[0].queueSec, 120);
  assert.ok(!calls.some(c => c.path.endsWith('/runs/90/jobs')));
  assert.equal(v.rate.remaining, 4999);
  assert.equal(v.lastCalls.notModified, 0);
});

test('ETags: unchanged answers come back 304 (free), and finished runs are never fetched again', async () => {
  const { ci, calls } = makeCi();
  await ci.poll();
  const first = calls.length;
  const before = JSON.stringify({ ...ci.view(), lastCalls: null });
  calls.length = 0;
  await ci.poll();
  assert.ok(calls.length > 0 && calls.length < first, `${calls.length} < ${first}`);
  assert.ok(calls.every(c => c.inm), 'every repeat request carries If-None-Match');
  assert.equal(ci.lastCalls.made, 0);
  assert.equal(ci.lastCalls.notModified, calls.length);
  assert.ok(!calls.some(c => c.path.endsWith('/runs/102/jobs')), 'finished run not fetched again');
  assert.equal(JSON.stringify({ ...ci.view(), lastCalls: null }), before, 'a 304 keeps the same data');
  assert.equal(ci.view().recent.length, 2, 'no duplicate history');
});

test('a run that finishes is fetched once more and its jobs are stored; re-runs (new attempt) are fetched again', async () => {
  const answers = gh();
  const { ci, calls, time } = makeCi({ answers });
  await ci.poll();
  const runs = answers[`/repos/${OWNER}/site/actions/runs`].workflow_runs;
  runs[0] = { ...runs[0], status: 'completed', conclusion: 'success', updated_at: iso(T0 + MIN) };
  answers[`/repos/${OWNER}/site/actions/runs/100/jobs`].jobs = answers[`/repos/${OWNER}/site/actions/runs/100/jobs`].jobs
    .map(j => ({ ...j, status: 'completed', conclusion: 'success', completed_at: iso(T0 + MIN) }));
  time.now = T0 + 2 * MIN;
  await ci.poll();
  let v = ci.view();
  assert.deepEqual(v.recent.map(j => j.id).sort(), [1000, 1001, 1002, 1020, 1021]);
  assert.equal(v.runners.find(r => r.name === 'homelab-site-1').job, null);
  assert.equal(v.github.length, 0);
  calls.length = 0;
  runs[2] = { ...runs[2], run_attempt: 2, updated_at: iso(T0 + 3 * MIN) };
  answers[`/repos/${OWNER}/site/actions/runs/102/jobs`].jobs = [{ ...answers[`/repos/${OWNER}/site/actions/runs/102/jobs`].jobs[1], id: 1030, run_attempt: 2, conclusion: 'success' }];
  time.now = T0 + 4 * MIN;
  await ci.poll();
  assert.equal(calls.filter(c => c.path.endsWith('/runs/102/jobs')).length, 1);
  v = ci.view();
  assert.ok(v.recent.some(j => j.id === 1030 && j.attempt === 2));
});

test('history survives a restart (ci.json) and is not fetched again', async () => {
  const a = makeCi();
  await a.ci.poll();
  const b = makeCi({ dir: a.dir });
  assert.equal(b.ci.view().recent.length, 2, 'loaded from ci.json');
  await b.ci.poll();
  assert.ok(!b.calls.some(c => c.path.endsWith('/runs/102/jobs')));
  assert.equal(b.ci.view().recent.length, 2);
});

test('the first start fetches at most MAX_HISTORY_FETCHES finished runs per poll and gets the rest later', async () => {
  const answers = gh();
  const many = Array.from({ length: 30 }, (_, i) => ({ ...answers[`/repos/${OWNER}/site/actions/runs`].workflow_runs[2], id: 500 + i }));
  answers[`/repos/${OWNER}/secret-app/actions/runs`] = { workflow_runs: many };
  answers[`/repos/${OWNER}/site/actions/runs`] = { workflow_runs: many.map(r => ({ ...r, id: r.id + 100 })) };
  for (const r of many) {
    answers[`/repos/${OWNER}/secret-app/actions/runs/${r.id}/jobs`] = { jobs: [{ ...gh()[`/repos/${OWNER}/site/actions/runs/102/jobs`].jobs[0], id: r.id * 10, run_id: r.id }] };
    answers[`/repos/${OWNER}/site/actions/runs/${r.id + 100}/jobs`] = { jobs: [{ ...gh()[`/repos/${OWNER}/site/actions/runs/102/jobs`].jobs[0], id: (r.id + 100) * 10, run_id: r.id + 100 }] };
  }
  const { ci, calls } = makeCi({ answers });
  await ci.poll();
  assert.equal(calls.filter(c => /\/jobs$/.test(c.path)).length, MAX_HISTORY_FETCHES);
  await ci.poll();
  assert.equal(ci.history.length, 60);
});

test('rate limited (403 with no requests left): stops until the reset time and says so; 429 honours Retry-After', async () => {
  const reset = T0 / 1000 + 1800;
  let limited = true;
  const override = (key, opts, rate) => (limited && key.endsWith('/runners')
    ? new Response(JSON.stringify({ message: 'API rate limit exceeded for user ID 1.' }), { status: 403, headers: { ...rate, 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } })
    : null);
  const { ci, calls, time } = makeCi({ fake: { override, reset } });
  await ci.poll();
  let v = ci.view();
  assert.equal(v.limitedUntil, reset * 1000);
  assert.match(v.error, /rate limit/i);
  calls.length = 0;
  time.now = T0 + 10 * MIN;
  await ci.poll();
  assert.equal(calls.length, 0, 'no requests while rate limited');
  limited = false;
  time.now = reset * 1000 + 1000;
  await ci.poll();
  v = ci.view();
  assert.equal(v.limitedUntil, null);
  assert.equal(v.error, null);
  assert.ok(calls.length > 0);

  const r429 = makeCi({ fake: { override: key => (key === '/user/repos' ? new Response('{}', { status: 429, headers: { 'retry-after': '120' } }) : null) } });
  await r429.ci.poll();
  assert.equal(r429.ci.view().limitedUntil, T0 + 120e3);
});

test('with few requests left this hour it pauses until the reset before running out', async () => {
  const reset = T0 / 1000 + 900;
  const { ci } = makeCi({ fake: { remaining: 150, reset } });
  await ci.poll();
  assert.equal(ci.view().limitedUntil, reset * 1000);
});

test('a token without Administration access still shows jobs, and says what is missing for runners', async () => {
  const override = (key, opts, rate) => (key.endsWith('/runners') ? new Response(JSON.stringify({ message: 'Resource not accessible by personal access token' }), { status: 403, headers: rate }) : null);
  const { ci } = makeCi({ fake: { override } });
  await ci.poll();
  const v = ci.view();
  assert.equal(v.runners.length, 0);
  assert.match(v.repos[0].runnersError, /Administration: Read-only/);
  assert.equal(v.queue.length, 1);
  assert.equal(v.limitedUntil, null);
});

test('a rejected token (401) shows an error naming GITHUB_CI_TOKEN', async () => {
  const { ci } = makeCi({ fake: { override: () => new Response('{"message":"Bad credentials"}', { status: 401 }) } });
  await ci.poll();
  assert.match(ci.view().error, /HTTP 401.*GITHUB_CI_TOKEN/);
});

test('no token: idle, nothing fetched or written, the view says not configured', async () => {
  const { ci, calls, dir } = makeCi({ token: '' });
  assert.equal(ci.enabled, false);
  ci.start();
  await ci.poll();
  ci.stop();
  assert.equal(calls.length, 0);
  assert.deepEqual(ci.view(), { enabled: false, setting: 'GITHUB_CI_TOKEN' });
  assert.ok(!fs.existsSync(path.join(dir, 'ci.json')));
});

test('runner kind: own runner names and self-hosted labels are homelab, the GitHub Actions group is GitHub-hosted', () => {
  const own = new Set(['pve1-typer-1']);
  assert.equal(runnerKind({ runner: 'pve1-typer-1', labels: [] }, own), 'homelab');
  assert.equal(runnerKind({ runner: null, labels: ['dependabot'], status: 'queued' }), 'homelab', 'Dependabot on self-hosted runners waits for a dependabot-labelled runner');
  assert.equal(runnerKind({ runner: null, labels: ['ubuntu-latest'], status: 'queued' }), 'github');
  assert.equal(runnerKind({ runner: 'GitHub Actions 12', runnerGroup: 'GitHub Actions', labels: ['ubuntu-22.04'] }, own), 'github');
  assert.equal(runnerKind({ runner: 'other', runnerGroup: 'Default', labels: ['self-hosted'] }, own), 'homelab');
  assert.equal(runnerKind({ runner: null, labels: ['homelab'] }, own), 'homelab');
  assert.equal(runnerKind({ runner: null, labels: ['windows-latest'] }, own), 'github');
});

// ------------------------------------------------------------ stats
test('stats: jobs and minutes per repo and UTC day, pass rate, average queue wait, homelab vs GitHub-hosted minutes', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const j = (repo, day, conclusion, min, queueS, kind = 'homelab') => {
    const done = Date.parse(`${day}T10:00:00Z`);
    return { id: Math.random(), repo, conclusion, kind, createdAt: done - min * MIN - queueS * 1000, startedAt: done - min * MIN, completedAt: done };
  };
  const history = [
    j('o/a', '2026-12-04', 'success', 10, 30),
    j('o/a', '2026-12-04', 'failure', 5, 90),
    j('o/a', '2026-12-03', 'success', 3, 0, 'github'),
    j('o/b', '2026-12-01', 'cancelled', 2, 60),
    j('o/b', '2026-12-01', 'skipped', 0, 0),          // never ran: not counted
    j('o/b', '2026-11-21', 'success', 4, 0),          // day 14 back: counted (window starts 2026-11-21)
    j('o/b', '2026-11-20', 'success', 99, 0),         // 15 days back: outside the window
  ];
  const s = computeStats(history, now);
  assert.equal(s.days, 14);
  assert.equal(s.byDay.length, 14);
  assert.equal(s.byDay[0].day, '2026-11-21');
  assert.equal(s.byDay[13].day, '2026-12-04');
  assert.deepEqual(s.totals, { jobs: 5, minutes: 24, passed: 3, failed: 1, cancelled: 1, passRate: 75, avgQueueSec: 36, homelabMinutes: 21, githubMinutes: 3 });
  const a = s.byRepo.find(r => r.repo === 'o/a');
  assert.deepEqual(a, { repo: 'o/a', jobs: 3, minutes: 18, passed: 2, failed: 1, cancelled: 0, passRate: 66.7, avgQueueSec: 40, homelabMinutes: 15, githubMinutes: 3 });
  const b = s.byRepo.find(r => r.repo === 'o/b');
  assert.equal(b.passRate, 100, 'cancelled counts neither way');
  assert.equal(s.byRepo[0].repo, 'o/a', 'most minutes first');
  const today = s.byDay[13];
  assert.equal(today.jobs, 2);
  assert.equal(today.minutes, 15);
  assert.equal(today.passRate, 50);
  assert.equal(s.byDay.find(d => d.day === '2026-12-02').jobs, 0);
  assert.equal(s.byDay.find(d => d.day === '2026-12-02').passRate, null);
  assert.deepEqual(computeStats([], now).totals, { jobs: 0, minutes: 0, passed: 0, failed: 0, cancelled: 0, passRate: null, avgQueueSec: null, homelabMinutes: 0, githubMinutes: 0 });
});

test('a skipped job that never got a runner is neither homelab nor GitHub-hosted', () => {
  assert.equal(runnerKind({ runner: null, conclusion: 'skipped', labels: ['self-hosted', 'homelab'] }), 'none');
  assert.equal(runnerKind({ runner: null, conclusion: null, labels: ['self-hosted', 'homelab'] }), 'homelab', 'queued homelab job');
  assert.equal(runnerKind({ runner: null, conclusion: null, labels: ['ubuntu-latest'] }), 'github', 'queued GitHub-hosted job');
});

test('stats days follow GITHUB_CI_TIMEZONE: local midnights, DST days, bad zones fall back to UTC', () => {
  const at = (iso, conclusion = 'success') => ({ repo: 'o/a', conclusion, kind: 'homelab', createdAt: Date.parse(iso) - 60e3, startedAt: Date.parse(iso) - 60e3, completedAt: Date.parse(iso) });
  // 21:00 on Dec 4 in Chicago is 03:00 UTC on Dec 5: a Chicago day, not a UTC one.
  const now = Date.parse('2026-12-05T04:00:00Z');
  const late = at('2026-12-05T03:00:00Z');
  const chi = computeStats([late], now, 14, 'America/Chicago');
  assert.equal(chi.timeZone, 'America/Chicago');
  assert.equal(chi.byDay[13].day, '2026-12-04', 'still Dec 4 in Chicago');
  assert.equal(chi.byDay[13].jobs, 1);
  assert.equal(chi.from, Date.parse('2026-11-21T06:00:00Z'), 'window starts at Chicago midnight (CST, UTC-6)');
  const utc = computeStats([late], now, 14, 'UTC');
  assert.equal(utc.byDay[13].day, '2026-12-05');
  assert.equal(utc.byDay[13].jobs, 1);
  // A job 5 minutes before Chicago midnight is outside a window that starts at that midnight.
  assert.equal(computeStats([at('2026-11-21T05:55:00Z')], now, 14, 'America/Chicago').totals.jobs, 0);
  assert.equal(computeStats([at('2026-11-21T06:05:00Z')], now, 14, 'America/Chicago').totals.jobs, 1);
  // Across the spring-forward day (Mar 8, 2026, 23 hours long) every day appears once and midnights are exact.
  const spring = computeStats([], Date.parse('2026-03-10T18:00:00Z'), 4, 'America/Chicago');
  assert.deepEqual(spring.byDay.map(d => d.day), ['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10']);
  assert.equal(spring.from, Date.parse('2026-03-07T06:00:00Z'), 'CST midnight before the change');
  assert.equal(computeStats([], Date.parse('2026-03-10T18:00:00Z'), 2, 'America/Chicago').from, Date.parse('2026-03-09T05:00:00Z'), 'CDT midnight after it');
  // Unknown or empty zones fall back to UTC instead of throwing.
  assert.equal(computeStats([], now, 14, 'Not/AZone').timeZone, 'UTC');
  assert.equal(computeStats([], now, 14, '').timeZone, 'UTC');
  assert.equal(computeStats([], now).timeZone, 'UTC');
});

// ------------------------------------------------------------ the token never leaves the server
test('error messages never carry the token (scrubbed), and ci.json never holds it', async () => {
  const { ci, dir } = makeCi({ fake: { override: () => { const e = new Error(`connect failed for ${TOKEN}`); throw e; } } });
  await ci.poll();
  assert.ok(ci.view().error);
  assert.ok(!JSON.stringify(ci.view()).includes(TOKEN));
  const ok = makeCi({ dir });
  await ok.ci.poll();
  assert.ok(!fs.readFileSync(path.join(dir, 'ci.json'), 'utf8').includes(TOKEN));
});

const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test('/api/ci is for signed-in users only; the token is never in any answer, file or log line', async t => {
  const answers = gh(Date.now());
  const fake = fakeGitHub(answers);
  let seenAuth = null;
  const api = http.createServer(async (req, res) => {
    seenAuth = req.headers.authorization;
    const r = await fake.fetch(`http://x${req.url}`, { headers: { Authorization: req.headers.authorization, 'If-None-Match': req.headers['if-none-match'] } });
    const headers = Object.fromEntries(r.headers);
    res.writeHead(r.status, headers);
    res.end(r.status === 304 ? undefined : Buffer.from(await r.arrayBuffer()));
  });
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  t.after(() => api.close());
  const port = await freePort();
  const dataDir = fx.tmpDir('hs-ci-srv-');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir,
      ADMIN_PASSWORD: 'api-token-ci-tests', PUBLIC_DASHBOARD: 'true', PEER_TOKEN: 'peer-token-ci',
      GITHUB_CI_TOKEN: TOKEN, GITHUB_API_URL: `http://127.0.0.1:${api.address().port}`, GITHUB_CI_START_DELAY_MS: '200',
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
  const asToken = { authorization: 'Bearer api-token-ci-tests' };
  let r;
  for (let i = 0; i < 100; i++) {
    // Wait for a whole poll: the repositories fill in one by one while it runs.
    try { r = await call('/api/ci', asToken); if (r.status === 200 && JSON.parse(r.text).polledAt) break; } catch { /* starting */ }
    await new Promise(res => setTimeout(res, 100));
  }
  assert.equal(r.status, 200, log);
  const body = JSON.parse(r.text);
  assert.equal(body.enabled, true);
  assert.equal(body.runners.length, 3);
  assert.equal(seenAuth, `Bearer ${TOKEN}`, 'the token goes to the GitHub API only');
  assert.equal((await call('/api/ci')).status, 401);
  for (const [p, h] of [['/api/ci', asToken], ['/api/status', {}], ['/api/status', asToken], ['/api/settings', asToken], ['/api/infra', asToken], ['/api/export', asToken], ['/api/health', {}], ['/api/peer-status', { authorization: 'Bearer peer-token-ci' }]]) {
    const x = await call(p, h);
    assert.ok(!x.text.includes(TOKEN), `${p} must not include the token`);
    if (p !== '/api/ci') assert.ok(!x.text.includes('homelab-site-1'), `${p} must not include CI data`);
  }
  await new Promise(res => setTimeout(res, 300));
  for (const f of fs.readdirSync(dataDir)) assert.ok(!fs.readFileSync(path.join(dataDir, f), 'utf8').includes(TOKEN), f);
  assert.ok(fs.existsSync(path.join(dataDir, 'ci.json')));
  assert.ok(!log.includes(TOKEN));
  assert.match(log, /Local CI: polling GitHub every 60 s/);
});

test('without GITHUB_CI_TOKEN the server says so at start and /api/ci answers enabled:false', async t => {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: fx.tmpDir('hs-ci-off-'), ADMIN_PASSWORD: 'api-token-ci-off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  t.after(() => new Promise(r => { child.on('exit', r); child.kill('SIGTERM'); }));
  let r;
  for (let i = 0; i < 100; i++) {
    try {
      r = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/api/ci', headers: { authorization: 'Bearer api-token-ci-off' } }, res => {
        let b = ''; res.on('data', c => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, text: b }));
      }).on('error', reject));
      if (r.status === 200) break;
    } catch { /* starting */ }
    await new Promise(res => setTimeout(res, 100));
  }
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.text).enabled, false);
  assert.match(log, /Local CI: off \(set GITHUB_CI_TOKEN/);
});

// ------------------------------------------------------------ MCP tool
test('get_local_ci: runners, queue, recent (paged), stats, a repo filter, ISO times; disabled answers enabled:false', async () => {
  const { ci } = makeCi();
  await ci.poll();
  const tools = createTools({ store: { monitors: [], settings: {} }, infra: null, webmanager: null, ci, version: 'x' });
  const run = (name, a = {}) => tools.find(x => x.name === name).run(a);
  const out = await run('get_local_ci');
  assert.equal(out.enabled, true);
  assert.equal(out.runners.length, 3);
  assert.equal(out.runners.find(r => r.busy).job.pr, 46);
  assert.match(out.runners.find(r => r.busy).job.started_at, /Z$/);
  assert.equal(out.queue.length, 1);
  assert.equal(out.github_hosted_running.length, 1);
  assert.equal(out.recent.items.length, 2);
  assert.equal(out.stats.totals.jobs, 2);
  const one = await run('get_local_ci', { repo: 'secret-app' });
  assert.deepEqual(one.runners.map(r => r.name), ['homelab-secret-app-1']);
  assert.equal(one.queue.length, 0);
  await assert.rejects(run('get_local_ci', { repo: 'nope' }), /Unknown repository/);
  assert.ok(!JSON.stringify(out).includes(TOKEN));
  const off = createTools({ store: { monitors: [], settings: {} }, infra: null, webmanager: null, ci: makeCi({ token: '' }).ci, version: 'x' });
  assert.equal((await off.find(x => x.name === 'get_local_ci').run({})).enabled, false);
});

// ------------------------------------------------------------ the dashboard page
function dashboardCi(ci, cts = []) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.js'), 'utf8');
  const start = src.indexOf('  // ------------------------------------------------------------ Local CI');
  const end = src.indexOf('  // ------------------------------------------------------------ Containers');
  assert.ok(start > 0 && end > start, 'Local CI block found in dashboard.js');
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const duration = sec => { sec = Math.max(0, Math.round(sec)); const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60; return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`; };
  const helpers = {
    st: { ci, open: new Set() }, state: { data: {} }, esc, duration, ago: () => '1m ago', fmtDate: t => new Date(t).toISOString(), fmtDay: t => new Date(t).toISOString().slice(0, 10), fmtTime: t => new Date(t).toISOString().slice(11, 16),
    dot: c => `<span class="dot inline ${c}"></span>`, empty: t => `<div class="card empty"><p class="muted">${esc(t)}</p></div>`,
    pageHead: (t, s) => `<div class="page-head"><h2>${esc(t)}</h2><p>${s}</p></div>`,
    kpi: (l, v, s) => `<div class="kpi"><div>${esc(l)}</div><div>${v}</div><div>${s}</div></div>`,
    details: (k, s, b) => `<details><summary>${s}</summary>${b}</details>`,
    meter: () => '<span class="mtr"></span>', cpuMeter: () => '<span class="mtr"></span>', containers: () => cts,
  };
  return new Function(...Object.keys(helpers), `${src.slice(start, end)}\nreturn viewCi();`)(...Object.values(helpers));
}

test('the Local CI page: "not set up" note without a token, and every section with data; text is escaped, links go to GitHub only', async () => {
  assert.match(dashboardCi({ enabled: false }), /Not set up: set GITHUB_CI_TOKEN/);
  assert.match(dashboardCi(null), /Loading/);
  const answers = gh();
  answers[`/repos/${OWNER}/site/actions/runs/101/jobs`].jobs[0].name = '<img src=x onerror=alert(1)>';
  answers[`/repos/${OWNER}/site/actions/runs/101/jobs`].jobs[0].html_url = 'javascript:alert(1)';
  const { ci } = makeCi({ answers });
  await ci.poll();
  ci.limitedUntil = T0 + 30 * MIN;
  const view = JSON.parse(JSON.stringify(ci.view()));
  const html = dashboardCi(view, [{ name: 'gh-runner', vmid: 120, host: 'pve2', agent: 'agent2', status: 'running', cpu: 0.2, mem: 1e9, maxmem: 4e9, disk: 5e9, maxdisk: 20e9 }]);
  for (const s of ['Runners', 'Queue', 'Recent jobs', 'Last 14 days', 'Running on GitHub-hosted runners', 'homelab-site-1', 'PR #46', 'GitHub-hosted', 'Rate limited by GitHub until', 'gh-runner', 'CT 120', 'data-ci-ct="agent2:120"']) assert.ok(html.includes(s), s);
  assert.ok(!html.includes('<img src=x'), 'job names are escaped');
  assert.ok(!html.includes('javascript:'), 'only github.com links');
  for (const m of html.matchAll(/href="([^"]+)"/g)) assert.match(m[1], /^https:\/\/github\.com\//);
  assert.match(dashboardCi(view, []), /No container matching "gh-runner"/);
  assert.ok(!html.includes(TOKEN));
});

test('the Local CI page with the scheduler on: every repository is a dropdown with its scheduled runners, idle ones say waiting', async () => {
  const { ci } = makeCi({ answers: gh() });
  await ci.poll();
  const view = JSON.parse(JSON.stringify(ci.view()));
  const repo = view.repos[0].repo;
  view.repos.push({ repo: `${OWNER}/quiet`, private: true });
  view.extra = { enabled: true, max: 16, running: 1, starting: 0, maxLoad: 12, minFreeMb: 1536, broker: { online: true, fallback: false, version: '1.1.0' },
    helpers: [{ name: 'jit-site-100-abc', repo, state: 'running', reason: 'queue', job: { name: 'unit <b>' }, createdAt: T0 },
      { name: 'jit-site-101-def', repo, state: 'done', reason: 'queue', result: 'finished', ran: { name: 'lint', url: `https://github.com/${repo}/actions/runs/1` }, createdAt: T0 }] };
  view.runners = [];
  const html = dashboardCi(view, []);
  assert.match(html, /Repositories <span class="muted">· \d+/);
  const dropdowns = html.match(/<details><summary><span class="ci-repo-sum">/g) || [];
  assert.equal(dropdowns.length, view.repos.length, 'one dropdown per repository');
  assert.ok(html.includes(`<b>${repo.split('/')[1]}</b>`) && html.includes('<b>quiet</b>'));
  assert.ok(html.includes('jit-site-100-abc') && html.includes('1 running'), 'scheduled runner inside its repository');
  assert.match(html, /quiet<\/b> <span class="vm-tag ci-kind gh">private<\/span>\s*<span class="pct-info">waiting for jobs<\/span>/);
  assert.ok(!html.includes('unit <b>'), 'job names are escaped');
  assert.ok(!html.includes('parked'), 'no parked runners without always-on runners');
});

test('the nav has a Local CI tab and a page section', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /<a href="#ci" data-view="ci">/);
  assert.match(html, /<section class="view" data-view="ci" hidden><div id="v-ci"><\/div><\/section>/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.js'), 'utf8');
  assert.match(src, /const VIEWS = \[[^\]]*'ci'/);
  assert.match(src, /ci: viewCi \}\[view\]/);
});

test('progress of a running job: from its usual time, else its steps; never 100 % while it runs', () => {
  const { jobProgress } = require('../lib/ci');
  const now = 1_000_000;
  const done = (d, conclusion = 'success') => ({ repo: 'o/A', workflow: 'ci', name: 'test', conclusion, startedAt: 1000, completedAt: 1000 + d * 1000 });
  const run = { repo: 'o/A', workflow: 'ci', name: 'test', status: 'in_progress', startedAt: now - 30e3, stepsTotal: 8, stepsDone: 2, step: 'npm test' };
  const p = jobProgress(run, [done(50), done(60), done(70), done(5, 'failure')], now);
  assert.equal(p.basis, 'time');
  assert.equal(p.typicalSec, 60);          // median of the passing runs; the failed one is ignored
  assert.equal(p.pct, 50);
  assert.equal(p.leftSec, 30);
  assert.equal(p.step, 'npm test');
  const late = jobProgress({ ...run, startedAt: now - 300e3 }, [done(60)], now);
  assert.equal(late.pct, 99);
  assert.equal(late.over, true);
  const fresh = jobProgress(run, [], now);
  assert.equal(fresh.basis, 'steps');
  assert.equal(fresh.pct, 25);
  assert.equal(jobProgress({ ...run, status: 'queued' }, [], now), null);
  assert.equal(jobProgress({ ...run, stepsTotal: undefined }, [], now), null);
});

// ------------------------------------------------------------ organizations (GITHUB_CI_ORGS)
const ORG_TOKEN = 'github_pat_SECRET_org_token_9876543210zyxwvuZYXWVU';
const ORG = 'club-org';

test('GITHUB_CI_ORGS: one read and one admin setting per organization, falling back to the account\'s own tokens', () => {
  const { orgs, skipped } = ciOrgsFromEnv({
    GITHUB_CI_ORGS: ' club-org, Second.Org?, OtherOrg ,club-org,', GITHUB_CI_TOKEN: 'user-read', GITHUB_CI_ADMIN_TOKEN: 'user-admin',
    GITHUB_CI_ORG_TOKEN_CLUB_ORG: 'org-read', GITHUB_CI_ORG_ADMIN_TOKEN_OTHERORG: 'other-admin',
  });
  assert.deepEqual(skipped, ['Second.Org?', 'club-org']);
  assert.deepEqual(orgs.map(o => [o.login, o.tokenName, o.adminName]), [
    ['club-org', 'GITHUB_CI_ORG_TOKEN_CLUB_ORG', 'GITHUB_CI_ORG_ADMIN_TOKEN_CLUB_ORG'],
    ['OtherOrg', 'GITHUB_CI_ORG_TOKEN_OTHERORG', 'GITHUB_CI_ORG_ADMIN_TOKEN_OTHERORG']]);
  assert.deepEqual(orgs.map(o => [o.token, o.tokenSetting, o.tokenFallback, o.adminToken, o.adminSetting, o.adminFallback]), [
    ['org-read', 'GITHUB_CI_ORG_TOKEN_CLUB_ORG', false, 'user-admin', 'GITHUB_CI_ADMIN_TOKEN', true],
    ['user-read', 'GITHUB_CI_TOKEN', true, 'other-admin', 'GITHUB_CI_ORG_ADMIN_TOKEN_OTHERORG', false]]);
  assert.deepEqual(ciOrgsFromEnv({}), { orgs: [], skipped: [] });
  assert.deepEqual(ciOrgsFromEnv({ GITHUB_CI_ORGS: ' , ' }).orgs, []);
});

// The account's fixtures plus an organization with 101 repositories (two pages) and a queued job older than the
// account's, so the queue (oldest first across owners) starts with it.
function ghWithOrg(now = T0) {
  const answers = gh(now);
  const repo = n => ({ name: n, full_name: `${ORG}/${n}`, private: n === 'club-site', archived: n === 'club-old', html_url: `https://github.com/${ORG}/${n}` });
  const names = ['club-site', 'club-old', ...Array.from({ length: 99 }, (_, i) => `r${String(i).padStart(3, '0')}`)];
  answers[`/orgs/${ORG}/repos`] = { pages: [names.slice(0, 100).map(repo), names.slice(100).map(repo)] };
  answers[`/repos/${ORG}/club-site/actions/runners`] = { total_count: 0, runners: [] };
  answers[`/repos/${ORG}/club-site/actions/runs`] = { total_count: 1, workflow_runs: [{
    id: 500, name: 'CI', display_title: 'club commit', head_branch: 'main', event: 'push', run_attempt: 1, pull_requests: [],
    status: 'queued', conclusion: null, created_at: iso(now - 30 * MIN), updated_at: iso(now - 30 * MIN), html_url: `https://github.com/${ORG}/club-site/actions/runs/500` }] };
  answers[`/repos/${ORG}/club-site/actions/runs/500/jobs`] = { total_count: 1, jobs: [{
    id: 5000, run_id: 500, run_attempt: 1, workflow_name: 'CI', name: 'club test', head_branch: 'main', status: 'queued', conclusion: null,
    created_at: iso(now - 30 * MIN), started_at: null, completed_at: null, runner_name: null, runner_group_name: null, labels: ['self-hosted', 'homelab'],
    html_url: `https://github.com/${ORG}/club-site/actions/runs/500/job/5000` }] };
  for (const n of names.slice(2)) {
    answers[`/repos/${ORG}/${n}/actions/runners`] = { total_count: 0, runners: [] };
    answers[`/repos/${ORG}/${n}/actions/runs`] = { total_count: 0, workflow_runs: [] };
  }
  // /orgs/{org}/repos?page=N: the fake answers by path, so pages are picked here.
  const pages = (key, opts, rate, u) => {
    if (key !== `/orgs/${ORG}/repos`) return null;
    const page = Number(u.searchParams.get('page')) || 1;
    return new Response(JSON.stringify(answers[key].pages[page - 1] || []), { status: 200, headers: { 'Content-Type': 'application/json', ...rate } });
  };
  return { answers, pages };
}
const orgOpts = (extra = {}) => ciOrgsFromEnv({ GITHUB_CI_ORGS: ORG, GITHUB_CI_TOKEN: TOKEN, GITHUB_CI_ORG_TOKEN_CLUB_ORG: ORG_TOKEN, ...extra }).orgs;

test('organizations: their repositories are listed (all pages) and polled with their own token, next to the account\'s', async () => {
  const { answers, pages } = ghWithOrg();
  const { ci, calls } = makeCi({ answers, orgs: orgOpts(), fake: { override: pages } });
  await ci.poll();
  const v = ci.view();
  assert.equal(v.error, null);
  const repos = v.repos.map(r => r.repo);
  assert.ok(repos.includes(`${OWNER}/site`) && repos.includes(`${OWNER}/secret-app`), 'the account\'s own repositories are still there');
  assert.ok(repos.includes(`${ORG}/club-site`) && repos.includes(`${ORG}/r098`), 'both pages of the organization');
  assert.ok(!repos.includes(`${ORG}/club-old`), 'archived organization repository skipped');
  assert.equal(repos.filter(r => r.startsWith(`${ORG}/`)).length, 100);
  assert.deepEqual(calls.filter(c => c.path === `/orgs/${ORG}/repos`).map(c => new URLSearchParams(c.query).get('page')), ['1', '2']);
  // Every call for the organization carries its token; every other call the account's.
  for (const c of calls) {
    const forOrg = c.path.startsWith(`/orgs/${ORG}/`) || c.path.startsWith(`/repos/${ORG}/`);
    assert.equal(c.auth, `Bearer ${forOrg ? ORG_TOKEN : TOKEN}`, c.path);
  }
  // One queue, oldest first across owners, with the owner in each entry.
  assert.deepEqual(v.queue.map(j => [j.repo, j.id]), [[`${ORG}/club-site`, 5000], [`${OWNER}/site`, 1010]]);
  assert.equal(v.repos.find(r => r.repo === `${ORG}/club-site`).owner, ORG);
  assert.deepEqual(v.orgs, [{ org: ORG, tokenSetting: 'GITHUB_CI_ORG_TOKEN_CLUB_ORG', ownSetting: 'GITHUB_CI_ORG_TOKEN_CLUB_ORG', fallback: false, repos: 100, error: null, note: null, listedAt: T0 }]);
  const saved = fs.readFileSync(path.join(ci.file), 'utf8');
  assert.ok(!saved.includes(ORG_TOKEN) && !saved.includes(TOKEN) && !JSON.stringify(v).includes(ORG_TOKEN));
});

test('organizations: without its own token GITHUB_CI_TOKEN stands in, and the page says what that means', async () => {
  const { answers, pages } = ghWithOrg();
  const { ci, calls } = makeCi({ answers, orgs: ciOrgsFromEnv({ GITHUB_CI_ORGS: ORG, GITHUB_CI_TOKEN: TOKEN }).orgs, fake: { override: pages } });
  await ci.poll();
  const o = ci.view().orgs[0];
  assert.equal(o.fallback, true);
  assert.equal(o.tokenSetting, 'GITHUB_CI_TOKEN');
  assert.match(o.note, /GITHUB_CI_ORG_TOKEN_CLUB_ORG is not set: using GITHUB_CI_TOKEN for club-org, which may see only its public repositories/);
  assert.ok(calls.every(c => c.auth === `Bearer ${TOKEN}`));
});

test('organizations: a refused token is reported in plain words for that organization; the account\'s repositories still work', async () => {
  const { answers, pages } = ghWithOrg();
  const refuse = (key, opts, rate, u) => (opts.headers.Authorization === `Bearer ${ORG_TOKEN}` ? new Response('{"message":"Bad credentials"}', { status: 401, headers: rate }) : pages(key, opts, rate, u));
  const { ci, calls } = makeCi({ answers, orgs: orgOpts(), fake: { override: refuse } });
  await ci.poll();
  const v = ci.view();
  assert.equal(v.error, null, 'no poll-wide error');
  assert.deepEqual(v.repos.map(r => r.repo), [`${OWNER}/site`, `${OWNER}/secret-app`]);
  assert.equal(v.repos[0].error, null);
  assert.deepEqual(v.queue.map(j => j.id), [1010]);
  assert.match(v.orgs[0].error, /^GitHub rejected GITHUB_CI_ORG_TOKEN_CLUB_ORG for club-org \(HTTP 401\) - set GITHUB_CI_ORG_TOKEN_CLUB_ORG to a fine-grained token with resource owner club-org/);
  assert.equal(calls.filter(c => c.auth === `Bearer ${ORG_TOKEN}`).length, 1, 'asked once, not for every repository');
  // A wrong organization name (404) with its own token, and a fallback that can't see it.
  const nf = (key, opts, rate, u) => (key.startsWith('/orgs/') ? new Response('{"message":"Not Found"}', { status: 404, headers: rate }) : pages(key, opts, rate, u));
  const a = makeCi({ answers, orgs: orgOpts(), fake: { override: nf } });
  await a.ci.poll();
  assert.match(a.ci.view().orgs[0].error, /GitHub refused to list club-org's repositories with GITHUB_CI_ORG_TOKEN_CLUB_ORG \(HTTP 404; is the organization name right\?\)/);
  assert.equal(a.ci.view().repos.length, 2);
  const b = makeCi({ answers, orgs: ciOrgsFromEnv({ GITHUB_CI_ORGS: ORG, GITHUB_CI_TOKEN: TOKEN }).orgs, fake: { override: nf } });
  await b.ci.poll();
  assert.match(b.ci.view().orgs[0].error, /GITHUB_CI_ORG_TOKEN_CLUB_ORG is not set, and GITHUB_CI_TOKEN can't list club-org's repositories \(HTTP 404\)/);
  // Runners an organization's token can't list are named after its setting.
  const noRunners = (key, opts, rate, u) => (key.startsWith(`/repos/${ORG}/`) && key.endsWith('/runners') ? new Response('{"message":"Resource not accessible"}', { status: 403, headers: rate }) : pages(key, opts, rate, u));
  const c = makeCi({ answers, orgs: orgOpts(), fake: { override: noRunners } });
  await c.ci.poll();
  assert.match(c.ci.view().repos.find(r => r.repo === `${ORG}/club-site`).runnersError, /GITHUB_CI_ORG_TOKEN_CLUB_ORG needs "Administration: Read-only" on club-org's repositories/);
  assert.match(c.ci.view().repos.find(r => r.repo === `${OWNER}/site`).runnersError || '', /^$/);
});

test('organizations unset: nothing changes (no organization calls, no orgs, the same requests and answers)', async () => {
  const plain = makeCi();
  await plain.ci.poll();
  const withEmpty = makeCi({ orgs: ciOrgsFromEnv({ GITHUB_CI_ORGS: '', GITHUB_CI_TOKEN: TOKEN }).orgs });
  await withEmpty.ci.poll();
  assert.ok(!withEmpty.calls.some(c => c.path.startsWith('/orgs/')));
  assert.deepEqual(withEmpty.calls.map(c => c.path + c.query), plain.calls.map(c => c.path + c.query));
  assert.deepEqual(withEmpty.ci.view().orgs, []);
  assert.deepEqual(JSON.parse(JSON.stringify(withEmpty.ci.view())), JSON.parse(JSON.stringify(plain.ci.view())));
  const tools = createTools({ store: { monitors: [], settings: {} }, infra: null, webmanager: null, ci: withEmpty.ci, version: 'x' });
  const out = await tools.find(x => x.name === 'get_local_ci').run({});
  assert.ok(!('organizations' in out));
  const html = dashboardCi(JSON.parse(JSON.stringify(withEmpty.ci.view())), []);
  assert.ok(html.includes('<b>site</b>') && !html.includes(`<b>${OWNER}/site</b>`), 'names without the owner, as before');
  assert.ok(!html.includes('Organization'));
});

test('organizations in get_local_ci and on the page: owner/name everywhere, and a refused token in plain words', async () => {
  const { answers, pages } = ghWithOrg();
  const { ci } = makeCi({ answers, orgs: orgOpts(), fake: { override: pages } });
  await ci.poll();
  const broker = { view: () => ({ enabled: true, max: 16, running: 0, starting: 0, helpers: [], orgs: [{ org: ORG, tokenSetting: 'GITHUB_CI_ADMIN_TOKEN', ownSetting: 'GITHUB_CI_ORG_ADMIN_TOKEN_CLUB_ORG', fallback: true, error: 'GITHUB_CI_ORG_ADMIN_TOKEN_CLUB_ORG is not set, and GitHub refused GITHUB_CI_ADMIN_TOKEN for club-org (HTTP 403)', errorAt: T0 }] }) };
  const tools = createTools({ store: { monitors: [], settings: {} }, infra: null, webmanager: null, ci, ciBroker: broker, version: 'x' });
  const run = a => tools.find(x => x.name === 'get_local_ci').run(a);
  const out = await run({});
  assert.deepEqual(out.queue.map(j => j.repo), [`${ORG}/club-site`, `${OWNER}/site`]);
  assert.equal(out.organizations[0].org, ORG);
  assert.equal(out.organizations[0].repositories, 100);
  assert.equal(out.organizations[0].read_token, 'GITHUB_CI_ORG_TOKEN_CLUB_ORG');
  assert.equal(out.organizations[0].runner_token, 'GITHUB_CI_ADMIN_TOKEN');
  assert.match(out.organizations[0].runner_error, /GITHUB_CI_ORG_ADMIN_TOKEN_CLUB_ORG is not set/);
  assert.equal((await run({ repo: `${ORG}/club-site` })).queue.length, 1);
  await assert.rejects(run({ repo: 'nope' }), new RegExp(`Unknown repository "nope"\\. Repositories: .*${ORG}/club-site`));
  assert.ok(!JSON.stringify(out).includes(ORG_TOKEN) && !JSON.stringify(out).includes(TOKEN));

  const view = JSON.parse(JSON.stringify(ci.view()));
  view.extra = broker.view();
  view.orgs[0].error = 'GitHub rejected GITHUB_CI_ORG_TOKEN_CLUB_ORG for club-org (HTTP 401) - set it <again>';
  const html = dashboardCi(view, []);
  assert.ok(html.includes(`<b>${ORG}/club-site</b>`) && html.includes(`<b>${OWNER}/site</b>`), 'owner/name in the repository list');
  assert.ok(html.includes(`<td>${ORG}/club-site</td>`), 'owner/name in the queue');
  assert.match(html, /Organization <b>club-org<\/b>: GitHub rejected GITHUB_CI_ORG_TOKEN_CLUB_ORG for club-org \(HTTP 401\) - set it &lt;again&gt;/);
  assert.match(html, /Organization <b>club-org<\/b>: Starting runners: GITHUB_CI_ORG_ADMIN_TOKEN_CLUB_ORG is not set/);
  assert.match(html, /organizations: <b>club-org<\/b> \(100\)/);
});

test('organizations: a token revoked between listings stops that organization after one refusal, not the poll', async () => {
  const { answers, pages } = ghWithOrg();
  let revoked = false;
  const override = (key, opts, rate, u) => (revoked && opts.headers.Authorization === `Bearer ${ORG_TOKEN}` ? new Response('{"message":"Bad credentials"}', { status: 401, headers: rate }) : pages(key, opts, rate, u));
  const { ci, calls, time } = makeCi({ answers, orgs: orgOpts(), fake: { override } });
  await ci.poll();
  revoked = true;
  const before = calls.length;
  time.now += 2 * MIN;
  await ci.poll();
  const v = ci.view();
  assert.equal(v.error, null);
  // At most one refused call per poll worker (4 run at once), then the organization waits for its next listing.
  assert.ok(calls.slice(before).filter(c => c.auth === `Bearer ${ORG_TOKEN}`).length <= 4, 'the organization stops asking');
  assert.match(v.orgs[0].error, /GitHub rejected GITHUB_CI_ORG_TOKEN_CLUB_ORG for club-org \(HTTP 401\)/);
  assert.match(v.repos.find(r => r.repo === `${ORG}/club-site`).error, /GitHub rejected GITHUB_CI_ORG_TOKEN_CLUB_ORG for club-org \(HTTP 401\)/);
  assert.equal(v.repos.find(r => r.repo === `${OWNER}/site`).error, null);
  assert.ok(v.queue.some(j => j.repo === `${OWNER}/site`));
  assert.ok(!v.queue.some(j => j.repo.startsWith(`${ORG}/`)), 'its old queue entries are not kept (no runners started for them)');
});

// ------------------------------------------------------------ the Schedule tab: workflow files
test('a listed workflow whose file is gone (404) is skipped, not the whole repository; a 403 says Contents is needed', async () => {
  const answers = gh();
  const b64 = s => Buffer.from(s).toString('base64');
  answers[`/repos/${OWNER}/site/actions/workflows`] = { total_count: 2, workflows: [
    { id: 7, name: 'Nightly', path: '.github/workflows/nightly.yml', state: 'active', html_url: `https://github.com/${OWNER}/site/actions/workflows/nightly.yml` },
    { id: 8, name: 'Screens', path: '.github/workflows/windows-screenshots.yml', state: 'active', html_url: `https://github.com/${OWNER}/site/actions/workflows/windows-screenshots.yml` },
  ] };
  answers[`/repos/${OWNER}/site/contents/.github/workflows/nightly.yml`] = { content: b64("on:\n  schedule:\n    - cron: '0 3 * * *'\n"), encoding: 'base64' };
  // windows-screenshots.yml has no contents answer: the fake answers 404, as GitHub does for a file not on main.
  answers[`/repos/${OWNER}/site/actions/workflows/7/runs`] = { total_count: 0, workflow_runs: [] };
  answers[`/repos/${OWNER}/secret-app/actions/workflows`] = { total_count: 1, workflows: [
    { id: 9, name: 'Weekly', path: '.github/workflows/weekly.yml', state: 'active', html_url: `https://github.com/${OWNER}/secret-app/actions/workflows/weekly.yml` },
  ] };
  const override = key => key === `/repos/${OWNER}/secret-app/contents/.github/workflows/weekly.yml`
    ? new Response(JSON.stringify({ message: 'Resource not accessible by personal access token' }), { status: 403, headers: { 'x-ratelimit-remaining': '4000' } })
    : null;
  const { ci } = makeCi({ answers, fake: { override } });
  await ci.poll();
  const wf = ci.scheduledWorkflows();
  assert.deepEqual(wf.map(w => [w.repo, w.path]), [[`${OWNER}/site`, '.github/workflows/nightly.yml']]);
  const errors = ci.schedulesInfo().errors;
  assert.equal(errors.find(e => e.repo === `${OWNER}/site`), undefined, 'a missing file is not a repository error');
  assert.match(errors.find(e => e.repo === `${OWNER}/secret-app`).error, /Contents: Read-only/);
});
