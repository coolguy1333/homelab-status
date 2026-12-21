'use strict';
// Local CI scheduler: one queue for every repository, oldest job first, a fixed number of jobs at a time.
//
// Without it each repository has its own always-on runner on the runner machine: every repository runs a job at the
// same time (an 8-core machine ends up with 15+ jobs and a load of 50), and GitHub picks which waiting job of a
// repository goes next. With it (GITHUB_CI_ADMIN_TOKEN + CI_BROKER_TOKEN set):
//   - after every Local CI poll (and whenever a job ends) the queued homelab jobs are started oldest first, while
//     fewer than CI_MAX_CONCURRENT (16) run AND the runner machine has room: its own 1-minute load under CI_MAX_LOAD
//     (12, i.e. 1.5 per core on 8 cores; broker 1.2.0+ counts only the runner machine's threads, since in an LXC
//     container the kernel's load is the whole host's) and at least CI_MIN_FREE_MB (1536) of memory + free swap available, as its broker
//     reports them. Light jobs (commit checks) fill all 16; heavy ones (browser tests) hold it near the core count.
//     Each job gets a fresh one-shot runner for its repository;
//   - "Run now" on a queued job (POST /api/ci/promote) starts one straight away, past the limit;
//   - the runner machine's broker parks the always-on runners while they are idle, so they don't take jobs
//     out of order, and starts them all again if it can't reach this server for 5 minutes (CI never stops).
// GitHub gives a new runner of a repository one of that repository's queued jobs (normally the oldest), so the order
// between repositories is exact and inside one repository it is GitHub's.
//
// How: this server asks GitHub for a just-in-time runner config (POST /repos/{repo}/actions/runners/generate-jitconfig,
// GITHUB_CI_ADMIN_TOKEN: Administration read and write). The runner machine never holds a GitHub token: its broker
// (gh-runner-broker on CT 120) long-polls POST /api/agent/ci/claim with CI_BROKER_TOKEN, gets the single-use config,
// starts the runner in a fresh folder and reports back (POST /api/agent/ci/report). A JIT runner takes one job and
// unregisters itself; one that got no job is stopped by the broker after 10 minutes and its registration deleted here.
//
// Repositories of organizations (GITHUB_CI_ORGS) get their runners with that organization's admin token,
// GITHUB_CI_ORG_ADMIN_TOKEN_<ORG> (GITHUB_CI_ADMIN_TOKEN while that is unset). When GitHub refuses it, that
// repository waits (backing off) and the next jobs in the queue still start; the page says what to fix.
//
// No token is ever written to disk, logged, or returned. JIT configs are kept in memory only until claimed.
const crypto = require('crypto');
const path = require('path');
const { readObject, writeJsonAtomic } = require('./store');

const TIMEOUT_MS = 15e3;
const EXTRA_MANUAL = 4;                 // "Run now" may go this far past CI_MAX_CONCURRENT
const SLOT_FIRST = 100;                 // RUNNER_SLOT of one-shot runners: 100-199 (the always-on ones use 1-99)
const SLOT_LAST = 199;
const UNCLAIMED_MS = 3 * 60e3;          // the broker didn't pick it up: give up and delete the registration
const IDLE_MS = 15 * 60e3;              // started but never got a job (another runner took it): delete it
const KEEP_DONE = 40;                   // finished runners shown on the page
// Only these get a runner: "waiting" (an environment needs approval) and "pending" (a concurrency group) can't take
// one yet, so a runner started for them would only sit idle.
const STARTABLE = ['queued', 'requested'];
const BACKOFF_MS = [30e3, 60e3, 120e3, 300e3];   // after runners of a repository failed to start, 1, 2, 3, 4+ times
const CLEANUP_TRIES = 5;
// 'dependabot': Dependabot jobs too, once a repository has "Dependabot on self-hosted runners" turned on.
const LABELS = ['self-hosted', 'Linux', 'X64', 'homelab', 'dependabot'];
const LABELS_LC = new Set(LABELS.map(l => l.toLowerCase()));
const ACTIVE = ['pending', 'claimed', 'running'];

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest();
const repoOk = v => typeof v === 'string' && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(v);
const idOk = v => typeof v === 'string' && /^h[a-f0-9]{12}$/.test(v);
// A job a one-shot runner with LABELS can take (not one that asks for a label it doesn't have, such as a GPU), and
// never one from a fork's pull request: a fork writes its own workflow file, so it could send outside code here.
const labelsFit = j => (j.labels || []).every(l => LABELS_LC.has(String(l).toLowerCase()));
const fits = j => j.kind === 'homelab' && !j.fromFork && labelsFit(j);
// GitHub, not this scheduler, picks which queued job a new runner takes. So while a fork's pull request has a job
// waiting that such a runner could take, its repository gets no runner at all: one started for another job could
// be handed the fork's job instead.
const forkRepos = queue => new Set((queue || []).filter(j => j.fromFork && j.kind === 'homelab' && labelsFit(j)
  && [...STARTABLE, 'pending', 'waiting'].includes(j.status)).map(j => j.repo));

