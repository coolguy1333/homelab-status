#!/usr/bin/env node
'use strict';
/*
 * Homelab Status - hosts, containers, updates, backups and uptime (based on Uptime Monitor).
 * Needs Node.js 18+ and one dependency (@modelcontextprotocol/sdk, for the Claude connector at /mcp):
 *   npm ci --omit=dev && node server.js
 * See README.md for configuration.
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// Load .env before anything reads process.env.
loadDotEnv(path.join(__dirname, '.env'));

const { Store, DAY } = require('./lib/store');
const { Notifier } = require('./lib/notify');
const { Scheduler } = require('./lib/scheduler');
const { SelfTracker } = require('./lib/self');
const { Auth } = require('./lib/auth');
const { HOST_RE } = require('./lib/checks');
const { PeerHub } = require('./lib/peers');
const { mergeMonitors } = require('./lib/sync');
const { Infra } = require('./lib/infra');
const { backupView } = require('./lib/backups');
const { OAuthStore, DEFAULT_REDIRECTS } = require('./lib/oauth');
const { Connector } = require('./lib/connector');
const { createTools } = require('./lib/mcp');
const { DeviceStore } = require('./lib/devices');
const { WebManagerFeed, monitorMatches } = require('./lib/webmanager');
const { CIBroker } = require('./lib/cibroker');
const { LocalCI, ciOrgsFromEnv } = require('./lib/ci');
const { buildSchedule, noteHistory, everyText } = require('./lib/schedule');

const truthy = v => /^(1|true|yes|on)$/i.test(String(v || '').trim());

const VERSION = require('./package.json').version;
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
// Relative DATA_DIR values are relative to this folder, not to wherever the app was started from.
const DATA_DIR = path.resolve(__dirname, process.env.DATA_DIR || 'data');
const TRUST_PROXY = truthy(process.env.TRUST_PROXY);
const ALLOW_EMBED = truthy(process.env.ALLOW_EMBED);
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
const PUBLIC_DIR = path.join(__dirname, 'public');
// Other Uptime Monitor instances to federate with (see docs/CONFIGURATION.md#peer-servers).
// A URL matching our own PUBLIC_URL is dropped so a copy-pasted PEERS list can't make an
// instance poll itself.
const PEER_URLS = (process.env.PEERS || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean).filter(u => {
  if (u === PUBLIC_URL) return false;
  if (!/^https?:\/\/[^\s/]+(\/\S*)?$/i.test(u)) { console.warn(`[peers] Ignoring invalid PEERS entry "${u}" (expected e.g. https://status.example.com)`); return false; }
  return true;
});
if (PUBLIC_URL && !/^https?:\/\/[^\s/]+$/i.test(PUBLIC_URL)) {
  console.warn(`[config] PUBLIC_URL "${PUBLIC_URL}" should look like https://status.example.com (scheme and host, no path).`);
}
const PEER_TOKEN = (process.env.PEER_TOKEN || '').trim();
// um-ha (deploy/uptime-ha) on this machine: the Servers page shows both status servers through it and asks it to
// update either one. Not set up (e.g. running on WebManager or Docker): the page says so.
const UM_HA_URL = (process.env.UM_HA_URL || 'http://127.0.0.1:8099').replace(/\/+$/, '');
// Claude connector (read-only MCP server at /mcp with its own OAuth). Needs PUBLIC_URL and Cloudflare Access.
const MCP_ENABLED = !/^(0|false|no|off)$/i.test(String(process.env.MCP_ENABLED ?? 'true').trim());
const MCP_REDIRECT_ALLOWLIST = process.env.MCP_REDIRECT_ALLOWLIST
  ? process.env.MCP_REDIRECT_ALLOWLIST.split(',').map(s => s.trim()).filter(Boolean)
  : DEFAULT_REDIRECTS;

const settingsDefaults = {};
if (process.env.SITE_TITLE) settingsDefaults.title = process.env.SITE_TITLE;
if (process.env.SERVER_NAME) settingsDefaults.serverName = process.env.SERVER_NAME.trim().slice(0, 100);
if (process.env.PUBLIC_DASHBOARD) settingsDefaults.publicDashboard = !/^(0|false|no|off)$/i.test(process.env.PUBLIC_DASHBOARD.trim());

const store = new Store(DATA_DIR, { settings: settingsDefaults });
const notifier = new Notifier(store);
const scheduler = new Scheduler(store, notifier);
const selfTracker = new SelfTracker(store, notifier);
const auth = new Auth(DATA_DIR);
const infra = new Infra(DATA_DIR, notifier);
// WebManager's read-only status feed (WEBMANAGER_STATUS_URLS + WEBMANAGER_STATUS_TOKEN; both unset = idle).
// The monitors and the agents' service checks are passed in so a site or server is never reported twice.
const webmanager = new WebManagerFeed(DATA_DIR, {
  urls: process.env.WEBMANAGER_STATUS_URLS,
  token: process.env.WEBMANAGER_STATUS_TOKEN,
  pollMs: process.env.WEBMANAGER_POLL_MS,
  notifier,
  settings: () => store.settings,
  context: () => ({
    monitors: store.monitors.map(m => ({
      id: m.id, name: m.name, type: m.type, target: m.target, autoHost: m.autoHost || null,
      status: m.paused ? 'paused' : ((store.history[m.id] || {}).status || 'pending'),
      uptime30d: round(store.uptime(m.id, 30 * DAY)),
    })),
    services: infra.services(),
  }),
  // A site paused in WebManager ("stopped") pauses the monitors that check it; started again, it unpauses the
  // ones it paused (marked pausedBy: 'webmanager'). A monitor you paused yourself is never unpaused.
  onPausedChange: changes => {
    let changed = 0;
    for (const { site, paused } of changes) {
      for (const m of store.monitors.filter(x => monitorMatches(x, site))) {
        if (paused && !m.paused) { m.paused = true; m.pausedBy = 'webmanager'; scheduler.reset(m.id); }
        else if (!paused && m.paused && m.pausedBy === 'webmanager') { m.paused = false; delete m.pausedBy; }
        else continue;
        m.updatedAt = Date.now();
        scheduler.schedule(m, 200);
        changed++;
        console.log(`[webmanager] ${paused ? 'Paused' : 'Unpaused'} monitor "${m.name}": site "${site.name}" is ${paused ? 'paused' : 'running again'} in WebManager`);
      }
    }
    if (changed) { store.saveMonitors(); statusCache.clear(); }
  },
  // A site deleted in WebManager deletes the monitors that check its hostnames (hostnames another site still serves
  // are left out, so moving a domain to a new site keeps its monitor). Those hostnames are dismissed so the agents'
  // tunnel discovery doesn't add the monitors back, and remembered in webmanagerDismissed: when WebManager serves
  // one of them again, it is un-dismissed and discovery can add its monitor again. Only hostnames this added to
  // autoDismissed go into webmanagerDismissed: one you had dismissed yourself before stays dismissed.
  onSitesDeleted: (deleted, served) => {
    let monitorsChanged = false, settingsChanged = false;
    const settings = store.settings;
    for (const { site } of deleted) {
      if (!site.hostnames.length) continue;
      for (const m of store.monitors.filter(x => monitorMatches(x, site))) {
        removeMonitor(m);
        monitorsChanged = true;
        console.log(`[webmanager] Deleted monitor "${m.name}": site "${site.name}" was deleted in WebManager`);
      }
      const already = new Set(settings.autoDismissed || []);
      const added = site.hostnames.filter(h => !already.has(h));
      if (!added.length) continue;
      settings.autoDismissed = [...already, ...added].slice(-500);
      settings.webmanagerDismissed = [...new Set([...(settings.webmanagerDismissed || []), ...added])].slice(-500);
      settingsChanged = true;
    }
    const back = (settings.webmanagerDismissed || []).filter(h => served.has(h));
    if (back.length) {
      settings.autoDismissed = (settings.autoDismissed || []).filter(h => !back.includes(h));
      settings.webmanagerDismissed = settings.webmanagerDismissed.filter(h => !back.includes(h));
      settingsChanged = true;
    }
    if (settingsChanged) store.saveSettings();
    if (monitorsChanged) { store.saveMonitors(); store.saveTombstones(); statusCache.clear(); }
  },
});
// Local CI: GitHub Actions runners, queue, recent jobs and stats (GITHUB_CI_TOKEN; unset = idle, the page says so).
// GITHUB_CI_ORGS adds organizations' repositories, each with its own tokens (GITHUB_CI_ORG_TOKEN_<ORG>,
// GITHUB_CI_ORG_ADMIN_TOKEN_<ORG>; see lib/ci.js).
const ciOrgs = ciOrgsFromEnv(process.env);
if (ciOrgs.skipped.length) console.warn(`[ci] GITHUB_CI_ORGS: left out ${ciOrgs.skipped.map(x => `"${x}"`).join(', ')} (not a GitHub organization name, repeated, or more than 20)`);
const ci = new LocalCI(DATA_DIR, {
  token: process.env.GITHUB_CI_TOKEN,
  orgs: ciOrgs.orgs,
  pollMs: process.env.GITHUB_CI_POLL_MS,
  apiUrl: process.env.GITHUB_API_URL,
  runnerCt: process.env.GITHUB_CI_RUNNER_CT,
  timeZone: process.env.GITHUB_CI_TIMEZONE || process.env.TZ,
  startDelayMs: process.env.GITHUB_CI_START_DELAY_MS ? Number(process.env.GITHUB_CI_START_DELAY_MS) : undefined,
});
// Local CI scheduler: one queue, oldest job first, up to CI_MAX_CONCURRENT at a time while the runner machine's load and
// memory allow (CI_MAX_LOAD, CI_MIN_FREE_MB), and "Run now"
// (GITHUB_CI_ADMIN_TOKEN + CI_BROKER_TOKEN; unset = off. See lib/cibroker.js).
const ciBroker = new CIBroker(DATA_DIR, {
  ci,
  adminToken: process.env.GITHUB_CI_ADMIN_TOKEN,
  orgs: ciOrgs.orgs,
  brokerToken: process.env.CI_BROKER_TOKEN,
  maxConcurrent: process.env.CI_MAX_CONCURRENT,
  maxLoad: process.env.CI_MAX_LOAD,
  minFreeMb: process.env.CI_MIN_FREE_MB,
  apiUrl: process.env.GITHUB_API_URL,
});
ci.onPoll = () => ciBroker.tick();
if (!webmanager.enabled && (process.env.WEBMANAGER_STATUS_URLS || process.env.WEBMANAGER_STATUS_TOKEN)) {
  console.warn('[webmanager] Set both WEBMANAGER_STATUS_URLS and WEBMANAGER_STATUS_TOKEN to show WebManager\'s status feed (one of them is missing, so it stays off).');
}
// What the Claude connector's tools answer; GET /api/overview (the iPhone app's first page) uses the same overview.
const tools = createTools({
  store, infra, webmanager, ci, ciBroker, version: VERSION, umHaUrl: UM_HA_URL, schedule: opts => scheduleView(opts),
  // The connector's user (from its access token) sees commands only if they could control things on the dashboard.
  canSeeCommands: who => Boolean(who && auth.isAllowedGrant(who.email) && (auth.mode === 'password' || auth.admins.length > 0)),
});
let oauth = null, connector = null;
if (MCP_ENABLED && !PUBLIC_URL) console.warn('[mcp] The Claude connector needs PUBLIC_URL (its OAuth issuer and /mcp address): it is off until PUBLIC_URL is set.');
if (MCP_ENABLED && PUBLIC_URL) {
  oauth = new OAuthStore(DATA_DIR, { redirectAllowlist: MCP_REDIRECT_ALLOWLIST, isAllowed: email => auth.isAllowedGrant(email) });
  connector = new Connector({
    publicUrl: PUBLIC_URL, auth, oauth, version: VERSION,
    tools,
    clientIp: req => clientIp(req), isSecure: req => isSecure(req),
  });
}
// Phones and tablets paired with a code from Settings (POST /api/app/pair, then the API under /api/app/...).
const devices = new DeviceStore(DATA_DIR, {
  auth,
  // Every new pairing is announced: a device is a long-lived way in, so its owner should hear about it.
  onPair: d => notifier.emit({ event: 'device_paired', status: 'info', title: `📱 New device paired: ${d.name}`, description: `${d.by} paired "${d.name}" (${d.platform})${d.canControl ? '' : ', view only'}.`, next: 'Not you? Revoke it in Settings > Phone app on the dashboard.', time: new Date().toISOString() }),
});
const peerHub = new PeerHub(store, {
  urls: PEER_URLS,
  token: PEER_TOKEN,
  onSync: (monitors, deleted) => {
    if (mergeMonitors({ store, scheduler, validate: r => validateMonitor(r, newMonitor({})) }, monitors, deleted)) statusCache.clear();
  },
});
// How this server is labelled to its peers (and on its own dashboard when it has peers).
const serverName = () => store.settings.serverName || store.settings.title;
const SYNC_MONITORS = PEER_URLS.length > 0 && Boolean(PEER_TOKEN);
if (PEER_URLS.length && !PEER_TOKEN) {
  console.warn('[peers] PEERS is set without PEER_TOKEN - /api/peer-status is public and unauthenticated, and monitors are NOT synced between servers. Set the same PEER_TOKEN on every server to protect it and turn on monitor sync.');
}
// The token and the monitor list travel on every poll: warn if that would cross the internet unencrypted.
function isPrivateHost(h) {
  h = h.replace(/^\[|\]$/g, '').toLowerCase();
  if (!h.includes('.') && !h.includes(':')) return true; // single-label name such as "raspberrypi"
  if (/\.(local|lan|home|internal|localdomain)$/.test(h)) return true;
  if (/^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true;
  return h === '::1' || /^(fc|fd|fe80)/.test(h);
}
if (PEER_TOKEN) {
  for (const u of PEER_URLS) {
    let host = '';
    try { host = new URL(u).hostname; } catch { /* already validated above */ }
    if (/^http:\/\//i.test(u) && host && !isPrivateHost(host)) {
      console.warn(`[peers] ${u} is plain http:// over a public address: the peer token and your monitor list would be sent unencrypted. Use https:// instead.`);
    }
  }
}
// Delete a monitor (the caller saves monitors.json and tombstones.json). The tombstone lets the deletion reach the
// peer server.
function removeMonitor(m) {
  const at = store.monitors.indexOf(m);
  if (at !== -1) store.monitors.splice(at, 1);
  scheduler.remove(m.id);
  store.deleteHistory(m.id);
  store.tombstones[m.id] = Date.now();
}

