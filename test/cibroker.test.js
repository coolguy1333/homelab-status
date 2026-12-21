'use strict';
// The Local CI scheduler: oldest job first across repositories, a fixed number at a time, "Run now" past the limit,
// the broker's claim/report protocol, cleanup, and that no token or runner config ever leaks into a view.
const test = require('node:test');
const assert = require('node:assert/strict');
const fx = require('./fixtures');
const { CIBroker } = require('../lib/cibroker');
const { ciOrgsFromEnv } = require('../lib/ci');

const ADMIN = 'github_pat_admin_secret';
const BROKER = 'broker-secret';

function fakeCi(queue, runners = []) {
  const ci = { enabled: true, polls: 0, q: queue, r: runners, polledAt: 1000, runnersError: null };
  // Like the real view: every repository is listed, whether or not it has jobs right now.
  const repos = () => [...['A', 'B', 'C', 'D'].map(x => `o/${x}`), 'club-org/X', 'club-org/Y'].map(repo => ({ repo, listedAt: ci.polledAt, runnersError: ci.runnersError }));
  ci.view = () => ({ queue: ci.q, runners: ci.r, polledAt: ci.polledAt, repos: repos() });
  ci.pollSoon = async () => { ci.polls++; };
  return ci;
}

function fakeGitHub(refuse = null) {
  const calls = [];
  let n = 0;
  const fetch = async (url, opts) => {
    calls.push({ url, method: opts.method, auth: opts.headers.Authorization, body: opts.body ? JSON.parse(opts.body) : null });
    const no = refuse && refuse(url, opts);
    if (no) return { ok: false, status: no, json: async () => ({ message: 'Resource not accessible by personal access token' }) };
    if (opts.method === 'DELETE') return { ok: true, status: 204, json: async () => { throw new Error('empty'); } };
    n++;
    return { ok: true, status: 201, json: async () => ({ runner: { id: 500 + n }, encoded_jit_config: `JITCONFIG-${n}` }) };
  };
  return { fetch, calls };
}

const job = (id, repo, createdAt, extra = {}) => ({ id, repo: `o/${repo}`, name: `job ${id}`, kind: 'homelab', status: 'queued', createdAt, labels: ['self-hosted', 'homelab'], ...extra });

function make(queue, opts = {}) {
  const ci = fakeCi(queue, opts.runners);
  const gh = fakeGitHub(opts.refuse);
  let now = opts.now || 100000;
  const b = new CIBroker(fx.tmpDir('hs-cib-'), { ci, adminToken: ADMIN, orgs: opts.orgs, brokerToken: BROKER, maxConcurrent: opts.max ?? 2, fetch: gh.fetch, clock: () => now });
  return { b, ci, gh, tick: ms => { now += ms; } };
}

test('off without both tokens, and says why', () => {
  const ci = fakeCi([]);
  assert.equal(new CIBroker(fx.tmpDir(), { ci, adminToken: ADMIN }).enabled, false);
  assert.match(new CIBroker(fx.tmpDir(), { ci, brokerToken: BROKER }).why(), /GITHUB_CI_ADMIN_TOKEN/);
});

test('oldest job first across repositories, at most max at a time; other kinds and labels are left alone', async () => {
  const { b, gh } = make([
    job(3, 'B', 300), job(1, 'A', 100), job(2, 'A', 200),
    job(4, 'C', 50, { kind: 'github' }), job(5, 'D', 60, { labels: ['self-hosted', 'gpu'] }),
  ]);
  await b.tick();
  const made = gh.calls.filter(c => c.method === 'POST');
  assert.deepEqual(made.map(c => c.url.match(/repos\/(o\/\w)/)[1]), ['o/A', 'o/A'], 'two oldest are both A; limit 2');
  assert.ok(made.every(c => c.auth === `Bearer ${ADMIN}` && c.body.labels.includes('homelab') && c.body.runner_group_id === 1));
  // Nothing more while two are starting: the same queue (stale poll) must not start the same jobs again.
  await b.tick();
  assert.equal(gh.calls.filter(c => c.method === 'POST').length, 2);
});

test('a job that started after the last poll still counts against its repository; before it, it does not', async () => {
  const { b, ci, gh, tick } = make([job(1, 'A', 100), job(2, 'A', 200)], { max: 5 });
  await b.tick();
  assert.equal(gh.calls.length, 2);
  const [h1] = b.active();
  await b.claim({}, 0);
  b.report({ id: h1.id, state: 'running' });   // busyAt = now (> polledAt): job 1 may still be in the stale queue
  await b.tick();
  assert.equal(gh.calls.length, 2);
  tick(1000); ci.polledAt = 200000; ci.q = [job(2, 'A', 200)];  // fresh fetch: job 1 gone, job 2 still covered
  await b.tick();
  assert.equal(gh.calls.length, 2);
});

