'use strict';
// Infrastructure agents (agent1, agent2, ...): each one monitors and updates the Proxmox host
// it lives on and POSTs a report here every few minutes. The dashboard shows those reports, and
// signed-in admins can approve/deny actions the agents are waiting on (host updates and reboots,
// risky container updates) and send them tasks ("why is X down?", "fix Y"). Decisions and tasks
// travel back to the agent in the response to its next report, so agents never need to be reachable.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const backupPlan = require('./backupplan');
const { nightlyLength } = require('./backups');

const OFFLINE_AFTER = 15 * 60e3;          // no report for this long = agent offline
const SERVICE_FORGET_MS = 2 * 86400e3;   // a service no longer reported is shown stale this long, then forgotten
const MAX_LOG_LINES = 5000;          // agent log lines kept per agent
const MAX_EVENTS = 3000;             // events kept per agent (and at most 30 days)
const MAX_TASKS = 400;               // tasks (chat messages + actions) kept per agent; oldest finished ones dropped first
const MAX_TASK_TEXT = 4000;
const MAX_OUTPUT = 20000;
const MERGE_MIN_AGENT = '1.16.0';   // first agent version that can write the one combined Datacenter answer

const { cleanScan } = require('./schedule');

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest();

class Infra {
  constructor(dataDir, notifier) {
    this.file = path.join(dataDir, 'infra.json');
    this.notifier = notifier;
    // AGENT_TOKENS="agent1:secret1,agent2:secret2"
    this.tokens = new Map();
    for (const part of String(process.env.AGENT_TOKENS || '').split(',')) {
      const i = part.indexOf(':');
      if (i < 1) continue;
      const name = part.slice(0, i).trim(), token = part.slice(i + 1).trim();
      if (/^[a-z0-9_-]{1,40}$/i.test(name) && token.length >= 16) this.tokens.set(name, sha256(token));
      else console.warn(`[infra] Ignoring AGENT_TOKENS entry for "${name}" (name must be letters/digits/-/_, token at least 16 characters)`);
    }
    this.data = { agents: {}, decisions: {}, tasks: {}, chats: {}, policy: {} };
    this.onPublic = null; // set by server.js: (publicServices, agentName) => void
    this.waiters = new Map(); // agent name -> Set of callbacks waiting in a long-poll
    try { Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch { /* first run */ }
    this.data.chats ||= {};
    this.data.policy ||= {};
    // Check history of internal services and core servers (moved out of infra.json in 2.11).
    this.checkFile = path.join(dataDir, 'checks.json');
    this.checks = readJsonFile(this.checkFile) || { svc: this.data.svc || {}, core: this.data.core || {} };
    this.checks.svc ||= {};
    this.checks.core ||= {};
    const migrated = Boolean(this.data.svc || this.data.core);
    delete this.data.svc;
    delete this.data.core;
    this.checksDirty = migrated; // write checks.json (and the slimmer infra.json) soon after an upgrade
    this.checksSavedAt = 0;
    this.migrateChats();
    this.saveTimer = null;
    // Agent logs (lines of each agent's ~/agent/logs/agent.log) and the agents' events (what Activity shows) are
    // kept here and saved to disk, so they survive restarts and redeploys. Agents only ever resend their newest
    // lines/events, so anything older would otherwise be gone after a restart.
    this.logFile = path.join(dataDir, 'agentlogs.json');
    this.eventFile = path.join(dataDir, 'events.json');
    this.logs = new Map(Object.entries(readJsonFile(this.logFile) || {}).filter(([, v]) => Array.isArray(v)));
    this.events = readJsonFile(this.eventFile) || {};
    this.logsDirty = false;
    this.eventsDirty = false;
    // Logs of finished update runs, per agent (saved: agents only resend recent ones in full).
    this.runLogFile = path.join(dataDir, 'runlogs.json');
    this.runLogs = {};
    try { this.runLogs = JSON.parse(fs.readFileSync(this.runLogFile, 'utf8')) || {}; } catch { /* none yet */ }
    // Every timed job each agent found (Schedule tab, agent 1.26+): its latest scan, written when a new one arrives.
    // Kept out of infra.json and /api/infra (it can be a few hundred KB). Plus the runs this server has seen of
    // jobs whose source reports only the newest one (schedule-history.json, at most every 20 s).
    this.scheduleFile = path.join(dataDir, 'schedule.json');
    this.scheduleHistoryFile = path.join(dataDir, 'schedule-history.json');
    const saved = readJsonFile(this.scheduleFile);
    this.schedules = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    const hist = readJsonFile(this.scheduleHistoryFile);
    this.scheduleHistory = hist && typeof hist === 'object' && !Array.isArray(hist) ? hist : {};
    this.scheduleHistoryDirty = false;
  }

  // The agent's schedule scan from a report: a full one is stored; {rev, t} alone means "unchanged since rev".
  storeSchedule(name, sc) {
    if (!sc || typeof sc !== 'object' || !Array.isArray(sc.jobs)) return;
    const clean = cleanScan(sc);
    if (!clean) return;
    this.schedules[name] = clean;
    try { fs.writeFileSync(`${this.scheduleFile}.tmp`, JSON.stringify(this.schedules)); fs.renameSync(`${this.scheduleFile}.tmp`, this.scheduleFile); } catch (err) { console.error('[infra] schedule save failed:', err.message); }
  }

  scheduleScans() {
    const out = {};
    for (const name of [...this.tokens.keys(), ...Object.keys(this.data.agents)]) if (this.schedules[name]) out[name] = this.schedules[name];
    return out;
  }

  get enabled() { return this.tokens.size > 0; }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), 500);
    this.saveTimer.unref?.();
  }

  saveNow() {
    clearTimeout(this.saveTimer);
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch (err) { console.error('[infra] save failed:', err.message); }
  }

  // Returns the agent name for a valid "Authorization: Bearer <token>", else null.
  agentFrom(req) {
    const header = String(req.headers.authorization || '');
    if (!header.startsWith('Bearer ')) return null;
    const h = sha256(header.slice(7).trim());
    for (const [name, hash] of this.tokens) if (crypto.timingSafeEqual(h, hash)) return name;
    return null;
  }

  // An agent's report arrives. Store it, raise notifications for anything new, and answer with the
  // decisions and tasks it should act on.
  receive(name, report) {
    const now = Date.now();
    const prev = this.data.agents[name];
    const wasOffline = prev && prev.offlineNotified;
    this.data.agents[name] = { report: sanitizeReport(report), receivedAt: now, offlineNotified: false,
      ...(prev && prev.checksAt ? { checksAt: prev.checksAt } : {}), ...(prev && prev.lastSync ? { lastSync: prev.lastSync } : {}) };
    if (Array.isArray(report.runLogs)) this.storeRunLogs(name, report.runLogs);
    if (report.scheduleScan) this.storeSchedule(name, report.scheduleScan);

    if (wasOffline) this.notify('up', `✅ ${name} is reporting again`, `The connector agent on ${name} is sending reports again, so its containers, backups and updates are visible again.`, { event: 'agent_online', where: name, next: 'Nothing.' });

    // New warnings/errors since the last report.
    // Compared with the saved history (not only the previous report), so a restart doesn't re-alert old events.
    const history = this.events[name] || [];
    const seen = new Set([...history.map(e => e.id), ...((prev && prev.report && prev.report.events) || []).map(e => e.id)]);
    const fresh = Boolean(prev || history.length); // the very first report ever: don't alert its backlog
    for (const e of (Array.isArray(report.events) ? report.events : [])) {
      if (!e || seen.has(e.id) || !fresh) continue;
      if (e.level === 'error') this.notify('down', `🚨 ${name}: ${e.msg}`.slice(0, 200), `${name} reported an error: ${e.msg}`, { event: 'agent_error', where: name, next: `Open ${name} on the dashboard and read the log around this event, then fix the job it names.` });
      else if (e.level === 'warn') this.notify('warning', `⚠️ ${name}: ${e.msg}`.slice(0, 200), `${name} reported a warning: ${e.msg}`, { event: 'agent_warning', where: name, next: 'Usually harmless. Check the dashboard if it repeats.' });
    }
    this.mergeEvents(name, report.events); // after the alert check above, which compares against the history
    // New items waiting for approval.
    const had = new Set(((prev && prev.report && prev.report.pending) || []).map(p => p.id));
    for (const p of (report.pending || [])) {
      if (p && !had.has(p.id) && prev) this.notify('warning', `🟡 ${name} needs approval: ${p.summary}`.slice(0, 200), `${name} wants to do this and is waiting for your approval: ${p.summary}`, { event: 'needs_approval', where: name, next: 'Open the dashboard → Approvals and approve or deny it. Nothing happens until you do.' });
    }

    // Guests (containers + VMs) that exist: services of any other vmid are forgotten.
    const vmids = Array.isArray(report.containers)
      ? new Set([...report.containers, ...(Array.isArray(report.vms) ? report.vms : [])].map(c => c.vmid)) : null;
    if (prev && prev.checksAt && now - prev.checksAt < 3 * 60e3) {
      this.forgetServices(name, vmids); // the minute-by-minute checks already recorded these; just drop deleted containers
    } else {
      this.trackCore(name, Array.isArray(report.core) ? report.core : [], now);
      this.trackServices(name, Array.isArray(report.services) ? report.services : [], now, vmids);
    }
    if (this.onPublic && Array.isArray(report.public)) {
      try { this.onPublic(report.public, name); } catch (err) { console.error('[infra] auto monitors:', err.message); }
    }

    this.applyResults(name, report);
    // Forget decisions about items the agent no longer reports, once acknowledged.
    const decisions = this.data.decisions[name] || {};
    const pendingIds = new Set((report.pending || []).map(p => p.id));
    for (const [id, d] of Object.entries(decisions)) if (d.acked && !pendingIds.has(id) && now - d.at > 86400e3) delete decisions[id];

    this.save();
    return this.outbox(name);
  }

  // Task progress/results and decision acknowledgements from the agent (full report or quick sync).
  applyResults(name, body) {
    const now = Date.now();
    const tasks = this.data.tasks[name] || [];
    const finishedGroups = new Set();
    for (const r of (Array.isArray(body.taskResults) ? body.taskResults : [])) {
      const t = tasks.find(x => x.id === r.id);
      if (!t || t.status === 'cancelled') continue;
      if (t.group && !t.merge && (r.status === 'done' || r.status === 'failed')) finishedGroups.add(t.group);
      if (['running', 'done', 'failed'].includes(r.status)) t.status = r.status;
      if (typeof r.output === 'string') t.output = r.output.slice(-MAX_OUTPUT);
      if (r.usage && typeof r.usage === 'object') t.usage = r.usage;
      // A Datacenter message this agent's host had nothing to do with: left out of the merged answer.
      if (r.notMine === true) t.notMine = true;
      if (r.status === 'running' && !t.startedAt) t.startedAt = now;
      if (r.status === 'done' || r.status === 'failed') t.finishedAt = t.finishedAt || now;
    }
    const decisions = this.data.decisions[name] || {};
    for (const id of (Array.isArray(body.acked) ? body.acked : [])) if (decisions[id]) decisions[id].acked = true;
    const agent = this.data.agents[name];
    if (agent) {
      agent.lastSync = now;
      // Live progress of an update run (null when none is running; absent from agents older than 1.7).
      if ('progress' in body) { agent.progress = cleanProgress(body.progress); agent.progressAt = now; }
      // An approved Proxmox host update, which runs alongside it (agent 1.31+; an older agent never sends it).
      agent.hostProgress = cleanProgress(body.hostProgress);
    }
    for (const g of finishedGroups) this.mergeGroup(g); // after lastSync: the agent that just answered counts as online
    if (Array.isArray(body.logs)) this.mergeLogs(name, body.logs);
    // Service and core-server checks, every 20 s from the agent's hl-poll loop (agent 1.12+; 60 s before 1.13.1).
    if (agent && body.checks && typeof body.checks === 'object') {
      const c = body.checks;
      if (Array.isArray(c.core)) this.trackCore(name, c.core.slice(0, 20), now);
      if (Array.isArray(c.services)) this.trackServices(name, c.services.slice(0, 500), now, null);
      agent.checksAt = now;
    }
    this.save();
  }

  mergeLogs(name, lines) {
    const list = this.logs.get(name) || [];
    const key = l => `${l.t}|${l.p}|${l.m}`;
    const have = new Set(list.map(key));
    for (const raw of lines.slice(-1000)) {
      const l = cleanLine(raw);
      if (l && !have.has(key(l))) { list.push(l); have.add(key(l)); this.logsDirty = true; }
    }
    list.sort((a, b) => a.t - b.t);
    this.logs.set(name, list.slice(-MAX_LOG_LINES));
  }

  // Events from reports (each report carries only the agent's newest ones), merged by id and kept for 30 days.
  mergeEvents(name, events) {
    if (!Array.isArray(events)) return;
    const list = (this.events[name] ||= []);
    const have = new Set(list.map(e => e.id));
    const cutoff = Date.now() - 30 * 86400e3;
    for (const e of events) {
      if (!e || typeof e.id !== 'string' || have.has(e.id) || !(num(e.t) > cutoff)) continue;
      list.push({ id: e.id.slice(0, 40), t: num(e.t), level: ['info', 'warn', 'error'].includes(e.level) ? e.level : 'info', msg: str(e.msg, 1000) });
      have.add(e.id);
      this.eventsDirty = true;
    }
    if (!this.eventsDirty) return;
    list.sort((a, b) => a.t - b.t);
    this.events[name] = list.filter(e => e.t > cutoff).slice(-MAX_EVENTS);
  }

  agentEvents(name) {
    if (!this.tokens.has(name) && !this.data.agents[name]) throw httpError(404, 'Unknown agent');
    return this.events[name] || [];
  }

  flushLogs(force = false) {
    const write = (file, data) => {
      try { fs.writeFileSync(`${file}.tmp`, JSON.stringify(data)); fs.renameSync(`${file}.tmp`, file); } catch (err) { console.error(`[infra] saving ${path.basename(file)} failed:`, err.message); }
    };
    if (this.logsDirty) { this.logsDirty = false; write(this.logFile, Object.fromEntries(this.logs)); }
    if (this.eventsDirty) { this.eventsDirty = false; write(this.eventFile, this.events); }
    if (this.scheduleHistoryDirty) { this.scheduleHistoryDirty = false; write(this.scheduleHistoryFile, this.scheduleHistory); }
    if (this.checksDirty && (force || Date.now() - this.checksSavedAt >= 60e3)) {
      this.checksDirty = false; this.checksSavedAt = Date.now(); write(this.checkFile, this.checks);
    }
  }

  agentLogs(name) {
    if (!this.tokens.has(name) && !this.data.agents[name]) throw httpError(404, 'Unknown agent');
    return this.logs.get(name) || [];
  }

  storeRunLogs(name, runs) {
    const mine = (this.runLogs[name] ||= {});
    let changed = false;
    for (const r of runs.slice(-20)) {
      if (!r || typeof r.id !== 'string' || !/^[a-f0-9]{6,32}$/.test(r.id)) continue;
      const prev = mine[r.id];
      const log = Array.isArray(r.log) ? r.log.slice(-800).map(cleanLine).filter(Boolean) : (prev && prev.log) || null;
      const next = {
        id: r.id, t: num(r.t), end: num(r.end), kind: str(r.kind, 20), mode: str(r.mode, 20), title: str(r.title, 200) || 'Update',
        level: str(r.level, 10), summary: str(r.summary, 600), done: num(r.done), total: num(r.total), log,
        ...(r.target === 'pbs' ? { target: 'pbs' } : {}),
      };
      if (!prev || (log && (!prev.log || prev.log.length !== log.length)) || prev.end !== next.end) {
        mine[r.id] = next; changed = true;
        // A run that just ended (seen finishing within the last 30 min, so a restart or the first report never replays old ones).
        if (next.end && (!prev || !prev.end) && Date.now() - next.end < 30 * 60e3 && this.notifier && this.notifier.updateRun) {
          Promise.resolve(this.notifier.updateRun(name, next)).catch(() => {});
        }
      }
    }
    const ids = Object.keys(mine).sort((a, b) => (mine[b].t || 0) - (mine[a].t || 0));
    for (const id of ids.slice(40)) { delete mine[id]; changed = true; }
    if (changed) {
      try { fs.writeFileSync(`${this.runLogFile}.tmp`, JSON.stringify(this.runLogs)); fs.renameSync(`${this.runLogFile}.tmp`, this.runLogFile); } catch (err) { console.error('[infra] run log save failed:', err.message); }
    }
  }

  runList(name) {
    return Object.values(this.runLogs[name] || {}).map(({ log, ...meta }) => ({ ...meta, lines: log ? log.length : 0 })).sort((a, b) => (b.t || 0) - (a.t || 0));
  }

  runLog(name, id) {
    const r = (this.runLogs[name] || {})[id];
    if (!r) throw httpError(404, 'Log not found');
    return r;
  }

  // What the agent should act on now.
  // The nightly-update policy rides along on every answer (it does not wake a long-poll, so an older agent that
  // ignores it can't end up in a busy loop); the agent applies it and echoes it back in its report.
  outbox(name) {
    const tasks = this.data.tasks[name] || [];
    const decisions = this.data.decisions[name] || {};
    const policy = this.data.policy[name];
    const bp = this.backupPlanForAgents();
    return {
      ...(policy ? { policy: { securityOnly: policy.securityOnly, pbs: policy.pbs || 'ask', at: policy.at, by: policy.by } } : {}),
      ...(bp ? { backupPlan: bp } : {}),
      runLogsHave: Object.values(this.runLogs[name] || {}).filter(r => r.log).map(r => r.id),
      // Which schedule scan this server has: the agent resends its scan until this matches.
      scheduleHave: (this.schedules[name] && this.schedules[name].rev) || null,
      decisions: Object.entries(decisions).filter(([, d]) => !d.acked).map(([id, d]) => ({ id, decision: d.decision, by: d.by, at: d.at, ...(d.packages ? { packages: d.packages } : {}) })),
      tasks: tasks.filter(t => t.status === 'queued').map(t => t.merge ? { id: t.id, by: t.by, at: t.createdAt, text: t.text, merge: t.merge } : ({
        id: t.id, by: t.by, at: t.createdAt, ...(t.action ? { action: t.action } : {}), ...(t.chat ? { chat: t.chat } : {}),
        text: t.group ? `[Datacenter-wide request: the same message went to the agent on every Proxmox host. Answer and act for YOUR host only; the other agents handle theirs.]\n\n${t.text}` : t.text,
      })),
    };
  }

  // Internal services the agent discovered and checked from the LAN: keep 24 h of results plus daily
  // totals for 90 days, and alert when one goes down (two failed checks in a row) or comes back.
  trackServices(agent, services, now, vmids = null) {
    const day = new Date(now).toISOString().slice(0, 10);
    const seen = new Set();
    for (const sv of services) {
      if (!sv || typeof sv.key !== 'string') continue;
      const id = `${agent}|${sv.key}`;
      seen.add(id);
      const h = (this.checks.svc[id] ||= { agent, key: sv.key, r: [], d: {}, status: 'up', since: now, fails: 0 });
      h.info = { container: sv.container, vmid: sv.vmid, ip: sv.ip, port: sv.port, proc: sv.proc, ...(sv.guest === 'vm' ? { guest: 'vm' } : {}), ...(sv.via === 'host' ? { via: 'host' } : {}) };
      h.lastSeen = now;
      h.r.push([now, sv.ok ? 1 : 0, sv.ms ?? null]);
      while (h.r.length && h.r[0][0] < now - 86400e3) h.r.shift();
      const dd = (h.d[day] ||= [0, 0]);
      dd[1]++; if (sv.ok) dd[0]++;
      for (const k of Object.keys(h.d)) if (k < new Date(now - 90 * 86400e3).toISOString().slice(0, 10)) delete h.d[k];
      h.fails = sv.ok ? 0 : h.fails + 1;
      const label = sv.port ? `${sv.container} :${sv.port}${sv.proc ? ` (${sv.proc})` : ''}` : `${sv.container} (${sv.ip}, ping)`;
      if (h.status === 'up' && h.fails >= 2) {
        h.status = 'down'; h.since = now;
        this.notify('down', `🔴 ${label} is down`, `${label} at ${sv.ip}:${sv.port} stopped answering two checks in a row (checked by ${agent}). ${sv.err || ''}`, { event: 'service_down', where: `${sv.container} · ${sv.ip}:${sv.port}`, next: 'Check that the container is running and the service inside it is started (systemctl status); restart it if needed.' });
      } else if (h.status === 'down' && sv.ok) {
        const mins = Math.round((now - h.since) / 60e3);
        h.status = 'up'; h.since = now;
        this.notify('up', `🟢 ${label} is back up`, `${label} is answering again after ${mins} min.`, { event: 'service_up', where: sv.container, next: 'Nothing.' });
      }
    }
    this.checksDirty = true;
    this.forgetServices(agent, vmids, seen, now);
  }

  // Forget services of guests that no longer exist right away. A service the agent stopped reporting (the port
  // closed, or the guest was shut down) shows as stale for SERVICE_FORGET_MS, then goes. A VM port that answered
  // in the last week is still reported by the agent (vmSeenUp), so a real VM outage stays visible longer.
  forgetServices(agent, vmids, seen = null, now = Date.now()) {
    // Services of an agent that is no longer configured (taken out of AGENT_TOKENS) never get another report.
    for (const [id, h] of Object.entries(this.checks.svc)) if (this.tokens.size && !this.tokens.has(h.agent)) delete this.checks.svc[id];
    for (const [id, h] of Object.entries(this.checks.svc)) {
      if (h.agent !== agent || (seen && seen.has(id))) continue;
      const vmid = h.info && h.info.vmid;
      if ((vmids && vmids.size && vmid != null && !vmids.has(vmid)) || now - (h.lastSeen || 0) > SERVICE_FORGET_MS) delete this.checks.svc[id];
    }
  }

  // Core servers (Proxmox hosts + backup server), checked from the LAN by every agent. A server counts as up
  // if any agent with a fresh result reaches it, so a dead host is still reported by the agent on the other one.
  trackCore(agent, results, now) {
    this.checksDirty = true;
    const day = new Date(now).toISOString().slice(0, 10);
    for (const r of results.slice(0, 20)) {
      if (!r || typeof r.name !== 'string' || !r.name || r.name.length > 100) continue;
      // Own keys only: a server "named" __proto__ must not reach Object.prototype.
      if (!Object.hasOwn(this.checks.core, r.name)) Object.defineProperty(this.checks.core, r.name, { value: { name: r.name, by: {}, r: [], d: {}, status: 'unknown', since: now }, enumerable: true, writable: true, configurable: true });
      const c = this.checks.core[r.name];
      c.ip = r.ip; c.role = r.role;
      c.by[agent] = { t: now, ok: Boolean(r.ok), serviceOk: Boolean(r.serviceOk), ping: Boolean(r.ping), ms: r.ms ?? null, ports: r.ports || {} };
      const fresh = Object.values(c.by).filter(x => now - x.t < 15 * 60e3);
      const up = fresh.some(x => x.ok);
      const svcUp = fresh.some(x => x.serviceOk);
      c.r.push([now, up ? 1 : 0, svcUp ? 1 : 0]);
      while (c.r.length && c.r[0][0] < now - 86400e3) c.r.shift();
      const dd = (c.d[day] ||= [0, 0]);
      dd[1]++; if (up) dd[0]++;
      for (const k of Object.keys(c.d)) if (k < new Date(now - 90 * 86400e3).toISOString().slice(0, 10)) delete c.d[k];
      const status = !up ? 'down' : svcUp ? 'up' : 'degraded';
      // Going down or degraded needs two results in a row (like internal services), so one lost ping or a slow
      // port doesn't send a DOWN alert followed by a "back up" five minutes later. Recovery counts at once.
      if (status === c.status) c.pending = null;
      else if (status !== 'up' && c.status !== 'unknown') {
        c.pending = c.pending && c.pending.status === status ? { status, n: c.pending.n + 1 } : { status, n: 1 };
        if (c.pending.n < 2) continue;
      }
      if (status !== c.status) {
        c.pending = null;
        const was = c.status, mins = Math.round((now - c.since) / 60e3);
        c.status = status; c.since = now;
        const label = `${c.name} (${c.role || 'server'}, ${c.ip})`;
        if (status === 'down') this.notify('down', `🚨 ${c.name} is DOWN`, `${label} does not answer ping or any of its ports (checked from ${fresh.length} agent(s)).`, { event: 'server_down', where: label, next: 'Check power, network cable/VLAN and the Proxmox host that runs it. If it is a container, start it from Proxmox.' });
        else if (status === 'degraded') this.notify('warning', `⚠️ ${c.name}: main service not answering`, `${label} answers ping, but its main service port does not.`, { event: 'server_degraded', where: label, next: 'The machine is up but the app on it is not: restart the service or container.' });
        else if (was !== 'unknown') this.notify('up', `✅ ${c.name} is back up`, `${label} is answering again after ${mins} min.`, { event: 'server_up', where: label, next: 'Nothing.' });
      }
    }
  }

  coreSummary() {
    const now = Date.now();
    return Object.values(this.checks.core).map(c => {
      const total = c.r.length, ok = c.r.reduce((a, x) => a + x[1], 0);
      const days = [];
      for (let i = 89; i >= 0; i--) {
        const k = new Date(now - i * 86400e3).toISOString().slice(0, 10);
        const v = c.d[k];
        days.push({ t: Date.parse(k), pct: v && v[1] ? (v[0] / v[1]) * 100 : null });
      }
      const fresh = Object.entries(c.by).filter(([, x]) => now - x.t < 15 * 60e3);
      return {
        name: c.name, ip: c.ip, role: c.role, status: fresh.length ? c.status : 'unknown', since: c.since,
        uptime24h: total ? Math.round((ok / total) * 10000) / 100 : null,
        recent: c.r.slice(-48).map(x => ({ t: x[0], ok: Boolean(x[1]) })),
        daily: days,
        by: Object.fromEntries(Object.entries(c.by).map(([a, x]) => [a, { ...x, fresh: now - x.t < 15 * 60e3 }])),
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  services() {
    const now = Date.now();
    return Object.entries(this.checks.svc).map(([id, h]) => {
      const total = h.r.length, ok = h.r.reduce((a, x) => a + x[1], 0);
      const last = h.r[h.r.length - 1];
      const days = [];
      for (let i = 89; i >= 0; i--) {
        const k = new Date(now - i * 86400e3).toISOString().slice(0, 10);
        const v = h.d[k];
        days.push({ t: Date.parse(k), pct: v && v[1] ? (v[0] / v[1]) * 100 : null });
      }
      return {
        id, agent: h.agent, key: h.key, ...h.info, status: h.status, since: h.since,
        stale: now - (h.lastSeen || 0) > 20 * 60e3,
        uptime24h: total ? Math.round((ok / total) * 10000) / 100 : null,
        last: last ? { t: last[0], ok: Boolean(last[1]), ms: last[2] } : null,
        recent: h.r.slice(-48).map(x => ({ t: x[0], ok: Boolean(x[1]), ms: x[2] })),
        daily: days,
      };
    });
  }

  // Long-poll: resolve as soon as there is work for this agent, or after `ms`.
  waitFor(name, ms) {
    const has = () => { const o = this.outbox(name); return o.tasks.length || o.decisions.length ? o : null; };
    const now = has();
    if (now || ms <= 0) return Promise.resolve(now || this.outbox(name));
    return new Promise(resolve => {
      const set = this.waiters.get(name) || new Set();
      this.waiters.set(name, set);
      const done = () => { clearTimeout(timer); set.delete(wake); resolve(this.outbox(name)); };
      const wake = () => { if (has()) done(); };
      const timer = setTimeout(done, ms);
      set.add(wake);
    });
  }

  wake(name) { for (const fn of [...(this.waiters.get(name) || [])]) fn(); }

  // Nightly update policy per agent: full (risk-checked, the default) or security updates only.
  // body: { securityOnly?, pbs?: 'ask' | 'security' } (pbs = the backup server's nightly setting, agent 1.17+, only
  // used by the agent that manages it). What is left out keeps its current value.
  setPolicy(name, body, by) {
    if (!this.tokens.has(name)) throw httpError(404, 'Unknown agent');
    if (typeof body !== 'object' || body === null) body = { securityOnly: body };
    const cur = this.data.policy[name] || {};
    if ('pbs' in body && !['ask', 'security'].includes(body.pbs)) throw httpError(400, "pbs must be 'ask' or 'security'");
    this.data.policy[name] = {
      securityOnly: 'securityOnly' in body ? Boolean(body.securityOnly) : Boolean(cur.securityOnly),
      pbs: 'pbs' in body ? body.pbs : (cur.pbs || 'ask'),
      by, at: Date.now(),
    };
    this.save();
    return this.data.policy[name];
  }

  // ---- Backup plan (Backups > Plan). Stored here, sent to every agent with each sync answer (backupPlanForAgents);
  // only the agent that manages the backup server writes Proxmox jobs from it (agent 1.25+).
  backupPlanOwner() {
    const st = this.agentStates().filter(s => s.configured && s.report);
    const own = st.find(s => s.report.managedBackups && s.report.managedBackups.owner) || st.find(s => s.report.pbsHost);
    return own ? own.name : null;
  }

  backupPlanView() {
    const agents = this.agentStates().filter(s => s.report);
    const inv = backupPlan.inventory(agents);
    const saved = this.data.backupPlan || null;
    const pre = saved ? null : backupPlan.prefill(agents);
    const owner = this.backupPlanOwner();
    const ownerRep = owner && this.data.agents[owner] ? this.data.agents[owner].report : null;
    const updateTimes = {};
    for (const s of agents) if (s.report.schedule && s.report.schedule.updates) updateTimes[(s.report.host && s.report.host.node) || s.name] = s.report.schedule.updates;
    return {
      saved: Boolean(saved), enabled: Boolean(saved && saved.enabled), rev: saved ? saved.rev : 0,
      at: saved ? saved.at : null, by: saved ? saved.by : null, enabledAt: saved ? saved.enabledAt || null : null,
      plan: saved ? saved.plan : pre.plan, sources: saved ? saved.sources || {} : pre.sources, prefilledFrom: saved ? saved.prefilledFrom || [] : pre.from,
      guests: inv.guests, storages: inv.storages, updateTimes, owner,
      status: (ownerRep && ownerRep.managedBackups) || null,
      overwrite: saved ? saved.overwrite || {} : {},
    };
  }

  // Each host's nightly update time and how long its update takes (longest of the newest 14 runs): the agent that
  // manages the backup server keeps the server's jobs clear of the pre-update backups with it (agent 1.27+).
  updateTimesAndLengths() {
    const updateTimes = {}, updateLengths = {};
    for (const s of this.agentStates()) {
      if (!(s.report && s.report.schedule && s.report.schedule.updates)) continue;
      const host = (s.report.host && s.report.host.node) || s.name;
      updateTimes[host] = s.report.schedule.updates;
      updateLengths[host] = nightlyLength(this.runList(s.name));
    }
    return { updateTimes, updateLengths };
  }

  backupPlanForAgents() {
    const bp = this.data.backupPlan;
    if (!bp) return null;
    const { updateTimes, updateLengths } = this.updateTimesAndLengths();
    return { enabled: Boolean(bp.enabled), rev: bp.rev, at: bp.at, plan: bp.plan, updateTimes, updateLengths, overwrite: bp.overwrite || {} };
  }

  // Save the plan (it applies only while it is on). Each value's "where it came from" note is kept while the
  // value is what the prefill suggested, and says who changed it otherwise.
  saveBackupPlan(raw, by) {
    const agents = this.agentStates().filter(s => s.report);
    const inv = backupPlan.inventory(agents);
    const plan = backupPlan.validatePlan(raw, inv.storages);
    if (plan.pbsTimes) {
      const owner = this.backupPlanOwner();
      const rep = owner && this.data.agents[owner] ? this.data.agents[owner].report : null;
      const problems = backupPlan.pbsTimeProblems(plan, this.updateTimesAndLengths().updateTimes, rep && rep.managedBackups && rep.managedBackups.pbs);
      if (problems.length) throw httpError(400, `Backup server times: ${problems.join('; ')}.`);
    }
    const cur = this.data.backupPlan;
    const pre = cur ? { plan: cur.plan, sources: cur.sources || {}, from: cur.prefilledFrom || [] } : backupPlan.prefill(agents);
    const sources = {};
    for (const k of ['guests', 'storage', 'frequency', 'mode', 'retention', 'preUpdateBackup', 'pbsTimes']) {
      sources[k] = JSON.stringify(plan[k]) === JSON.stringify(pre.plan[k]) ? (pre.sources[k] || null) : `Set by ${by}.`;
    }
    this.data.backupPlan = {
      plan, sources, prefilledFrom: pre.from, enabled: Boolean(cur && cur.enabled), enabledAt: cur ? cur.enabledAt || null : null,
      rev: ((cur && cur.rev) || 0) + 1, at: Date.now(), by, overwrite: (cur && cur.overwrite) || {},
    };
    this.save();
    for (const name of this.tokens.keys()) this.wake(name);
    return this.backupPlanView();
  }

  setBackupPlanEnabled(enabled, by) {
    const cur = this.data.backupPlan;
    if (!cur) throw httpError(400, 'Save the plan first');
    if (Boolean(cur.enabled) === Boolean(enabled)) return this.backupPlanView();
    Object.assign(cur, { enabled: Boolean(enabled), enabledAt: Date.now(), at: Date.now(), by, rev: cur.rev + 1 });
    this.save();
    for (const name of this.tokens.keys()) this.wake(name);
    return this.backupPlanView();
  }

  // A managed job someone changed in Proxmox is left alone until the owner says to put the plan back on it.
  overwriteManagedJob(job, by) {
    const cur = this.data.backupPlan;
    if (!cur) throw httpError(400, 'There is no backup plan');
    if (!/^hls-backup-\d{1,2}$/.test(String(job))) throw httpError(400, 'Not a job Homelab Status manages');
    cur.overwrite = { ...(cur.overwrite || {}), [job]: Date.now() };
    cur.at = Date.now();
    cur.by = by;
    this.save();
    for (const name of this.tokens.keys()) this.wake(name);
    return this.backupPlanView();
  }

  decide(name, id, decision, by, packages = null) {
    if (!this.data.agents[name]) throw httpError(404, 'Unknown agent');
    const pending = (this.data.agents[name].report.pending || []).find(p => p.id === id);
    if (!pending) throw httpError(404, 'That item is no longer waiting for approval');
    if (!['approve', 'deny'].includes(decision)) throw httpError(400, 'decision must be approve or deny');
    let sel = null;
    if (decision === 'approve' && Array.isArray(packages)) {
      const known = new Set((pending.packages || []).map(p => p.name));
      sel = [...new Set(packages.map(String))].filter(n => known.has(n));
      if (!sel.length) throw httpError(400, 'Select at least one package');
      if (sel.length === known.size) sel = null; // everything = a plain approval
    }
    (this.data.decisions[name] ||= {})[id] = { decision, by, at: Date.now(), acked: false, ...(sel ? { packages: sel } : {}) };
    this.save();
    this.wake(name);
  }

  // Older messages (from before chats existed) go into one "Earlier messages" chat per agent / datacenter.
  migrateChats() {
    let changed = false;
    for (const [agent, list] of Object.entries(this.data.tasks)) {
      for (const t of list) {
        if (t.chat || t.action) continue;
        const scope = t.group ? '_all' : agent;
        const id = `old-${scope}`;
        this.data.chats[id] ||= { id, scope, title: 'Earlier messages', createdAt: t.createdAt, updatedAt: t.createdAt };
        t.chat = id;
        this.data.chats[id].updatedAt = Math.max(this.data.chats[id].updatedAt, t.createdAt);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  createChat(scope, title, by) {
    if (scope !== '_all' && !this.tokens.has(scope)) throw httpError(404, 'Unknown agent');
    const id = 'c' + crypto.randomBytes(6).toString('hex');
    const now = Date.now();
    this.data.chats[id] = { id, scope, title: String(title || '').trim().slice(0, 120) || 'New chat', by, createdAt: now, updatedAt: now };
    this.save();
    return this.data.chats[id];
  }

  chatFor(scope, chatId, text, by) {
    let chat = chatId && Object.hasOwn(this.data.chats, chatId) ? this.data.chats[chatId] : null;
    if (chatId && !chat) throw httpError(404, 'That chat was deleted');
    if (chat && chat.scope !== scope) throw httpError(400, 'That chat belongs to another agent');
    if (!chat) chat = this.createChat(scope, '', by);
    if (chat.title === 'New chat') chat.title = String(text).replace(/^\s*(\/ai|\/claude)\s+/i, '').replace(/\s+/g, ' ').trim().slice(0, 70);
    chat.updatedAt = Date.now();
    return chat;
  }

  renameChat(id, title) {
    const c = Object.hasOwn(this.data.chats, id) ? this.data.chats[id] : null;
    if (!c) throw httpError(404, 'Chat not found');
    c.title = String(title || '').trim().slice(0, 120) || c.title;
    this.save();
    return c;
  }

  // Deleting a chat removes its messages everywhere. Anything still running finishes on the agent, but its
  // answer is dropped because the message no longer exists.
  deleteChat(id) {
    if (!Object.hasOwn(this.data.chats, id)) throw httpError(404, 'Chat not found');
    delete this.data.chats[id];
    for (const list of Object.values(this.data.tasks)) for (let i = list.length - 1; i >= 0; i--) if (list[i].chat === id) list.splice(i, 1);
    this.save();
  }

  deleteMessage(agent, id) {
    const list = this.data.tasks[agent] || [];
    const i = list.findIndex(t => t.id === id);
    if (i === -1) throw httpError(404, 'Message not found');
    list.splice(i, 1);
    this.save();
  }

  deleteGroup(group) {
    let n = 0;
    for (const list of Object.values(this.data.tasks)) for (let i = list.length - 1; i >= 0; i--) if (list[i].group === group) { list.splice(i, 1); n++; }
    if (!n) throw httpError(404, 'Message not found');
    this.save();
  }

  chatList() {
    const counts = {};
    for (const list of Object.values(this.data.tasks)) for (const t of list) if (t.chat && !t.merge) counts[t.chat] = (counts[t.chat] || 0) + 1;
    return Object.values(this.data.chats).map(c => ({ ...c, messages: counts[c.id] || 0 })).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  addTask(name, text, by, group = null, action = null, chat = null, extra = null) {
    if (!this.tokens.has(name)) throw httpError(404, 'Unknown agent');
    text = String(text || '').trim().slice(0, MAX_TASK_TEXT);
    if (!text) throw httpError(400, 'Write what you want the agent to do');
    const list = (this.data.tasks[name] ||= []);
    if (!action && !chat) chat = this.chatFor(name, null, text, by).id;
    const task = { id: crypto.randomBytes(6).toString('hex'), text, by, createdAt: Date.now(), status: 'queued', output: '', ...(group ? { group } : {}), ...(action ? { action } : {}), ...(chat ? { chat } : {}), ...(extra || {}) };
    list.push(task);
    while (list.length > MAX_TASKS) {
      const i = list.findIndex(t => t.status === 'done' || t.status === 'failed' || t.status === 'cancelled');
      if (i === -1) break;
      list.splice(i, 1);
    }
    this.save();
    this.wake(name);
    return task;
  }

  // Direct container/host actions (no Claude): validated here against the agent's own last report.
  addAction(name, type, vmid, by) {
    const ACTIONS = {
      start: 'Start', shutdown: 'Shut down', reboot: 'Reboot', snapshot: 'Snapshot', backup: 'Back up now', check: 'Check for updates',
      update: 'Update now', 'update-security': 'Install security updates',
      'update-all': 'Run the nightly update now', 'update-all-security': 'Install security updates on every container', 'check-updates': 'Check host updates now',
      'check-pbs-updates': 'Check backup server updates now',
      'pbs-update-all': 'Update the backup server now', 'pbs-update-security': 'Install the backup server\'s security updates',
    };
    const HOST_ACTIONS = ['update-all', 'update-all-security', 'check-updates', 'check-pbs-updates', 'pbs-update-all', 'pbs-update-security'];
    if (!ACTIONS[type]) throw httpError(400, 'Unknown action');
    const a = this.data.agents[name];
    if (!a || !this.tokens.has(name)) throw httpError(404, 'Unknown agent');
    let label = ACTIONS[type];
    if (type.startsWith('pbs-update') && !(a.report && a.report.pbsHost)) throw httpError(400, 'This agent does not manage the backup server');
    if (!HOST_ACTIONS.includes(type)) {
      const c = ((a.report && a.report.containers) || []).find(x => x.vmid === Number(vmid));
      if (!c) throw httpError(404, 'That container is not on this agent\'s host');
      if (c.self && ['shutdown'].includes(type)) throw httpError(400, 'The agent cannot shut down its own container');
      label = `${label}: ${c.name} (${c.vmid})`;
      vmid = c.vmid;
    } else vmid = null;
    const busy = (this.data.tasks[name] || []).find(t => t.action && t.action.type === type && t.action.vmid === vmid && ['queued', 'running'].includes(t.status));
    if (busy) throw httpError(409, 'That is already queued');
    return this.addTask(name, label, by, null, { type, vmid });
  }

  // One request to every agent (the "Datacenter" box). Returns the tasks created.
  addGroupTask(text, by, chatId = null) {
    const group = 'g' + crypto.randomBytes(5).toString('hex');
    const chat = this.chatFor('_all', chatId, text, by);
    return [...this.tokens.keys()].map(name => ({ agent: name, ...this.addTask(name, text, by, group, null, chat.id) }));
  }

  // A Datacenter message gets ONE answer. Once every host's agent has answered for its own host, one agent
  // (agent 1.16+, online, preferably one that had something to say) is asked to rewrite those parts as a single
  // reply; the dashboard shows that reply and keeps the per-host answers folded away under it. Nothing to merge
  // when only one host had anything to say. With no agent able to do it (all offline or older), or if the merge
  // fails, the dashboard falls back to showing each host's part.
  mergeGroup(group) {
    const parts = [];
    let merged = false;
    for (const [agent, list] of Object.entries(this.data.tasks)) for (const t of list) {
      if (t.group !== group) continue;
      if (t.merge) merged = true; else parts.push({ agent, t });
    }
    if (merged || !parts.length || parts.some(p => p.t.status === 'queued' || p.t.status === 'running')) return null;
    const relevant = parts.filter(p => !p.t.notMine && (p.t.status === 'done' || p.t.status === 'failed') && (p.t.output || p.t.status === 'failed'));
    if (relevant.length < 2) return null;
    const states = new Map(this.agentStates().map(s => [s.name, s]));
    const able = name => { const s = states.get(name); return s && s.configured && s.online && versionAtLeast(s.report && s.report.agentVersion, MERGE_MIN_AGENT); };
    const who = [...relevant.map(p => p.agent).sort(), ...[...states.keys()].sort()].find(able);
    if (!who) return null;
    const host = name => { const r = (states.get(name) || {}).report; return (r && r.host && r.host.node) || name; };
    const first = parts.slice().sort((a, b) => a.t.createdAt - b.t.createdAt)[0].t;
    const merge = relevant
      .sort((a, b) => host(a.agent).localeCompare(host(b.agent)))
      .map(p => ({ host: host(p.agent), agent: p.agent, failed: p.t.status === 'failed', output: String(p.t.output || '').slice(-MAX_OUTPUT) }));
    return this.addTask(who, first.text, first.by, group, null, first.chat, { merge });
  }

  // The datacenter-wide update lease (agent 1.15+). Anything that can take containers down (an update run, a
  // single container update, an approved host reboot) takes it first, so the two halves of an HA pair, which live
  // on different hosts, are never updated at the same time. It expires `ttl` after the last renewal, so an agent
  // that dies (or reboots with its host) can't hold it forever. Saved with the rest, so a failover keeps it.
  lease(name, body = {}) {
    const now = Date.now();
    const L = (this.data.leases ||= {});
    const cur = L.updates && L.updates.until > now ? L.updates : null;
    const id = String(body.id || '').slice(0, 40);
    if (body.op === 'release') {
      if (cur && cur.holder === name && cur.id === id) { delete L.updates; this.save(); }
      return { released: true };
    }
    if (body.op !== 'acquire' || !id) throw httpError(400, 'op must be acquire or release, with an id');
    if (cur && cur.holder !== name) return { granted: false, holder: cur.holder, what: cur.what, until: cur.until };
    const ttl = Math.max(60e3, Math.min(60 * 60e3, Number(body.ttl) || 15 * 60e3));
    L.updates = {
      holder: name, id, what: String(body.what || '').slice(0, 200),
      since: cur && cur.holder === name ? cur.since : now, until: now + ttl,
    };
    this.save();
    return { granted: true, until: L.updates.until };
  }

  leaseInfo() {
    const l = this.data.leases && this.data.leases.updates;
    return l && l.until > Date.now() ? { holder: l.holder, what: l.what, since: l.since, until: l.until } : null;
  }

  cancelTask(name, id) {
    const t = (this.data.tasks[name] || []).find(x => x.id === id);
    if (!t) throw httpError(404, 'Task not found');
    if (t.status !== 'queued') throw httpError(409, 'Only tasks that have not started can be cancelled');
    t.status = 'cancelled';
    t.finishedAt = Date.now();
    this.save();
  }

  // Each agent's state without its tasks (chats) and logs: what the Overview logic and the MCP connector use.
  agentStates() {
    const now = Date.now();
    const names = [...new Set([...this.tokens.keys(), ...Object.keys(this.data.agents)])].sort();
    return names.map(name => {
      const a = this.data.agents[name];
      return {
        name,
        configured: this.tokens.has(name),
        receivedAt: a ? a.receivedAt : null,
        online: Boolean(a && now - Math.max(a.receivedAt, a.lastSync || 0) < OFFLINE_AFTER),
        live: Boolean(a && a.lastSync && now - a.lastSync < 90e3),
        report: a ? a.report : null,
        decisions: this.data.decisions[name] || {},
        progress: a && a.progress ? { ...a.progress, at: a.progressAt } : null,
        hostProgress: a && a.hostProgress ? { ...a.hostProgress, at: a.progressAt } : null,
      };
    });
  }

  // What the dashboard shows (admins only).
  summary() {
    return this.agentStates().map(s => ({
      ...s,
      policy: this.data.policy[s.name] || null,
      // The newest 15 of the host's own runs plus the newest 15 of the backup server's (shown on its own card).
      runs: [...this.runList(s.name).filter(r => r.target !== 'pbs').slice(0, 15), ...this.runList(s.name).filter(r => r.target === 'pbs').slice(0, 15)]
        .sort((a, b) => (b.t || 0) - (a.t || 0)),
      logCount: (this.logs.get(s.name) || []).length,
      tasks: (this.data.tasks[s.name] || []).slice().reverse(),
    }));
  }

  // Called every minute: tell someone when an agent stops reporting.
  checkOffline() {
    const now = Date.now();
    for (const [name, a] of Object.entries(this.data.agents)) {
      if (!a.offlineNotified && now - a.receivedAt >= OFFLINE_AFTER) {
        a.offlineNotified = true;
        this.save();
        this.notify('down', `🚨 ${name} stopped reporting`, `Agent ${name} has not reported for ${Math.round((now - a.receivedAt) / 60e3)} minutes. Its container or Proxmox host may be down, so backups, updates and alerts for it are blind until it returns.`, { event: 'agent_offline', where: name, next: `Check that the ${name} host is powered on and reachable, then that its connector container is running.` });
      }
    }
  }

  notify(status, title, text, extra = {}) {
    if (!this.notifier) return;
    this.notifier.emit({ event: extra.event || 'infra', status, title, description: text, ...extra, time: new Date().toISOString() }).catch(() => {});
  }

  start() {
    this.timer = setInterval(() => this.checkOffline(), 60e3);
    this.timer.unref?.();
    this.logTimer = setInterval(() => this.flushLogs(), 20e3); // logs and events: saved at most every 20 s
    this.logTimer.unref?.();
  }

  stop() { clearInterval(this.timer); clearInterval(this.logTimer); this.saveNow(); this.flushLogs(true); }
}

const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
const str = (v, max) => (v == null ? '' : String(v).slice(0, max));
function cleanLine(l) {
  if (!l || typeof l !== 'object') return null;
  return { t: num(l.t), p: str(l.p, 20), l: ['info', 'warn', 'error'].includes(l.l) ? l.l : 'info', m: str(l.m, 2000) };
}

// Bounded copy of an agent's update progress record.
function cleanProgress(p) {
  if (!p || typeof p !== 'object') return null;
  const n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const str = (v, max) => (v == null ? null : String(v).slice(0, max));
  const cur = p.current && typeof p.current === 'object' ? { vmid: n(p.current.vmid), name: str(p.current.name, 80) } : null;
  return {
    kind: str(p.kind, 20), mode: str(p.mode, 20), total: n(p.total), done: n(p.done), startedAt: n(p.startedAt), u: n(p.u),
    current: cur, step: str(p.step, 30), ...(p.target === 'pbs' ? { target: 'pbs' } : {}), what: str(p.what, 80), pkgs: p.pkgs == null ? null : n(p.pkgs), title: str(p.title, 200),
    log: (Array.isArray(p.log) ? p.log : []).slice(-150).map(cleanLine).filter(Boolean),
    results: (Array.isArray(p.results) ? p.results : []).slice(-60).map(r => ({ vmid: n(r && r.vmid), name: str(r && r.name, 80), r: str(r && r.r, 300) })),
  };
}

// "1.16.0" >= "1.15.2"? Unknown or malformed versions count as too old.
function versionAtLeast(v, min) {
  const a = String(v || '').split('.').map(Number), b = min.split('.').map(Number);
  if (a.length < 3 || a.some(n => !Number.isInteger(n))) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

// Reports come from our own agents, but keep them bounded and plain so a bug can't bloat the store.
function sanitizeReport(r) {
  const out = { ...r };
  const cap = (arr, n) => (Array.isArray(arr) ? arr.slice(-n) : []);
  out.events = cap(r.events, 500);
  out.pending = cap(r.pending, 50);
  out.containers = cap(r.containers, 200);
  out.vms = cap(r.vms, 200);
  out.updateRuns = cap(r.updateRuns, 20);
  delete out.taskResults;
  delete out.acked;
  delete out.progress; // kept on the agent record instead (see applyResults)
  delete out.hostProgress;
  delete out.logs;     // kept in memory (Infra.logs)
  delete out.runLogs;  // kept in runlogs.json (Infra.runLogs)
  delete out.scheduleScan; // kept in schedule.json (Infra.schedules)
  return out;
}

module.exports = { Infra, OFFLINE_AFTER };