// Public hostnames served by the agents' Cloudflare tunnels become HTTP monitors automatically.
// Deleting one of those monitors remembers the hostname so it isn't added back.
// A hostname that no agent has reported for AUTO_GONE_MS (taken out of the tunnel, or a site that is gone) loses
// its auto-added monitor again; it isn't dismissed, so it comes back if the hostname does. When each hostname was
// last reported, and when each agent last sent a non-empty list, are kept in DATA_DIR/auto-seen.json.
const AUTO_GONE_MS = 24 * 3600e3;
const AUTO_SEEN_FILE = path.join(DATA_DIR, 'auto-seen.json');
const autoSeen = (() => {
  try {
    const d = JSON.parse(fs.readFileSync(AUTO_SEEN_FILE, 'utf8'));
    const o = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
    return { hosts: o(d.hosts), agents: o(d.agents), reports: o(d.reports) };
  } catch { return { hosts: {}, agents: {}, reports: {} }; }
})();
function saveAutoSeen() {
  const cutoff = Date.now() - 30 * 86400e3;
  for (const [h, t] of Object.entries(autoSeen.hosts)) if (t < cutoff) delete autoSeen.hosts[h];
  try { fs.writeFileSync(`${AUTO_SEEN_FILE}.tmp`, JSON.stringify(autoSeen)); fs.renameSync(`${AUTO_SEEN_FILE}.tmp`, AUTO_SEEN_FILE); } catch (err) { console.error('[infra] saving auto-seen.json failed:', err.message); }
}
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

// Auto-added monitors whose hostname has not been reported for a day. Nothing is removed:
// - while any configured agent hasn't reported in the last hour (its list may be the one with the hostname);
// - while any agent whose list had hostnames has sent empty lists for less than 48 h (its tunnel discovery may be
//   broken, not the hostnames gone; after 48 h of empty lists that is taken as real, so it can't block forever);
// - for hostnames WebManager still serves, for paused monitors, or when more than half (and more than 2) would go.
function pruneAutoMonitors(now = Date.now()) {
  for (const name of infra.tokens.keys()) if (!autoSeen.reports[name] || now - autoSeen.reports[name] > 3600e3) return 0;
  for (const [name, t] of Object.entries(autoSeen.agents)) if (infra.tokens.has(name) && now - t > 3600e3 && now - t < 48 * 3600e3) return 0;
  const served = new Set(Object.values(webmanager.siteHosts || {}).flatMap(x => x.hostnames || []));
  const auto = store.monitors.filter(m => m.autoHost && m.autoBy);
  let seenChanged = false;
  const gone = auto.filter(m => {
    if (m.paused || served.has(m.autoHost)) return false;
    if (!autoSeen.hosts[m.autoHost]) { autoSeen.hosts[m.autoHost] = now; seenChanged = true; return false; } // a day's grace
    return now - autoSeen.hosts[m.autoHost] > AUTO_GONE_MS;
  });
  if (seenChanged) saveAutoSeen();
  if (!gone.length) return 0;
  if (gone.length > 2 && gone.length > auto.length / 2) {
    console.warn(`[infra] ${gone.length} of ${auto.length} auto-added monitors have not been reported for a day: not removing them all at once (check the agents' tunnel discovery)`);
    return 0;
  }
  for (const m of gone) {
    removeMonitor(m);
    delete autoSeen.hosts[m.autoHost];
    console.log(`[infra] Removed monitor "${m.name}": no agent has reported ${m.autoHost} for over ${AUTO_GONE_MS / 3600e3} h`);
  }
  store.saveMonitors(); store.saveTombstones(); saveAutoSeen(); statusCache.clear();
  return gone.length;
}

