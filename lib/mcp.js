'use strict';
// Read-only MCP server for the Claude connector (/mcp). Tools only read what the dashboard already has
// (lib/store.js, lib/infra.js, um-ha's /role and /cluster); nothing here changes anything.
//
// Never returned: agent tokens, ADMIN_PASSWORD, PEER_TOKEN, webhook URLs, sessions or OAuth data, and the
// content of chats and tasks with the agents (each tool picks its fields one by one; nothing is spread in).
const { DAY } = require('./store');
const ov = require('./overview');
const { jobsView, timeline } = require('./backups');
const { filterJobs, KINDS } = require('./schedule');

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const HA_TIMEOUT = 1500;

const iso = t => (typeof t === 'number' && Number.isFinite(t) && t > 0 ? new Date(t).toISOString() : null);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const round1 = n => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const pctOf = n => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1000) / 10 : null); // 0.123 -> 12.3

class ToolError extends Error {}

// ------------------------------------------------------------ argument checks (JSON Schema is advisory only)
function args(input, spec) {
  const a = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  for (const [k, s] of Object.entries(spec)) {
    let v = a[k];
    if (v === undefined || v === null || v === '') {
      if (s.required) throw new ToolError(`${k} is required`);
      out[k] = s.default;
      continue;
    }
    if (s.type === 'integer') {
      v = Number(v);
      if (!Number.isInteger(v)) throw new ToolError(`${k} must be an integer`);
      if (v < s.min || v > s.max) throw new ToolError(`${k} must be between ${s.min} and ${s.max}`);
    } else if (s.type === 'string') {
      v = String(v).slice(0, 200);
      if (s.enum && !s.enum.includes(v)) throw new ToolError(`${k} must be one of: ${s.enum.join(', ')}`);
    } else if (s.type === 'datetime') {
      const t = Date.parse(String(v));
      if (!Number.isFinite(t)) throw new ToolError(`${k} must be an ISO 8601 date-time`);
      v = t;
    }
    out[k] = v;
  }
  for (const k of Object.keys(a)) if (!(k in spec)) throw new ToolError(`Unknown argument: ${k}`);
  return out;
}

const limitArg = (def = DEFAULT_LIMIT, max = MAX_LIMIT) => ({ type: 'integer', min: 1, max, default: def });
const offsetArg = { type: 'integer', min: 0, max: 1e6, default: 0 };
const schemaOf = spec => ({
  type: 'object',
  properties: Object.fromEntries(Object.entries(spec).map(([k, s]) => [k, {
    type: s.type === 'datetime' ? 'string' : s.type,
    ...(s.type === 'datetime' ? { format: 'date-time' } : {}),
    ...(s.enum ? { enum: s.enum } : {}),
    ...(s.type === 'integer' ? { minimum: s.min, maximum: s.max } : {}),
    ...(s.default !== undefined ? { default: s.default } : {}),
    ...(s.description ? { description: s.description } : {}),
  }])),
  ...(Object.values(spec).some(s => s.required) ? { required: Object.entries(spec).filter(([, s]) => s.required).map(([k]) => k) } : {}),
  additionalProperties: false,
});

function page(list, offset, limit) {
  const items = list.slice(offset, offset + limit);
  return { total: list.length, offset, items, ...(offset + items.length < list.length ? { next_offset: offset + items.length } : {}) };
}

