'use strict';
// Local CI (read-only): GitHub Actions runners, running and queued jobs, recent jobs and stats for every
// non-archived repository the token can see. When GITHUB_CI_TOKEN is set, this server polls the GitHub REST API
// every GITHUB_CI_POLL_MS (60 s): per repository the self-hosted runners and the newest workflow runs, and the jobs
// of runs that are still going. Completed jobs are fetched once per run attempt and kept in DATA_DIR/ci.json, so
// the stats build up over time and completed runs are never fetched again.
//
// Rate limits: every request sends If-None-Match with the ETag of the last answer for that URL, and GitHub doesn't
// count a 304 against the 5,000 requests/hour. A 403/429 rate-limit answer (or fewer than SOFT_FLOOR requests left)
// stops polling until GitHub's reset time (or Retry-After), and the page shows "rate limited until ...".
//
// Only the app that runs polls: on the um-ha pair that is the primary (the replica's app is stopped; it gets
// ci.json with the rest of the data folder).
//
// Organizations (GITHUB_CI_ORGS, comma-separated logins): their repositories are listed with /orgs/{org}/repos and
// polled like the account's own. A fine-grained token covers one owner, so each organization has its own read token
// GITHUB_CI_ORG_TOKEN_<ORG> (the login upper-cased, anything not A-Z/0-9 turned into _; e.g. GITHUB_CI_ORG_TOKEN_MY_ORG
// for my-org), and GITHUB_CI_TOKEN stands in while that is unset (a classic token may see the organization; a
// fine-grained one sees at most its public repositories). Problems with an organization's token are reported for that
// organization only: the account's own repositories keep working.
//
// The tokens live only in the environment: they are never written to ci.json, logged, or returned.
const path = require('path');
const { readCapped, friendlyError } = require('./peers');
const { readObject, writeJsonAtomic } = require('./store');

const DEFAULT_POLL_MS = 60e3;
const MIN_POLL_MS = 30e3;
const START_DELAY_MS = 15e3;          // a test boot (um-update) that lives a few seconds never polls
const REPOS_EVERY_MS = 10 * 60e3;     // new repositories show up within 10 minutes
const TIMEOUT_MS = 15e3;
const MAX_BODY = 5 * 1024 * 1024;
const RUNS_PER_REPO = 30;
const MAX_HISTORY_FETCHES = 40;       // jobs of completed runs fetched per poll (a first start spreads over a few)
const HISTORY_DAYS = 14;
const KEEP_MS = 35 * 864e5;
const MAX_HISTORY = 10000;
const MAX_REPOS = 200;
const SOFT_FLOOR = 200;               // stop before the hourly limit runs out, until it resets
const CONCURRENCY = 4;
const RECENT = 50;
const QUEUED = ['queued', 'waiting', 'pending', 'requested'];
const SETTING = 'GITHUB_CI_TOKEN';
const ADMIN_SETTING = 'GITHUB_CI_ADMIN_TOKEN';
const MAX_ORGS = 20;
const SCHEDULES_EVERY_MS = 60 * 60e3;  // scheduled workflows (Schedule tab): re-read hourly; unchanged files are 304s
const MAX_WORKFLOWS = 50;              // per repository

const pollMsFrom = v => Math.max(MIN_POLL_MS, Number(v) || DEFAULT_POLL_MS);

// ------------------------------------------------------------ organizations (GITHUB_CI_ORGS)
// GitHub logins: letters, digits and single hyphens, at most 39 characters.
const orgLoginOk = v => typeof v === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(v);
// The part of an organization's setting names after the prefix: my-org -> MY_ORG.
const orgKey = login => String(login).toUpperCase().replace(/[^A-Z0-9]/g, '_');
const orgSettings = login => ({ token: `GITHUB_CI_ORG_TOKEN_${orgKey(login)}`, admin: `GITHUB_CI_ORG_ADMIN_TOKEN_${orgKey(login)}` });

// The organizations in GITHUB_CI_ORGS with their tokens, from the environment: [{ login, token, tokenSetting,
// tokenFallback, adminToken, adminSetting, adminFallback }] (an unset token falls back to the account's own:
// GITHUB_CI_TOKEN / GITHUB_CI_ADMIN_TOKEN). Bad and repeated logins are left out and named in `skipped`.
function ciOrgsFromEnv(env = process.env) {
  const out = [];
  const skipped = [];
  const seen = new Set();
  const own = k => String(env[k] || '').trim();
  for (const raw of String(env.GITHUB_CI_ORGS || '').split(',').map(x => x.trim()).filter(Boolean)) {
    if (!orgLoginOk(raw) || seen.has(raw.toLowerCase()) || out.length >= MAX_ORGS) { skipped.push(raw.slice(0, 60)); continue; }
    seen.add(raw.toLowerCase());
    const s = orgSettings(raw);
    const token = own(s.token), adminToken = own(s.admin);
    out.push({
      login: raw,
      token: token || own(SETTING), tokenSetting: token ? s.token : SETTING, tokenFallback: !token, tokenName: s.token,
      adminToken: adminToken || own(ADMIN_SETTING), adminSetting: adminToken ? s.admin : ADMIN_SETTING, adminFallback: !adminToken, adminName: s.admin,
    });
  }
  return { orgs: out, skipped };
}