infra.onPublic = (list, agent) => {
  const now = Date.now();
  const dismissed = new Set(store.settings.autoDismissed || []);
  const norm = u => String(u || '').toLowerCase().replace(/\/+$/, '');
  let added = 0, renamed = 0;
  const reported = list.slice(0, 200);
  for (const item of reported) {
    const host = String(item && item.host || '').toLowerCase();
    if (!HOSTNAME_RE.test(host)) continue;
    autoSeen.hosts[host] = now;
    if (dismissed.has(host)) continue;
    let target = `https://${host}/`;
    if (/^https?:\/\//.test(item.url || '')) {
      try { const u = new URL(String(item.url)); if (u.hostname === host) target = u.href; } catch { /* keep the default */ }
    }
    const existing = store.monitors.find(m => m.autoHost === host || norm(m.target) === norm(target));
    if (existing) {
      // Keep an auto-added monitor's name in step with its WebManager site (also after the site is renamed),
      // unless you renamed the monitor yourself (then it no longer has the "Name (host)" form).
      const want = item.name ? `${String(item.name).slice(0, 80)} (${host})` : null;
      if (existing.autoHost && want && existing.name !== want && (existing.name === host || existing.name.endsWith(` (${host})`))) {
        existing.name = want; existing.updatedAt = now; renamed++;
      }
      continue;
    }
    if (store.monitors.length >= 1000) break;
    const name = item.name ? `${String(item.name).slice(0, 80)} (${host})` : host;
    const m = newMonitor({ name, type: 'http', target, acceptedStatus: '200-499', interval: 20, timeout: 15, retries: 2, autoHost: host, autoBy: agent });
    store.monitors.push(m);
    scheduler.schedule(m, 1000 + added * 400);
    added++;
  }
  if (reported.length) autoSeen.agents[agent] = now;
  autoSeen.reports[agent] = now;   // reported at all, even an empty list
  saveAutoSeen();
  if (added || renamed) { store.saveMonitors(); statusCache.clear(); }
  if (added) console.log(`[infra] Added ${added} monitor(s) for tunnel hostnames reported by ${agent}`);
  if (renamed) console.log(`[infra] Renamed ${renamed} auto-added monitor(s) after their WebManager site`);
  pruneAutoMonitors(now);
};

// Drop history left behind by deleted monitors or peers removed from PEERS.
{
  const keep = new Set([...store.monitors.map(m => m.id), ...PEER_URLS.map(u => peerHub.peerId(u))]);
  const stale = Object.keys(store.history).filter(k => !keep.has(k));
  if (stale.length) { stale.forEach(k => delete store.history[k]); store.historyDirty = true; }
}

if (store.firstRun) {
  // With monitor sync on, a new server gets its monitors from its peers instead of example ones.
  // No example monitors: the agents add your tunnel hostnames and WebManager sites on their own.
  store.monitors = [];
  store.saveMonitors();
  store.saveSettings();
}

// ---------------------------------------------------------------- helpers

function loadDotEnv(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    if (line.trim().startsWith('#')) continue;
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"') && v.length > 1) || (v.startsWith("'") && v.endsWith("'") && v.length > 1)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, ''); // inline comment on an unquoted value
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

// "https://discord.com/api/webhooks/123/abcdef" -> "https://discord.com/…" (the path holds the secret).
function maskUrl(u) {
  try { const x = new URL(String(u)); return `${x.protocol}//${x.host}/…`; } catch { return '…'; }
}

function newMonitor(fields) {
  return {
    id: crypto.randomBytes(6).toString('hex'),
    name: '', type: 'http', target: '', port: null,
    interval: 20, timeout: 10, retries: 1,
    method: 'GET', acceptedStatus: '200-399', keyword: '', invertKeyword: false,
    ignoreTls: false, followRedirects: true, paused: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...fields,
  };
}

const int = (v, min, max, def) => {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return NaN;
  return Math.min(max, Math.max(min, Math.round(n)));
};

const bool = v => (typeof v === 'string' ? truthy(v) : Boolean(v));

function validateMonitor(input, base) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { monitor: base, errors: ['Expected a JSON object'] };
  const m = { ...base };
  const errors = [];
  const str = (v, max) => String(v ?? '').trim().slice(0, max);

  if ('name' in input) m.name = str(input.name, 100);
  if (!m.name) errors.push('Name is required');

  if ('type' in input) m.type = String(input.type);
  if (!['http', 'tcp', 'ping'].includes(m.type)) errors.push('Type must be http, tcp or ping');

  if ('port' in input) m.port = input.port === '' || input.port == null ? null : Number(input.port);
  if ('target' in input) m.target = str(input.target, 2000);

  if (!m.target) errors.push('Target is required');
  else if (m.type === 'http') {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(m.target) && !/^https?:\/\//i.test(m.target)) errors.push('Only http:// and https:// URLs are supported');
    else {
      if (!/^https?:\/\//i.test(m.target)) m.target = 'https://' + m.target;
      try { new URL(m.target); } catch { errors.push('Target must be a valid URL'); }
    }
  } else {
    // Be forgiving: accept "https://host/path", "host:port" and "[::1]" and reduce them to a host.
    let t = m.target;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
      try {
        const u = new URL(t);
        t = u.hostname;
        if (m.type === 'tcp' && m.port == null) m.port = Number(u.port) || (u.protocol === 'https:' ? 443 : u.protocol === 'http:' ? 80 : null);
      } catch { /* validated below */ }
    }
    const hostPort = t.match(/^\[?([^\]]+?)\]?:(\d{1,5})$/);
    if (hostPort && !/:.*:/.test(t.replace(/^\[.*\]/, ''))) {
      t = hostPort[1];
      if (m.type === 'tcp' && m.port == null) m.port = Number(hostPort[2]);
    }
    t = t.replace(/^\[(.*)\]$/, '$1');
    m.target = t;
    if (!HOST_RE.test(t) || t.startsWith('-')) errors.push('Target must be a hostname or IP address (no spaces)');
  }

  if (m.type === 'tcp' && !(Number.isInteger(m.port) && m.port >= 1 && m.port <= 65535)) errors.push('TCP monitors need a port between 1 and 65535');
  if (m.type !== 'tcp') m.port = null;

  m.interval = 'interval' in input ? int(input.interval, 10, 86400, 60) : m.interval;
  m.timeout = 'timeout' in input ? int(input.timeout, 1, 120, 10) : m.timeout;
  m.retries = 'retries' in input ? int(input.retries, 0, 10, 1) : m.retries;
  for (const k of ['interval', 'timeout', 'retries']) if (Number.isNaN(m[k])) errors.push(`${k} must be a number`);

  if ('method' in input) m.method = String(input.method).toUpperCase();
  if (!['GET', 'HEAD'].includes(m.method)) errors.push('Method must be GET or HEAD');

  if ('acceptedStatus' in input) m.acceptedStatus = str(input.acceptedStatus, 100) || '200-399';
  if (!/^\s*(\d{3}(\s*-\s*\d{3})?|\dxx)(\s*,\s*(\d{3}(\s*-\s*\d{3})?|\dxx))*\s*,?\s*$/i.test(m.acceptedStatus)) errors.push('Accepted status codes look like "200-299, 301" or "2xx"');

  if ('keyword' in input) m.keyword = str(input.keyword, 200);
  for (const k of ['invertKeyword', 'ignoreTls', 'followRedirects', 'paused']) if (k in input) m[k] = bool(input[k]);

  return { monitor: m, errors };
}

function round(n, d = 2) { return n == null ? null : Math.round(n * 10 ** d) / 10 ** d; }

function uptimeSet(fn) {
  return { '24h': round(fn(DAY)), '7d': round(fn(7 * DAY)), '30d': round(fn(30 * DAY)), '90d': round(fn(90 * DAY)) };
}

function showTargets(authed) { return authed || store.settings.publicShowTargets; }

// The dashboard asks for /api/status every few seconds from every open tab, and building it walks all
// the check history. Compute it at most every 2 seconds (per visitor type); anything changed through
// the API clears the cache so the UI never shows stale data after its own actions.
const statusCache = new Map();
function statusParts(authed) {
  const key = authed ? 'admin' : 'public';
  const hit = statusCache.get(key);
  if (hit && Date.now() - hit.t < 2000) return hit.data;
  const monitors = store.monitors.map(m => monitorSummary(m, authed));
  const counts = { up: 0, down: 0, pending: 0, paused: 0 };
  for (const m of monitors) counts[m.status] = (counts[m.status] || 0) + 1;
  const data = { self: selfSummary(authed), counts, monitors, peers: peerSummaries(authed) };
  statusCache.set(key, { t: Date.now(), data });
  return data;
}