// ------------------------------------------------------------ data views
function createTools(ctx) {
  const { store, infra } = ctx;
  const agentNames = () => infra.agentStates().map(a => a.name);
  const agentArg = (required = false) => ({ type: 'string', required, description: 'Agent name, e.g. agent1 (see list_agents)' });
  const checkAgent = name => {
    if (name != null && !agentNames().includes(name)) throw new ToolError(`Unknown agent "${name}". Agents: ${agentNames().join(', ') || 'none'}`);
    return name;
  };
  const states = agent => infra.agentStates().filter(a => !agent || a.name === agent);

  function monitorRow(m) {
    const h = store.history[m.id] || { raw: [], status: 'pending' };
    const last = h.raw[h.raw.length - 1];
    return {
      id: m.id, name: m.name, type: m.type,
      status: m.paused ? 'paused' : (h.status || 'pending'),
      uptime_24h: round2(store.uptime(m.id, DAY)),
      uptime_30d: round2(store.uptime(m.id, 30 * DAY)),
      last_check_at: last ? iso(last.t) : null,
      response_ms: last && typeof last.ms === 'number' ? round1(last.ms) : null,
      target: m.type === 'tcp' ? (String(m.target).includes(':') ? `[${m.target}]:${m.port}` : `${m.target}:${m.port}`) : m.target,
    };
  }

  function serviceRows(agent) {
    return infra.services().filter(s => !agent || s.agent === agent).map(s => ({
      agent: s.agent, container: s.container ?? null, guest: s.guest === 'vm' ? 'vm' : 'container', vmid: s.vmid ?? null, ip: s.ip ?? null,
      port: s.port || null, check: s.port ? 'tcp' : 'ping', process: s.proc || null,
      status: s.stale ? 'stale' : s.status, since: iso(s.since), uptime_24h: s.uptime24h,
      last_check_at: s.last ? iso(s.last.t) : null, response_ms: s.last ? round1(s.last.ms) : null,
    }));
  }

  const cache = { t: 0, v: null };
  async function ha() {
    if (Date.now() - cache.t < 5000 && cache.v) return cache.v;
    const get = async p => {
      try {
        const r = await (ctx.fetch || fetch)(`${ctx.umHaUrl}${p}`, { signal: AbortSignal.timeout(HA_TIMEOUT) });
        return r.ok ? await r.json() : null;
      } catch { return null; }
    };
    const [role, cluster] = await Promise.all([get('/role'), get('/cluster')]);
    cache.t = Date.now();
    cache.v = { role, cluster };
    return cache.v;
  }

  const tools = [];
  const tool = (name, description, spec, run) => tools.push({ name, description, spec, run });

  // ---- 1
  tool('get_overview', 'Homelab health at a glance: the Overview page\'s needs-attention list, key counts, app version and this server\'s HA role. Start here.', {}, async input => {
    args(input, {});
    const agents = infra.agentStates();
    const monitors = store.monitors.map(monitorRow);
    const services = infra.services();
    const { role, cluster } = await ha();
    const cts = ov.containersOf(agents);
    let backupProblems = 0;
    for (const a of agents) {
      const b = (a.report && a.report.backups) || {};
      backupProblems += (b.tasks || []).filter(t => Date.now() - t.t < DAY && ov.runState(t) === 'failed').length;
      backupProblems += (b.unreachableStorage || []).length;
    }
    for (const p of ov.pbsServers(agents)) backupProblems += (p.reachable ? 0 : 1) + (p.verifyFailed || 0);
    backupProblems += cts.filter(c => ['missing', 'stale'].includes(ov.backupState(c))).length;
    const configured = agents.filter(a => a.configured);
    return {
      needs_attention: ov.attention({ agents, services, core: infra.coreSummary(), servers: cluster, monitors, webmanager: ctx.webmanager ? ctx.webmanager.view() : null }),
      counts: {
        monitors_up: monitors.filter(m => m.status === 'up').length,
        monitors_down: monitors.filter(m => m.status === 'down').length,
        agents_online: configured.filter(a => a.online).length,
        agents_total: configured.length,
        containers_stopped: cts.filter(c => c.status !== 'running').length,
        vms_running: ov.vmsOf(agents).filter(v => v.status === 'running').length,
        vms_total: ov.vmsOf(agents).length,
        approvals_waiting: configured.reduce((n, a) => n + ov.waitingApprovals(a).length, 0),
        backup_problems: backupProblems,
      },
      version: ctx.version,
      ha_role: role && typeof role.role === 'string' ? role.role : null,
    };
  });

  // ---- 2
  const monSpec = { status: { type: 'string', enum: ['up', 'down', 'paused'] }, limit: limitArg(), offset: offsetArg };
  tool('list_monitors', 'Public uptime monitors (HTTP/TCP/ping) with status, 24 h and 30 d uptime %, last check and response time.', monSpec, async input => {
    const a = args(input, monSpec);
    const rows = store.monitors.map(monitorRow).filter(m => !a.status || m.status === a.status);
    return page(rows, a.offset, a.limit);
  });

  // ---- 3
  const getMonSpec = { id: { type: 'string', required: true, description: 'Monitor id from list_monitors' } };
  tool('get_monitor', 'One monitor: the list_monitors fields, the last 24 h as 48 half-hour points {t, up_pct, avg_ms} and the last 20 up/down events.', getMonSpec, async input => {
    const a = args(input, getMonSpec);
    const m = store.monitors.find(x => x.id === a.id);
    if (!m) throw new ToolError(`No monitor with id "${a.id}"`);
    const h = store.history[m.id] || { raw: [], events: [] };
    const now = Date.now();
    const step = DAY / 48;
    const points = [];
    for (let i = 0; i < 48; i++) {
      const from = now - DAY + i * step, to = from + step;
      const cs = h.raw.filter(c => c.t >= from && c.t < to);
      if (!cs.length) continue;
      const ok = cs.filter(c => c.ok && typeof c.ms === 'number');
      points.push({ t: iso(Math.round(to)), up_pct: pct(cs.filter(c => c.ok).length, cs.length), avg_ms: ok.length ? round1(ok.reduce((s, c) => s + c.ms, 0) / ok.length) : null });
    }
    return {
      ...monitorRow(m),
      last_24h: points,
      events: (h.events || []).slice(-20).reverse().map(e => ({ t: iso(e.t), status: e.status, message: e.msg ? String(e.msg).slice(0, 300) : null })),
    };
  });

  // ---- 4
  tool('list_agents', 'Connector agents (one per Proxmox host): online, last report, agent version, host CPU %, memory % and storage use.', {}, async input => {
    args(input, {});
    return {
      items: infra.agentStates().map(a => {
        const r = a.report || {};
        const h = r.host || {};
        return {
          name: a.name, online: a.online, last_report_at: iso(a.receivedAt), agent_version: r.agentVersion || null,
          host: {
            name: h.node || null,
            cpu_pct: pctOf(h.cpu),
            mem_pct: h.memory ? pct(h.memory.used, h.memory.total) : null,
            storage: (h.storage || []).map(s => ({ name: s.name, used_pct: pct(s.used, s.total) })),
          },
        };
      }),
    };
  });

  // ---- 5
  const ctSpec = { agent: agentArg(), status: { type: 'string', enum: ['running', 'stopped'] }, limit: limitArg(), offset: offsetArg };
  tool('list_containers', 'LXC containers on all hosts: status, CPU/memory/disk %, pending updates (total, security), last backup and internal services that are down.', ctSpec, async input => {
    const a = args(input, ctSpec);
    checkAgent(a.agent);
    const down = serviceRows(a.agent).filter(s => s.status === 'down');
    const rows = ov.containersOf(states(a.agent))
      .filter(c => !a.status || (a.status === 'running' ? c.status === 'running' : c.status !== 'running'))
      .map(c => ({
        agent: c.agent, vmid: c.vmid, name: c.name, status: c.status,
        cpu_pct: pctOf(c.cpu), mem_pct: pct(c.mem, c.maxmem), disk_pct: pct(c.disk, c.maxdisk),
        updates: c.updates ? { total: c.updates.count || 0, security: c.updates.security || 0 } : null,
        last_backup_at: c.backup && c.backup.last ? iso(c.backup.last.t) : null,
        failed_services: down.filter(s => s.agent === c.agent && s.vmid === c.vmid).map(s => (s.port ? `${s.port}${s.process ? ` (${s.process})` : ''}` : 'ping')),
      }));
    return page(rows, a.offset, a.limit);
  });

  // ---- 5b
  tool('list_vms', 'Virtual machines on all hosts (monitored only, never updated by the agents): status, uptime, CPU/memory %, disk size, whether the QEMU guest agent is on, last backup and internal services that are down.', ctSpec, async input => {
    const a = args(input, ctSpec);
    checkAgent(a.agent);
    const down = serviceRows(a.agent).filter(s => s.status === 'down');
    const rows = ov.vmsOf(states(a.agent))
      .filter(v => !a.status || (a.status === 'running' ? v.status === 'running' : v.status !== 'running'))
      .map(v => ({
        agent: v.agent, vmid: v.vmid, name: v.name, status: v.status, start_at_boot: Boolean(v.onboot),
        uptime_s: v.status === 'running' && typeof v.uptime === 'number' ? v.uptime : null,
        cpu_pct: v.status === 'running' ? pctOf(v.cpu) : null, mem_pct: v.status === 'running' ? pct(v.mem, v.maxmem) : null,
        disk_bytes: typeof v.maxdisk === 'number' ? v.maxdisk : null, guest_agent: Boolean(v.guestAgent),
        last_backup_at: v.backup && v.backup.last ? iso(v.backup.last.t) : null,
        failed_services: down.filter(s => s.agent === v.agent && s.vmid === v.vmid).map(s => (s.port ? `${s.port}${s.process ? ` (${s.process})` : ''}` : 'ping')),
      }));
    return page(rows, a.offset, a.limit);
  });

  // ---- 6
  const apSpec = { agent: agentArg() };
  tool('list_approvals', 'Items waiting for the owner\'s approval (host/backup-server updates and reboots, held-back container updates) with up to 50 packages each.', apSpec, async input => {
    const a = args(input, apSpec);
    checkAgent(a.agent);
    const items = [];
    for (const s of states(a.agent)) {
      for (const p of ov.waitingApprovals(s)) {
        const pk = Array.isArray(p.packages) ? p.packages : [];
        items.push({
          id: p.id, agent: s.name, kind: p.kind || null, title: p.summary || null,
          packages: pk.slice(0, 50).map(x => ({ name: x.name, from: x.old ?? null, to: x.new ?? null })),
          ...(pk.length > 50 ? { packages_total: pk.length } : {}),
          since: iso(p.t),
        });
      }
    }
    return { items };
  });

  // ---- 7
  const runResult = level => (level === 'error' ? 'problems' : level === 'warn' ? 'warnings' : 'ok');
  function outcomes(log) {
    const out = [];
    for (const l of log || []) {
      const m = /^→ (.+?) \((\d+)\): (.*)$/.exec(l.m || '');
      if (!m) continue;
      const r = m[3];
      const outcome = /ROLLED BACK/.test(r) ? 'rolled_back' : /BROKEN|failed|error/i.test(r) ? 'failed' : /held/.test(r) ? 'held'
        : /installed/.test(r) ? 'installed' : /up to date/.test(r) ? 'up_to_date' : 'skipped';
      out.push({ vmid: Number(m[2]), name: m[1], outcome, detail: r.slice(0, 300) });
    }
    return out;
  }
  const countOutcomes = list => {
    const c = { installed: 0, held: 0, rolled_back: 0, failed: 0 };
    for (const o of list) if (o.outcome in c) c[o.outcome]++;
    return c;
  };
  const runMeta = r => ({
    id: r.id, title: r.title || null, mode: r.mode || null, started_at: iso(r.t), finished_at: iso(r.end), result: runResult(r.level),
    containers: { done: r.done || 0, total: r.total || 0 },
  });
  const runsSpec = { agent: agentArg(true), limit: limitArg(20, 40) };
  tool('list_update_runs', 'Recent update runs on one agent\'s host (newest first) with result and how many containers got updates installed, held, rolled back or failed.', runsSpec, async input => {
    const a = args(input, runsSpec);
    checkAgent(a.agent);
    const runs = infra.runList(a.agent).slice(0, a.limit).map(r => {
      const full = infra.runLog(a.agent, r.id);
      return { ...runMeta(full), outcome: countOutcomes(outcomes(full.log)) };
    });
    return { items: runs };
  });
  const runSpec = { agent: agentArg(true), id: { type: 'string', required: true, description: 'Run id from list_update_runs' }, log_lines: limitArg(100, 200) };
  tool('get_update_run', 'One update run: summary, per-container outcome (installed, held, rolled back, failed, up to date) and the last log lines.', runSpec, async input => {
    const a = args(input, runSpec);
    checkAgent(a.agent);
    let r;
    try { r = infra.runLog(a.agent, a.id); } catch { throw new ToolError(`No update run "${a.id}" on ${a.agent}`); }
    const list = outcomes(r.log);
    return {
      ...runMeta(r), summary: r.summary || null, outcome: countOutcomes(list), containers_outcome: list,
      log: (r.log || []).slice(-a.log_lines).map(l => ({ t: iso(l.t), level: l.l, message: l.m })),
    };
  });

  // ---- 8
  const bkSpec = { agent: agentArg() };
  tool('get_backups', 'Backups: every backup job once (Proxmox, cron, timers, backup server jobs) with schedule, next runs, guests, storage, retention, last runs; overlaps in the next 24 h; last backup per container, failed runs, stale backups, unreachable storage.', bkSpec, async input => {
    const a = args(input, bkSpec);
    checkAgent(a.agent);
    const list = states(a.agent);
    const out = { jobs: [], last_backups: [], failed_runs: [], stale_backups: [], unreachable_storage: [] };
    for (const s of list) {
      const b = (s.report && s.report.backups) || {};
      for (const t of b.tasks || []) if (ov.runState(t) === 'failed') out.failed_runs.push({ agent: s.name, vmid: t.vmid ?? null, at: iso(t.t), status: String(t.status).slice(0, 200) });
      for (const st of b.unreachableStorage || []) out.unreachable_storage.push({ agent: s.name, storage: st });
    }
    const jobs = jobsView(list);
    // Overlaps in the next 24 h: nightly updates on a backup's start, and backup server jobs while backups write to it.
    out.overlaps = timeline(list, jobs).overlaps.slice(0, 50).map(o => ({ where: o.host, at: iso(o.at), text: o.text }));
    for (const j of jobs) {
      out.jobs.push({
        id: j.id, source: j.source, name: j.name, hosts: j.hosts, enabled: j.enabled, managed: j.managed,
        schedule: j.schedule, schedule_text: j.scheduleText, time_zone: j.tz, next_runs: (j.nextRuns || []).slice(0, 5).map(iso),
        storage: j.storage, mode: j.mode, retention: j.retention ? j.retention.text : null,
        guests: j.guestList.map(g => ({ vmid: g.vmid, name: g.name, host: g.host })),
        last_runs: j.lastRuns.map(r => ({ host: r.host, at: iso(r.t), duration_s: r.duration != null ? Math.round(r.duration / 1000) : null, status: r.status })),
        ...(j.command ? { command: j.command } : {}),
        ...(j.planSet ? { time_set_by_backup_plan: { was: j.planSet.orig, now: j.planSet.set } } : {}),
      });
    }
    for (const c of ov.containersOf(list)) {
      const last = c.backup && c.backup.last;
      out.last_backups.push({ agent: c.agent, vmid: c.vmid, name: c.name, at: last ? iso(last.t) : null, size: last ? last.size ?? null : null, verified: last ? last.verified || null : null });
      const st = ov.backupState(c);
      if (['missing', 'old', 'stale'].includes(st)) out.stale_backups.push({ agent: c.agent, vmid: c.vmid, name: c.name, state: st, last_at: last ? iso(last.t) : null });
    }
    for (const p of ov.pbsServers(list)) if (!p.reachable) out.unreachable_storage.push({ agent: p.seenBy, storage: p.storage, server: p.server || null });
    out.failed_runs.sort((x, y) => String(y.at).localeCompare(String(x.at)));
    return out;
  });

  // ---- 9
  const evSpec = { agent: agentArg(), level: { type: 'string', enum: ['info', 'warn', 'error'] }, since: { type: 'datetime', description: 'Only events after this ISO 8601 time' }, limit: limitArg(), offset: offsetArg };
  tool('list_events', 'Agent activity events (what the Activity page shows, 30 days), newest first.', evSpec, async input => {
    const a = args(input, evSpec);
    checkAgent(a.agent);
    const rows = [];
    for (const name of agentNames()) {
      if (a.agent && name !== a.agent) continue;
      for (const e of infra.agentEvents(name)) {
        if (a.level && e.level !== a.level) continue;
        if (a.since && !(e.t > a.since)) continue;
        rows.push({ t: e.t, agent: name, level: e.level, message: e.msg });
      }
    }
    rows.sort((x, y) => y.t - x.t);
    return page(rows.map(r => ({ ...r, t: iso(r.t) })), a.offset, a.limit);
  });

  // ---- 10
  const logSpec = { agent: agentArg(true), level: { type: 'string', enum: ['info', 'warn', 'error'] }, limit: limitArg(100, 200) };
  tool('get_agent_logs', 'The newest lines of one agent\'s own log (oldest first). Chat messages are hidden.', logSpec, async input => {
    const a = args(input, logSpec);
    checkAgent(a.agent);
    const lines = infra.agentLogs(a.agent).filter(l => !a.level || l.l === a.level).slice(-a.limit);
    return {
      agent: a.agent,
      lines: lines.map(l => ({ t: iso(l.t), process: l.p || null, level: l.l, message: hideChat(l.m) })),
    };
  });

  // ---- 11
  const usSpec = { agent: agentArg() };
  tool('get_claude_usage', 'Claude usage by the agents: runs, tokens and cost (USD at API prices) today, last 7 and 30 days, plus the last 15 runs.', usSpec, async input => {
    const a = args(input, usSpec);
    checkAgent(a.agent);
    const sum = key => {
      const o = { runs: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0 };
      for (const s of states(a.agent)) {
        const u = s.report && s.report.usage && s.report.usage[key];
        if (!u) continue;
        o.runs += u.runs || 0; o.input += u.input || 0; o.output += u.output || 0;
        o.cache_read += u.cacheRead || 0; o.cache_write += u.cacheWrite || 0; o.cost += u.cost || 0;
      }
      o.cost = Math.round(o.cost * 100) / 100;
      return o;
    };
    const recent = [];
    for (const s of states(a.agent)) for (const r of ((s.report && s.report.usage && s.report.usage.recent) || [])) recent.push({ ...r, agent: s.name });
    recent.sort((x, y) => (y.t || 0) - (x.t || 0));
    return {
      today: sum('today'), week: sum('week'), month: sum('month'),
      recent: recent.slice(0, 15).map(r => ({
        t: iso(r.t), agent: r.agent, kind: r.kind || 'task',
        // A chat task's label is the start of the message: never shown here.
        label: r.kind === 'review' ? String(r.label || '').slice(0, 120) : r.kind === 'autofix' ? 'auto-fix' : 'chat message',
        tokens: (r.input || 0) + (r.output || 0) + (r.cacheRead || 0) + (r.cacheWrite || 0),
        cost: Math.round((r.cost || 0) * 10000) / 10000,
      })),
    };
  });

  // ---- 12
  const svSpec = { agent: agentArg(), status: { type: 'string', enum: ['up', 'down', 'stale'] }, limit: limitArg(), offset: offsetArg };
  tool('list_services', 'Internal services the agents found in the containers and VMs (listening ports and pings) and whether they answer from the LAN.', svSpec, async input => {
    const a = args(input, svSpec);
    checkAgent(a.agent);
    const rows = serviceRows(a.agent).filter(s => !a.status || s.status === a.status)
      .sort((x, y) => String(x.agent).localeCompare(String(y.agent)) || (x.vmid || 0) - (y.vmid || 0) || (x.port || 0) - (y.port || 0));
    return page(rows, a.offset, a.limit);
  });

  // ---- 13
  tool('get_ha_status', 'Status site HA (um-ha pair): this server\'s role, epoch, last data sync, and whether the other server is reachable and healthy. last_sync_at: on the primary, when the replica last copied its data; on a replica, its own last copy. Null without um-ha.', {}, async input => {
    args(input, {});
    const { role, cluster } = await ha();
    const peer = cluster && cluster.peer;
    const healthy = peer && peer.reachable
      ? (peer.role === 'primary' ? Boolean(peer.app) : peer.role === 'replica' ? Boolean(peer.syncedAt && peer.time - peer.syncedAt < 60e3) : false)
      : null;
    const myRole = role && typeof role.role === 'string' ? role.role : null;
    // A primary never copies from anyone (its own syncedAt is always null): the useful time is the replica's copy.
    const lastSync = !myRole ? null
      : myRole === 'replica' ? role.syncedAt
        : peer && peer.role === 'replica' ? peer.syncedAt : null;
    return {
      role: myRole,
      epoch: role && typeof role.epoch === 'number' ? role.epoch : null,
      last_sync_at: iso(lastSync),
      peer_reachable: peer ? Boolean(peer.reachable) : null,
      peer_healthy: peer ? (peer.reachable ? healthy : false) : null,
    };
  });

  // ---- 14
  const wmSpec = {
    server: { type: 'string', description: 'Only this WebManager server (its hostname or URL)' },
    status: { type: 'string', description: 'Only sites with this status: up or down (from the site\'s monitor, else WebManager), or a WebManager status such as ready, error, stopped' },
    limit: limitArg(), offset: offsetArg,
  };
  tool('get_webmanager', 'WebManager status feed: each server (role, version, updates, CPU/memory/disk, replication, failover, health checks, backups) and one site list from the primary (up/down and 30-day uptime from its monitor, source updates, app resources)', wmSpec, async input => {
    const a = args(input, wmSpec);
    const view = ctx.webmanager ? ctx.webmanager.view() : { enabled: false };
    if (!view.enabled) return { enabled: false, servers: [], sites: page([], a.offset, a.limit) };
    let servers = view.servers;
    if (a.server) {
      const q = a.server.toLowerCase();
      servers = servers.filter(x => x.name.toLowerCase() === q || x.url.toLowerCase().replace(/\/+$/, '') === q.replace(/\/+$/, ''));
      if (!servers.length) throw new ToolError(`Unknown WebManager server "${a.server}". Servers: ${view.servers.map(x => x.name).join(', ')}`);
    }
    const up = site => (site.monitor ? (site.monitor.status === 'up' ? 'up' : site.monitor.status === 'down' ? 'down' : site.monitor.status)
      : site.answering == null ? 'unknown' : site.answering ? 'up' : 'down');
    const sites = view.sites.map(site => wmTimes({
      id: site.id, name: site.name, hostnames: site.hostnames, kind: site.kind, status: site.status,
      up: up(site),
      uptime_30d: site.monitor ? site.monitor.uptime30d : site.uptime_30d ? site.uptime_30d.percent : null,
      up_source: site.monitor ? 'monitor' : 'webmanager',
      monitor: site.monitor ? site.monitor.name : null,
      down_since: site.down_since, last_error: site.last_error, source: site.source,
      app: site.app ? { ...site.app } : null, restarts_rose_at: site.restartsRoseAt,
    })).filter(x => !a.status || x.up === a.status || x.status === a.status);
    return {
      enabled: true,
      sites_from: view.sitesFrom ? view.sitesFrom.server : null,
      servers: servers.map(x => wmTimes({
        name: x.name, url: x.url, reachable: x.reachable, error: x.error, consecutive_failures: x.fails,
        checked_at: x.checkedAt, last_ok_at: x.lastOkAt, sites_shown: x.sitesShown,
        ...(x.data ? { generated_at: x.data.generated_at, ...x.data.server, replication: x.data.replication, failover: x.data.failover,
          group: x.data.group, health: x.data.health, hosting: x.data.hosting, backups: x.data.backups, site_count: x.data.siteCount } : {}),
        seen_by_other_server: x.fromGroup, agent_reports_down: x.agentDown,
      })),
      sites: page(sites, a.offset, a.limit),
    };
  });

  const ciSpec = {
    repo: { type: 'string', description: 'Only this repository (owner/name or just name)' },
    limit: limitArg(), offset: offsetArg,
  };
  tool('get_local_ci', 'GitHub Actions CI: self-hosted runners (online, busy, current job), GitHub-hosted jobs running, the queue, recent finished jobs, and 14-day stats (jobs, minutes, pass rate, queue wait, homelab vs GitHub-hosted)', ciSpec, async input => {
    const a = args(input, ciSpec);
    const view = ctx.ci ? ctx.ci.view() : { enabled: false };
    if (!view.enabled) return { enabled: false, recent: page([], a.offset, a.limit) };
    const q = a.repo ? a.repo.toLowerCase() : '';
    const mine = x => !q || x.repo.toLowerCase() === q || x.repo.toLowerCase().split('/')[1] === q;
    const orgs = view.orgs || [];
    if (q && !view.repos.some(mine)) throw new ToolError(`Unknown repository "${a.repo}". Repositories: ${view.repos.map(r => (orgs.length ? r.repo : r.name)).join(', ')}`);
    const job = j => j && ({
      repo: j.repo, workflow: j.workflow, job: j.name, branch: j.branch, pr: j.pr, event: j.event, status: j.status, conclusion: j.conclusion,
      runner: j.runner, runner_kind: j.kind, created_at: iso(j.createdAt), started_at: iso(j.startedAt), completed_at: iso(j.completedAt),
      ...(j.durationSec != null ? { duration_s: j.durationSec } : {}), ...(j.queueSec != null ? { queue_wait_s: j.queueSec } : {}),
      ...(j.waitSec != null ? { waiting_s: Math.round(j.waitSec) } : {}),
      ...(j.progress ? { progress: { pct: j.progress.pct, based_on: j.progress.basis, typical_s: j.progress.typicalSec, left_s: j.progress.leftSec, step: j.progress.step, steps_done: j.progress.steps ? j.progress.steps.done : null, steps_total: j.progress.steps ? j.progress.steps.total : null } } : {}),
      url: j.url,
    });
    return {
      enabled: true, polled_at: iso(view.polledAt), error: view.error, rate_limited_until: iso(view.limitedUntil),
      rate: view.rate ? { limit: view.rate.limit, remaining: view.rate.remaining, reset_at: iso(view.rate.reset) } : null,
      repositories: view.repos.filter(mine).map(r => ({ repo: r.repo, private: r.private, runners: r.runners, runners_error: r.runnersError, error: r.error, checked_at: iso(r.checkedAt) })),
      runners: view.runners.filter(mine).map(r => ({ repo: r.repo, name: r.name, status: r.status, busy: r.busy, labels: r.labels, job: job(r.job) })),
      github_hosted_running: view.github.filter(mine).map(job),
      queue: view.queue.filter(mine).map(job),
      recent: page(view.recent.filter(mine).map(job), a.offset, a.limit),
      stats: { days: view.stats.days, time_zone: view.stats.timeZone, from: iso(view.stats.from), history_since: iso(view.historySince), totals: view.stats.totals, by_repo: view.stats.byRepo.filter(mine), by_day: q ? undefined : view.stats.byDay },
      scheduler: sched(ctx.ciBroker ? ctx.ciBroker.view() : null, mine),
      // GITHUB_CI_ORGS: each organization's repositories, which token setting is used, and what is wrong with it.
      ...(orgs.length ? { organizations: orgsOut(orgs, ctx.ciBroker ? ctx.ciBroker.view() : null) } : {}),
    };
  });

  // ---- 18
  const schSpec = {
    kind: { type: 'string', enum: Object.keys(KINDS), description: 'backup, update, pbs (backup server), timer (systemd timer on a host or the backup server), cron, container (a timer or cron entry inside an LXC container), ci (GitHub Actions schedule) or homelab (Homelab Status itself and the agents\' loops)' },
    host: { type: 'string', description: 'A Proxmox host, the backup server, a container (name or ID), a repository (owner/name) or an agent' },
    from: { type: 'datetime', description: 'Start of the window for runs_in_window (default now; at most 1 day back)' },
    to: { type: 'datetime', description: 'End of the window (default from + 24 h; at most 8 days after from)' },
    limit: limitArg(), offset: offsetArg,
  };
  // Commands (already redacted by the agents) only for people who may control things, as on the dashboard.
  const seesCommands = who => (ctx.canSeeCommands ? Boolean(ctx.canSeeCommands(who)) : true);
  tool('list_schedule', 'Every job that runs on a timer (the Schedule tab): backups, updates, backup-server jobs, systemd timers and cron on hosts and containers, GitHub Actions schedules, Homelab Status itself. Next/last runs, results, and heavy jobs overlapping on one host.', schSpec, async (input, who) => {
    const a = args(input, schSpec);
    const cmds = seesCommands(who);
    if (!ctx.schedule) return { jobs: page([], a.offset, a.limit), overlaps: [] };
    const now = Date.now();
    const from = Math.max(a.from || now, now - DAY);
    const to = Math.min(a.to || from + DAY, from + 8 * DAY);
    if (to <= from) throw new ToolError('to must be after from');
    const view = ctx.schedule({ from, to, frequent: true });
    if (a.host && !filterJobs(view.jobs, { host: a.host }).length) {
      const hosts = [...new Set(view.jobs.map(j => j.host).filter(Boolean))];
      throw new ToolError(`Nothing runs on "${a.host}". Hosts: ${hosts.join(', ')} (or a container name/ID, a repository, an agent)`);
    }
    const run = r => r && ({ at: iso(r.t), ...(r.end ? { duration_s: Math.round((r.end - r.t) / 1000) } : {}), status: r.status || null, ...(r.host ? { host: r.host } : {}) });
    const jobs = filterJobs(view.jobs, { kind: a.kind, host: a.host }).map(j => ({
      id: j.id, name: j.name, kind: j.kind, where: j.where, host: j.host, ...(j.guest ? { container: { vmid: j.guest.vmid, name: j.guest.name } } : {}),
      schedule: j.schedule, schedule_text: j.scheduleText, time_zone: j.tz, every_s: j.everySec || (j.periodMs ? Math.round(j.periodMs / 1000) : null),
      enabled: j.enabled, housekeeping: j.housekeeping, heavy: j.heavy, more_often_than_15_min: j.frequent,
      next_runs: j.nextRuns.slice(0, 5).map(iso), runs_in_window: j.runs.slice(0, 50).map(r => iso(r.t)), runs_in_window_total: j.runs.length,
      last_run: run(j.lastRun), last_runs: j.lastRuns.slice(-10).reverse().map(run),
      ...(j.unit ? { unit: j.unit } : {}), ...(cmds && j.command ? { command: j.command } : {}), ...(cmds && j.user ? { user: j.user } : {}),
    }));
    jobs.sort((x, y) => (Date.parse(x.next_runs[0] || '') || Infinity) - (Date.parse(y.next_runs[0] || '') || Infinity) || x.name.localeCompare(y.name));
    const inWindow = o => (!a.kind || o.a.kind === a.kind || (o.b && o.b.kind === a.kind)) && (!a.host || String(o.machine).toLowerCase().includes(a.host.toLowerCase()));
    return {
      from: iso(from), to: iso(to), time_zone: view.tz,
      jobs: page(jobs, a.offset, a.limit),
      overlaps: view.overlaps.filter(inWindow).slice(0, 100).map(o => ({ host: o.machine, at: iso(o.at), a: o.a.name, b: o.b ? o.b.name : null, ...(o.text ? { text: o.text } : {}) })),
      not_read: view.sources.map(s => ({ agent: s.agent, host: s.host, scanned_at: iso(s.scanAt), containers_read: s.guestsScanned, containers_running: s.guestsRunning, vms_not_read: s.vmsSkipped, failed: (s.failed || []).map(f => f.where), ...(s.scanned ? {} : { note: `agent ${s.version || '?'} sends no schedule scan (needs 1.26+): only its backups and nightly update are listed` }) })),
    };
  });

  for (const t of tools) t.inputSchema = schemaOf(t.spec);
  return tools;
}