test('Run now goes past the limit, once per waiting job of a repository', async () => {
  const { b, gh } = make([job(1, 'A', 100), job(2, 'B', 200), job(3, 'B', 300)], { max: 1 });
  await b.tick();
  assert.equal(gh.calls.length, 1);
  const h = await b.promote(3, 'owner@example.com');
  assert.equal(h.repo, 'o/B');
  assert.equal(h.reason, 'manual');
  await b.promote(2, 'owner@example.com');                         // B has two waiting jobs: a second is fine
  await assert.rejects(b.promote(2, 'x'), /already starting/);      // a third is not
  await assert.rejects(b.promote(99, 'x'), /not waiting/);
});

test('claim hands each config out once; a closed long-poll gives it back; reports end runners', async () => {
  const { b, ci } = make([job(1, 'A', 100)]);
  await b.tick();
  const first = await b.claim({ version: '1.0.0' }, 0);
  assert.equal(first.helpers.length, 1);
  assert.equal(first.helpers[0].jit, 'JITCONFIG-1');
  assert.equal(first.schedule, true);
  assert.equal((await b.claim({}, 0)).helpers.length, 0, 'handed out once');
  b.unclaim(first.helpers);
  assert.equal((await b.claim({}, 0)).helpers[0].jit, 'JITCONFIG-1', 'given back after a closed long-poll');
  const id = first.helpers[0].id;
  b.report({ id, state: 'running' });
  assert.equal(b.active()[0].state, 'running');
  b.report({ id, state: 'done', result: 'finished' });
  assert.equal(b.active().length, 0);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(ci.polls, 1, 'a finished job asks for a fresh queue');
});

test('a long-poll waits for work and wakes when a runner is queued', async () => {
  const { b } = make([job(1, 'A', 100)]);
  const waiting = b.claim({}, 5000);
  await b.tick();
  const got = await waiting;
  assert.equal(got.helpers.length, 1);
});

test('unclaimed and idle runners are cleaned up and their registrations deleted', async () => {
  const { b, gh, ci, tick } = make([job(1, 'A', 100), job(2, 'B', 200)]);
  await b.tick();
  await b.claim({}, 0);           // both claimed
  ci.q = [];
  tick(16 * 60e3);                // claimed 16 min ago, never busy
  await b.tick();
  const del = gh.calls.filter(c => c.method === 'DELETE');
  assert.equal(del.length, 2);
  assert.match(del[0].url, /\/repos\/o\/A\/actions\/runners\/501$/);
  assert.equal(b.active().length, 0);
});

test('no token or runner config in the view or the saved file', async () => {
  const { b } = make([job(1, 'A', 100)]);
  await b.tick();
  const text = JSON.stringify(b.view()) + require('fs').readFileSync(b.file, 'utf8');
  for (const secret of [ADMIN, BROKER, 'JITCONFIG']) assert.ok(!text.includes(secret), secret);
});

test('broker token check is exact', () => {
  const { b } = make([]);
  assert.equal(b.brokerFrom({ headers: { authorization: `Bearer ${BROKER}` } }), true);
  assert.equal(b.brokerFrom({ headers: { authorization: 'Bearer nope' } }), false);
  assert.equal(b.brokerFrom({ headers: {} }), false);
});

test('the queue waits while the runner machine is loaded or short of memory + swap; Run now does not', async () => {
  const { b, gh } = make([job(1, 'A', 100), job(2, 'B', 200), job(3, 'C', 300)], { max: 16 });
  await b.claim({ load1: 13, cores: 8, memFreeMb: 4000 }, 0);       // load over 12
  await b.tick();
  assert.equal(gh.calls.length, 0);
  assert.match(b.view().held, /load 13/);
  await b.promote(1, 'owner@example.com');                          // Run now ignores load
  assert.equal(gh.calls.length, 1);
  await b.claim({ load1: 2, cores: 8, memFreeMb: 900, swapFreeMb: 100 }, 0);    // memory + swap short
  await b.tick();
  assert.equal(gh.calls.length, 1);
  assert.match(b.view().held, /memory \+ swap/);
  await b.claim({ load1: 2, cores: 8, memFreeMb: 900, swapFreeMb: 4000 }, 0);   // little RAM but plenty of swap
  await b.tick();
  assert.equal(gh.calls.length, 3);
});

test('the view says whose load the broker sent; unknown scopes are dropped', async () => {
  const { b } = make([]);
  await b.claim({ load1: 3, loadScope: 'own', cores: 8, memFreeMb: 4000 }, 0);
  assert.equal(b.view().machine.loadScope, 'own');
  await b.claim({ load1: 3, loadScope: 'host', cores: 8, memFreeMb: 4000 }, 0);
  assert.equal(b.view().machine.loadScope, 'host');
  await b.claim({ load1: 3, loadScope: '<b>x</b>', cores: 8, memFreeMb: 4000 }, 0);
  assert.equal(b.view().machine.loadScope, null);
  await b.claim({ load1: 3, cores: 8, memFreeMb: 4000 }, 0);             // a broker before 1.2.0 sends none
  assert.equal(b.view().machine.loadScope, null);
});