function monitorSummary(m, authed) {
  const h = store.history[m.id] || { raw: [], status: 'pending' };
  const last = h.raw[h.raw.length - 1];
  const cutoff = Date.now() - DAY;
  const dayChecks = h.raw.filter(c => c.t >= cutoff && c.ok && typeof c.ms === 'number');
  const avg = dayChecks.length ? dayChecks.reduce((a, c) => a + c.ms, 0) / dayChecks.length : null;
  const out = {
    id: m.id,
    name: m.name,
    type: m.type,
    interval: m.interval,
    paused: m.paused,
    status: m.paused ? 'paused' : (h.status || 'pending'),
    downSince: !m.paused && h.status === 'down' ? h.downSince : null,
    last: last ? { t: last.t, ok: last.ok, ms: last.ms, msg: last.msg } : null,
    avgMs24h: round(avg, 1),
    uptime: uptimeSet(w => store.uptime(m.id, w)),
    recent: h.raw.slice(-60).map(c => ({ t: c.t, ok: c.ok, ms: c.ms, msg: c.msg })),
    cert: h.cert || null,
    auto: m.autoHost ? { host: m.autoHost, by: m.autoBy || null } : null,
  };
  if (showTargets(authed)) { out.target = m.target; out.port = m.port; }
  if (authed) out.config = m;
  return out;
}

function downsample(checks, maxPoints) {
  if (checks.length <= maxPoints) return checks.map(c => ({ t: c.t, ok: c.ok, ms: c.ms }));
  const size = Math.ceil(checks.length / maxPoints);
  const out = [];
  for (let i = 0; i < checks.length; i += size) {
    const group = checks.slice(i, i + size);
    const okOnes = group.filter(c => c.ok && typeof c.ms === 'number');
    out.push({
      t: group[group.length - 1].t,
      ok: group.every(c => c.ok),
      ms: okOnes.length ? round(okOnes.reduce((a, c) => a + c.ms, 0) / okOnes.length, 1) : null,
    });
  }
  return out;
}