// The Local CI scheduler (lib/cibroker.js): never a runner config or token, only what ran where.
function sched(v, mine) {
  if (!v) return null;
  if (!v.enabled) return { enabled: false, reason: v.reason };
  return {
    enabled: true, max_concurrent: v.max, running: v.running, starting: v.starting,
    runner_machine: v.broker ? { online: v.broker.online, last_seen_at: iso(v.broker.seenAt), fallback: Boolean(v.broker.fallback), version: v.broker.version || null } : null,
    runners: v.helpers.filter(mine).slice(0, 20).map(h => ({
      repo: h.repo, name: h.name, state: h.state, why: h.reason === 'manual' ? 'run now' : 'queue', job: (h.ran && h.ran.name) || (h.job && h.job.name) || null,
      result: h.result, created_at: iso(h.createdAt), started_at: iso(h.busyAt), ended_at: iso(h.endedAt),
    })),
  };
}

// The organizations in GITHUB_CI_ORGS: never a token, only setting names and problems in plain words.
function orgsOut(orgs, sv) {
  return orgs.map(o => {
    const s = sv && Array.isArray(sv.orgs) ? sv.orgs.find(x => x.org === o.org) : null;
    return {
      org: o.org, repositories: o.repos, read_token: o.tokenSetting, read_token_own_setting: o.ownSetting, read_token_is_fallback: o.fallback,
      error: o.error, note: o.note, listed_at: iso(o.listedAt),
      ...(s ? { runner_token: s.tokenSetting, runner_token_own_setting: s.ownSetting, runner_token_is_fallback: s.fallback, runner_error: s.error, runner_error_at: iso(s.errorAt) } : {}),
    };
  });
}