test('runners that are starting count toward the load until it shows them', async () => {
  const { b, gh } = make([job(1, 'A', 100), job(2, 'B', 200), job(3, 'C', 300), job(4, 'D', 400)], { max: 16 });
  await b.claim({ load1: 10.5, cores: 8, memFreeMb: 4000 }, 0);     // 10.5, 11.5 start; 12.5 would not
  await b.tick();
  assert.equal(gh.calls.length, 2);
});

test('review fixes: a short job that ended before the next fetch does not get a second runner', async () => {
  const { b, gh, tick } = make([job(1, 'A', 100)], { max: 5 });
  await b.tick();
  const [h] = (await b.claim({}, 0)).helpers;
  tick(2000); b.report({ id: h.id, state: 'running' });
  tick(3000); b.report({ id: h.id, state: 'done' });   // ended within 15 s: the queue is still the old one
  await b.tick();
  assert.equal(gh.calls.filter(c => c.method === 'POST').length, 1);
});

test('review fixes: launches at the same time get different slots and Run now can\'t double up', async () => {
  const { b } = make([job(1, 'A', 100), job(2, 'B', 200)], { max: 1 });
  const [x, y] = await Promise.all([b.tick(), b.promote(2, 'me')]);
  const slots = b.active().map(h => h.slot);
  assert.equal(new Set(slots).size, slots.length, `slots ${slots}`);
  const { b: b2 } = make([job(1, 'A', 100)], { max: 0 + 1 });
  const r = await Promise.allSettled([b2.promote(1, 'me'), b2.promote(1, 'me')]);
  assert.equal(r.filter(x => x.status === 'fulfilled').length, 1);
  void x; void y;
});

test('review fixes: no runner for fork PRs or jobs waiting for approval; failed starts back off', async () => {
  const { b, gh } = make([job(1, 'A', 100, { fromFork: true }), job(2, 'B', 200, { status: 'waiting' }), job(3, 'C', 300)], { max: 5 });
  await b.tick();
  assert.deepEqual(gh.calls.filter(c => c.method === 'POST').map(c => c.url.match(/repos\/(o\/\w)/)[1]), ['o/C']);
  const [h] = (await b.claim({}, 0)).helpers;
  b.report({ id: h.id, state: 'failed', result: 'disk full' });
  await b.tick();
  assert.equal(gh.calls.filter(c => c.method === 'POST').length, 1, 'C waits 30 s before another try');
});

test('review fixes: a running runner gone from two later runner lists ends without a report', async () => {
  const { b, ci, tick } = make([job(1, 'A', 100)], { max: 5 });
  await b.tick();
  const [h] = (await b.claim({}, 0)).helpers;
  b.report({ id: h.id, state: 'running' });
  ci.q = [];
  tick(120e3); ci.polledAt = 10 ** 6; await b.tick();
  assert.equal(b.active().length, 1);
  tick(60e3); ci.polledAt = 2 * 10 ** 6; await b.tick();
  assert.equal(b.active().length, 0);
});

// ------------------------------------------------------------ organizations (GITHUB_CI_ORGS)
const ORG_ADMIN = 'github_pat_org_admin_secret';
const orgJob = (id, repo, createdAt, extra = {}) => ({ ...job(id, repo, createdAt, extra), repo: `club-org/${repo}` });
const orgs = (env = { GITHUB_CI_ORG_ADMIN_TOKEN_CLUB_ORG: ORG_ADMIN }) => ciOrgsFromEnv({ GITHUB_CI_ORGS: 'club-org', GITHUB_CI_TOKEN: 'read', GITHUB_CI_ADMIN_TOKEN: ADMIN, ...env }).orgs;