function selfSummary(authed) {
  const s = store.self;
  const now = Date.now();
  const out = {
    status: 'up',
    startedAt: s.startedAt,
    firstStart: s.firstStart,
    processUptime: Math.round(process.uptime()),
    restarts: s.restarts,
    uptime: uptimeSet(w => store.selfUptime(w, now)),
    daily: store.selfDaily(90, now),
    lastDowntime: s.downtimes.length ? s.downtimes[s.downtimes.length - 1] : null,
    downtimeCount30d: s.downtimes.filter(d => d.end > now - 30 * DAY).length,
    events: s.events.slice(-20).reverse(),
    version: VERSION,
  };
  if (authed) {
    const mem = process.memoryUsage();
    out.host = {
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()} (${process.arch})`,
      node: process.version,
      osUptime: Math.round(os.uptime()),
      loadavg: process.platform === 'win32' ? null : os.loadavg().map(n => round(n)),
      memoryRss: mem.rss,
      systemMemory: { total: os.totalmem(), free: os.freemem() },
      cpus: os.cpus().length,
      dataDir: DATA_DIR,
    };
  }
  return out;
}

// One entry per configured peer: what it last reported about itself (`self`, absent until the
// first successful poll, kept around afterwards even if the peer later goes unreachable), plus
// the uptime of that peer as observed from here (`observedUptime` - what fraction of our polls
// reached it), which keeps working even if the peer's own self-tracking data can't be reached.
// Peer addresses follow the same rule as monitor targets: hidden from public visitors unless allowed.
function peerSummaries(authed) {
  return peerHub.entries().map((p, i) => ({
    ...(showTargets(authed) ? { url: p.url } : {}),
    name: p.named ? p.name : (showTargets(authed) ? p.name : `Server ${i + 1}`),
    reachable: p.reachable,
    error: p.error,
    checkedAt: p.checkedAt,
    lastSeen: p.lastSeen,
    version: p.version,
    self: p.self,
    observedUptime: uptimeSet(w => store.uptime(p.id, w)),
  }));
}

// ---------------------------------------------------------------- Schedule tab
// Homelab Status's own timed work, as "every N" rows (lib/schedule.js merges these with the agents' and GitHub's).
// Housekeeping (saving files, heartbeats, cleanup) is marked so the tab hides it by default.
const PEER_POLL_MS = Math.max(1000, Number(process.env.PEER_POLL_MS) || 20000);
function homelabJobs() {
  const rows = [];
  const self = 'Homelab Status';
  const row = (id, name, everyMs, last, extra = {}) => rows.push({
    id: `homelab:${id}`, kind: 'homelab', type: 'interval', name, where: self, host: self, everySec: Math.round(everyMs / 1000),
    scheduleText: everyText(Math.round(everyMs / 1000)), schedule: null, enabled: true, heavy: false, housekeeping: false,
    lastRun: last && last.t ? last : null, lastRuns: last && last.t ? [last] : [], ...extra,
  });
  for (const m of store.monitors) {
    const raw = ((store.history[m.id] || {}).raw || []).slice(-10);
    rows.push({
      id: `monitor:${m.id}`, kind: 'homelab', type: 'monitor', name: `Check: ${m.name}`, where: self, host: self,
      everySec: m.interval, scheduleText: everyText(m.interval), schedule: null, enabled: !m.paused, heavy: false, housekeeping: false,
      command: `${String(m.type || '').toUpperCase()} ${m.target || ''}${m.port ? `:${m.port}` : ''}`.trim(), link: '#uptime',
      lastRuns: raw.map(c => ({ t: c.t, end: typeof c.ms === 'number' ? c.t + c.ms : null, status: c.ok ? 'OK' : (c.msg ? `failed: ${String(c.msg).slice(0, 80)}` : 'failed') })),
    });
  }
  if (ci.enabled) {
    row('ci-poll', 'GitHub Actions poll (Local CI)', ci.pollMs, ci.polledAt ? { t: ci.polledAt, end: null, status: ci.error ? `error: ${ci.error}` : 'OK' } : null,
      { command: 'runners, runs and jobs of every repository; the repository list every 10 minutes', link: '#ci' });
    const si = ci.schedulesInfo();
    row('ci-schedules', 'Scheduled workflows refresh', si.everyMs, si.checkedAt ? { t: si.checkedAt, end: null, status: si.errors.length ? `${si.errors.length} repo(s) failed` : 'OK' } : null,
      { command: 'reads the "on: schedule" lines of every workflow and their last scheduled runs' });
  }
  if (webmanager.enabled) {
    const last = Math.max(0, ...((webmanager.view().servers || []).map(x => x.checkedAt || 0)));
    row('webmanager', 'WebManager status feed', webmanager.pollMs, last ? { t: last, end: null, status: null } : null, { command: 'GET /status/v1 on each WebManager server', link: '#webmanager' });
  }
  if (PEER_URLS.length) {
    const last = Math.max(0, ...peerHub.entries().map(p => p.checkedAt || 0));
    row('peers', 'Peer servers poll', PEER_POLL_MS, last ? { t: last, end: null, status: null } : null, { command: `GET /api/peer-status on ${PEER_URLS.length} peer(s)` });
  }
  if (infra.enabled) row('agent-offline', 'Agent offline check', 60e3, null, { command: 'alerts when an agent has not reported for 15 minutes' });
  row('heartbeat', 'Uptime heartbeat', selfTracker.heartbeatMs, store.self && store.self.lastHeartbeat ? { t: store.self.lastHeartbeat, end: null, status: null } : null,
    { housekeeping: true, command: "records this server's own uptime (data/self.json)" });
  row('save-history', 'Save check history', 30e3, null, { housekeeping: true, command: 'data/history.json' });
  row('flush-logs', 'Save agent logs, events and schedule history', 20e3, null, { housekeeping: true, command: 'data/agentlogs.json, events.json, checks.json, schedule-history.json' });
  row('cleanup', 'Session and sign-in cleanup', 10 * 60e3, null, { housekeeping: true, command: 'drops expired sessions and OAuth codes' });
  return rows;
}

// The Schedule tab / list_schedule view. Every call also notes the runs it sees (rows whose source reports only
// the newest run build up their last 10 that way); a timer does that every 10 minutes too.
function scheduleView({ from, to, frequent, bands } = {}) {
  const agents = infra.agentStates();
  const runLists = Object.fromEntries(agents.map(a => [a.name, infra.runList(a.name)]));
  const view = buildSchedule({ agents, scans: infra.scheduleScans(), runLists, ci: ci.scheduledWorkflows(), homelab: homelabJobs(), history: infra.scheduleHistory },
    { from, to, frequent, bands, now: Date.now() });
  if (noteHistory(infra.scheduleHistory, view)) infra.scheduleHistoryDirty = true;
  view.ci = ci.schedulesInfo();
  view.webmanager = webmanager.enabled ? { note: "WebManager's status feed doesn't list its scheduled jobs (certificate renewals, backups, source checks); when it runs in an LXC container on a host with agent 1.26+, that container's own timers and cron are listed under Container." } : null;
  return view;
}

// ---------------------------------------------------------------- http plumbing

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'" +
    (ALLOW_EMBED ? '' : "; frame-ancestors 'none'"),
  ...(ALLOW_EMBED ? {} : { 'X-Frame-Options': 'DENY' }),
};

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  const payload = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readBody(req, limit = 100 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', c => {
      if (tooBig) return; // keep draining so the client still gets our 413 instead of a dropped connection
      size += c.length;
      if (size > limit) { tooBig = true; chunks.length = 0; reject(Object.assign(new Error(`Request too large (limit ${Math.round(limit / 1024)} KB)`), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return;
      if (!chunks.length) return resolve({});
      let data;
      try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
      if (!data || typeof data !== 'object') return reject(Object.assign(new Error('Expected a JSON object'), { status: 400 }));
      resolve(data);
    });
    req.on('error', reject);
  });
}

// Behind a proxy, use the LAST X-Forwarded-For entry: that's the one our own proxy appended.
// The first entry is whatever the client sent, so trusting it would let anyone dodge the rate limits.
function clientIp(req) {
  const xff = TRUST_PROXY && req.headers['x-forwarded-for'];
  if (xff) {
    const last = String(xff).split(',').pop().trim();
    if (last) return last;
  }
  return req.socket.remoteAddress;
}

function isSecure(req) {
  if (req.socket.encrypted) return true;
  if (PUBLIC_URL.startsWith('https://')) return true;
  return TRUST_PROXY && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

// CDNs/proxies in front of the app (e.g. WebManager's Cloudflare) can cache app.js and style.css for
// hours regardless of our Cache-Control, so updates would not show. Referencing them as
// app.js?v=<content hash> from index.html makes every release a new URL.
const ASSET_VERSION = (() => {
  const h = crypto.createHash('sha1');
  for (const f of ['app.js', 'dashboard.js', 'schedule-core.js', 'style.css']) { try { h.update(fs.readFileSync(path.join(PUBLIC_DIR, f))); } catch { /* missing file: served as 404 later */ } }
  return h.digest('hex').slice(0, 10);
})();

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, 'Bad request'); }
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    const ext = path.extname(file);
    if (file === path.join(PUBLIC_DIR, 'index.html')) {
      data = Buffer.from(data.toString('utf8').replace(/((?:src|href)="(?:app\.js|dashboard\.js|schedule-core\.js|style\.css))"/g, `$1?v=${ASSET_VERSION}"`));
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // Always revalidate so updates show up immediately (the files are tiny).
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

// ---------------------------------------------------------------- routes

async function handleApi(req, res, url) {
  const method = req.method;
  let p = url.pathname.replace(/\/+$/, '') || '/';
  // Ids in paths become object keys (chats, agents, logs): "__proto__", "constructor" and friends never name one.
  if (/\/(__[a-z]*__?|constructor|prototype)(\/|$)/i.test(p)) return send(res, 404, { error: 'Not found' });

  // ---- paired phones and tablets (lib/devices.js)
  // The app trades its pairing code for a device token here. No sign-in: the code is the proof.
  if (p === '/api/app/pair' && method === 'POST') {
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'Content-Type must be application/json' });
    const body = await readBody(req, 4096);
    try {
      const r = devices.pair(body.code, { name: body.name, platform: body.platform }, clientIp(req));
      return send(res, 200, { token: r.token, device: r.device, title: store.settings.title, version: VERSION });
    } catch (err) {
      if (!err.status) throw err;
      return send(res, err.status, { error: err.message });
    }
  }
  // /api/app/<path> is /api/<path> for a paired device: same answers, same rules, signed in by its token. The paths
  // that have their own credentials or make new sign-ins are not reachable this way.
  let deviceUser = null;
  if (p.startsWith('/api/app/')) {
    const found = devices.check(req, clientIp(req));
    // revoked: true is the only answer that tells the app to forget its token. A lockout or a pairer who is
    // (for now) not allowed in must not cost the phone its pairing.
    if (!found.user) return send(res, found.status, { error: found.error, revoked: found.revoked === true });
    deviceUser = found.user;
    // The app's "Unpair this device": takes it off the list too.
    if (p === '/api/app/self' && method === 'DELETE') { devices.revoke(deviceUser.deviceId); return send(res, 200, { ok: true }); }
    p = `/api/${p.slice('/api/app/'.length)}`;
    if (/^\/api\/(app|agent|auth|devices|peer-status|oauth|export|import)(\/|$)/.test(p)) return send(res, 404, { error: 'Not found' });
  }
  // /api/peer-status has its own token. Its Authorization header is not an admin credential, so it
  // must not be tried as one (that would count every peer poll as a failed admin-password guess).
  // Agent reports carry an agent token, not an admin credential: don't try it as one either.
  const user = deviceUser || (p === '/api/peer-status' || p.startsWith('/api/agent/') ? null : auth.user(req, clientIp(req)));
  const authed = Boolean(user);
  const needAuth = () => { if (!authed) { send(res, 401, { error: 'Login required' }); return true; } return false; };
  // Anything that changes something: monitors, agent work (runs as root on the Proxmox hosts), approvals,
  // container and server actions, settings. Signed in is not enough (see Auth.canControl).
  const canControl = auth.canControl(user);
  const needControl = () => {
    if (needAuth()) return true;
    if (canControl) return false;
    send(res, 403, { error: user.method === 'token'
      ? 'The API token is read-only for this. Set CONTROL_API_TOKEN=1 on the server to let it control agents and servers.'
      : 'Only the emails in ADMIN_EMAILS can do this. Set ADMIN_EMAILS on the server.' });
    return true;
  };
  const needJson = () => {
    // Cheap CSRF protection: browsers cannot send application/json cross-site without a CORS preflight.
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) { send(res, 415, { error: 'Content-Type must be application/json' }); return true; }
    return false;
  };
  const canView = authed || store.settings.publicDashboard;
  if (method !== 'GET' && method !== 'HEAD') res.on('finish', () => statusCache.clear());

  // Health check for Docker / external monitors. Always public.
  if (p === '/api/health' && (method === 'GET' || method === 'HEAD')) {
    return send(res, 200, { status: 'ok', uptime: Math.round(process.uptime()), version: VERSION, time: new Date().toISOString() });
  }

  // What sibling instances poll to federate with this one. Public unless PEER_TOKEN is set;
  // never includes monitors, targets or host details - only this server's own uptime record.
  if (p === '/api/peer-status' && (method === 'GET' || method === 'HEAD')) {
    if (!peerHub.authorizeIncoming(req, clientIp(req))) return send(res, 401, { error: 'Invalid or missing peer token' });
    const payload = { name: serverName(), version: VERSION, time: Date.now(), self: selfSummary(false) };
    // Monitor definitions (with their targets) only go to peers that proved they hold the shared token.
    if (PEER_TOKEN) { payload.monitors = store.monitors; payload.deleted = store.tombstones; }
    return send(res, 200, payload);
  }

  if (p === '/api/status' && method === 'GET') {
    const base = {
      title: store.settings.title,
      authed,
      canControl,
      user: user ? { name: user.name, email: user.email || null, picture: user.picture || null, method: user.method } : null,
      auth: auth.methods(),
      publicDashboard: store.settings.publicDashboard,
      serverName: serverName(),
      sync: SYNC_MONITORS,
      infra: infra.enabled,
      version: VERSION,
      serverTime: Date.now(),
    };
    if (!canView) return send(res, 200, { ...base, locked: true });
    return send(res, 200, { ...base, ...statusParts(authed) });
  }

  // Signing in and out happens at Cloudflare Access (the dashboard links to /cdn-cgi/access/logout), or, with
  // AUTH_MODE=password, here: the admin password gives an HttpOnly session cookie.
  if (p === '/api/auth/login' && method === 'POST' && auth.mode === 'password') {
    if (needJson()) return;
    const body = await readBody(req, 4096);
    const ip = clientIp(req);
    if (auth.loginBlocked(ip)) return send(res, 429, { error: 'Too many wrong passwords. Wait a minute.' });
    const token = auth.login(String(body.password || ''), ip);
    if (!token) return send(res, 401, { error: 'Wrong password' });
    return send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(token, isSecure(req)) });
  }
  if (p === '/api/auth/logout' && method === 'POST' && auth.mode === 'password') {
    if (needJson()) return;
    auth.logout(req);
    return send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie('', isSecure(req)) });
  }

  // ---- settings
  if (p === '/api/settings') {
    if (needAuth()) return;
    if (method === 'GET') {
      // Webhook URLs carry their own secret (Discord, Slack): only people who can change settings see them.
      const masked = canControl ? store.settings : { ...store.settings, webhooks: (store.settings.webhooks || []).map(maskUrl) };
      return send(res, 200, {
        ...masked,
        envWebhooks: Boolean(process.env.NOTIFY_WEBHOOK_URL),
        email: canControl ? notifier.mailer.status() : { enabled: notifier.mailer.enabled },
        peers: { count: PEER_URLS.length, sync: SYNC_MONITORS },
        webmanagerAlerts: Boolean(store.settings.webmanagerAlerts),
        webmanager: { configured: webmanager.enabled },
        auth: { ...auth.methods(), adminEmails: auth.admins, tokenSource: auth.source },
      });
    }
    if (method === 'PUT') {
      if (needControl() || needJson()) return;
      const body = await readBody(req);
      const s = store.settings;
      if ('webhooks' in body) {
        const list = (Array.isArray(body.webhooks) ? body.webhooks : String(body.webhooks ?? '').split(/\r?\n/)).map(u => String(u).trim()).filter(Boolean);
        for (const u of list) {
          let ok = /^https?:\/\//i.test(u);
          try { new URL(u); } catch { ok = false; }
          if (!ok) return send(res, 400, { error: `Invalid webhook URL: ${u}` });
        }
        s.webhooks = list.slice(0, 20);
      }
      if ('title' in body) s.title = String(body.title ?? '').trim().slice(0, 100) || 'Homelab Status';
      if ('serverName' in body) s.serverName = String(body.serverName ?? '').trim().slice(0, 100);
      if ('publicShowTargets' in body) s.publicShowTargets = bool(body.publicShowTargets);
      if ('publicDashboard' in body) s.publicDashboard = bool(body.publicDashboard);
      if ('webmanagerAlerts' in body) s.webmanagerAlerts = bool(body.webmanagerAlerts);
      if ('agentAccess' in body) s.agentAccess = String(body.agentAccess ?? '').trim().slice(0, 1000);
      store.saveSettings();
      return send(res, 200, s);
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  // ---- Claude connector: the clients connected through OAuth (Settings → Connected clients)
  if (p === '/api/oauth/clients' && method === 'GET') {
    if (needAuth()) return;
    return send(res, 200, { enabled: Boolean(connector), url: connector ? `${PUBLIC_URL}/mcp` : null, reason: connector ? null : !MCP_ENABLED ? 'MCP_ENABLED is off' : 'PUBLIC_URL is not set', clients: oauth ? oauth.connected() : [] });
  }
  const oc = p.match(/^\/api\/oauth\/clients\/(hsc_[a-f0-9]{32})$/);
  if (oc && method === 'DELETE') {
    if (needControl()) return;
    if (!oauth || !oauth.revokeClient(oc[1])) return send(res, 404, { error: 'Client not found' });
    console.log(`[oauth] ${user.email || user.name || 'admin'} revoked client ${oc[1].slice(0, 12)}…`);
    return send(res, 200, { ok: true });
  }

  if (p === '/api/settings/test-notification' && method === 'POST') {
    if (needControl() || needJson()) return;
    if (!notifier.urls().length && !notifier.mailer.enabled) return send(res, 400, { error: 'No webhooks or email configured' });
    return send(res, 200, { results: await notifier.test() });
  }

  if (p === '/api/export' && method === 'GET') {
    if (needAuth()) return;
    return send(res, 200, { version: VERSION, exportedAt: new Date().toISOString(), settings: canControl ? store.settings : { ...store.settings, webhooks: (store.settings.webhooks || []).map(maskUrl) }, monitors: store.monitors },
      { 'Content-Disposition': 'attachment; filename="uptime-monitor-export.json"' });
  }

  if (p === '/api/import' && method === 'POST') {
    if (needControl() || needJson()) return;
    const body = await readBody(req, 2 * 1024 * 1024);
    const list = Array.isArray(body) ? body : body.monitors;
    if (!Array.isArray(list)) return send(res, 400, { error: 'Expected { "monitors": [...] }' });
    if (list.length > 500) return send(res, 400, { error: 'Too many monitors in one import (max 500)' });
    if (store.monitors.length + list.length > 1000) return send(res, 400, { error: 'Too many monitors (max 1000 in total)' });
    const added = [];
    for (const [i, item] of list.entries()) {
      const { monitor, errors } = validateMonitor(item, newMonitor({}));
      if (errors.length) return send(res, 400, { error: `Monitor #${i + 1}${item && item.name ? ` (${item.name})` : ''}: ${errors.join(', ')}` });
      added.push(monitor);
    }
    store.monitors.push(...added);
    store.saveMonitors();
    added.forEach((m, i) => scheduler.schedule(m, 500 + i * 250));
    return send(res, 200, { imported: added.length });
  }

  // ---- monitors
  // Viewing needs a sign-in (or a public dashboard); adding, editing, pausing, checking and deleting monitors
  // needs control rights (ADMIN_EMAILS, or the API token only with CONTROL_API_TOKEN=1).
  if (p === '/api/monitors') {
    if (method === 'GET') {
      if (!canView) return send(res, 401, { error: 'Login required' });
      return send(res, 200, store.monitors.map(m => monitorSummary(m, authed)));
    }
    if (method === 'POST') {
      if (needControl() || needJson()) return;
      const body = await readBody(req);
      const { monitor, errors } = validateMonitor(body, newMonitor({}));
      if (errors.length) return send(res, 400, { error: errors.join('. ') });
      store.monitors.push(monitor);
      store.saveMonitors();
      scheduler.schedule(monitor, 100);
      return send(res, 201, monitorSummary(monitor, true));
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  const match = p.match(/^\/api\/monitors\/([a-f0-9]+)(\/check)?$/);
  if (match) {
    const id = match[1];
    const idx = store.monitors.findIndex(m => m.id === id);
    if (idx === -1) return send(res, canView ? 404 : 401, { error: canView ? 'Monitor not found' : 'Login required' });
    const m = store.monitors[idx];

    if (match[2]) {
      if (method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
      if (needControl() || needJson()) return;
      await scheduler.run(id);
      return send(res, 200, monitorSummary(store.monitors.find(x => x.id === id) || m, true));
    }

    if (method === 'GET') {
      if (!canView) return send(res, 401, { error: 'Login required' });
      const h = store.history[id] || { raw: [], events: [] };
      return send(res, 200, {
        ...monitorSummary(m, authed),
        checks24h: downsample(h.raw.filter(c => c.t >= Date.now() - DAY), 288),
        daily: store.daily(id, 90),
        events: (h.events || []).slice(-30).reverse(),
      });
    }
    if (method === 'PUT') {
      if (needControl() || needJson()) return;
      const body = await readBody(req);
      // Look the monitor up again: while the body was arriving, a peer sync or another request may
      // have changed, moved or deleted it, and the position found earlier could now be a different one.
      const at = store.monitors.findIndex(x => x.id === id);
      if (at === -1) return send(res, 404, { error: 'Monitor not found (it was deleted)' });
      const current = store.monitors[at];
      const { monitor, errors } = validateMonitor(body, current);
      if (errors.length) return send(res, 400, { error: errors.join('. ') });
      monitor.updatedAt = Date.now();
      // Paused or unpaused by hand: WebManager no longer unpauses it. (The form sends `paused` with every edit, so
      // only a real change counts: renaming a monitor must not strand it paused.)
      if ('paused' in body && Boolean(monitor.paused) !== Boolean(current.paused)) delete monitor.pausedBy;
      const targetChanged = monitor.type !== current.type || monitor.target !== current.target || monitor.port !== current.port;
      const pausedNow = monitor.paused && !current.paused;
      store.monitors[at] = monitor;
      store.saveMonitors();
      if (targetChanged || pausedNow) scheduler.reset(id);
      scheduler.schedule(monitor, 200);
      return send(res, 200, monitorSummary(monitor, true));
    }
    if (method === 'DELETE') {
      if (needControl()) return;
      if (m.autoHost) {
        store.settings.autoDismissed = [...new Set([...(store.settings.autoDismissed || []), m.autoHost])].slice(-500);
        // Dismissed by hand now: WebManager serving it again must not un-dismiss it.
        if ((store.settings.webmanagerDismissed || []).includes(m.autoHost)) {
          store.settings.webmanagerDismissed = store.settings.webmanagerDismissed.filter(h => h !== m.autoHost);
        }
        store.saveSettings();
      }
      removeMonitor(m);
      store.saveMonitors();
      store.saveTombstones();
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  // ---- infrastructure agents
  // Agents POST their report here every few minutes and get back approvals and tasks to act on.
  if (p === '/api/agent/report' && method === 'POST') {
    const name = infra.agentFrom(req);
    if (!name) return send(res, 401, { error: 'Invalid or missing agent token' });
    if (needJson()) return;
    const body = await readBody(req, 2 * 1024 * 1024);
    return send(res, 200, { ok: true, ...infra.receive(name, body) });
  }

  // Quick channel: the agent posts task progress and waits (up to 25 s) for new work, so requests from
  // the dashboard reach it within a second instead of at its next 5-minute report.
  if (p === '/api/agent/sync' && method === 'POST') {
    const name = infra.agentFrom(req);
    if (!name) return send(res, 401, { error: 'Invalid or missing agent token' });
    if (needJson()) return;
    const body = await readBody(req, 512 * 1024);
    infra.applyResults(name, body);
    const wait = Math.max(0, Math.min(25, Number(body.wait) || 0)) * 1000;
    // Watch the response, not the request: req 'close' already fired once the body was read.
    let closed = false;
    res.on('close', () => { closed = true; });
    const out = await infra.waitFor(name, wait);
    if (closed) return;
    return send(res, 200, { ok: true, ...out });
  }

  // One host updates at a time: agents take this lease before updating or rebooting (see Infra.lease).
  if (p === '/api/agent/lease' && method === 'POST') {
    const name = infra.agentFrom(req);
    if (!name) return send(res, 401, { error: 'Invalid or missing agent token' });
    if (needJson()) return;
    const body = await readBody(req, 4096);
    return send(res, 200, infra.lease(name, body));
  }

  // Everything else about the infrastructure is for signed-in admins only, even on a public dashboard:
  // it names hosts, containers and IPs, and lets you send the agents work.
  // Settings > Phone app: a pairing code for the person signed in, the paired devices, and Revoke.
  if (p === '/api/devices/code' && method === 'POST') {
    if (needAuth() || needJson()) return;
    if (!devices.canPair(user)) return send(res, 403, { error: 'Sign in on the dashboard yourself to pair a device (the API token and paired devices can\'t).' });
    try { return send(res, 200, devices.createCode(user)); } catch (err) { if (!err.status) throw err; return send(res, err.status, { error: err.message }); }
  }
  if (p === '/api/devices' && method === 'GET') {
    if (needAuth()) return;
    // Your own devices; everyone's when you may control (their names and who paired them are not for every viewer).
    const mine = d => devices.canPair(user) && d.by === (user.email || user.name);
    return send(res, 200, { devices: devices.list().filter(d => canControl || mine(d)), canPair: devices.canPair(user) });
  }
  const deviceMatch = p.match(/^\/api\/devices\/(d[a-f0-9]{16})$/);
  if (deviceMatch && method === 'DELETE') {
    if (needAuth()) return;
    // Your own devices, or anyone's when you may control.
    const row = devices.list().find(d => d.id === deviceMatch[1]);
    if (!row) return send(res, 404, { error: 'Device not found' });
    if (!canControl && !(devices.canPair(user) && row.by === (user.email || user.name))) return send(res, 403, { error: 'Only the person who paired it, or someone who may control, can revoke a device.' });
    devices.revoke(row.id);
    return send(res, 200, { ok: true });
  }

  // The Overview page's needs-attention list and counts, worked out on the server (the iPhone app's first page).
  if (p === '/api/overview' && method === 'GET') {
    if (needAuth()) return;
    return send(res, 200, await tools.find(t => t.name === 'get_overview').run({}, null));
  }

  if (p === '/api/infra' && method === 'GET') {
    if (needAuth()) return;
    const agents = infra.summary();
    return send(res, 200, { agents, backups: backupView(agents), backupPlan: infra.backupPlanView(), services: infra.services(), core: infra.coreSummary(), chats: infra.chatList(), updateLease: infra.leaseInfo(), agentAccess: store.settings.agentAccess || '', serverTime: Date.now() });
  }

  // The Schedule tab: every timed job (signed-in only, whatever PUBLIC_DASHBOARD says: it lists hosts, containers
  // and the commands jobs run). ?range=6h|24h|7d (default 24h) or ?from=&to= (ISO 8601, at most 8 days), &frequent=1
  // to include the runs of jobs that run more often than every 15 minutes (&bands=1: very many runs as one band).
  if (p === '/api/schedule' && method === 'GET') {
    if (needAuth()) return;
    const now = Date.now();
    const q = url.searchParams;
    const spans = { '6h': 6 * 3600e3, '24h': 24 * 3600e3, '7d': 7 * 24 * 3600e3 };
    const time = v => (/^\d{10,15}$/.test(v) ? Number(v) : Date.parse(v));   // ISO 8601 or ms since 1970
    let from = q.get('from') ? time(q.get('from')) : now;
    if (Number.isFinite(from)) from = Math.max(from, now - 864e5);   // before the default `to`, so an old `from` still gets a window
    let to = q.get('to') ? time(q.get('to')) : from + (spans[q.get('range')] || spans['24h']);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return send(res, 400, { error: 'from/to must be ISO 8601 times or ms since 1970, to after from (and from no more than a day ago)' });
    to = Math.min(to, from + 8 * 864e5);
    const view = scheduleView({ from, to, frequent: q.get('frequent') === '1', bands: q.get('bands') === '1' });
    // Commands can hold more than a schedule (paths, hosts, users): only for people who may control things.
    if (!canControl) for (const j of view.jobs) { j.command = null; j.user = null; }
    view.canSeeCommands = canControl;
    return send(res, 200, view);
  }

  // WebManager's status feed: signed-in only (like /api/infra), whatever PUBLIC_DASHBOARD says. Never part of
  // /api/status, /api/peer-status or the monitor sync.
  if (p === '/api/webmanager' && method === 'GET') {
    if (needAuth()) return;
    return send(res, 200, { ...webmanager.view(), serverTime: Date.now() });
  }

  // Local CI (GitHub Actions): signed-in only, like /api/infra. The token never leaves the server.
  if (p === '/api/ci' && method === 'GET') {
    if (needAuth()) return;
    return send(res, 200, { ...ci.view(), extra: ciBroker.view(), serverTime: Date.now() });
  }
  // "Run now" on a queued job: a one-shot runner for its repository straight away, past CI_MAX_CONCURRENT
  // (control only: it starts work on the runner machine, like approving work for the agents).
  if (p === '/api/ci/promote' && method === 'POST') {
    if (needControl() || needJson()) return;
    const body = await readBody(req, 4096);
    const helper = await ciBroker.promote(body.job, user.email || user.name || 'admin');
    return send(res, 201, { ok: true, helper });
  }
  // The runner machine's broker (CI_BROKER_TOKEN): picks up runner configs and reports how they went.
  if ((p === '/api/agent/ci/claim' || p === '/api/agent/ci/report') && method === 'POST') {
    if (!ciBroker.brokerFrom(req)) return send(res, 401, { error: 'Invalid or missing broker token' });
    if (needJson()) return;
    const body = await readBody(req, 16 * 1024);
    if (p.endsWith('/report')) return send(res, 200, ciBroker.report(body));
    let closed = false;
    res.on('close', () => { closed = true; });
    const out = await ciBroker.claim(body, Math.max(0, Math.min(25, Number(body.wait) || 0)) * 1000);
    if (closed) { ciBroker.unclaim(out.helpers); return; }
    return send(res, 200, out);
  }

  // ---- the status servers themselves (um-ha pair): see both, update either, from this one
  if (p === '/api/servers' && method === 'GET') {
    if (needAuth()) return;
    try {
      const r = await fetch(`${UM_HA_URL}/cluster`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error(`um-ha answered HTTP ${r.status}`);
      return send(res, 200, { available: true, ...(await r.json()) });
    } catch (err) {
      return send(res, 200, { available: false, error: err.cause ? String(err.cause.code || err.cause.message || err.cause) : err.message });
    }
  }
  if (p === '/api/servers/control' && method === 'POST') {
    if (needControl() || needJson()) return;
    const body = await readBody(req, 4096);
    const action = String(body.action || '');
    if (!['check', 'install', 'auto_on', 'auto_off', 'sync_now'].includes(action)) return send(res, 400, { error: 'Unknown action' });
    const payload = { action, target: body.target === 'peer' ? 'peer' : 'self', commit: body.commit ? String(body.commit).slice(0, 40) : undefined };
    try {
      const r = await fetch(`${UM_HA_URL}/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) return send(res, 400, { error: out.error || `um-ha answered HTTP ${r.status}` });
      console.log(`[servers] ${user.email || user.name || 'admin'}: ${action} on ${payload.target === 'peer' ? 'the other server' : 'this server'}`);
      return send(res, 200, out);
    } catch (err) {
      return send(res, 502, { error: `Could not reach um-ha on this server: ${err.message}` });
    }
  }

  // ---- chats with the agents
  if (p === '/api/infra/chats' && method === 'POST') {
    if (needControl() || needJson()) return;
    const body = await readBody(req, 16 * 1024);
    return send(res, 201, infra.createChat(String(body.scope || ''), body.title, user.email || user.name || 'admin'));
  }
  const cm = p.match(/^\/api\/infra\/chats\/([a-z0-9_-]{1,40})(\/rename)?$/i);
  if (cm) {
    if (needControl()) return;
    if (method === 'DELETE' && !cm[2]) { infra.deleteChat(cm[1]); return send(res, 200, { ok: true }); }
    if (method === 'POST' && cm[2]) { if (needJson()) return; const body = await readBody(req, 16 * 1024); return send(res, 200, infra.renameChat(cm[1], body.title)); }
    return send(res, 405, { error: 'Method not allowed' });
  }
  // Agent logs and update-run logs (read only).
  const lm = p.match(/^\/api\/infra\/([A-Za-z0-9_-]{1,40})\/(logs|events|runs\/([a-f0-9]{6,32}))$/);
  if (lm && method === 'GET') {
    if (needAuth()) return;
    if (lm[3]) return send(res, 200, infra.runLog(lm[1], lm[3]));
    if (lm[2] === 'events') return send(res, 200, { agent: lm[1], events: infra.agentEvents(lm[1]) });
    return send(res, 200, { agent: lm[1], lines: infra.agentLogs(lm[1]) });
  }
  const gm = p.match(/^\/api\/infra\/_all\/groups\/(g[a-f0-9]{10})$/);
  if (gm && method === 'DELETE') { if (needControl()) return; infra.deleteGroup(gm[1]); return send(res, 200, { ok: true }); }
  const dm = p.match(/^\/api\/infra\/([A-Za-z0-9_-]{1,40})\/tasks\/([a-f0-9]{12})$/);
  if (dm && method === 'DELETE') { if (needControl()) return; infra.deleteMessage(dm[1], dm[2]); return send(res, 200, { ok: true }); }

  // Backups > Plan (control only, JSON only like every other change): save, turn on/off, overwrite a hand-edited
  // managed job. The agent that manages the backup server carries it out on its next sync.
  if (p === '/api/backup-plan' && method === 'PUT') {
    if (needControl() || needJson()) return;
    const body = await readBody(req, 64 * 1024);
    return send(res, 200, infra.saveBackupPlan(body.plan, user.email || user.name || 'admin'));
  }
  if (p === '/api/backup-plan/state' && method === 'POST') {
    if (needControl() || needJson()) return;
    const body = await readBody(req, 4096);
    if (typeof body.enabled !== 'boolean') return send(res, 400, { error: 'enabled must be true or false' });
    return send(res, 200, infra.setBackupPlanEnabled(body.enabled, user.email || user.name || 'admin'));
  }
  if (p === '/api/backup-plan/overwrite' && method === 'POST') {
    if (needControl() || needJson()) return;
    const body = await readBody(req, 4096);
    return send(res, 200, infra.overwriteManagedJob(String(body.job || ''), user.email || user.name || 'admin'));
  }

  const im = p.match(/^\/api\/infra\/([A-Za-z0-9_-]{1,40})\/(decision|tasks|actions|policy)(?:\/([a-f0-9]{12})\/cancel)?$/);
  if (im) {
    if (method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
    if (needControl() || needJson()) return;
    const who = user.email || user.name || 'admin';
    const body = await readBody(req, 64 * 1024);
    if (im[2] === 'decision') {
      infra.decide(im[1], String(body.id || ''), String(body.decision || ''), who, Array.isArray(body.packages) ? body.packages.slice(0, 1000) : null);
      return send(res, 200, { ok: true });
    }
    if (im[3]) { if (im[2] !== 'tasks') return send(res, 404, { error: 'Not found' }); infra.cancelTask(im[1], im[3]); return send(res, 200, { ok: true }); }
    if (im[2] === 'policy') return send(res, 200, infra.setPolicy(im[1], { ...('securityOnly' in body ? { securityOnly: bool(body.securityOnly) } : {}), ...('pbs' in body ? { pbs: String(body.pbs) } : {}) }, who));
    if (im[2] === 'actions') return send(res, 201, infra.addAction(im[1], String(body.type || ''), body.vmid, who));
    if (!String(body.text || '').trim()) return send(res, 400, { error: 'Write a message first' });
    const chatId = body.chat ? String(body.chat).slice(0, 40) : null;
    if (im[1] === '_all') return send(res, 201, { tasks: infra.addGroupTask(body.text, who, chatId) });
    if (!infra.tokens.has(im[1])) return send(res, 404, { error: 'Unknown agent' });
    const chat = infra.chatFor(im[1], chatId, String(body.text || ''), who);
    return send(res, 201, infra.addTask(im[1], body.text, who, null, null, chat.id));
  }

  return send(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, 'Bad request'); }
  // No dot segments or backslashes in a path, encoded or not: the URL parser would fold "/api/app/../settings"
  // into "/api/settings" after a proxy (Cloudflare Access's bypass for api/app/) matched the path as written.
  if (/(^|[/\\]|%2f|%5c)(\.|%2e){1,2}([/\\?#]|%2f|%5c|$)|\\|%5c/i.test(String(req.url).split('?')[0])) return send(res, 400, 'Bad request');
  try {
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (connector && await connector.handle(req, res, url)) return;
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    if (!err.status) console.error('[http]', err);
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'Internal server error' }, err.status === 413 ? { Connection: 'close' } : {});
  }
});

// ---------------------------------------------------------------- lifecycle

server.on('error', err => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Set PORT to a different value.`);
  else if (err.code === 'EACCES') console.error(`No permission to listen on port ${PORT}. Use a port above 1024.`);
  else console.error(err);
  process.exit(1);
});

// Longer than typical reverse-proxy idle timeouts (nginx, Cloudflare, load balancers), so a proxy
// reusing an idle connection doesn't hit one we just closed and answer 502.
server.keepAliveTimeout = 65e3;
server.headersTimeout = 66e3;

server.listen(PORT, HOST, () => {
  // Start monitoring only once the web server is up.
  selfTracker.start();
  scheduler.start();
  if (PEER_URLS.length) peerHub.start();
  infra.start();
  webmanager.start();
  ci.start();
  setInterval(() => store.saveHistory(), 30e3).unref();
  // Note the runs the Schedule tab's rows report, even while nobody has the tab open (see scheduleView).
  setInterval(() => { try { scheduleView(); } catch (err) { console.error('[schedule]', err.message); } }, 10 * 60e3).unref();

  const shown = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST;
  console.log(`Homelab Status v${VERSION} running at http://${shown}:${PORT}`);
  if (PUBLIC_URL) console.log(`Public URL: ${PUBLIC_URL}`);
  console.log(`Data directory: ${DATA_DIR}`);
  console.log(`Monitoring ${store.monitors.length} target(s).`);
  console.log(infra.enabled ? `Infrastructure agents: ${[...infra.tokens.keys()].join(', ')}` : 'Infrastructure agents: none (set AGENT_TOKENS)');
  if (!ci.enabled) console.log('Local CI: off (set GITHUB_CI_TOKEN to show GitHub Actions runners and jobs)');
  else if (ciOrgs.orgs.length) {
    console.log(`Local CI: organizations ${ciOrgs.orgs.map(o => `${o.login} (read: ${o.tokenSetting}, runners: ${o.adminSetting})`).join(', ')}`);
  }
  if (PEER_URLS.length) console.log(`Federated with ${PEER_URLS.length} peer server(s): ${PEER_URLS.join(', ')} (monitor sync ${SYNC_MONITORS ? 'on' : 'off - set PEER_TOKEN'})`);
  const m = auth.methods();
  if (m.password) console.log(`Sign-in: the admin password (AUTH_MODE=password)${m.cloudflare ? `, and Cloudflare Access (${m.team})` : ''}`);
  else console.log(m.cloudflare ? `Sign-in: Cloudflare Access (${m.team})${auth.admins.length ? `, limited to ${auth.admins.join(', ')}, who can also control agents and servers` : ' - view only: nobody can control agents or servers until ADMIN_EMAILS is set'}` : 'Sign-in: none - set CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD');
  console.log(`API token: ${auth.controlToken ? 'can control agents and servers (CONTROL_API_TOKEN=1)' : 'read-only for agents and servers (set CONTROL_API_TOKEN=1 to change that)'}`);
  if (connector) console.log(`Claude connector: ${PUBLIC_URL}/mcp${m.password ? ' (connect while signed in with the admin password)' : m.cloudflare ? '' : ' (needs Cloudflare Access to connect)'}`);
  if (auth.generated) {
    console.log('');
    console.log('  An API token (ADMIN_PASSWORD) was generated for you.');
    console.log(`  It is saved in ${auth.source} (not shown here, so it stays out of the logs). Set ADMIN_PASSWORD to use your own.`);
    console.log('');
  } else {
    console.log(`API token (ADMIN_PASSWORD) source: ${auth.source}`);
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, saving data and shutting down...`);
  scheduler.stop();
  peerHub.stop();
  infra.stop();
  devices.flush();
  webmanager.stop();
  ci.stop();
  ciBroker.wake();
  if (oauth) { oauth.stop(); oauth.save(); }
  store.saveHistory(true);
  selfTracker.shutdown();
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 3000).unref();
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => shutdown(sig));
process.on('uncaughtException', err => console.error('[uncaught]', err));
process.on('unhandledRejection', err => console.error('[unhandled]', err));