// Times inside the WebManager data are ms; the connector answers ISO 8601 like every other tool.
function wmTimes(v, key = '') {
  if (Array.isArray(v)) return v.map(x => wmTimes(x));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wmTimes(x, k)]));
  if (typeof v === 'number' && /(_at|At|_since|Since)$/.test(key)) return iso(v);
  return v;
}

function round2(n) { return n == null ? null : Math.round(n * 100) / 100; }

// The agent logs the start of a chat message it answered with a script: keep the line, drop the message.
function hideChat(m) {
  return String(m || '').replace(/^(answered by script \(no Claude\):).*$/s, '$1 [chat message hidden]');
}

// ------------------------------------------------------------ MCP over Streamable HTTP (stateless, JSON responses)
let sdk = null;
function loadSdk() {
  if (sdk) return sdk;
  sdk = {
    Server: require('@modelcontextprotocol/sdk/server/index.js').Server,
    Transport: require('@modelcontextprotocol/sdk/server/streamableHttp.js').StreamableHTTPServerTransport,
    types: require('@modelcontextprotocol/sdk/types.js'),
  };
  return sdk;
}

const INSTRUCTIONS = 'Read-only view of a homelab: Proxmox hosts reported by connector agents, LXC containers and VMs, updates and approvals, ' +
  'backups, every scheduled job (list_schedule), public uptime monitors, internal services, WebManager, GitHub Actions CI (runners, queue, jobs) and the status site\'s HA pair. Start with get_overview. ' +
  'Times are ISO 8601 (UTC), percentages are numbers 0-100. Nothing can be changed through these tools.';

