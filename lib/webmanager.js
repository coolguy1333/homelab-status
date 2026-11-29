'use strict';
// WebManager status feed (read-only). When WEBMANAGER_STATUS_URLS and WEBMANAGER_STATUS_TOKEN are both set, polls
// GET <url>/status/v1 on each WebManager server (Bearer token, "schema": 1; see WebManager's README "Status feed
// for monitors") and keeps the cleaned answers in DATA_DIR/webmanager.json. Nothing is ever sent to WebManager
// except that GET: no controls, deploys or settings changes.
//
// No doubling with what the agents already report:
//   - sites come from ONE server (the primary; see pickPrimary), never also from the replica's copy;
//   - a site whose hostname matches a monitor uses the monitor's up/down and uptime;
//   - a WebManager container whose service an agent already reports down gets no second "unreachable" item or alert.
//
// The token lives only in the environment: it is never written to webmanager.json, logged, or returned.
const path = require('path');
const { friendlyError, readCapped, num, TIMEOUT_MS, MAX_BODY } = require('./peers');
const { readObject, writeJsonAtomic } = require('./store');
const ov = require('./overview');

const DEFAULT_POLL_MS = 20000;   // the same rhythm as the site monitors and the agents' service checks
const MIN_POLL_MS = 10000;
const UNREACHABLE_ALERT_MS = 2 * 60e3;
// A site counts as deleted once it has been missing from this many primary answers in a row.
const DELETE_AFTER_MISSES = 2;
const SETTING = 'WEBMANAGER_STATUS_URLS';

const pollMsFrom = v => Math.max(MIN_POLL_MS, Number(v) || DEFAULT_POLL_MS);

function parseUrls(v) {
  return [...new Set(String(v || '').split(',').map(s => s.trim().replace(/\/+$/, '').replace(/\/status\/v1$/, '')).filter(Boolean))]
    .filter(u => {
      if (/^https?:\/\/[^\s/]+(\/\S*)?$/i.test(u)) return true;
      console.warn(`[webmanager] Ignoring invalid ${SETTING} entry "${u}" (expected e.g. https://webmanager.example.com)`);
      return false;
    });
}