test('organizations: a runner for an organization\'s repository is requested with that organization\'s admin token', async () => {
  const { b, gh } = make([orgJob(1, 'X', 100), job(2, 'A', 200)], { max: 5, orgs: orgs() });
  await b.tick();
  const posts = gh.calls.filter(c => c.method === 'POST');
  assert.deepEqual(posts.map(c => [c.url.replace(/^.*\/repos\//, ''), c.auth]), [
    ['club-org/X/actions/runners/generate-jitconfig', `Bearer ${ORG_ADMIN}`],
    ['o/A/actions/runners/generate-jitconfig', `Bearer ${ADMIN}`]]);
  assert.equal(posts[0].body.runner_group_id, 1);
  // Its registration is removed with the same token.
  const [h] = (await b.claim({}, 0)).helpers;
  b.report({ id: h.id, state: 'idle' });
  await b.tick();
  const del = gh.calls.find(c => c.method === 'DELETE');
  assert.match(del.url, /\/repos\/club-org\/X\/actions\/runners\/\d+$/);
  assert.equal(del.auth, `Bearer ${ORG_ADMIN}`);
  const v = JSON.stringify(b.view());
  assert.ok(!v.includes(ORG_ADMIN) && !v.includes(ADMIN));
  assert.deepEqual(b.view().orgs, [{ org: 'club-org', tokenSetting: 'GITHUB_CI_ORG_ADMIN_TOKEN_CLUB_ORG', ownSetting: 'GITHUB_CI_ORG_ADMIN_TOKEN_CLUB_ORG', fallback: false, error: null, errorAt: null }]);
});

test('organizations: without its own admin token GITHUB_CI_ADMIN_TOKEN is used; a refusal is said in plain words and the queue goes on', async () => {
  const refuse = url => (url.includes('/repos/club-org/') ? 403 : null);
  const { b, gh, tick } = make([orgJob(1, 'X', 100), orgJob(2, 'X', 150), job(3, 'A', 200)], { max: 5, orgs: orgs({}), refuse });
  await b.tick();
  const posts = gh.calls.filter(c => c.method === 'POST');
  assert.deepEqual(posts.map(c => [c.url.replace(/^.*\/repos\//, '').split('/actions')[0], c.auth]), [['club-org/X', `Bearer ${ADMIN}`], ['o/A', `Bearer ${ADMIN}`]],
    'refused once for X (its second job waits too), and the account\'s job still started');
  const o = b.view().orgs[0];
  assert.equal(o.fallback, true);
  assert.equal(o.tokenSetting, 'GITHUB_CI_ADMIN_TOKEN');
  assert.match(o.error, /^GITHUB_CI_ORG_ADMIN_TOKEN_CLUB_ORG is not set, and GitHub refused GITHUB_CI_ADMIN_TOKEN for club-org \(HTTP 403/);
  assert.match(o.error, /set GITHUB_CI_ORG_ADMIN_TOKEN_CLUB_ORG to a fine-grained token with resource owner club-org and "Administration: Read and write"/);
  await b.tick();
  assert.equal(gh.calls.filter(c => c.method === 'POST').length, 2, 'backs off before asking again');
  tick(31e3);
  await b.tick();
  assert.equal(gh.calls.filter(c => c.method === 'POST' && c.url.includes('club-org')).length, 2, 'asks again after the back-off');
  // Run now on a refused organization job: a plain error, never a 401 (that would look like the page's own sign-in).
  const r401 = make([orgJob(1, 'Y', 100)], { max: 5, orgs: orgs(), refuse: url => (url.includes('/repos/club-org/') ? 401 : null) });
  await assert.rejects(r401.b.promote(1, 'me'), err => err.status === 502 && /GitHub rejected GITHUB_CI_ORG_ADMIN_TOKEN_CLUB_ORG for club-org \(HTTP 401\)/.test(err.message));
});

test('organizations unset: the account\'s admin token for everything, a failed start still holds the queue, no orgs in the view', async () => {
  const { b, gh } = make([job(1, 'A', 100), job(2, 'B', 200)], { max: 5, orgs: ciOrgsFromEnv({ GITHUB_CI_ADMIN_TOKEN: ADMIN }).orgs, refuse: url => (url.includes('/o/A/') ? 403 : null) });
  await b.tick();
  assert.deepEqual(gh.calls.map(c => c.auth), [`Bearer ${ADMIN}`], 'stops at the first failure, as before');
  assert.deepEqual(b.view().orgs, []);
});

test("a fork's waiting homelab job holds its whole repository: no runner it could be handed, not even by Run now", async () => {
  const { b, ci, gh } = make([job(1, 'A', 100, { fromFork: true }), job(2, 'A', 150), job(3, 'C', 300)], { max: 5 });
  await b.tick();
  assert.deepEqual(gh.calls.filter(c => c.method === 'POST').map(c => c.url.match(/repos\/(o\/\w)/)[1]), ['o/C'], 'A gets none while the fork job waits');
  await assert.rejects(b.promote(2, 'me'), e => e.status === 409 && /fork/.test(e.message));
  // A fork job that asks for another label (a GitHub-hosted one) can't be taken by these runners: nothing is held.
  ci.q = [job(1, 'A', 100, { fromFork: true, kind: 'github', labels: ['ubuntu-latest'] }), job(2, 'A', 150)];
  await b.tick();
  assert.equal(gh.calls.filter(c => c.method === 'POST' && /o\/A/.test(c.url)).length, 1, 'A starts once the fork job is gone');
});