// ------------------------------------------------------------ cleaning: known fields only, typed and clamped
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const text = (v, max) => (typeof v === 'string' && v ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max) : null);
const int = v => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
const time = v => { if (typeof v !== 'string' || v.length > 40) return null; const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
// Links go to github.com only (the page renders them as <a href>).
const ghUrl = v => (typeof v === 'string' && /^https:\/\/github\.com\/[\w.\-/%?=&#]+$/.test(v) && v.length < 400 ? v : null);
const repoName = v => (typeof v === 'string' && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(v) ? v : null);

function cleanRepo(r) {
  r = obj(r);
  const full = r && repoName(r.full_name);
  if (!full) return null;
  return { full, owner: full.split('/')[0], name: text(r.name, 100) || full.split('/')[1], private: r.private === true, archived: r.archived === true, url: ghUrl(r.html_url) };
}

function cleanRunner(r) {
  r = obj(r);
  if (!r || int(r.id) === null) return null;
  return {
    id: r.id, name: text(r.name, 100) || `runner ${r.id}`, os: text(r.os, 30),
    status: r.status === 'online' ? 'online' : 'offline', busy: r.busy === true,
    labels: list(r.labels, 20).map(l => text(obj(l) && l.name, 50)).filter(Boolean),
  };
}

function cleanRun(r) {
  r = obj(r);
  if (!r || int(r.id) === null) return null;
  const pr = list(r.pull_requests, 5).map(obj).find(p => p && int(p.number) !== null);
  return {
    id: r.id, attempt: int(r.run_attempt) || 1, workflow: text(r.name, 150), title: text(r.display_title, 200),
    branch: text(r.head_branch, 150), event: text(r.event, 40), pr: pr ? pr.number : null,
    status: text(r.status, 30), conclusion: text(r.conclusion, 30),
    createdAt: time(r.created_at), updatedAt: time(r.updated_at), url: ghUrl(r.html_url),
    // A pull request from a fork: its workflow file comes from the fork, so it could ask for any runner. The
    // scheduler never starts a runner for these (see lib/cibroker.js).
    fromFork: Boolean(obj(r.head_repository) && obj(r.repository) && r.head_repository.full_name !== r.repository.full_name),
  };
}

// Which kind of runner a job ran (or waits) on. Self-hosted runners are the ones the repo lists, or carry the
// self-hosted / homelab labels (or dependabot: Dependabot on self-hosted runners asks for that label, which
// GitHub's own runners don't have); GitHub's own are in the "GitHub Actions" runner group.
function runnerKind(job, ownNames) {
  const labels = job.labels || [];
  if (!job.runner && job.conclusion === 'skipped') return 'none'; // never ran anywhere
  if (job.runner) {
    if (ownNames && ownNames.has(job.runner)) return 'homelab';
    if (job.runnerGroup === 'GitHub Actions' || /^GitHub Actions( \d+)?$/i.test(job.runner)) return 'github';
    if (selfHostedLabels(labels)) return 'homelab';
    return job.runnerGroup ? 'homelab' : 'github';
  }
  return selfHostedLabels(labels) ? 'homelab' : 'github';
}
const selfHostedLabels = labels => ['self-hosted', 'homelab', 'dependabot'].some(l => labels.includes(l));

function cleanJob(j, run, repo, ownNames) {
  j = obj(j);
  if (!j || int(j.id) === null) return null;
  const job = {
    id: j.id, runId: run.id, attempt: int(j.run_attempt) || run.attempt, repo,
    workflow: text(j.workflow_name, 150) || run.workflow, name: text(j.name, 200) || `job ${j.id}`,
    branch: run.branch || text(j.head_branch, 150), event: run.event, pr: run.pr,
    status: text(j.status, 30), conclusion: text(j.conclusion, 30),
    createdAt: time(j.created_at) || run.createdAt, startedAt: time(j.started_at), completedAt: time(j.completed_at),
    runner: text(j.runner_name, 100), runnerGroup: text(j.runner_group_name, 100),
    labels: list(j.labels, 10).map(l => text(l, 50)).filter(Boolean),
    url: ghUrl(j.html_url) || run.url,
    ...(run.fromFork ? { fromFork: true } : {}),
  };
  job.kind = runnerKind(job, ownNames);
  // Steps, for the progress bar of a running job: how many are done and which one runs now.
  const steps = list(j.steps, 200).map(obj).filter(Boolean);
  if (steps.length && job.status !== 'completed') {
    job.stepsTotal = steps.length;
    job.stepsDone = steps.filter(x => x.status === 'completed').length;
    const cur = steps.find(x => x.status === 'in_progress');
    job.step = cur ? text(cur.name, 120) : null;
  }
  return job;
}

// ------------------------------------------------------------ scheduled workflows (the Schedule tab)
// The cron lines under "on: schedule" in a workflow file. Not a YAML parser: it reads the block forms GitHub's docs
// use ("on:\n  schedule:\n    - cron: '30 5 * * 1'") and flow forms ("on: { schedule: [ { cron: '0 0 * * *' } ] }").
function workflowCrons(src) {
  const lines = String(src || '').replace(/\r/g, '').split('\n');
  const out = [];
  const grab = t => { for (const m of t.matchAll(/cron\s*:\s*(?:(['"])(.*?)\1|([^'",}\]\s][^'",}\]]*))/g)) out.push((m[2] ?? m[3]).trim()); };
  const ON = /^(?:on|"on"|'on'|true)\s*:/;
  let onIndent = null, schedIndent = null;
  for (const line of lines) {
    const raw = line.replace(/\s+#.*$/, '').replace(/^#.*$/, '');
    if (!raw.trim()) continue;
    const ind = raw.match(/^ */)[0].length;
    const t = raw.trim();
    if (onIndent === null) {
      if (ind === 0 && ON.test(t)) {
        onIndent = 0;
        const rest = t.replace(ON, '').trim();
        if (rest) { if (/schedule/.test(rest)) grab(rest); break; }   // on: push / on: [push] / on: { schedule: [...] }
      }
      continue;
    }
    if (ind <= onIndent) break;                                     // the "on:" block ended
    // a list may sit at the same indent as its key ("schedule:\n- cron: ..."): only a less indented line, or another key, ends it
    if (schedIndent !== null && (ind < schedIndent || (ind === schedIndent && !t.startsWith('-')))) schedIndent = null;
    if (schedIndent === null) {
      if (/^schedule\s*:/.test(t)) {
        const rest = t.replace(/^schedule\s*:/, '').trim();
        if (rest) grab(rest); else schedIndent = ind;
      }
      continue;
    }
    grab(t);
  }
  return [...new Set(out)].filter(c => c.split(/\s+/).length === 5 && c.length <= 100).slice(0, 20);
}

function cleanScheduledRun(r) {
  r = obj(r);
  if (!r || int(r.id) === null) return null;
  const t = time(r.run_started_at) || time(r.created_at);
  return { id: r.id, t, end: r.status === 'completed' ? time(r.updated_at) : null, status: text(r.status, 30), conclusion: text(r.conclusion, 30), url: ghUrl(r.html_url) };
}

// ------------------------------------------------------------ progress of a running job
// From how long the same job (repository + workflow + job name) took in its last finished runs (the median of up to
// 10 that passed), else from the share of its steps that are done. Never 100 % while it runs.
function jobProgress(j, history, now) {
  if (j.status !== 'in_progress' || !j.startedAt) return null;
  const elapsed = Math.max(0, (now - j.startedAt) / 1000);
  const same = [];
  for (let i = history.length - 1; i >= 0 && same.length < 10; i--) {
    const h = history[i];
    if (h.repo === j.repo && h.name === j.name && h.workflow === j.workflow && h.conclusion === 'success') { const d = durSec(h); if (d > 0) same.push(d); }
  }
  const step = j.step || null, steps = j.stepsTotal ? { done: j.stepsDone || 0, total: j.stepsTotal } : null;
  if (same.length) {
    same.sort((a, b) => a - b);
    const typical = same[Math.floor(same.length / 2)];
    const pct = Math.min(99, (elapsed / typical) * 100);
    return { pct: Math.round(pct), basis: 'time', typicalSec: round1(typical), leftSec: Math.max(0, round1(typical - elapsed)), over: elapsed > typical, step, steps };
  }
  if (steps) return { pct: Math.min(99, Math.round((steps.done / steps.total) * 100)), basis: 'steps', typicalSec: null, leftSec: null, over: false, step, steps };
  return null;
}

// ------------------------------------------------------------ stats (pure; also used by tests and the MCP tool)
const FAILED = ['failure', 'timed_out', 'startup_failure'];
// Days are calendar days in a time zone (GITHUB_CI_TIMEZONE, else TZ, else UTC), so "today" matches the owner's clock.
const zoneOk = z => { try { new Intl.DateTimeFormat('en-CA', { timeZone: z }); return true; } catch { return false; } };
const zoneFrom = z => (z && zoneOk(String(z).trim()) ? String(z).trim() : 'UTC');
const dayFmt = new Map();
const dayKey = (t, zone = 'UTC') => {
  if (!dayFmt.has(zone)) dayFmt.set(zone, new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }));
  return dayFmt.get(zone).format(new Date(t)); // en-CA formats as YYYY-MM-DD
};
// Epoch ms of local midnight starting day `key` (YYYY-MM-DD) in `zone`; correct across DST changes.
function zoneMidnight(key, zone) {
  const [y, m, d] = key.split('-').map(Number);
  let t = Date.UTC(y, m - 1, d);
  for (let i = 0; i < 2; i++) { // two passes settle the offset, even on a DST-change day
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(t)).map(x => [x.type, x.value]));
    const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    t -= asUtc - Date.UTC(y, m - 1, d);
  }
  return t;
}
const shiftKey = (key, n) => { const [y, m, d] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const durSec = j => (j.startedAt && j.completedAt && j.completedAt >= j.startedAt ? (j.completedAt - j.startedAt) / 1000 : 0);
const queueSec = j => (j.startedAt && j.createdAt ? Math.max(0, (j.startedAt - j.createdAt) / 1000) : null);
const round1 = n => Math.round(n * 10) / 10;

// Jobs and job-minutes per repository and per day (in `zone`) for the last `days` days, the pass rate (passed / (passed +
// failed); cancelled, skipped and neutral jobs don't count either way), the average queue wait, and homelab vs
// GitHub-hosted minutes. Skipped jobs never ran, so they are left out entirely.
function computeStats(history, now, days = HISTORY_DAYS, zone = 'UTC') {
  zone = zoneFrom(zone);
  const firstDay = shiftKey(dayKey(now, zone), -(days - 1));
  const from = zoneMidnight(firstDay, zone);
  const blank = () => ({ jobs: 0, minutes: 0, passed: 0, failed: 0, cancelled: 0, homelabMinutes: 0, githubMinutes: 0, queueSum: 0, queueN: 0 });
  const total = blank();
  const byRepo = new Map();
  const byDay = new Map();
  for (let i = 0; i < days; i++) byDay.set(shiftKey(firstDay, i), blank());
  for (const j of history) {
    if (!j.completedAt || j.completedAt < from || j.completedAt > now + 864e5 || j.conclusion === 'skipped') continue;
    const min = durSec(j) / 60;
    const q = queueSec(j);
    const day = byDay.get(dayKey(j.completedAt, zone));
    if (!byRepo.has(j.repo)) byRepo.set(j.repo, blank());
    for (const b of [total, byRepo.get(j.repo), day].filter(Boolean)) {
      b.jobs++;
      b.minutes += min;
      if (j.conclusion === 'success') b.passed++;
      else if (FAILED.includes(j.conclusion)) b.failed++;
      else if (j.conclusion === 'cancelled') b.cancelled++;
      if (j.kind === 'homelab') b.homelabMinutes += min; else b.githubMinutes += min;
      if (q !== null) { b.queueSum += q; b.queueN++; }
    }
  }
  const out = b => ({
    jobs: b.jobs, minutes: round1(b.minutes), passed: b.passed, failed: b.failed, cancelled: b.cancelled,
    passRate: b.passed + b.failed ? round1((b.passed / (b.passed + b.failed)) * 100) : null,
    avgQueueSec: b.queueN ? round1(b.queueSum / b.queueN) : null,
    homelabMinutes: round1(b.homelabMinutes), githubMinutes: round1(b.githubMinutes),
  });
  return {
    days, from, timeZone: zone, totals: out(total),
    byRepo: [...byRepo].map(([repo, b]) => ({ repo, ...out(b) })).sort((a, b) => b.minutes - a.minutes || b.jobs - a.jobs || a.repo.localeCompare(b.repo)),
    byDay: [...byDay].map(([day, b]) => ({ day, ...out(b) })),
  };
}

class RateLimited extends Error {}

class LocalCI {
  constructor(dataDir, { token = '', orgs = [], pollMs, apiUrl, runnerCt, timeZone, fetch: fetchFn, clock = Date.now, startDelayMs = START_DELAY_MS } = {}) {
    this.token = String(token || '').trim();
    this.enabled = Boolean(this.token);
    // Whose repositories are polled, and with which token: the account (GITHUB_CI_TOKEN) and each organization
    // (ciOrgsFromEnv). orgState: per organization (lower-case login) the last listing's error or note.
    this.user = { kind: 'user', login: null, token: this.token, setting: SETTING };
    this.orgs = (Array.isArray(orgs) ? orgs : []).filter(o => o && orgLoginOk(o.login)).slice(0, MAX_ORGS).map(o => ({
      kind: 'org', login: o.login, token: String(o.token || '').trim(), setting: o.tokenSetting || SETTING,
      fallback: o.tokenFallback !== false && (o.tokenSetting || SETTING) === SETTING, name: o.tokenName || orgSettings(o.login).token,
    }));
    this.orgState = {};
    this.pollMs = pollMsFrom(pollMs);
    this.apiUrl = String(apiUrl || 'https://api.github.com').replace(/\/+$/, '');
    this.runnerCt = String(runnerCt || 'gh-runner').trim().slice(0, 100);
    this.timeZone = zoneFrom(timeZone);
    this.file = path.join(dataDir, 'ci.json');
    this.fetch = fetchFn || ((...a) => fetch(...a));
    this.clock = clock;
    this.startDelayMs = startDelayMs;
    this.cache = new Map();   // url -> { etag, body, used }: in memory only (a 304 needs the body it stands for)
    this.timer = null;
    this.stopped = true;
    this.polling = null;
    this.repos = [];          // cleaned, not archived
    this.reposAt = 0;
    this.repoState = {};      // full -> { runners, runnersError, runs, active: [jobs], error, checkedAt }
    this.history = [];        // completed jobs
    this.done = {};           // "runId:attempt" -> completedAt: jobs already stored, never fetched again
    this.rate = null;         // { limit, remaining, reset }
    this.limitedUntil = 0;
    this.error = null;
    this.polledAt = null;
    this.lastCalls = null;    // { made, notModified } in the last poll
    this.onPoll = null;       // set by server.js: extra runners for the queue (lib/cibroker.js)
    this.schedules = {};      // full -> { workflows: [{ id, name, path, state, url, crons, runs }], error, checkedAt }
    this.schedulesAt = 0;
    if (!this.enabled) return;
    const saved = readObject(this.file, {});
    this.schedules = obj(saved.schedules) || {};
    this.schedulesAt = typeof saved.schedulesAt === 'number' ? saved.schedulesAt : 0;
    this.history = list(saved.history, MAX_HISTORY).map(obj).filter(j => j && int(j.id) !== null && repoName(j.repo));
    this.done = obj(saved.done) || {};
    for (const r of list(saved.repos, MAX_REPOS * (1 + this.orgs.length))) { const c = obj(r) && repoName(r.full) ? r : null; if (c) this.repos.push(c); }
    this.repoState = obj(saved.repoState) || {};
    this.polledAt = typeof saved.polledAt === 'number' ? saved.polledAt : null;
  }

  start() {
    if (!this.enabled) return;
    this.stopped = false;
    this.schedule(this.startDelayMs);
    console.log(`[ci] Local CI: polling GitHub every ${Math.round(this.pollMs / 1000)} s`);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  schedule(delay) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.poll().catch(err => console.error('[ci]', this.scrub(err.message))).finally(() => {
        const wait = this.limitedUntil - this.clock();
        this.schedule(Math.max(this.pollMs, wait > 0 ? wait + 1000 : 0));
      });
    }, delay);
    if (this.timer.unref) this.timer.unref();
  }

  scrub(msg) {
    let out = String(msg);
    for (const t of [this.token, ...this.orgs.map(o => o.token)]) if (t) out = out.split(t).join('***');
    return out;
  }

  // The account or organization a repository (owner/name) belongs to: its token and setting name.
  ownerOf(full) {
    const o = String(full || '').split('/')[0].toLowerCase();
    return this.orgs.find(x => x.login.toLowerCase() === o) || this.user;
  }

  orgStateOf(org) {
    const k = org.login.toLowerCase();
    return this.orgState[k] || (this.orgState[k] = { error: null, note: null, repos: null, listedAt: null, refused: false });
  }

  // One GET with If-None-Match, with the token of `who` (the account, or an organization from ownerOf). 304 = the
  // cached body (free). Throws RateLimited (and sets limitedUntil).
  async gh(p, stats, who = this.user) {
    const url = `${this.apiUrl}${p}`;
    const cached = this.cache.get(url);
    const headers = {
      Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'homelab-status-local-ci',
      Authorization: `Bearer ${who.token}`,
    };
    if (cached && cached.etag) headers['If-None-Match'] = cached.etag;
    let res;
    try {
      res = await this.fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      throw new Error(friendlyError(err, 'GITHUB_API_URL', TIMEOUT_MS));
    }
    const h = k => res.headers.get(k);
    const limit = Number(h('x-ratelimit-limit')), remaining = Number(h('x-ratelimit-remaining')), reset = Number(h('x-ratelimit-reset'));
    if (h('x-ratelimit-remaining') !== null && Number.isFinite(remaining)) this.rate = { limit: Number.isFinite(limit) ? limit : null, remaining, reset: Number.isFinite(reset) ? reset * 1000 : null };
    if (res.status === 304 && cached) {
      if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
      stats.notModified++;
      cached.used = this.clock();
      return cached.body;
    }
    stats.made++;
    const raw = await readCapped(res, MAX_BODY);
    let body = null;
    try { body = JSON.parse(raw); } catch { /* not JSON */ }
    const msg = (obj(body) && text(body.message, 200)) || '';
    if (res.status === 429 || (res.status === 403 && (remaining === 0 || /rate limit/i.test(msg)))) {
      const after = Number(h('retry-after'));
      const until = Number.isFinite(after) && after > 0 ? this.clock() + after * 1000
        : this.rate && this.rate.reset && this.rate.reset > this.clock() ? this.rate.reset : this.clock() + 60e3;
      this.limitedUntil = Math.max(this.limitedUntil, until);
      throw new RateLimited(`GitHub rate limit reached (${/secondary/i.test(msg) ? 'secondary limit' : `HTTP ${res.status}`})`);
    }
    if (res.status === 401 && who.kind === 'org') {
      // Only this organization stops (its other repositories are skipped until it is listed again).
      const e = new Error(`GitHub rejected ${who.setting} for ${who.login} (HTTP 401) - ${orgFix(who)}`);
      e.status = 401;
      Object.assign(this.orgStateOf(who), { refused: true, error: e.message, note: null });
      throw e;
    }
    if (res.status === 401) { const e = new Error(`GitHub rejected the token (HTTP 401) - check ${SETTING}`); e.fatal = true; throw e; }
    if (!res.ok) {
      const e = new Error(res.status === 403 || res.status === 404 ? `HTTP ${res.status}${msg ? `: ${msg}` : ''}` : `GitHub answered HTTP ${res.status}`);
      e.status = res.status;
      throw e;
    }
    if (body === null) throw new Error('GitHub answered with something that is not JSON');
    const etag = h('etag');
    if (etag) this.cache.set(url, { etag, body, used: this.clock() });
    if (this.rate && this.rate.remaining < SOFT_FLOOR && this.rate.reset > this.clock()) this.limitedUntil = Math.max(this.limitedUntil, this.rate.reset);
    return body;
  }

  async listRepos(stats) {
    const out = [];
    for (let page = 1; page <= Math.ceil(MAX_REPOS / 100); page++) {
      const body = await this.gh(`/user/repos?affiliation=owner&per_page=100&sort=full_name&page=${page}`, stats);
      const items = list(body, 100);
      for (const r of items) { const c = cleanRepo(r); if (c && !c.archived) out.push(c); }
      if (items.length < 100) break;
    }
    return out.slice(0, MAX_REPOS);
  }

  // An organization's repositories (not archived), with its own token.
  async listOrgRepos(org, stats) {
    const out = [];
    for (let page = 1; page <= Math.ceil(MAX_REPOS / 100); page++) {
      const body = await this.gh(`/orgs/${encodeURIComponent(org.login)}/repos?type=all&per_page=100&sort=full_name&page=${page}`, stats, org);
      const items = list(body, 100);
      for (const r of items) { const c = cleanRepo(r); if (c && !c.archived && c.owner.toLowerCase() === org.login.toLowerCase()) out.push(c); }
      if (items.length < 100) break;
    }
    return out.slice(0, MAX_REPOS);
  }

  // Every organization's repositories. One that can't be listed keeps the repositories it had and says why, in
  // plain words; the others (and the account's own) are not held up. A rate limit stops the whole poll as usual.
  async listAllOrgRepos(stats) {
    const out = [];
    for (const org of this.orgs) {
      const os = this.orgStateOf(org);
      const before = this.repos.filter(r => this.ownerOf(r.full) === org);
      if (!org.token) {
        Object.assign(os, { error: `No token for ${org.login}: set ${org.name} (${orgFix(org).replace(/^set \S+ to /, '')})`, note: null, refused: true });
        out.push(...before);
        continue;
      }
      try {
        const repos = await this.listOrgRepos(org, stats);
        Object.assign(os, {
          error: null, refused: false, repos: repos.length, listedAt: this.clock(),
          note: org.fallback ? `${org.name} is not set: using ${SETTING} for ${org.login}, which may see only its public repositories and no runners (${repos.length} repositor${repos.length === 1 ? 'y' : 'ies'} found)` : null,
        });
        out.push(...repos);
      } catch (err) {
        if (err instanceof RateLimited) throw err;
        const s = err.status;
        os.error = s === 401 ? this.scrub(err.message).slice(0, 300)
          : s === 403 || s === 404 ? (org.fallback
            ? `${org.name} is not set, and ${SETTING} can't list ${org.login}'s repositories (HTTP ${s}): ${orgFix(org)}`
            : `GitHub refused to list ${org.login}'s repositories with ${org.name} (HTTP ${s}; is the organization name right?): ${orgFix(org)}`)
          : `Can't list ${org.login}'s repositories: ${this.scrub(err.message).slice(0, 200)}`;
        os.note = null;
        out.push(...before);
      }
    }
    return out;
  }

  // One poll: repositories (every 10 min), then per repository the runners, the newest runs, the jobs of runs still
  // going, and (once per run attempt) the jobs of runs that finished.
  poll() {
    if (!this.enabled) return Promise.resolve();
    if (this.polling) return this.polling;
    this.polling = this.pollOnce().finally(() => { this.polling = null; });
    return this.polling;
  }

  // An extra poll soon after a job ended (the scheduler wants the fresh queue), at most one every 15 s.
  pollSoon() {
    if (!this.enabled || this.stopped || this.clock() - (this.extraPollAt || 0) < 15e3) return Promise.resolve();
    this.extraPollAt = this.clock();
    return this.poll();
  }

  async pollOnce() {
    const now = this.clock();
    if (this.limitedUntil > now) return;
    const stats = { made: 0, notModified: 0 };
    let historyBudget = MAX_HISTORY_FETCHES;
    try {
      if (!this.repos.length || !this.reposAt || now - this.reposAt >= REPOS_EVERY_MS) {
        const own = await this.listRepos(stats);
        const orgRepos = this.orgs.length ? await this.listAllOrgRepos(stats) : [];
        const seen = new Set(own.map(r => r.full));
        this.repos = [...own, ...orgRepos.filter(r => !seen.has(r.full) && seen.add(r.full))];
        this.reposAt = now;
        const keep = new Set(this.repos.map(r => r.full));
        for (const k of Object.keys(this.repoState)) if (!keep.has(k)) delete this.repoState[k];
      }
      const queue = [...this.repos];
      const worker = async () => {
        for (let r = queue.shift(); r; r = queue.shift()) {
          if (this.limitedUntil > this.clock()) return;
          await this.pollRepo(r, stats, () => (historyBudget-- > 0));
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      if (!(this.limitedUntil > this.clock()) && this.clock() - this.schedulesAt >= SCHEDULES_EVERY_MS) await this.pollSchedules(stats);
      this.error = this.limitedUntil > this.clock() ? 'GitHub rate limit reached' : null;
      this.polledAt = this.clock();
    } catch (err) {
      this.error = this.scrub(err.message).slice(0, 300);
      if (!(err instanceof RateLimited)) console.error(`[ci] ${this.error}`);
    }
    this.lastCalls = stats;
    this.prune();
    this.save();
    if (this.onPoll) { try { await this.onPoll(); } catch (err) { console.error('[ci] after poll:', this.scrub(err.message)); } }
  }

  async pollRepo(repo, stats, mayFetchHistory) {
    const full = repo.full;
    const who = this.ownerOf(full);
    const st = this.repoState[full] || (this.repoState[full] = { runners: [], runnersError: null, runs: [], active: [], error: null, checkedAt: null });
    if (who.kind === 'org' && this.orgStateOf(who).refused) {   // its token was refused: say so, don't ask again now
      st.error = this.orgStateOf(who).error || `GitHub rejected ${who.setting} for ${who.login}`;
      st.active = [];   // unknown now: nothing of it is shown as queued (the scheduler would start runners for it)
      return;
    }
    try {
      try {
        const body = await this.gh(`/repos/${full}/actions/runners?per_page=100`, stats, who);
        st.runners = list(obj(body) && body.runners, 100).map(cleanRunner).filter(Boolean);
        st.runnersError = null;
      } catch (err) {
        if (err instanceof RateLimited || err.fatal || (err.status === 401 && who.kind === 'org')) throw err;
        st.runners = [];
        st.runnersError = err.status === 403 || err.status === 404 ? (who.kind !== 'org' ? 'Can\'t list runners: the token needs "Administration: Read-only"'
          : who.fallback ? `Can't list runners: ${who.name} is not set, and ${SETTING} has no access to ${who.login}'s runners`
            : `Can't list runners: ${who.name} needs "Administration: Read-only" on ${who.login}'s repositories`)
          : this.scrub(err.message).slice(0, 200);
      }
      const own = new Set(st.runners.map(r => r.name));
      const listedAt = this.clock();   // the job list below is as of now (the scheduler compares with this)
      const body = await this.gh(`/repos/${full}/actions/runs?per_page=${RUNS_PER_REPO}`, stats, who);
      const runs = list(obj(body) && body.workflow_runs, RUNS_PER_REPO).map(cleanRun).filter(Boolean);
      st.runs = runs.map(r => ({ id: r.id, attempt: r.attempt, status: r.status }));
      const active = [];
      const historyFrom = this.clock() - HISTORY_DAYS * 864e5;
      for (const run of runs) {
        const key = `${run.id}:${run.attempt}`;
        if (run.status !== 'completed') {
          active.push(...(await this.jobs(full, run, own, stats)).filter(j => j.status !== 'completed'));
          continue;
        }
        if (this.done[key]) continue;
        if ((run.updatedAt || 0) < historyFrom) { this.done[key] = run.updatedAt || this.clock(); continue; }
        if (!mayFetchHistory()) continue;   // next poll
        const jobs = await this.jobs(full, run, own, stats);
        this.addHistory(jobs.filter(j => j.status === 'completed' && j.completedAt));
        this.done[key] = run.updatedAt || this.clock();
        this.cache.delete(`${this.apiUrl}/repos/${full}/actions/runs/${run.id}/jobs?per_page=100`);
      }
      st.active = active;
      st.error = null;
      st.checkedAt = this.clock();
      st.listedAt = listedAt;
    } catch (err) {
      if (err instanceof RateLimited || err.fatal) throw err;
      st.error = this.scrub(err.message).slice(0, who.kind === 'org' ? 300 : 200);
      if (err.status === 401 && who.kind === 'org') st.active = [];
    }
  }

  // Hourly: each repository's workflows, the cron lines of each workflow file, and the last 10 scheduled runs of
  // the workflows that have one. Every request carries the last ETag, so unchanged answers cost nothing.
  async pollSchedules(stats) {
    const keep = new Set(this.repos.map(r => r.full));
    for (const k of Object.keys(this.schedules)) if (!keep.has(k)) delete this.schedules[k];
    for (const repo of this.repos) {
      if (this.limitedUntil > this.clock()) return;
      const full = repo.full;
      const prev = this.schedules[full] || {};
      try {
        const who = this.ownerOf(full);
        if (who.kind === 'org' && this.orgStateOf(who).refused) continue;
        const body = await this.gh(`/repos/${full}/actions/workflows?per_page=100`, stats, who);
        const workflows = [];
        for (const w of list(obj(body) && body.workflows, MAX_WORKFLOWS).map(obj).filter(Boolean)) {
          const p = text(w.path, 300);
          if (int(w.id) === null || !p || !/^\.github\/workflows\/[\w.\-/]+\.ya?ml$/.test(p)) continue;   // dynamic (Dependabot, Pages) workflows have no file
          let file;
          try {
            file = await this.gh(`/repos/${full}/contents/${p.split('/').map(encodeURIComponent).join('/')}`, stats, who);
          } catch (err) {
            // 404: GitHub still lists a workflow whose file is gone from the default branch (deleted, or only on
            // another branch). Skip that one workflow, not the whole repository.
            if (err.status === 404) continue;
            if (err.status === 403) {
              const e = new Error('Can\'t read workflow files: the token needs "Contents: Read-only"');
              e.status = 403;
              throw e;
            }
            throw err;
          }
          const content = obj(file) && typeof file.content === 'string' && file.encoding === 'base64' ? Buffer.from(file.content, 'base64').toString('utf8') : '';
          const crons = workflowCrons(content);
          if (!crons.length) continue;
          const runs = await this.gh(`/repos/${full}/actions/workflows/${w.id}/runs?event=schedule&per_page=10`, stats, who);
          workflows.push({
            id: w.id, name: text(w.name, 150) || p, path: p, state: text(w.state, 40), url: ghUrl(w.html_url), crons,
            runs: list(obj(runs) && runs.workflow_runs, 10).map(cleanScheduledRun).filter(r => r && r.t),
          });
        }
        this.schedules[full] = { workflows, error: null, checkedAt: this.clock() };
      } catch (err) {
        if (err instanceof RateLimited || err.fatal) throw err;
        this.schedules[full] = { ...prev, error: this.scrub(err.message).slice(0, 200), checkedAt: this.clock() };
      }
    }
    this.schedulesAt = this.clock();
  }

  // For the Schedule tab and list_schedule: every workflow with a cron schedule, newest runs first.
  scheduledWorkflows() {
    if (!this.enabled) return [];
    const out = [];
    for (const r of this.repos) for (const w of (this.schedules[r.full] || {}).workflows || []) out.push({ repo: r.full, ...w });
    return out;
  }

  schedulesInfo() {
    if (!this.enabled) return { enabled: false };
    const errors = this.repos.map(r => [r.full, (this.schedules[r.full] || {}).error]).filter(([, e]) => e);
    return { enabled: true, checkedAt: this.schedulesAt || null, everyMs: SCHEDULES_EVERY_MS, errors: errors.slice(0, 20).map(([repo, error]) => ({ repo, error })) };
  }

  async jobs(full, run, own, stats) {
    const body = await this.gh(`/repos/${full}/actions/runs/${run.id}/jobs?per_page=100`, stats, this.ownerOf(full));
    return list(obj(body) && body.jobs, 100).map(j => cleanJob(j, run, full, own)).filter(Boolean);
  }

  addHistory(jobs) {
    if (!jobs.length) return;
    const seen = new Set(this.history.map(j => j.id));
    for (const j of jobs) if (!seen.has(j.id)) { this.history.push(j); seen.add(j.id); }
  }

  prune() {
    const cut = this.clock() - KEEP_MS;
    this.history = this.history.filter(j => (j.completedAt || 0) >= cut).sort((a, b) => a.completedAt - b.completedAt).slice(-MAX_HISTORY);
    for (const [k, t] of Object.entries(this.done)) if (typeof t !== 'number' || t < cut) delete this.done[k];
    const old = this.clock() - 3600e3;
    for (const [k, v] of this.cache) if (v.used < old) this.cache.delete(k);
  }

  save() {
    if (!this.enabled) return;
    writeJsonAtomic(this.file, { v: 1, polledAt: this.polledAt, repos: this.repos, repoState: this.repoState, history: this.history, done: this.done, schedules: this.schedules, schedulesAt: this.schedulesAt });
  }

  // Everything the page and the MCP tool use. Never includes the token.
  view() {
    if (!this.enabled) return { enabled: false, setting: SETTING };
    const now = this.clock();
    const runners = [];
    const github = [];
    const queue = [];
    const repos = [];
    for (const r of this.repos) {
      const st = this.repoState[r.full] || {};
      const active = st.active || [];
      repos.push({ repo: r.full, owner: r.full.split('/')[0], name: r.name, private: r.private, url: r.url, runners: (st.runners || []).length, runnersError: st.runnersError || null, error: st.error || null, checkedAt: st.checkedAt || null, listedAt: st.listedAt || null });
      for (const x of st.runners || []) {
        let job = active.find(j => j.status === 'in_progress' && j.runner === x.name) || null;
        if (job) job = { ...job, progress: jobProgress(job, this.history, now) };
        runners.push({ repo: r.full, ...x, job });
      }
      for (const j of active) {
        if (QUEUED.includes(j.status)) queue.push({ ...j, waitSec: j.createdAt ? Math.max(0, (now - j.createdAt) / 1000) : null });
        else if (j.status === 'in_progress' && j.kind === 'github') github.push({ ...j, progress: jobProgress(j, this.history, now) });
      }
    }
    runners.sort((a, b) => a.repo.localeCompare(b.repo) || a.name.localeCompare(b.name));
    queue.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const recent = this.history.slice(-RECENT).reverse().map(j => ({ ...j, durationSec: round1(durSec(j)), queueSec: queueSec(j) === null ? null : round1(queueSec(j)) }));
    return {
      enabled: true, pollMs: this.pollMs, polledAt: this.polledAt, error: this.error,
      limitedUntil: this.limitedUntil > now ? this.limitedUntil : null,
      rate: this.rate ? { ...this.rate } : null, lastCalls: this.lastCalls,
      runnerCt: this.runnerCt, historySince: this.history.length ? this.history[0].completedAt : null,
      repos, runners, github, queue, recent, stats: computeStats(this.history, now, HISTORY_DAYS, this.timeZone),
      orgs: this.orgsView(),
    };
  }

  // GITHUB_CI_ORGS for the page and the MCP tool: which setting each organization's token comes from, how many
  // repositories it has, and what is wrong (never a token).
  orgsView() {
    return this.orgs.map(o => {
      const os = this.orgState[o.login.toLowerCase()] || {};
      return {
        org: o.login, tokenSetting: o.setting, ownSetting: o.name, fallback: o.fallback,
        repos: this.repos.filter(r => this.ownerOf(r.full) === o).length,
        error: os.error || null, note: os.note || null, listedAt: os.listedAt || null,
      };
    });
  }
}

// How to fix an organization's read token, in plain words.
function orgFix(org) {
  return `set ${org.name} to a fine-grained token with resource owner ${org.login} and read-only Actions, Administration and Metadata on all its repositories`;
}

module.exports = { LocalCI, ciOrgsFromEnv, orgKey, orgLoginOk, workflowCrons, SCHEDULES_EVERY_MS, computeStats, jobProgress, runnerKind, cleanJob, cleanRun, pollMsFrom, DEFAULT_POLL_MS, MIN_POLL_MS, SOFT_FLOOR, MAX_HISTORY_FETCHES };