// One request = one server + transport (stateless). auth: { clientId, clientName, email } from the access token.
async function handle(req, res, body, { tools, version, auth, log = console.log }) {
  const { Server, Transport, types } = loadSdk();
  const server = new Server({ name: 'homelab-status', title: 'Homelab Status', version }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  const byName = new Map(tools.map(t => [t.name, t]));
  server.setRequestHandler(types.ListToolsRequestSchema, async () => ({
    tools: tools.map(t => ({
      name: t.name, description: t.description, inputSchema: t.inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    })),
  }));
  server.setRequestHandler(types.CallToolRequestSchema, async request => {
    const t = byName.get(request.params.name);
    const started = Date.now();
    let result, failed = false;
    if (!t) { result = { content: [{ type: 'text', text: `Unknown tool: ${String(request.params.name).slice(0, 80)}` }], isError: true }; failed = true; }
    else {
      try {
        result = { content: [{ type: 'text', text: JSON.stringify(await t.run(request.params.arguments || {}, auth)) }] };
      } catch (err) {
        failed = true;
        if (!(err instanceof ToolError)) console.error(`[mcp] ${t.name}:`, err);
        result = { content: [{ type: 'text', text: err instanceof ToolError ? err.message : 'Internal error' }], isError: true };
      }
    }
    log(`[mcp] ${t ? t.name : 'unknown tool'} by ${auth.clientName} (${auth.email}) ${Date.now() - started} ms${failed ? ' error' : ''}`);
    return result;
  });
  const transport = new Transport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

function sdkAvailable() {
  try { loadSdk(); return true; } catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err; sdk = null; return false; }
}

module.exports = { createTools, handle, sdkAvailable, ToolError, DEFAULT_LIMIT, MAX_LIMIT };