// ------------------------------------------------------------ cleaning (schema 1): known fields only, typed and clamped
const MAX = { sites: 1000, group: 20, checks: 100, hostnames: 20 };
const text = (v, max) => (typeof v === 'string' && v ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max) : null);
const time = v => { if (typeof v !== 'string' || v.length > 40) return null; const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
const pct = v => { const n = num(v); return n === null ? null : Math.max(0, Math.min(100, Math.round(n * 10) / 10)); };
const nonNeg = v => { const n = num(v); return n === null || n < 0 ? null : n; };
const count = v => { const n = num(v); return n === null || n < 0 ? null : Math.min(1e9, Math.round(n)); };
const bool = v => (typeof v === 'boolean' ? v : null);
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const oneOf = (v, allowed) => (allowed.includes(v) ? v : null);
const hostname = v => (typeof v === 'string' && /^[a-z0-9*]([a-z0-9.*-]{0,251}[a-z0-9])?$/i.test(v) ? v.toLowerCase() : null);

// "123.4MiB" / "1.9GiB" / "512kB" (docker stats) -> bytes
function parseSize(v) {
  const m = typeof v === 'string' && v.trim().match(/^([\d.]+)\s*([KMGT]?i?B)$/i);
  if (!m) return null;
  const unit = m[2].toUpperCase();
  const pow = { B: 0, KB: 1, KIB: 1, MB: 2, MIB: 2, GB: 3, GIB: 3, TB: 4, TIB: 4 }[unit];
  if (pow === undefined) return null;
  const base = unit.includes('I') ? 1024 : 1000;
  const n = Number(m[1]) * base ** pow;
  return Number.isFinite(n) ? n : null;
}

function cleanUpdate(u) {
  u = obj(u) || {};
  return { state: text(u.state, 32), message: text(u.message, 300), checked_at: time(u.checked_at), auto_install: bool(u.auto_install) };
}

function cleanServer(s) {
  s = obj(s) || {};
  return {
    hostname: text(s.hostname, 100),
    role: oneOf(s.role, ['primary', 'replica']),
    promoted_at: time(s.promoted_at),
    version: text(s.version, 32),
    commit: text(s.commit, 40),
    update: cleanUpdate(s.update),
    replica_number: count(s.replica_number),
    cpu_percent: pct(s.cpu_percent),
    memory_percent: pct(s.memory_percent),
    disk_percent: pct(s.disk_percent),
    disk_free_mb: count(s.disk_free_mb),
    watchdog_last_run_at: time(s.watchdog_last_run_at),
  };
}

function cleanSync(x) {
  x = obj(x);
  return x ? { last_sync_at: time(x.last_sync_at), last_error: text(x.last_error, 300) } : null;
}

function cleanApp(a) {
  a = obj(a);
  if (!a) return null;
  const m = obj(a.memory);
  const memory = m ? { used: text(m.memory_used, 30), limit: text(m.memory_limit, 30), percent: pct(m.memory_percent) } : null;
  const limitMb = nonNeg(a.app_memory_mb);
  // Memory against the app's own limit when it has one; else against the container's limit as docker reports it.
  const used = memory && parseSize(memory.used);
  const limit = limitMb ? limitMb * 1024 * 1024 : memory && parseSize(memory.limit);
  const memoryPct = used != null && limit ? pct((used / limit) * 100) : memory ? memory.percent : null;
  return {
    container_status: text(a.container_status, 30),
    restarts: count(a.restarts),
    cpu_percent: nonNeg(a.cpu_percent) === null ? null : Math.round(nonNeg(a.cpu_percent) * 10) / 10,
    memory,
    memory_pct: memoryPct,
    app_memory_mb: limitMb,
    app_cpus: nonNeg(a.app_cpus),
  };
}

function cleanSite(s) {
  s = obj(s);
  const id = s && num(s.id);
  if (id === null || !Number.isInteger(id)) return null;
  const up = obj(s.uptime_30d);
  const src = obj(s.source);
  return {
    id,
    name: text(s.name, 120) || `site ${id}`,
    kind: text(s.kind, 20),
    status: text(s.status, 30),
    hostnames: [...new Set(list(s.hostnames, MAX.hostnames).map(hostname).filter(Boolean))],
    answering: bool(s.answering),
    down_since: time(s.down_since),
    uptime_30d: up && pct(up.percent) !== null ? { percent: pct(up.percent), checks: count(up.checks), failures: count(up.failures), days: count(up.days) } : null,
    last_error: text(s.last_error, 300),
    source: src ? {
      repository: text(src.repository, 120),
      branch: text(src.branch, 100),
      current_commit: text(src.current_commit, 40),
      pending_commit: text(src.pending_commit, 40),
      update_state: text(src.update_state, 30),
      update_error: text(src.update_error, 300),
      last_checked_at: time(src.last_checked_at),
      last_update_at: time(src.last_update_at),
    } : null,
    app: cleanApp(s.app),
  };
}

// Throws (with a message for the dashboard) on anything but a schema 1 answer.
function clean(body) {
  if (!obj(body)) throw new Error('Not a WebManager status feed (unexpected response) - check the address in WEBMANAGER_STATUS_URLS');
  if (body.schema !== 1) throw new Error(`Unsupported status feed format (schema ${JSON.stringify(body.schema ?? null).slice(0, 20)}); this version reads schema 1`);
  if (!obj(body.server)) throw new Error('Not a WebManager status feed (no server section)');
  const rep = obj(body.replication);
  const fo = obj(body.failover);
  const health = obj(body.health);
  const hosting = obj(body.hosting) || {};
  const backups = obj(body.backups) || {};
  const lastFail = obj(backups.last_failure);
  const seen = new Set();
  const sites = [];
  for (const raw of list(body.sites, MAX.sites)) {
    const site = cleanSite(raw);
    if (site && !seen.has(site.id)) { seen.add(site.id); sites.push(site); }
  }
  const counts = health && obj(health.counts);
  return {
    schema: 1,
    generated_at: time(body.generated_at),
    server: cleanServer(body.server),
    replication: rep ? { database: cleanSync(rep.database), data: cleanSync(rep.data) } : null,
    failover: fo ? { kind: text(fo.kind, 40), from: text(fo.from, 100), primary: text(fo.primary, 100), other_name: text(fo.other_name, 100), error: text(fo.error, 300) } : null,
    group: list(body.group, MAX.group).map(obj).filter(Boolean).map(g => ({
      hostname: text(g.hostname, 100), reachable: Boolean(g.reachable), role: oneOf(g.role, ['primary', 'replica']),
      version: text(g.version, 32), last_seen: text(g.last_seen, 60), update_state: text(g.update_state, 32),
    })),
    health: health ? {
      checked_at: time(health.checked_at),
      counts: counts ? { ok: count(counts.ok), info: count(counts.info), warn: count(counts.warn), fail: count(counts.fail) } : null,
      checks: list(health.checks, MAX.checks).map(obj).filter(Boolean).map(c => ({
        id: text(c.id, 60), title: text(c.title, 200), status: oneOf(c.status, ['ok', 'info', 'warn', 'fail']), detail: text(c.detail, 300),
      })),
    } : null,
    hosting: { site_web_server_up: bool(hosting.site_web_server_up), apps_enabled: bool(hosting.apps_enabled), apps_ready: bool(hosting.apps_ready), apps_message: text(hosting.apps_message, 300) },
    sites,
    backups: {
      newest_created_at: time(backups.newest_created_at),
      age_seconds: count(backups.age_seconds),
      count: count(backups.count),
      last_failure: lastFail ? { message: text(lastFail.message, 300), at: time(lastFail.at) } : null,
    },
  };
}

function httpProblem(res, url, body) {
  const s = res.status;
  if (s >= 300 && s < 400) {
    let where = res.headers.get('location') || '';
    try { where = new URL(where, url).origin; } catch { /* keep as is */ }
    return `Redirected${where ? ` to ${where}` : ''} - set ${SETTING} to that address`;
  }
  if (s === 401) return 'Status token rejected - WEBMANAGER_STATUS_TOKEN must be the one set on that WebManager server';
  if (s === 403) return 'Not allowed from this address (WEBMANAGER_STATUS_ALLOW on the WebManager server)';
  if (s === 404) return `No status feed here (HTTP 404) - is WEBMANAGER_STATUS_TOKEN set on that WebManager (32+ characters), and is the address in ${SETTING} right?`;
  if (s === 429) return 'Too many failed attempts - WebManager refuses this address for a minute';
  if (s === 502 || s === 503 || s === 504) return `Server not responding (HTTP ${s}) - it may be restarting`;
  return (obj(body) && text(body.error, 200)) || `HTTP ${s}`;
}

const urlHost = u => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
function monitorHost(m) {
  if (!m || !m.target) return '';
  if (m.type === 'http' || /^https?:\/\//i.test(m.target)) return urlHost(m.target);
  return String(m.target).toLowerCase();
}
// A monitor checks a site when its autoHost or its target's host is one of the site's hostnames.
function monitorMatches(m, site) {
  const hosts = new Set(site.hostnames || []);
  return Boolean(m && ((m.autoHost && hosts.has(String(m.autoHost).toLowerCase())) || hosts.has(monitorHost(m))));
}

class WebManagerFeed {
  // context() -> { monitors: [{ id, name, type, target, autoHost, status, uptime30d }], services: infra.services() }
  constructor(dataDir, { urls = '', token = '', pollMs, notifier = null, settings = () => ({}), context = () => ({}), onPausedChange = null, onSitesDeleted = null, fetch: fetchFn, clock = Date.now } = {}) {
    this.urls = parseUrls(urls);
    this.token = String(token || '').trim();
    this.enabled = this.urls.length > 0 && Boolean(this.token);
    this.pollMs = pollMsFrom(pollMs);
    this.file = path.join(dataDir, 'webmanager.json');
    this.notifier = notifier;
    this.settings = settings;
    this.context = context;
    this.fetch = fetchFn || ((...a) => fetch(...a));
    this.clock = clock;
    // onPausedChange([{ site, paused }]): a site was paused ("stopped") or started again in WebManager, seen in the
    // primary's live answer. server.js pauses / unpauses the matching monitors. Only changes are reported (the last
    // status per site is kept in webmanager.json), so a monitor unpaused by hand isn't paused again every poll.
    this.onPausedChange = onPausedChange;
    // onSitesDeleted([{ site: { id, name, hostnames } }], servedHostnames): sites gone from the primary's answer
    // (DELETE_AFTER_MISSES answers in a row). `hostnames` lists only the ones no remaining site serves, so moving a
    // domain to a new site keeps its monitor. server.js deletes the monitors that check them. servedHostnames (every
    // poll of the primary, also with no deletions) is the set of hostnames WebManager serves now.
    this.onSitesDeleted = onSitesDeleted;
    this.siteStatus = {};
    this.siteHosts = {};       // site id -> { name, hostnames } as last seen on the primary (kept in webmanager.json)
    this.missing = new Map();  // site id -> primary answers in a row without it
    this.timers = new Map();
    this.stopped = true;
    this.alertKeys = null;     // error issues already seen (null until the first evaluation: no alerts for old state)
    this.state = new Map();    // url -> { data, checkedAt, lastOkAt, error, fails, downSince, alerted, restarts }
    if (!this.enabled) return;
    const saved = readObject(this.file, {});
    this.siteStatus = obj(saved.siteStatus) || {};
    for (const [id, v] of Object.entries(obj(saved.siteHosts) || {})) {
      const o = obj(v);
      if (o) this.siteHosts[id] = { name: text(o.name, 120), hostnames: list(o.hostnames, MAX.hostnames).map(hostname).filter(Boolean) };
    }
    const servers = obj(saved.servers) || {};
    for (const url of this.urls) {
      const s = obj(servers[url]);
      if (!s) continue;
      let data = null;
      try { data = s.data ? clean(s.data) : null; } catch { data = null; }
      this.state.set(url, {
        data, checkedAt: num(s.checkedAt), lastOkAt: num(s.lastOkAt), error: text(s.error, 300), fails: count(s.fails) || 0,
        // Not alerted yet: the 2-minute clock starts again from this process's first failed poll (no alert for
        // old state at startup). Already alerted: keep it, so wm_recovered reports the whole outage.
        downSince: s.alerted === true ? num(s.downSince) : null, alerted: s.alerted === true, restarts: obj(s.restarts) || {},
      });
    }
  }

  start() {
    if (!this.enabled) return;
    this.stopped = false;
    this.urls.forEach((url, i) => this.scheduleNext(url, 1500 + i * 700));
    console.log(`[webmanager] Status feed: polling ${this.urls.length} server(s) every ${Math.round(this.pollMs / 1000)} s`);
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  scheduleNext(url, delay) {
    if (this.stopped) return;
    const t = setTimeout(() => this.poll(url).catch(err => console.error('[webmanager]', this.scrub(err.message))).finally(() => this.scheduleNext(url, this.pollMs)), delay);
    if (t.unref) t.unref();
    this.timers.set(url, t);
  }

  scrub(msg) { return this.token ? String(msg).split(this.token).join('***') : String(msg); }

  async poll(url) {
    const prev = this.state.get(url) || { data: null, checkedAt: null, lastOkAt: null, error: null, fails: 0, downSince: null, alerted: false, restarts: {} };
    const now = () => this.clock();
    let data;
    try {
      const res = await this.fetch(`${url}/status/v1`, {
        headers: { Accept: 'application/json', 'User-Agent': 'HomelabStatus-WebManagerFeed', Authorization: `Bearer ${this.token}` },
        redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const raw = await readCapped(res, MAX_BODY);
      let body = null;
      try { body = JSON.parse(raw); } catch { /* not JSON */ }
      if (!res.ok) throw new Error(httpProblem(res, url, body));
      if (body === null) throw new Error(`Not a WebManager status feed (not JSON) - check the address in ${SETTING}`);
      data = clean(body);
    } catch (err) {
      const msg = this.scrub(err.cause || err.name === 'TimeoutError' || err.name === 'AbortError' ? friendlyError(err, SETTING) : err.message);
      const next = { ...prev, error: msg.slice(0, 300), checkedAt: now(), fails: (prev.fails || 0) + 1, downSince: prev.fails ? (prev.downSince || now()) : now() };
      this.state.set(url, next);
      this.afterPoll(url);
      return;
    }
    // Restarts rising: remember when an app's restart count last went up.
    const restarts = {};
    for (const site of data.sites) {
      if (!site.app || site.app.restarts == null) continue;
      const was = prev.restarts && obj(prev.restarts[site.id]);
      const rose = was && was.n != null && site.app.restarts > was.n;
      restarts[site.id] = { n: site.app.restarts, roseAt: rose ? now() : (was ? num(was.roseAt) : null) };
    }
    const next = { data, checkedAt: now(), lastOkAt: now(), error: null, fails: 0, downSince: null, alerted: prev.alerted, restarts };
    if (prev.alerted) {
      next.alerted = false;
      const down = prev.downSince ? now() - prev.downSince : 0;
      this.notify('wmRecovered', this.nameOf(url, next), down);
    }
    this.state.set(url, next);
    if (this.pickPrimary() === url) { this.followPaused(data.sites); this.followDeleted(data.sites); }
    this.afterPoll(url);
  }

  followPaused(sites) {
    const changes = [];
    const seen = {};
    for (const site of sites) {
      if (!site.status) continue;
      const was = this.siteStatus[site.id];
      const stopped = site.status === 'stopped';
      if (was === undefined || (was === 'stopped') !== stopped) changes.push({ site, paused: stopped });
      seen[site.id] = site.status;
    }
    this.siteStatus = seen;
    if (changes.length && this.onPausedChange) {
      try { this.onPausedChange(changes); } catch (err) { console.error('[webmanager] Following paused sites failed:', err.message); }
    }
  }

  // Sites deleted in WebManager. Guarded against a bad answer deleting monitors: an empty site list, a list cut at
  // MAX.sites, or more than half of the known sites (and more than 3) gone at once deletes nothing.
  followDeleted(sites) {
    const current = {};
    for (const site of sites) current[site.id] = { name: site.name, hostnames: site.hostnames || [] };
    const served = new Set(sites.flatMap(site => site.hostnames || []));
    const knownIds = Object.keys(this.siteHosts);
    const goneIds = knownIds.filter(id => !(id in current));
    for (const id of [...this.missing.keys()]) if (id in current) this.missing.delete(id);
    if (!sites.length || sites.length >= MAX.sites) return this.reportServed([], served);
    if (goneIds.length > 3 && goneIds.length > knownIds.length / 2) {
      console.warn(`[webmanager] ${goneIds.length} of ${knownIds.length} sites are missing from WebManager's answer at once: not deleting their monitors (delete them by hand if those sites really are gone)`);
      this.siteHosts = current;
      this.missing.clear();
      return this.reportServed([], served);
    }
    const deleted = [];
    for (const id of goneIds) {
      const n = (this.missing.get(id) || 0) + 1;
      if (n < DELETE_AFTER_MISSES) { this.missing.set(id, n); continue; }
      this.missing.delete(id);
      const was = this.siteHosts[id];
      deleted.push({ site: { id: Number(id), name: was.name, hostnames: was.hostnames.filter(h => !served.has(h)) } });
    }
    // Keep the ones still waiting for another miss; forget the deleted ones.
    const next = { ...current };
    for (const id of this.missing.keys()) if (this.siteHosts[id]) next[id] = this.siteHosts[id];
    this.siteHosts = next;
    this.reportServed(deleted, served);
  }

  reportServed(deleted, served) {
    if (!this.onSitesDeleted) return;
    try { this.onSitesDeleted(deleted, served); } catch (err) { console.error('[webmanager] Following deleted sites failed:', err.message); }
  }

  afterPoll(url) {
    this.save();
    const s = this.state.get(url);
    const view = this.view();
    // wm_unreachable: after 2 minutes of failed polls, once, unless an agent already reports that container down.
    if (s && s.fails && !s.alerted && s.downSince && this.clock() - s.downSince >= UNREACHABLE_ALERT_MS) {
      const card = view.servers.find(x => x.url === url);
      if (card && !card.agentDown.length) {
        s.alerted = true;
        this.save();
        this.notify('wmUnreachable', card.name, s.error, this.clock() - s.downSince);
      }
    }
    this.checkAttentionAlerts(view);
  }

  // Settings → "Alert on WebManager problems" (webmanagerAlerts): once per change of an attention error.
  // The first evaluation only records what is already wrong, so nothing old is sent at startup.
  checkAttentionAlerts(view) {
    const errors = ov.webmanagerIssues(view, this.clock()).filter(i => i.level === 'error' && i.rule !== 'unreachable');
    const keys = new Map(errors.map(i => [i.key, i]));
    const before = this.alertKeys;
    this.alertKeys = new Map(keys);
    if (!before || !this.settings().webmanagerAlerts) return;
    for (const [k, i] of keys) if (!before.has(k)) this.notify('wmAttention', i, false);
    for (const [k, i] of before) if (!keys.has(k)) this.notify('wmAttention', i, true);
  }

  notify(method, ...a) {
    if (!this.notifier || typeof this.notifier[method] !== 'function') return;
    Promise.resolve(this.notifier[method](...a)).catch(err => console.error('[webmanager] Alert failed:', err.message));
  }

  save() {
    if (!this.enabled) return;
    const servers = {};
    for (const [url, s] of this.state) servers[url] = s;
    writeJsonAtomic(this.file, { v: 1, servers, siteStatus: this.siteStatus, siteHosts: this.siteHosts });
  }

  nameOf(url, s) { return (s && s.data && s.data.server.hostname) || urlHost(url) || url; }

  // Which server's sites to show: the one that says "primary" (newer promoted_at wins when two do), from the
  // servers that answer now; if none of those is primary, the newest answer. Never both servers' copies.
  pickPrimary() {
    const entries = this.urls.map(u => [u, this.state.get(u)]).filter(([, s]) => s && s.data);
    const live = entries.filter(([, s]) => !s.error);
    const pool = live.length ? live : entries;
    const prim = pool.filter(([, s]) => s.data.server.role === 'primary');
    const pick = prim.length
      ? prim.sort((a, b) => (b[1].data.server.promoted_at || 0) - (a[1].data.server.promoted_at || 0))[0]
      : pool.sort((a, b) => (b[1].lastOkAt || 0) - (a[1].lastOkAt || 0))[0];
    return pick ? pick[0] : null;
  }

  // Everything the page, the attention list, the alerts and the MCP tool use. Never includes the token.
  view() {
    if (!this.enabled) return { enabled: false };
    let ctx = {};
    try { ctx = this.context() || {}; } catch { ctx = {}; }
    const monitors = Array.isArray(ctx.monitors) ? ctx.monitors : [];
    const services = Array.isArray(ctx.services) ? ctx.services : [];
    const primaryUrl = this.pickPrimary();
    const servers = this.urls.map((url, i) => {
      const s = this.state.get(url) || {};
      const name = this.nameOf(url, s);
      const host = urlHost(url);
      const known = String((s.data && s.data.server.hostname) || '').toLowerCase();
      // An agent already checks this container's ports: its "down" counts, no second item or alert from here.
      const agentDown = services.filter(x => x.status === 'down' && !x.stale
        && ((x.ip && String(x.ip).toLowerCase() === host) || (known && String(x.container || '').toLowerCase() === known)))
        .map(x => ({ agent: x.agent, container: x.container || null, port: x.port || null, since: x.since || null }));
      let fromGroup = null;
      if (s.error || !s.data) {
        for (const [u, o] of this.state) {
          if (u === url || !o.data || o.error) continue;
          const g = o.data.group.find(e => e.hostname && [known, host].includes(String(e.hostname).toLowerCase()));
          if (g) { fromGroup = { by: this.nameOf(u, o), ...g }; break; }
        }
      }
      const d = s.data;
      return {
        id: `wm${i + 1}`, url, name,
        reachable: Boolean(d && !s.error && s.checkedAt),
        error: s.error || null, fails: s.fails || 0, checkedAt: s.checkedAt || null, lastOkAt: s.lastOkAt || null, downSince: s.downSince || null,
        sitesShown: url === primaryUrl,
        data: d ? { generated_at: d.generated_at, server: d.server, replication: d.replication, failover: d.failover, group: d.group, health: d.health, hosting: d.hosting, backups: d.backups, siteCount: d.sites.length } : null,
        fromGroup, agentDown,
      };
    });
    const ps = primaryUrl ? this.state.get(primaryUrl) : null;
    const sites = ps ? ps.data.sites.map(site => {
      const m = monitors.find(x => monitorMatches(x, site));
      const r = ps.restarts && ps.restarts[site.id];
      return {
        ...site,
        monitor: m ? { id: m.id, name: m.name, status: m.status, uptime30d: m.uptime30d ?? null } : null,
        restartsRoseAt: (r && r.roseAt) || null,
      };
    }) : [];
    return {
      enabled: true, pollMs: this.pollMs,
      sitesFrom: ps ? { server: this.nameOf(primaryUrl, ps), url: primaryUrl, reachable: !ps.error, checkedAt: ps.lastOkAt } : null,
      servers, sites,
    };
  }
}

module.exports = { WebManagerFeed, monitorMatches, clean, parseSize, parseUrls, pollMsFrom, DEFAULT_POLL_MS, MIN_POLL_MS, UNREACHABLE_ALERT_MS, DELETE_AFTER_MISSES };