class CIBroker {
  constructor(dataDir, { ci, adminToken = '', orgs = [], brokerToken = '', maxConcurrent, maxLoad, minFreeMb, apiUrl, fetch: fetchFn, clock = Date.now } = {}) {
    this.ci = ci;
    this.adminToken = String(adminToken || '').trim();
    // Per organization (ciOrgsFromEnv in lib/ci.js): its admin token and where it comes from.
    this.orgs = (Array.isArray(orgs) ? orgs : []).filter(o => o && typeof o.login === 'string' && o.login).map(o => ({
      login: o.login, token: String(o.adminToken || '').trim() || this.adminToken, setting: o.adminSetting || 'GITHUB_CI_ADMIN_TOKEN',
      fallback: !String(o.adminToken || '').trim() || o.adminFallback === true, name: o.adminName || `GITHUB_CI_ORG_ADMIN_TOKEN_${o.login.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`,
    }));
    this.orgErrors = {};           // organization (lower case) -> { error, at }: GitHub refused its admin token
    this.brokerHash = String(brokerToken || '').trim() ? sha256(String(brokerToken).trim()) : null;
    this.enabled = Boolean(ci && ci.enabled && this.adminToken && this.brokerHash);
    // Whoever holds this token is handed runner registrations, and it is checked on a path open to the internet.
    if (this.brokerHash && String(brokerToken).trim().length < 24) console.warn('[ci] CI_BROKER_TOKEN is short (under 24 characters): use a long random one, e.g. `openssl rand -hex 32`, here and on the runner machine.');
    const n = Number(maxConcurrent);
    this.max = maxConcurrent !== '' && maxConcurrent != null && Number.isFinite(n) ? Math.max(1, Math.min(50, Math.round(n))) : 16;
    const num = (v, def, lo, hi) => (v !== '' && v != null && Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Number(v))) : def);
    this.maxLoad = num(maxLoad, 12, 0.5, 500);
    this.minFreeMb = num(minFreeMb, 1536, 0, 1e6);
    this.apiUrl = String(apiUrl || 'https://api.github.com').replace(/\/+$/, '');
    this.fetch = fetchFn || ((...x) => fetch(...x));
    this.clock = clock;
    this.file = path.join(dataDir, 'ci-helpers.json');
    this.jit = new Map();          // helper id -> encoded JIT config (memory only, until claimed)
    this.waiters = new Set();      // broker long-polls
    this.brokerSeenAt = null;
    this.brokerInfo = null;        // { version, fallback, parked, load1, loadScope, cores, memFreeMb, at }
        this.ticking = null;
    this.helpers = [];
    this.backoff = {};             // repo -> { n, until }: runners of it failed to start
    if (!this.enabled) return;
    const saved = readObject(this.file, {});
    this.helpers = (Array.isArray(saved.helpers) ? saved.helpers : []).filter(h => h && idOk(h.id) && repoOk(h.repo)).slice(-200);
    // A config that was never claimed is gone with the restart: those runners can't start any more.
    for (const h of this.helpers) if (h.state === 'pending') Object.assign(h, { state: 'failed', result: 'server restarted before the runner machine picked it up', endedAt: this.clock(), cleanup: true });
  }

  why() {
    if (!this.ci || !this.ci.enabled) return 'GITHUB_CI_TOKEN is not set';
    if (!this.adminToken) return 'set GITHUB_CI_ADMIN_TOKEN (fine-grained, Administration: read and write) to schedule jobs';
    if (!this.brokerHash) return 'set CI_BROKER_TOKEN here and in the runner machine\'s gh-runner-broker';
    return null;
  }

  scrub(msg) {
    let out = String(msg);
    for (const t of [this.adminToken, ...this.orgs.map(o => o.token)]) if (t) out = out.split(t).join('***');
    return out;
  }

  // The organization a repository (owner/name) belongs to, or null for the account's own.
  orgOf(repo) {
    const o = String(repo || '').split('/')[0].toLowerCase();
    return this.orgs.find(x => x.login.toLowerCase() === o) || null;
  }
  save() { if (this.enabled) writeJsonAtomic(this.file, { v: 1, helpers: this.helpers }); }
  active() { return this.helpers.filter(h => ACTIVE.includes(h.state)); }

  // One-shot runners of `repo` whose job may still be listed in the queue: not started yet, or started after that
  // repository's job list was last fetched (`listedAt`) - also when the runner has finished since, so a short job
  // that ended before the next fetch doesn't get a second runner for its stale queue entry.
  holding(repo, listedAt) {
    return this.helpers.filter(h => h.repo === repo
      && ((h.state === 'pending' || h.state === 'claimed') || (h.busyAt && h.busyAt > (listedAt || 0)))).length;
  }

  listedAt(view, repo) {
    const r = (view.repos || []).find(x => x.repo === repo);
    return r ? r.listedAt || 0 : 0;
  }

  // A call with the admin token of `repo`'s owner: its organization's, else GITHUB_CI_ADMIN_TOKEN.
  async api(method, p, body, repo = null) {
    const org = this.orgOf(repo);
    let res;
    try {
      res = await this.fetch(`${this.apiUrl}${p}`, {
        method,
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'homelab-status-local-ci', Authorization: `Bearer ${org ? org.token : this.adminToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) { throw new Error(this.scrub(`GitHub not reachable: ${err.message}`)); }
    let data = null;
    try { data = await res.json(); } catch { /* empty (204) or not JSON */ }
    if (!res.ok && !(method === 'DELETE' && res.status === 404)) {
      const msg = data && typeof data.message === 'string' ? data.message.slice(0, 200) : '';
      const fix = org && `set ${org.name} to a fine-grained token with resource owner ${org.login} and "Administration: Read and write" on all its repositories`;
      const e = new Error(org && [401, 403, 404].includes(res.status)
        ? this.scrub(res.status === 401 ? `GitHub rejected ${org.setting} for ${org.login} (HTTP 401): ${fix}`
          : org.fallback ? `${org.name} is not set, and GitHub refused GITHUB_CI_ADMIN_TOKEN for ${org.login} (HTTP ${res.status}${msg ? `: ${msg}` : ''}): ${fix}`
            : `GitHub refused (HTTP ${res.status}${msg ? `: ${msg}` : ''}): ${org.name} needs "Administration: Read and write" on ${org.login}'s repositories`)
        : res.status === 403 || res.status === 404
        ? `GitHub refused (HTTP ${res.status}${msg ? `: ${msg}` : ''}): GITHUB_CI_ADMIN_TOKEN needs "Administration: Read and write" on this repository`
        : this.scrub(`GitHub answered HTTP ${res.status}${msg ? `: ${msg}` : ''}`));
      e.status = res.status;
      throw e;
    }
    return data;
  }

  freeSlot() {
    const used = new Set(this.active().map(h => h.slot));
    for (let s = SLOT_FIRST; s <= SLOT_LAST; s++) if (!used.has(s)) return s;
    return null;
  }

  // Registers a one-shot runner for `repo` and queues its config for the broker. Returns the helper (no config).
  async launch(repo, { reason = 'queue', job = null, by = null } = {}) {
    if (!this.enabled) throw Object.assign(new Error(`The CI scheduler is off: ${this.why()}`), { status: 400 });
    if (!repoOk(repo)) throw Object.assign(new Error('Bad repository'), { status: 400 });
    if (this.active().length >= this.max + EXTRA_MANUAL) throw Object.assign(new Error(`Already ${this.max + EXTRA_MANUAL} jobs starting or running: wait for one to finish`), { status: 409 });
    const slot = this.freeSlot();
    if (slot === null) throw Object.assign(new Error('No free runner slot'), { status: 409 });
    const id = `h${crypto.randomBytes(6).toString('hex')}`;
    const name = `jit-${repo.split('/')[1]}-${slot}-${id.slice(1, 7)}`.slice(0, 64);
    // In the list before the GitHub call, so a launch running at the same time sees its slot and its place
    // (claim() skips it until its config is there).
    const h = {
      id, repo, name, slot, runnerId: null, state: 'pending', reason, by,
      job: job ? { id: job.id, name: String(job.name || '').slice(0, 200), workflow: String(job.workflow || '').slice(0, 150), url: job.url || null, createdAt: job.createdAt || null } : null,
      createdAt: this.clock(), claimedAt: null, busyAt: null, endedAt: null, result: null,
    };
    this.helpers.push(h);
    let out;
    try {
      out = await this.api('POST', `/repos/${repo}/actions/runners/generate-jitconfig`, { name, runner_group_id: 1, labels: LABELS, work_folder: '_work' }, repo);
      if (!out || typeof out.encoded_jit_config !== 'string') throw new Error('GitHub sent no runner config');
    } catch (err) {
      this.helpers = this.helpers.filter(x => x !== h);
      const org = this.orgOf(repo);
      if (org && [401, 403, 404].includes(err.status)) this.orgErrors[org.login.toLowerCase()] = { error: err.message, at: this.clock() };
      throw err;
    }
    { const org = this.orgOf(repo); if (org) delete this.orgErrors[org.login.toLowerCase()]; }
    h.runnerId = out.runner && Number.isInteger(out.runner.id) ? out.runner.id : null;
    this.jit.set(id, out.encoded_jit_config);
    this.save();
    if (reason === 'manual') console.log(`[ci] Run now: ${name} for ${repo}${by ? ` (${by})` : ''}${h.job ? `, job "${h.job.name}"` : ''}`);
    this.wake();
    return { ...h };
  }

  // "Run now" for a queued job (its GitHub job id): straight away, past the limit.
  async promote(jobId, by) {
    const view = this.ci.view();
    const queue = (view.queue || []).filter(fits);
    const job = queue.find(j => j.id === Number(jobId));
    if (!job) throw Object.assign(new Error('That job is not waiting for the homelab runner any more'), { status: 404 });
    if (forkRepos(view.queue).has(job.repo)) throw Object.assign(new Error(`A fork's pull request has a job waiting for a homelab runner in ${job.repo.split('/')[1]}. Cancel that run on GitHub first, so the new runner can't be handed it.`), { status: 409 });
    if (this.holding(job.repo, this.listedAt(view, job.repo)) >= queue.filter(j => j.repo === job.repo && STARTABLE.includes(j.status)).length) {
      throw Object.assign(new Error(`A runner for ${job.repo.split('/')[1]} is already starting`), { status: 409 });
    }
    try {
      return await this.launch(job.repo, { reason: 'manual', job, by });
    } catch (err) {
      if (err.status === 401) err.status = 502;   // GitHub's 401 (a token), not this page's sign-in
      throw err;
    }
  }

  // After every Local CI poll, and when a job ends: follow the runners, clean up, then start the oldest jobs.
  tick() {
    if (!this.enabled) return Promise.resolve();
    if (this.ticking) return this.ticking;
    this.ticking = this.tickOnce().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  async tickOnce() {
    const now = this.clock();
    const view = this.ci.view();
    const runners = new Map((view.runners || []).map(r => [`${r.repo}|${r.name}`, r]));
    let changed = false;
    const end = (h, state, result, cleanup = false) => { Object.assign(h, { state, result, endedAt: now }); if (cleanup) h.cleanup = true; this.jit.delete(h.id); changed = true; };
    for (const h of this.active()) {
      const r = runners.get(`${h.repo}|${h.name}`);
      if (r && r.busy && h.state !== 'running') { h.state = 'running'; h.busyAt = h.busyAt || now; changed = true; }
      if (r && r.job && !h.ran) { h.ran = { name: String(r.job.name || '').slice(0, 200), url: r.job.url || null }; changed = true; }
      if (h.state === 'pending' && now - h.createdAt > UNCLAIMED_MS) end(h, 'failed', 'the runner machine did not pick it up (is gh-runner-broker running?)', true);
      else if (h.state === 'claimed' && now - (h.claimedAt || h.createdAt) > IDLE_MS) end(h, 'done', 'no job came (another runner took it)', true);
      else if (h.state === 'running' && !r) {
        // A one-shot runner unregisters itself when its job ends. Gone from two good runner lists of its repository
        // fetched over a minute after it started = it ended and the broker's report got lost: free its place.
        const info = (view.repos || []).find(x => x.repo === h.repo) || {};
        if (!info.runnersError && (info.listedAt || 0) > (h.busyAt || now) + 60e3 && info.listedAt !== h.missSeen) {
          h.missSeen = info.listedAt; h.missing = (h.missing || 0) + 1; changed = true;
          if (h.missing >= 2) end(h, 'done', 'finished (the runner machine did not report it)');
        } else if (now - (h.busyAt || now) > 6 * 3600e3) end(h, 'done', 'lost track of it after 6 h', true);
      }
    }
    for (const h of this.helpers.filter(x => x.cleanup)) {
      if (!h.runnerId) { delete h.cleanup; changed = true; continue; }
      try { await this.api('DELETE', `/repos/${h.repo}/actions/runners/${h.runnerId}`, null, h.repo); delete h.cleanup; changed = true; } catch (err) {
        h.cleanupTries = (h.cleanupTries || 0) + 1; changed = true;
        if (h.cleanupTries >= CLEANUP_TRIES || err.status === 403 || err.status === 404) { delete h.cleanup; h.result = `${h.result || ''} (its registration could not be removed: ${err.message.slice(0, 80)})`.trim(); }
        console.error(`[ci] Removing runner ${h.name}: ${err.message}`);
      }
    }
    // Oldest first across every repository, while fewer than `max` run and the machine has room.
    const room = this.room();
    if (!room.ok && room.why !== this.lastRoomWhy) console.log(`[ci] Holding the queue: ${room.why}`);
    this.lastRoomWhy = room.ok ? null : room.why;
    const waiting = (view.queue || []).filter(j => fits(j) && STARTABLE.includes(j.status)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const need = {};
    const forks = forkRepos(view.queue);
    for (const repo of forks) if (!(this.forkHeld ||= new Set()).has(repo)) console.warn(`[ci] Holding ${repo}: a fork's pull request has a job waiting for a homelab runner. Cancel that run (or approve nothing from it) to let the repository's jobs start again.`);
    this.forkHeld = forks;
    for (const j of waiting) {
      if (forks.has(j.repo)) continue;
      need[j.repo] = (need[j.repo] || 0) + 1;
      if (this.active().length >= this.max) break;
      if (this.holding(j.repo, this.listedAt(view, j.repo)) >= need[j.repo]) continue;
      if ((this.backoff[j.repo] || {}).until > now) continue;   // its runners failed to start just now
      // Each start adds load the 1-minute average won't show for a while: count runners not yet busy as one each.
      if (!this.room(this.active().filter(h => h.state !== 'running').length).ok) break;
      try { await this.launch(j.repo, { reason: 'queue', job: j }); } catch (err) {
        console.error(`[ci] Starting a runner for ${j.repo}: ${err.message}`);
        // An organization's token was refused: that repository waits (backing off) and the rest of the queue goes on.
        if (this.orgOf(j.repo) && [401, 403, 404].includes(err.status)) {
          const b = this.backoff[j.repo] || { n: 0 };
          b.n++; b.until = now + BACKOFF_MS[Math.min(b.n, BACKOFF_MS.length) - 1];
          this.backoff[j.repo] = b;
          continue;
        }
        break;
      }
    }
    const done = this.helpers.filter(h => !ACTIVE.includes(h.state) && !h.cleanup);
    if (done.length > KEEP_DONE) { const drop = new Set(done.slice(0, done.length - KEEP_DONE).map(h => h.id)); this.helpers = this.helpers.filter(h => !drop.has(h.id)); changed = true; }
    if (changed) this.save();
  }

  // ------------------------------------------------------------ the runner machine's broker
  brokerFrom(req) {
    if (!this.brokerHash) return false;
    const header = String(req.headers.authorization || '');
    return header.startsWith('Bearer ') && crypto.timingSafeEqual(sha256(header.slice(7).trim()), this.brokerHash);
  }

  wake() { for (const w of this.waiters) w(); this.waiters.clear(); }

  noteBroker(body) {
    this.brokerSeenAt = this.clock();
    if (body && typeof body === 'object') {
      const n = (v, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= hi ? v : null);
      this.brokerInfo = {
        version: typeof body.version === 'string' ? body.version.slice(0, 20) : null,
        fallback: body.fallback === true,
        parked: Number.isInteger(body.parked) ? body.parked : null,
        load1: n(body.load1, 10000), loadScope: ['own', 'host'].includes(body.loadScope) ? body.loadScope : null, cores: n(body.cores, 4096), memFreeMb: n(body.memFreeMb, 1e7), swapFreeMb: n(body.swapFreeMb, 1e7), at: this.clock(),
      };
    }
  }

  // May another job start? `starting` = runners started but not busy yet (their load isn't in load1 yet). Without
  // fresh numbers from the broker (under 2 minutes old) only the job limit applies.
  room(starting = 0) {
    const b = this.brokerInfo;
    if (!b || this.clock() - (b.at || 0) > 120e3) return { ok: true };
    if (b.load1 != null && b.load1 + starting >= this.maxLoad) return { ok: false, why: `load ${b.load1.toFixed(1)}${starting ? ` + ${starting} starting` : ''} ≥ ${this.maxLoad}` };
    // Swap counts too: swapping slows jobs down, but that shows in the load; this only guards against running out.
    const free = b.memFreeMb == null ? null : b.memFreeMb + (b.swapFreeMb || 0);
    if (free != null && free < this.minFreeMb) return { ok: false, why: `only ${Math.round(free)} MB memory + swap free (< ${this.minFreeMb})` };
    return { ok: true };
  }

  // Long-poll: the configs of runners waiting to start (each handed out once). `schedule: true` tells the broker to
  // park the always-on runners while they are idle.
  async claim(body, waitMs) {
    this.noteBroker(body);
    const take = () => {
      const out = [];
      for (const h of this.helpers) {
        if (h.state !== 'pending' || !this.jit.has(h.id)) continue;
        out.push({ id: h.id, repo: h.repo, name: h.name, slot: h.slot, jit: this.jit.get(h.id) });
        this.jit.delete(h.id);
        h.state = 'claimed'; h.claimedAt = this.clock();
      }
      if (out.length) this.save();
      return out;
    };
    let got = take();
    if (!got.length && waitMs > 0) {
      await new Promise(resolve => {
        const done = () => { clearTimeout(t); resolve(); };
        const t = setTimeout(() => { this.waiters.delete(done); resolve(); }, waitMs);
        this.waiters.add(done);
      });
      got = take();
    }
    return { helpers: got, schedule: true, max: this.max };
  }

  // The broker's long-poll closed before the answer went out: hand those configs out again next time.
  unclaim(list) {
    for (const x of list || []) {
      const h = this.helpers.find(y => y.id === x.id);
      if (h && h.state === 'claimed') { h.state = 'pending'; h.claimedAt = null; this.jit.set(h.id, x.jit); }
    }
    this.save();
  }

  // The broker says a runner got its job, ended, or could not start. A job ending frees a place: start the next.
  report(body) {
    this.noteBroker(null);
    const h = this.helpers.find(x => x.id === (body && body.id));
    if (!h) return { ok: false };
    const state = String(body.state || '');
    const result = typeof body.result === 'string' ? body.result.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200) : null;
    if (state === 'running' && ['pending', 'claimed'].includes(h.state)) { h.state = 'running'; h.busyAt = this.clock(); delete this.backoff[h.repo]; }
    else if (['done', 'failed', 'idle'].includes(state) && ACTIVE.includes(h.state)) {
      h.state = state === 'failed' ? 'failed' : 'done';
      h.result = result || (state === 'idle' ? 'no job came (another runner took it)' : state === 'failed' ? 'could not start' : 'finished');
      h.endedAt = this.clock();
      if (state !== 'done') h.cleanup = true;   // its registration may still exist
      if (state === 'failed') {   // don't start the next one for this repository straight away
        const b = this.backoff[h.repo] || { n: 0 };
        b.n++; b.until = this.clock() + BACKOFF_MS[Math.min(b.n, BACKOFF_MS.length) - 1];
        this.backoff[h.repo] = b;
      }
      this.save();
      // Fresh queue first (rate-limit friendly: at most one extra poll per 15 s), then the next jobs.
      setImmediate(() => this.ci.pollSoon().then(() => this.tick()).catch(err => console.error('[ci] scheduler:', this.scrub(err.message))));
      return { ok: true };
    } else return { ok: true };
    this.save();
    return { ok: true };
  }

  view() {
    const now = this.clock();
    const active = this.active();
    return {
      enabled: this.enabled, reason: this.why(), max: this.max, maxLoad: this.maxLoad, minFreeMb: this.minFreeMb,
      held: this.enabled && !this.room().ok ? this.room().why : null,
      machine: this.brokerInfo && now - (this.brokerInfo.at || 0) < 120e3 ? { load1: this.brokerInfo.load1, loadScope: this.brokerInfo.loadScope, cores: this.brokerInfo.cores, memFreeMb: this.brokerInfo.memFreeMb, swapFreeMb: this.brokerInfo.swapFreeMb } : null,
      running: active.filter(h => h.state === 'running').length, starting: active.length - active.filter(h => h.state === 'running').length,
      broker: this.brokerSeenAt ? { seenAt: this.brokerSeenAt, online: now - this.brokerSeenAt < 90e3, ...(this.brokerInfo || {}) } : null,
      helpers: this.helpers.slice().reverse().map(({ cleanup, ...h }) => h),
      orgs: this.orgs.map(o => {
        const e = this.orgErrors[o.login.toLowerCase()];
        return { org: o.login, tokenSetting: o.fallback ? 'GITHUB_CI_ADMIN_TOKEN' : o.name, ownSetting: o.name, fallback: o.fallback, error: e ? e.error : null, errorAt: e ? e.at : null };
      }),
    };
  }
}

module.exports = { CIBroker, LABELS, fits };
