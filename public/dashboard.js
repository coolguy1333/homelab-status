'use strict';
/* Homelab dashboard: navigation and the Overview / Containers / Updates / Backups / Ask / Activity pages,
   plus the internal-services part of Uptime. Data comes from /api/infra (agent reports).
   Loaded before app.js; uses its helpers ($, $$, esc, api, toast, duration, ago, fmtDate, bytes, pct,
   recentBars, daysBars, state) only inside functions. */

// Patch the DOM in place instead of replacing it, so refreshes don't reset scroll positions, text selection,
// focus, open <details>, or what you're typing. Elements with data-key/data-id/data-ct/data-chat/id are matched
// by that key; everything else by position.
function morph(el, html) {
  if (!el) return;
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  morphChildren(el, tpl.content);
}
function morphKey(n) {
  if (n.nodeType !== 1) return null;
  return n.getAttribute('data-key') || n.getAttribute('data-id') || n.getAttribute('data-ct') || n.getAttribute('data-chat') || n.id || null;
}
function morphSame(a, b) {
  if (a.nodeType !== b.nodeType) return false;
  if (a.nodeType !== 1) return true;
  return a.nodeName === b.nodeName && morphKey(a) === morphKey(b);
}
function morphChildren(from, to) {
  const keyed = new Map();
  for (const n of from.childNodes) { const k = morphKey(n); if (k) keyed.set(k, n); }
  const want = [...to.childNodes];
  for (let i = 0; i < want.length; i++) {
    const t = want[i];
    const k = morphKey(t);
    let cur = from.childNodes[i] || null;
    if (k && keyed.has(k)) {
      const m = keyed.get(k);
      keyed.delete(k);
      if (m !== cur) { from.insertBefore(m, cur); cur = m; }
    }
    if (cur && morphSame(cur, t)) morphNode(cur, t);
    else from.insertBefore(document.importNode(t, true), cur);
  }
  while (from.childNodes.length > want.length) from.removeChild(from.lastChild);
}
function morphNode(a, b) {
  if (a.nodeType !== 1) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return; }
  const focused = a === document.activeElement;
  for (const { name } of [...a.attributes]) {
    if (!b.hasAttribute(name) && !(a.nodeName === 'DETAILS' && name === 'open')) a.removeAttribute(name);
  }
  for (const { name, value } of [...b.attributes]) {
    if (a.nodeName === 'DETAILS' && name === 'open') continue; // the user's open/closed choice wins
    if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  }
  if (a.nodeName === 'INPUT') {
    if (a.type === 'checkbox' || a.type === 'radio') a.checked = b.hasAttribute('checked');
    else if (!focused && a.value !== (b.getAttribute('value') || '')) a.value = b.getAttribute('value') || '';
    return;
  }
  if (a.nodeName === 'TEXTAREA') {
    if (!focused && a.value !== b.value && !a.dataset.dirty) a.value = b.value;
    return;
  }
  if (a.nodeName === 'SELECT' && focused) return;
  morphChildren(a, b);
}
// Don't redraw text the user is selecting (e.g. to copy an answer).
function selectingIn(el) {
  const sel = window.getSelection && window.getSelection();
  return Boolean(sel && !sel.isCollapsed && sel.anchorNode && el && el.contains(sel.anchorNode));
}

const Dash = (() => {
  const VIEWS = ['overview', 'containers', 'updates', 'backups', 'schedule', 'uptime', 'webmanager', 'ci', 'ask', 'activity', 'logs', 'servers'];
  const st = {
    data: null, error: null, loading: false,
    open: new Set(), expanded: new Set(), sel: new Map(),
    drafts: {},                         // composer text per chat id ("new" = a chat not started yet)
    askChat: null, askTo: '_all',       // open chat ('new' or an id) and who a new chat goes to
    askFilter: '', askQ: '', askPane: 'list', stickBottom: false,
    logf: { agent: '', level: '', q: '' }, logLines: {}, logsAt: 0, logsLoading: false, logErr: null,
    evLines: {}, evAt: 0, evLoading: false, actLimit: 300,
    servers: null, serversAt: 0,         // GET api/servers: the two status servers (um-ha)
    tlw: {},                             // measured width (px) of each timeline's track: tick spacing
    sched: null, schedAt: 0, schedKey: '', schedOpen: new Set(), schedAll: false, schedErr: null,   // GET api/schedule
    wm: null,                            // GET api/webmanager: WebManager's status feed ({ enabled: false } when not set up)
    ci: null, ciAt: 0,                   // GET api/ci: Local CI (GitHub Actions; { enabled: false } without GITHUB_CI_TOKEN)
    filters: { host: '', status: '', q: '', level: '', ahost: '', upd: '' },
  };

  // ------------------------------------------------------------ data
  async function load(d) {
    if (!d || !d.authed || !d.infra || d.locked) { st.data = null; return; }
    const srv = loadServers();
    const wm = loadWm();
    const ci = loadCi();
    try { st.data = await api('api/infra'); st.error = null; } catch (err) { st.error = err.message; }
    await srv;
    await wm;
    await ci;
  }
  async function loadCi() {
    try { st.ci = await api('api/ci'); st.ciAt = Date.now(); } catch { /* keep the last answer */ }
  }
  async function loadWm() {
    try { st.wm = await api('api/webmanager'); } catch { /* keep the last answer */ }
  }
  async function loadServers() {
    let next;
    try { next = await api('api/servers'); } catch (err) { next = { available: false, error: err.message }; }
    // An update restarts the app and um-ha for a second or two: keep showing the last good data meanwhile
    // instead of flashing "not running on the um-ha pair".
    const prev = st.servers;
    if (!next.available && prev && prev.available && Date.now() - (st.serversOkAt || 0) < 60e3) { st.serversAt = Date.now(); return; }
    st.servers = next;
    if (next.available) st.serversOkAt = Date.now();
    st.serversAt = Date.now();
  }
  const enabled = d => Boolean(d && d.authed && d.infra && !d.locked);
  const agents = () => (st.data ? st.data.agents : []);
  const hostOf = a => (a.report && a.report.host && a.report.host.node) || a.name;
  function containers() {
    const out = [];
    for (const a of agents()) for (const c of ((a.report || {}).containers || [])) out.push({ ...c, host: hostOf(a), agent: a.name });
    return out;
  }
  // VMs (agent 1.19+): monitored only (status, uptime, backups, services), never updated by the agents.
  function vms() {
    const out = [];
    for (const a of agents()) for (const v of ((a.report || {}).vms || [])) out.push({ ...v, host: hostOf(a), agent: a.name });
    return out;
  }
  const services = () => (st.data ? st.data.services || [] : []);
  const coreServers = () => (st.data ? st.data.core || [] : []);
  const svcFor = (agent, vmid) => services().filter(s => s.agent === agent && s.vmid === vmid);
  const HOUR = 3600e3;
  const backupAge = c => (c.backup && c.backup.last ? Date.now() - c.backup.last.t : null);
  // A vzdump run that finished with "WARNINGS: n" did back everything up (e.g. a VM without an efidisk): it is a
  // warning, not a failed run.
  const runState = t => (t.status === 'OK' ? 'ok' : t.status === 'running' ? 'running' : /^WARNINGS?:/i.test(t.status || '') ? 'warn' : 'failed');
  const backupState = c => {
    const b = c.backup || {};
    if (!b.covered) return b.last ? 'uncovered' : 'none';
    if (!b.last) return 'missing';
    const age = backupAge(c);
    return age < 26 * HOUR ? 'ok' : age < 72 * HOUR ? 'old' : 'stale';
  };

  // ------------------------------------------------------------ WebManager attention (status feed)
  // Mirrors webmanagerIssues() / webmanagerAttention() in lib/overview.js: change both together.
  // At most one item per server and one per site; a site with a matching monitor gets nothing for being down,
  // and a server whose container an agent already reports down gets no "unreachable" item.
  const WM_FAILOVER = ['promoted', 'primary_down', 'two_primaries'];
  const agoFrom = (t, ref) => `${duration(Math.max(0, ref - t) / 1000).split(' ').slice(0, 2).join(' ')} ago`;
  function wmFailoverText(fo) {
    if (fo.kind === 'promoted') return `was promoted to primary${fo.from ? ` (failover from ${fo.from})` : ''}`;
    if (fo.kind === 'primary_down') { const who = fo.primary || fo.other_name; return `reports the primary${who ? ` ${who}` : ''} is down`; }
    return `two servers say they are primary${fo.other_name ? ` (also ${fo.other_name})` : ''}`;
  }
  function wmIssues(wm, now = Date.now()) {
    const out = [];
    if (!wm || !wm.enabled) return out;
    const add = (level, scope, label, rule, text) => out.push({ level, key: `${scope}|${rule}`, scope, rule, label, text });
    const failovers = new Set();
    let primaries = 0;
    for (const s of wm.servers || []) {
      const scope = `server:${s.url}`;
      const label = `WebManager ${s.name}`;
      if (!s.reachable) {
        if (s.fails >= 2 && !(s.agentDown || []).length) add('error', scope, label, 'unreachable', `status feed not answering${s.error ? ` (${s.error})` : ''}`);
        continue;
      }
      const d = s.data || {};
      const sv = d.server || {};
      if (sv.update && sv.update.state === 'error') add('warn', scope, label, 'update', `update failed${sv.update.message ? `: ${sv.update.message}` : ''}`);
      const fo = d.failover;
      if (fo && WM_FAILOVER.includes(fo.kind) && !failovers.has(fo.kind)) { failovers.add(fo.kind); add('error', scope, label, 'failover', wmFailoverText(fo)); }
      if (sv.role === 'primary' && ++primaries === 2 && !failovers.has('two_primaries')) { failovers.add('two_primaries'); add('error', scope, label, 'failover', 'two servers say they are primary'); }
      if (d.replication) {
        const ref = d.generated_at || s.checkedAt || now;
        const last = d.replication.database && d.replication.database.last_sync_at;
        if (!last || ref - last > 10 * 60e3) add('warn', scope, label, 'replica-sync', last ? `replica last synced ${agoFrom(last, ref)}` : 'replica has not synced yet');
      }
      if (sv.disk_percent != null && sv.disk_percent > 90) add('warn', scope, label, 'disk', `disk is ${Math.round(sv.disk_percent)}% full`);
      const failed = ((d.health && d.health.checks) || []).filter(c => c.status === 'fail');
      if (failed.length) add('warn', scope, label, 'health', `${failed.length} failed health check${failed.length > 1 ? 's' : ''}: ${failed.slice(0, 3).map(c => c.title || c.id).join(', ')}`);
      const newest = d.backups && d.backups.newest_created_at;
      if (newest && now - newest > 26 * HOUR) add('warn', scope, label, 'backup', `newest backup ${agoFrom(newest, now)}`);
    }
    for (const site of wm.sites || []) {
      const scope = `site:${site.id}`;
      const label = `WebManager site ${site.name}`;
      const app = site.app;
      if (!site.monitor && site.answering === false && site.status !== 'stopped') add('error', scope, label, 'down', `not answering${site.down_since ? ` since ${agoFrom(site.down_since, now).replace(' ago', '')}` : ''}`);
      const rose = site.restartsRoseAt && now - site.restartsRoseAt < HOUR;
      if (site.status === 'error' || (app && app.container_status === 'restarting') || rose) {
        add('error', scope, label, 'app', site.status === 'error' ? `status error${site.last_error ? `: ${site.last_error}` : ''}`
          : app.container_status === 'restarting' ? 'app is restarting' : `app restarted (${app.restarts} restart${app.restarts === 1 ? '' : 's'})`);
      }
      if (app && app.memory_pct != null && app.memory_pct > 90) add('warn', scope, label, 'memory', `app memory at ${Math.round(app.memory_pct)}% of its limit`);
      const src = site.source;
      if (src && src.update_state === 'failed') add('warn', scope, label, 'source-failed', `source update failed${src.update_error ? `: ${src.update_error}` : ''}`);
      else if (src && src.pending_commit && src.pending_commit !== src.current_commit) add('info', scope, label, 'source-pending', `source update waiting (${String(src.pending_commit).slice(0, 7)})`);
    }
    return out;
  }
  function wmAttention(wm, now = Date.now()) {
    const order = { error: 0, warn: 1, info: 2 };
    const by = new Map();
    for (const i of wmIssues(wm, now)) {
      const g = by.get(i.scope) || { level: i.level, label: i.label, parts: [] };
      if (order[i.level] < order[g.level]) g.level = i.level;
      g.parts.push(i.text);
      by.set(i.scope, g);
    }
    return [...by.values()].map(g => ({ level: g.level, area: 'webmanager', text: `${g.label}: ${g.parts.join('; ')}` }));
  }

  // ------------------------------------------------------------ attention items
  // Nightly update time that falls on a backup job's start (or less than backup_wait_min after it; agent 1.24+).
  function overlapText(host, ov) {
    const jobs = ov.slice(0, 3).map(o => `${o.job} (${o.schedule}, starts ${o.backupAt}${o.weekday ? ` on ${o.weekday}` : ''})`).join(', ');
    return `Nightly updates on ${host} at ${ov[0].updateTime} overlap backup job${ov.length > 1 ? 's' : ''} ${jobs}: move update_time between backups`;
  }
  function attention(d) {
    const items = [];
    const push = (level, text, view) => items.push({ level, text, view });
    for (const a of agents()) {
      if (!a.configured) continue;
      if (!a.receivedAt) push('err', `Agent ${a.name} has never reported`, 'overview');
      else if (!a.online) push('err', `Agent ${a.name} (${hostOf(a)}) offline — last report ${ago(a.receivedAt)}`, 'overview');
      const r = a.report || {};
      if (r.host && r.host.unreachable) push('err', `${a.name} cannot reach Proxmox host ${r.host.ip}`, 'overview');
      const allWaiting = (r.pending || []).filter(p => !a.decisions[p.id]);
      const waiting = allWaiting.filter(p => p.kind !== 'host-reboot' && p.kind !== 'pbs-reboot');
      const hostRebootAsk = allWaiting.some(p => p.kind === 'host-reboot');
      const pbsRebootAsk = allWaiting.some(p => p.kind === 'pbs-reboot');
      if (waiting.length) push('warn', `${waiting.length} item${waiting.length > 1 ? 's' : ''} waiting for your approval on ${hostOf(a)}`, 'updates');
      for (const p of progsOf(a)) push(progStale(p) ? 'warn' : 'info', progStale(p) ? `${p.target === 'pbs' ? `Update of backup server ${pbsNameOf(a)}` : `${p.kind === 'host' ? 'Host update' : 'Update run'} on ${hostOf(a)}`} has not reported progress for a while` : `Updating on ${p.target === 'pbs' ? pbsNameOf(a) : hostOf(a)}: ${p.kind === 'run' ? `${p.done}/${p.total} containers · ` : ''}${progNow(p)}`, 'updates');
      if ((r.host && r.host.rebootRequired) || hostRebootAsk) push(hostRebootAsk ? 'warn' : 'info', `${hostOf(a)} needs a reboot to finish updates${hostRebootAsk ? ' (waiting for your approval)' : ''}`, 'updates');
      if ((r.pbsHost && r.pbsHost.rebootRequired) || pbsRebootAsk) push(pbsRebootAsk ? 'warn' : 'info', `Backup server ${(r.pbsHost && r.pbsHost.name) || pbsNameOf(a)} needs a reboot to finish updates${pbsRebootAsk ? ' (waiting for your approval)' : ''}`, 'updates');
      for (const s of (r.host && r.host.storage) || []) if (s.total && s.used / s.total >= 0.9) push('warn', `${hostOf(a)} storage ${s.name} is ${Math.round(s.used / s.total * 100)}% full`, 'overview');
      const recent = ((r.backups && r.backups.tasks) || []).filter(t => Date.now() - t.t < 24 * HOUR);
      const failed = recent.filter(t => runState(t) === 'failed');
      const warned = recent.filter(t => runState(t) === 'warn');
      if (failed.length) push('err', `${failed.length} backup run${failed.length > 1 ? 's' : ''} failed on ${hostOf(a)} in the last 24 h`, 'backups');
      if (warned.length) push('warn', `${warned.length} backup run${warned.length > 1 ? 's' : ''} on ${hostOf(a)} finished with warnings in the last 24 h`, 'backups');
      const ov = (r.schedule && r.schedule.backupOverlap) || [];
      if (ov.length) push('warn', overlapText(hostOf(a), ov), 'updates');
    }
    // A backup server job (GC, verify, prune) while backups write to the same datastore, in the next 24 hours.
    const pbsOv = (((st.data && st.data.backups && st.data.backups.timeline) || {}).overlaps || []).filter(o => o.pbs);
    if (pbsOv.length) push('warn', `${pbsOv[0].text}${pbsOv.length > 1 ? ` (and ${pbsOv.length - 1} more)` : ''}`, 'backups');
    for (const it of serverProblems()) push(it.level, it.text, 'servers');
    for (const c of coreServers()) {
      if (c.status === 'down') push('err', `${c.name} (${c.role || 'server'}) is DOWN — no ping, no ports — since ${ago(c.since).replace(' ago', '')}`, 'overview');
      else if (c.status === 'degraded') push('err', `${c.name}: answers ping but its main service (${/PBS|backup/i.test(c.role || '') ? 'PBS :8007' : 'Proxmox :8006'}) does not`, 'overview');
    }
    for (const p of pbsServers()) {
      if (!p.reachable) push('err', `Backup server ${p.storage} (${p.server}) is not reachable`, 'backups');
      if (p.verifyFailed) push('err', `${p.verifyFailed} backup(s) on ${p.storage} failed verification`, 'backups');
      if (p.total && p.used / p.total >= 0.85) push('warn', `Backup datastore ${p.datastore} is ${Math.round(p.used / p.total * 100)}% full`, 'backups');
      const dd = p.details;
      if (dd) {
        for (const g of dd.gc || []) if (g.state && !/^ok$/i.test(g.state)) push('warn', `Backup server garbage collection on ${g.store}: ${g.state}`, 'backups');
        for (const j of dd.jobs || []) if (j.state && !/^ok$/i.test(j.state)) push('warn', `Backup server ${j.type} job ${j.id}: ${j.state}`, 'backups');
      }
    }
    for (const c of containers()) {
      if (c.onboot && c.status !== 'running') push('err', `${c.name} (${c.vmid}) on ${c.host} is ${c.status}`, 'containers');
      const agentRep = (agents().find(x => x.name === c.agent) || {}).report || {};
      const bstale = agentRep.backups && (agentRep.backups.backupStale || (agentRep.backups.unreachableStorage || []).length);
      const lu = c.lastUpdate;
      if (lu && (lu.result === 'rolled-back' || lu.result === 'failed') && Date.now() - lu.t < 48 * HOUR) push('err', `${c.name}: last update ${lu.result}`, 'updates');
      const bs = backupState(c);
      if (!bstale && (bs === 'missing' || bs === 'stale')) push('warn', `${c.name}: ${bs === 'missing' ? 'no backup yet' : `last backup ${ago(c.backup.last.t)}`}`, 'backups');
      if (c.maxdisk && c.disk / c.maxdisk >= 0.9) push('warn', `${c.name} disk is ${Math.round(c.disk / c.maxdisk * 100)}% full`, 'containers');
    }
    for (const v of vms()) {
      if (v.onboot && v.status !== 'running') push('err', `VM ${v.name} (${v.vmid}) on ${v.host} is ${v.status}`, 'containers');
      const agentRep = (agents().find(x => x.name === v.agent) || {}).report || {};
      const bstale = agentRep.backups && (agentRep.backups.backupStale || (agentRep.backups.unreachableStorage || []).length);
      const bs = backupState(v);
      if (!bstale && (bs === 'missing' || bs === 'stale')) push('warn', `VM ${v.name}: ${bs === 'missing' ? 'no backup yet' : `last backup ${ago(v.backup.last.t)}`}`, 'backups');
    }
    const mDown = ((d && d.monitors) || []).filter(m => m.status === 'down');
    if (mDown.length) push('err', `${mDown.length} public site${mDown.length > 1 ? 's' : ''} down: ${mDown.slice(0, 3).map(m => m.name).join(', ')}${mDown.length > 3 ? '…' : ''}`, 'uptime');
    const sDown = services().filter(s => s.status === 'down' && !s.stale);
    if (sDown.length) push('err', `${sDown.length} internal service${sDown.length > 1 ? 's' : ''} down: ${sDown.slice(0, 3).map(s => `${s.container}${s.port ? `:${s.port}` : ' (no ping)'}`).join(', ')}`, 'uptime');
    for (const it of wmAttention(st.wm)) push(it.level === 'error' ? 'err' : it.level, it.text, 'webmanager');
    const order = { err: 0, warn: 1, info: 2 };
    return items.sort((x, y) => order[x.level] - order[y.level]);
  }

  // ------------------------------------------------------------ Markdown (agent answers)
  // Small, safe renderer: everything is HTML-escaped first; only links to http(s) are kept.
  function mdInline(t) {
    const codes = [];
    let h = esc(t).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
    h = h.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/__([^_]+)__/g, '<b>$1</b>')
      .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, '$1<i>$2</i>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return h.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
  }
  function md(src) {
    const lines = String(src || '').replace(/\r/g, '').split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        const buf = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
        i++;
        out.push(`<pre>${esc(buf.join('\n'))}</pre>`);
        continue;
      }
      if (!line.trim()) { i++; continue; }
      let m;
      if ((m = line.match(/^\s*(#{1,6})\s+(.*)$/))) { const lv = Math.min(6, m[1].length + 2); out.push(`<h${lv}>${mdInline(m[2])}</h${lv}>`); i++; continue; }
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
      if (/^\s*\|.*\|\s*$/.test(line)) {
        const rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
        const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
        const body = rows.filter(r => !/^\s*\|[\s:|-]+\|\s*$/.test(r));
        const [head, ...rest] = body;
        if (!head) continue;
        out.push(`<div class="table-wrap"><table class="mdt"><thead><tr>${cells(head).map(c => `<th>${mdInline(c)}</th>`).join('')}</tr></thead><tbody>${rest.map(r => `<tr>${cells(r).map(c => `<td>${mdInline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
        continue;
      }
      if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
        const ordered = /^\s*\d/.test(line);
        const items = [];
        while (i < lines.length && (/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
          const l = lines[i++];
          const mm = l.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
          if (mm) items.push({ depth: Math.floor(mm[1].replace(/\t/g, '  ').length / 2), text: mm[3] });
          else items[items.length - 1].text += ' ' + l.trim();
        }
        const tag = ordered ? 'ol' : 'ul';
        out.push(`<${tag}>${items.map(it => `<li class="d${Math.min(it.depth, 3)}">${mdInline(it.text)}</li>`).join('')}</${tag}>`);
        continue;
      }
      const para = [];
      while (i < lines.length && lines[i].trim() && !/^\s*(#{1,6}\s|```|\|.*\|\s*$|([-*+]|\d+[.)])\s+)/.test(lines[i])) para.push(lines[i++].trim());
      if (para.length) out.push(`<p>${para.map(mdInline).join('<br>')}</p>`);
      else i++;
    }
    return `<div class="md">${out.join('')}</div>`;
  }

  // ------------------------------------------------------------ answers: usage line + hand-off plan
  const HANDOFF = /^#{1,3}\s*Handoff plan for Claude Code\s*$/im;
  const kTok = n => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n || 0));
  const usageTotal = u => (u ? (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) : 0);
  function usageLine(u) {
    if (!u) return '';
    if (u.script) return '<span class="usage-line script" title="Answered by a script on the agent from live data. Start a message with /ai to ask Claude instead.">⚡ script · no Claude tokens</span>';
    return `<span class="usage-line" title="${esc(`input ${u.input || 0} · output ${u.output || 0} · cache read ${u.cacheRead || 0} · cache write ${u.cacheWrite || 0}${u.model ? ` · ${u.model}` : ''}`)}">${kTok(usageTotal(u))} tokens${u.cost ? ` · $${Number(u.cost).toFixed(2)}` : ''}${u.turns ? ` · ${u.turns} step${u.turns > 1 ? 's' : ''}` : ''}${u.ms ? ` · ${duration(u.ms / 1000)}` : ''}</span>`;
  }
  function answer(output, id) {
    const text = String(output || '');
    const m = text.match(HANDOFF);
    if (!m) return md(text);
    const main = text.slice(0, m.index).trim();
    const plan = text.slice(m.index + m[0].length).trim();
    return `${main ? md(main) : ''}
      <div class="handoff">
        <div class="handoff-head"><b>⇢ Plan for Claude Code</b><span class="muted">The agent couldn't (or isn't allowed to) finish this. Paste the plan into Claude Code on your PC.</span>
          <button class="btn small primary" data-copy-plan="${esc(id)}">Copy plan</button></div>
        ${md(plan)}
      </div>`;
  }
  const plans = new Map(); // task id -> plan text for the copy button
  function rememberPlan(t) {
    const text = String(t.output || '');
    const m = text.match(HANDOFF);
    // Settings → "How to reach your agents" (empty = no such sentence).
    const reach = String((st.data && st.data.agentAccess) || '').trim();
    if (m) plans.set(t.id, `Fix this in my homelab.${reach ? ` ${reach}` : ''}\n\nThe ${t.agentName || 'agent'} agent wrote this plan:\n\n${text.slice(m.index + m[0].length).trim()}`);
  }

  // ------------------------------------------------------------ small pieces
  const meter = (used, total, w = '') => {
    if (!total) return '<span class="muted">—</span>';
    const p = Math.max(0, Math.min(100, (used / total) * 100));
    const cls = p >= 90 ? 'bad' : p >= 75 ? 'warn' : '';
    return `<span class="mtr ${w}" title="${esc(`${bytes(used)} of ${bytes(total)}`)}"><span class="meter ${cls}"><span style="width:${p.toFixed(1)}%"></span></span><span class="meter-txt">${p.toFixed(0)}%</span></span>`;
  };
  const cpuMeter = v => meter((v || 0) * 1000, 1000);
  const tag = (cls, txt) => `<span class="tag ${cls}">${esc(txt)}</span>`;
  const levelTag = l => tag(l === 'error' ? 'down' : l === 'warn' ? 'restart' : 'up', l || 'info');
  const dot = cls => `<span class="dot inline ${cls}"></span>`;
  const empty = txt => `<div class="card empty"><p class="muted">${esc(txt)}</p></div>`;
  const pageHead = (title, sub, extra = '') => `<div class="page-head"><div><h2>${esc(title)}</h2>${sub ? `<p class="muted">${sub}</p>` : ''}</div>${extra}</div>`;
  function details(key, summary, body, cls = '') {
    return `<details class="${cls}" data-key="${esc(key)}"${st.open.has(key) ? ' open' : ''}><summary>${summary}</summary>${body}</details>`;
  }
  const kpi = (label, value, sub, cls = '', view = '') =>
    `<${view ? `a href="#${view}"` : 'div'} class="kpi ${cls}"><div class="kpi-k">${esc(label)}</div><div class="kpi-v">${value}</div><div class="kpi-s">${sub || ''}</div></${view ? 'a' : 'div'}>`;
  const verGte = (v, min) => {
    const p = x => String(x || '0').split('.').map(n => parseInt(n, 10) || 0);
    const a = p(v), b = p(min);
    for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
    return true;
  };
  // ---- live update progress (agent 1.9+)
  const STEP = {
    'apt-update': ['refreshing package lists', 0.08], review: ['reviewing the updates', 0.2], snapshot: ['taking a snapshot', 0.3],
    install: ['installing', 0.45], reboot: ['rebooting', 0.75], health: ['checking services', 0.85], rollback: ['rolling back', 0.9], host: ['checking host updates', 0],
    'pbs-wait': ['waiting for a running backup', 0.3],
  };
  const PROGRESS_STALE = 20 * 60e3;
  function progPct(p) {
    if (!p || !p.total) return 0;
    const frac = p.current && STEP[p.step] ? STEP[p.step][1] : 0;
    return Math.max(2, Math.min(p.step === 'host' ? 99 : 100, ((p.done + frac) / p.total) * 100));
  }
  const progMode = p => (p.mode === 'security' ? 'security updates only' : p.mode === 'selected' ? 'selected packages' : p.mode === 'full' ? 'all updates' : 'nightly rules');
  const progNow = p => (p.step === 'host' ? (p.target === 'pbs' ? 'checking what is left' : 'checking the host for updates')
    : p.current && (p.target === 'pbs' || p.kind === 'host') ? `${(STEP[p.step] || [p.step || 'starting'])[0]}${p.step === 'install' && p.what ? ` ${p.what}` : ''}`
    : p.current ? `${p.current.name}${p.current.vmid ? ` (${p.current.vmid})` : ''} — ${(STEP[p.step] || [p.step || 'starting'])[0]}${p.step === 'install' && p.what ? ` ${p.what}` : p.step === 'review' && p.pkgs ? ` (${p.pkgs} packages)` : ''}` : 'starting…');
  // Everything an agent is updating right now: its run (containers or the backup server) and, at the same time,
  // possibly the Proxmox host itself.
  const progsOf = a => [a.progress, a.hostProgress].filter(Boolean);
  const pbsNameOf = a => (a.report && a.report.pbsHost && a.report.pbsHost.name) || 'the backup server';
  const progStale = p => Date.now() - Math.max(p.u || 0, p.at || 0) > PROGRESS_STALE;
  function progressBar(p, { compact = false } = {}) {
    const pct = progPct(p), stale = progStale(p);
    return `<div class="pbar${stale ? ' stale' : ''}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(pct)}"><span style="width:${pct.toFixed(1)}%"></span></div>
      ${compact ? `<div class="pb-sub muted">${p.kind === 'run' ? `${p.done}/${p.total} · ` : ''}${esc(progNow(p))}</div>` : ''}`;
  }
  function progressCard({ a, p }) {
    const key = p.kind === 'host' ? `${a.name}:host` : a.name;
    const stale = progStale(p);
    const pbsName = pbsNameOf(a);
    const title = p.kind === 'run' ? `Update run on ${hostOf(a)}` : p.kind === 'host' ? `Updating Proxmox host ${hostOf(a)}` : p.target === 'pbs' ? `Updating backup server ${pbsName}` : `Updating ${p.current ? p.current.name : 'a container'} on ${hostOf(a)}`;
    const res = (p.results || []).slice().reverse();
    const resCls = r => (/ROLLED BACK|BROKEN|error|failed/i.test(r) ? 'pct-bad' : /held/i.test(r) ? 'pct-warn' : 'pct-good');
    return `<div class="card pad upd-progress" data-key="prog:${esc(key)}">
      <div class="up-head">${stale ? dot('pending') : '<span class="spin"></span>'}<b>${esc(title)}</b><span class="pill">${esc(progMode(p))}</span>
        <span class="muted up-time">started ${esc(ago(p.startedAt))}</span></div>
      ${progressBar(p)}
      <div class="up-sub"><span>${p.kind === 'run' ? `<b>${p.done}</b> of <b>${p.total}</b> containers done` : `<b>${Math.round(progPct(p))}%</b>`}</span>
        <span class="up-now">${stale ? `<span class="pct-warn">No progress reported for ${esc(ago(Math.max(p.u || 0, p.at || 0)).replace(' ago', ''))} — the run may have stopped</span>` : `Now: ${esc(progNow(p))}`}</span></div>
      ${(p.log || []).length ? `<div class="up-log-head muted">Live log</div>${logBox(p.log, `prog:${key}`, { proc: false })}` : ''}
      ${res.length ? details(`progres:${key}`, `Finished so far (${res.length})`, `<ul class="plain up-res">${res.map(r => `<li><span class="${resCls(r.r)}">●</span> ${esc(r.r)}</li>`).join('')}</ul>`) : ''}
    </div>`;
  }
  const ageCls = ms => (ms == null ? 'pct-bad' : ms < 26 * HOUR ? 'pct-good' : ms < 72 * HOUR ? 'pct-warn' : 'pct-bad');

  // ------------------------------------------------------------ Overview
  function viewOverview(d) {
    const att = attention(d);
    const cs = containers();
    const vs = vms();
    const running = cs.filter(c => c.status === 'running').length;
    const mons = (d.monitors || []);
    const monsUp = mons.filter(m => m.status === 'up').length;
    const svcs = services().filter(s => !s.stale);
    const svcUp = svcs.filter(s => s.status === 'up').length;
    const upd = cs.reduce((n, c) => n + ((c.updates && c.updates.count) || 0), 0);
    const sec = cs.reduce((n, c) => n + ((c.updates && c.updates.security) || 0), 0);
    const covered = [...cs, ...vs].filter(c => c.backup && c.backup.covered);
    const fresh = covered.filter(c => backupState(c) === 'ok').length;
    const ag = agents().filter(a => a.configured);
    const agOn = ag.filter(a => a.online).length;
    const approvals = ag.reduce((n, a) => n + ((a.report && a.report.pending) || []).filter(p => !a.decisions[p.id]).length, 0);

    const attHtml = att.length
      ? `<div class="card attention"><div class="att-head"><h3>Needs attention</h3><span class="muted">${att.length} item${att.length > 1 ? 's' : ''}</span></div>
          <ul class="att-list">${att.map(i => `<li class="att ${i.level}"><span class="att-ico">${i.level === 'err' ? '●' : i.level === 'warn' ? '▲' : 'i'}</span><a href="#${i.view}">${esc(i.text)}</a></li>`).join('')}</ul></div>`
      : `<div class="card attention ok"><span class="att-ok">✓</span><div><h3>Everything looks healthy</h3><p class="muted">All hosts reporting, containers running, backups fresh and sites up.</p></div></div>`;

    const kpis = `<div class="kpis">
      ${kpi('Containers & VMs', `${running + vs.filter(v => v.status === 'running').length}<span class="kpi-of">/${cs.length + vs.length}</span>`, `running · ${cs.length} CT · ${vs.length} VM`,
    running < cs.filter(c => c.onboot).length || vs.some(v => v.onboot && v.status !== 'running') ? 'bad' : '', 'containers')}
      ${kpi('Public sites', `${monsUp}<span class="kpi-of">/${mons.length}</span>`, 'up', mons.some(m => m.status === 'down') ? 'bad' : '', 'uptime')}
      ${kpi('Internal services', `${svcUp}<span class="kpi-of">/${svcs.length}</span>`, 'answering', svcUp < svcs.length ? 'bad' : '', 'uptime')}
      ${kpi('Updates pending', upd, sec ? `<span class="pct-bad">${sec} security</span> · nightly` : 'installed nightly', '', 'updates')}
      ${kpi('Approvals', approvals, approvals ? 'waiting for you' : 'nothing waiting', approvals ? 'warn' : '', 'updates')}
      ${kpi('Backups', `${fresh}<span class="kpi-of">/${covered.length}</span>`, 'fresh (< 26 h)', fresh < covered.length ? 'warn' : '', 'backups')}
      ${kpi('Agents', `${agOn}<span class="kpi-of">/${ag.length}</span>`, 'online', agOn < ag.length ? 'bad' : '', '')}
    </div>`;

    const hosts = `<div class="hosts">${ag.map(hostCard).join('')}${pbsServers().map(pbsCard).join('')}</div>`;
    const events = [];
    for (const a of agents()) for (const e of ((a.report || {}).events || [])) events.push({ ...e, host: hostOf(a) });
    events.sort((x, y) => y.t - x.t);
    const recent = events.slice(0, 8).map(e => `<li><time>${esc(ago(e.t))}</time>${levelTag(e.level)}<span><b>${esc(e.host)}</b> ${esc(e.msg)}</span></li>`).join('');
    return `${pageHead('Overview', '')}
      ${attHtml}
      <h3 class="sec-title">Core servers</h3>${coreCards()}
      ${kpis}
      <h3 class="sec-title">Proxmox hosts</h3>${hosts}
      ${bview().timeline && bview().timeline.rows.length ? `<div class="card pad"><div class="att-head"><h3>Backups and updates, next 24 h</h3><a href="#backups">Backups →</a></div>${timelineHtml(bview().timeline, true)}</div>` : ''}
      <div class="card pad"><div class="att-head"><h3>Recent activity</h3><a href="#activity">All activity →</a></div>
        ${recent ? `<ul class="events">${recent}</ul>` : '<p class="muted">Nothing yet.</p>'}</div>`;
  }

  // Core servers: both Proxmox hosts and the backup server, checked from the LAN by every agent.
  function coreCards() {
    const cs = coreServers();
    if (!cs.length) return '';
    return `<div class="core-row">${cs.map(c => {
      const cls = c.status === 'up' ? 'up' : c.status === 'unknown' ? 'pending' : 'down';
      const by = Object.entries(c.by || {}).filter(([, x]) => x.fresh);
      const ms = by.map(([, x]) => x.ms).filter(v => v != null);
      const ports = {};
      for (const [, x] of by) for (const [p, v] of Object.entries(x.ports || {})) if (v != null || !(p in ports)) ports[p] = v;
      return `<div class="card core ${cls}">
        <div class="core-head">${dot(cls)}<div><b>${esc(c.name)}</b> <span class="muted">${esc(c.ip || '')}</span><div class="muted core-role">${esc(c.role || '')}</div></div>
          <span class="core-state ${cls}">${c.status === 'up' ? 'Up' : c.status === 'down' ? 'DOWN' : c.status === 'degraded' ? 'Degraded' : 'Unknown'}</span></div>
        <div class="core-ports">${Object.entries(ports).map(([p, v]) => `<span class="${v != null ? 'pct-good' : 'pct-bad'}">:${esc(p)} ${v != null ? '✓' : '✗'}</span>`).join('')}
          ${ms.length ? `<span class="muted">${Math.min(...ms).toFixed(1)} ms</span>` : ''}
          ${c.since ? `<span class="muted">${c.status === 'up' ? 'up' : c.status === 'down' ? 'down' : c.status === 'degraded' ? 'degraded' : 'unknown'} for ${esc(duration((Date.now() - c.since) / 1000).split(' ').slice(0, 2).join(' '))}</span>` : ''}</div>
        ${recentBars(c.recent || [], 48)}
        <div class="core-foot"><span>24 h ${pct(c.uptime24h)}</span><span class="muted">checked by ${by.length ? esc(by.map(([a]) => a).join(' + ')) : 'no agent right now'}</span></div>
      </div>`;
    }).join('')}</div>`;
  }

  // Backup servers (PBS) as the agents see them; both agents see the same one, keep the freshest.
  function pbsServers() {
    const m = new Map();
    for (const a of agents()) for (const p of ((a.report && a.report.backups && a.report.backups.pbs) || [])) {
      const k = `${p.server}/${p.datastore}`;
      if (!m.has(k) || (m.get(k).checkedAt || 0) < (p.checkedAt || 0)) m.set(k, { ...p, seenBy: a.name });
    }
    return [...m.values()];
  }

  // ---- backup server (PBS) card: full width under the hosts, two columns inside
  const TASK_NAMES = {
    garbage_collection: 'Garbage collection', verificationjob: 'Verify job', verify: 'Verify', syncjob: 'Sync job', sync: 'Sync',
    prune: 'Prune', prunejob: 'Prune job', backup: 'Backup', reader: 'Restore', 'tape-backup-job': 'Tape backup',
  };
  const taskName = t => TASK_NAMES[String(t || '').toLowerCase()] || String(t || 'Task').replace(/[_-]+/g, ' ').replace(/^\w/, c => c.toUpperCase());
  const stateCls = v => (!v ? 'muted' : /^ok$/i.test(v) ? 'pct-good' : /^warn/i.test(v) ? 'pct-warn' : 'pct-bad');
  const stateDot = v => (!v ? '' : /^ok$/i.test(v) ? 'up' : /^warn/i.test(v) ? 'pending' : 'down');

  function pbsJobs(d) {
    // PBS leaves last-run-state empty for some job types: fall back to the newest failed task for that job.
    const failedFor = id => (d.failedTasks || []).find(t => t.id && id && String(t.id).includes(id) && Date.now() - t.t < 48 * 3600e3);
    const jobs = [...(d.gc || []).map(g => ({ type: 'garbage_collection', id: g.store, state: g.state, last: g.last, next: g.next })), ...(d.jobs || [])]
      .map(j => { if (j.state) return j; const f = failedFor(j.id); return f ? { ...j, state: `failed: ${f.status || 'error'}`, last: f.t } : j; });
    if (!jobs.length) return '';
    return `<div class="pbs-sub">Jobs</div><div class="pbs-jobs">${jobs.map(j => `<div class="pj">
        <div class="pj-top">${dot(stateDot(j.state))}<b>${esc(taskName(j.type))}</b><span class="pj-state ${stateCls(j.state)}" title="${esc(j.state || '')}">${esc(j.state || 'not run yet')}</span></div>
        <div class="pj-sub muted" title="${esc(j.id || '')}">${esc(j.id || '')}${j.last ? ` · last ${esc(ago(j.last))}` : ''}${j.next ? ` · next ${esc(fmtTime(j.next))}` : ''}</div>
      </div>`).join('')}</div>`;
  }

  // Failed tasks of the last 7 days, grouped: the same job failing every hour is one line, not twelve.
  function pbsProblems(d, key) {
    const fails = (d.failedTasks || []).filter(t => Date.now() - t.t < 7 * 86400e3).sort((x, y) => y.t - x.t);
    if (!fails.length) return '<div class="pbs-sub">Problems</div><p class="pbs-ok">✓ No failed tasks in the last 7 days</p>';
    const groups = new Map();
    for (const t of fails) {
      const k = `${t.type}|${t.id}`;
      if (!groups.has(k)) groups.set(k, { type: t.type, id: t.id, n: 0, last: t.t, status: t.status });
      groups.get(k).n++;
    }
    const rows = [...groups.values()].sort((x, y) => y.last - x.last);
    return `<div class="pbs-sub">Problems in the last 7 days</div>
      <div class="pbs-fails">${rows.slice(0, 6).map(g => `<div class="pf">
          <div class="pf-top">${dot(stateDot(g.status))}<b>${esc(taskName(g.type))}</b><span class="pf-id muted" title="${esc(g.id || '')}">${esc(g.id || '')}</span><span class="pf-n">${g.n}×</span></div>
          <div class="pf-sub"><span class="${stateCls(g.status)}">${esc(g.status || 'failed')}</span><span class="muted"> · last ${esc(ago(g.last))}</span></div>
        </div>`).join('')}</div>
      ${rows.length > 6 ? `<p class="muted small">…and ${rows.length - 6} more kinds of failure</p>` : ''}
      ${details(`pbsall:${key}`, `All ${fails.length} failed task${fails.length > 1 ? 's' : ''}`, `<div class="table-wrap"><table class="mini pbs-table"><tbody>${fails.map(t => `<tr><td class="muted">${esc(fmtDate(t.t))}</td><td>${esc(taskName(t.type))}</td><td class="muted">${esc(t.id || '')}</td><td class="${stateCls(t.status)}">${esc(t.status || '')}</td></tr>`).join('')}</tbody></table></div>`)}`;
  }

  // Is backup server card `p` the server agent `a` manages the packages of? (Its update progress shows there.)
  const pbsCardFor = (a, p) => Boolean(a.report && a.report.pbsHost && a.report.pbsHost.name
    && (a.report.pbsHost.ip === p.server || a.report.pbsHost.name === p.storage || a.report.pbsHost.name === p.server));
  // A backup server update shows on the backup server's card; on the managing host's card only if no card matches.
  const progsOnHostCard = a => progsOf(a).filter(g => g.target !== 'pbs' || !pbsServers().some(p => pbsCardFor(a, p)));
  function pbsCard(p) {
    const d = p.details;
    const verPct = p.count ? Math.round((p.verifiedOk / p.count) * 100) : null;
    const sub = [`Proxmox Backup Server · datastore ${p.datastore || '?'}`, p.reachable ? `answering (${p.ms} ms)` : 'NOT REACHABLE'];
    if (d && d.version) sub.push(`PBS ${d.version}`);
    if (d && d.uptime) sub.push(`up ${duration(d.uptime).split(' ').slice(0, 2).join(' ')}`);
    // The agent that manages this server's packages (pbs_updates): its updates show here like a host's.
    const ua = agents().find(a => pbsCardFor(a, p));
    const ph = ua ? ua.report.pbsHost : null;
    const pu = (ph && ph.updates) || {};
    const prog = ua && ua.progress && ua.progress.target === 'pbs' ? ua.progress : null;
    const sch = ua ? ua.report.schedule || {} : {};
    const pol = ua ? (ua.policy && ua.policy.pbs) || ph.policy || 'ask' : null;
    return `<div class="card host pbs">
      <div class="host-head">${dot(p.reachable ? 'up' : 'down')}<div><h3>${esc(p.storage)} <span class="muted">${esc(p.server || '')}</span></h3>
        <div class="muted ${p.reachable ? '' : 'pct-bad'}">${esc(sub.join(' · '))}</div></div>
        ${ph && ph.rebootRequired ? '<span class="pill warn">reboot needed</span>' : ''}<span class="pill">backup server</span></div>
      ${prog ? `<a class="host-prog" href="#updates"><div class="hp-k"><span class="spin"></span>Updating · ${Math.round(progPct(prog))}%</div>${progressBar(prog, { compact: true })}</a>` : ''}
      ${ph ? `<div class="meta">
        ${ph.version ? `<span>PBS <b>${esc(String(ph.version).split(' ')[0])}</b></span>` : ''}
        ${ph.kernel ? `<span>Kernel <b>${esc(ph.kernel)}</b></span>` : ''}
        <span>Updates waiting <b>${esc(pu.count ?? '—')}</b>${pu.security ? ` <span class="pct-bad">(${esc(pu.security)} security)</span>` : ''}</span>
        ${sch.updates ? `<span>Updates <b>nightly ${esc(sch.updates)} · ${pol === 'security' ? 'security only' : 'ask first'}</b></span>` : ''}
      </div>` : ''}
      <div class="pbs-body">
        <div class="pbs-col">
          <div class="host-meters"><div class="kv"><span>${esc(p.datastore || 'Datastore')}</span>${meter(p.used, p.total)}</div></div>
          <div class="pbs-stats">
            <div><b>${esc(p.count ?? '—')}</b><span>backups</span></div>
            <div><b>${esc(p.guests ?? '—')}</b><span>guests</span><span class="muted">${esc(p.containers || 0)} CT · ${esc(p.vms || 0)} VM</span></div>
            <div><b>${esc(p.last24h ?? '—')}</b><span>in last 24 h</span></div>
            <div><b class="${p.verifyFailed ? 'pct-bad' : verPct === 100 ? 'pct-good' : ''}">${verPct == null ? '—' : `${verPct}%`}</b><span>verified</span>${p.verifyFailed ? `<span class="pct-bad">${esc(p.verifyFailed)} failed</span>` : ''}</div>
          </div>
          <div class="meta">
            <span>Newest <b>${p.last ? esc(ago(p.last)) : '—'}</b></span>
            <span>Oldest <b>${p.oldest ? esc(new Date(p.oldest).toLocaleDateString()) : '—'}</b></span>
            <span>Free <b>${p.avail ? bytes(p.avail) : '—'}</b></span>
            ${p.staleGuests ? `<span class="pct-warn">${esc(p.staleGuests)} guest(s) with no backup in 3 days</span>` : ''}
          </div>
          ${d ? `<div class="pbs-sub">Server</div><div class="host-meters">
            <div class="kv"><span>CPU</span>${cpuMeter(d.cpu)}</div>
            <div class="kv"><span>Memory</span>${meter(d.memory && d.memory.used, d.memory && d.memory.total)}</div>
            <div class="kv"><span>System disk</span>${meter(d.root && d.root.used, d.root && d.root.total)}</div>
          </div>` : ''}
        </div>
        <div class="pbs-col">
          ${d ? `${pbsJobs(d)}${pbsProblems(d, `${p.server}/${p.datastore}`)}` : '<p class="hint">Add a read-only PBS API token to see garbage collection, verify jobs and the server\'s own health.</p>'}
        </div>
      </div>
    </div>`;
  }

  function hostCard(a) {
    const r = a.report || {};
    const h = r.host || {};
    const cs = r.containers || [];
    const st2 = !a.receivedAt ? 'pending' : a.online ? 'up' : 'down';
    const statusTxt = !a.receivedAt ? 'never reported' : a.online ? `reported ${ago(a.receivedAt)}` : `OFFLINE since ${ago(a.receivedAt)}`;
    if (!a.report) return `<div class="card host"><div class="host-head">${dot(st2)}<div><h3>${esc(a.name)}</h3><div class="muted">${esc(statusTxt)}</div></div></div><p class="muted">Waiting for the first report from this agent.</p></div>`;
    const storage = (h.storage || []).map(s => `<div class="kv"><span>${esc(s.name)}</span>${meter(s.used, s.total)}</div>`).join('');
    const chips = cs.slice().sort((x, y) => x.vmid - y.vmid).map(c => `<span class="chip" title="${esc(`${c.vmid} · ${c.status}`)}">${dot(c.status === 'running' ? 'up' : c.onboot ? 'down' : '')}${esc(c.name)}</span>`).join('')
      + (r.vms || []).slice().sort((x, y) => x.vmid - y.vmid).map(v => `<span class="chip chip-vm" title="${esc(`VM ${v.vmid} · ${v.status}`)}">${dot(v.status === 'running' ? 'up' : v.onboot ? 'down' : '')}${esc(v.name)}<span class="vm-tag">VM</span></span>`).join('');
    const upd = h.updates || {};
    const jobs = (r.backups && r.backups.jobs) || [];
    const next = jobs.map(j => j.nextRun).filter(Boolean).sort()[0];
    return `<div class="card host">
      <div class="host-head">${dot(st2)}<div><h3>${esc(h.node || a.name)} <span class="muted">${esc(h.ip || '')}</span></h3><div class="muted ${a.online ? '' : 'pct-bad'}">agent ${esc(a.name)} · ${esc(statusTxt)}</div></div>
        ${h.rebootRequired ? '<span class="pill warn">reboot needed</span>' : ''}</div>
      <div class="host-meters">
        <div class="kv"><span>CPU</span>${cpuMeter(h.cpu)}</div>
        <div class="kv"><span>Memory</span>${meter(h.memory && h.memory.used, h.memory && h.memory.total)}</div>
        ${storage}
      </div>
      ${progsOnHostCard(a).map(p => `<a class="host-prog" href="#updates"><div class="hp-k"><span class="spin"></span>${p.kind === 'run' ? 'Update run' : p.kind === 'host' ? 'Updating the host' : p.target === 'pbs' ? `Updating ${esc(pbsNameOf(a))}` : 'Updating'} · ${Math.round(progPct(p))}%</div>${progressBar(p, { compact: true })}</a>`).join('')}
      <div class="chips">${chips}</div>
      <div class="meta">
        <span>PVE <b>${esc((h.pveVersion || '?').split('/')[0])}</b></span>
        <span>Up <b>${h.uptime ? duration(h.uptime).split(' ').slice(0, 2).join(' ') : '—'}</b></span>
        ${h.loadavg ? `<span>Load <b>${esc(h.loadavg.map(Number).map(n => n.toFixed(2)).join(' '))}</b></span>` : ''}
        <span>Host updates <b>${upd.count ?? '—'}</b></span>
        ${next ? `<span>Next backup <b>${esc(fmtTime(next))}</b></span>` : ''}
        ${r.schedule && r.schedule.updates ? `<span>Updates <b>nightly ${esc(r.schedule.updates)}${r.schedule.securityOnly ? ' · security only' : ''}</b></span>` : ''}
      </div>
    </div>`;
  }

  // ------------------------------------------------------------ Servers (the status site's own um-ha pair)
  const UPDATING = ['installing'];
  const srvName = x => x.hostname || x.ip || 'server';
  const short = c => (c ? String(c).slice(0, 7) : '—');
  function serverProblems() {
    const sv = st.servers;
    if (!sv || !sv.available) return [];
    const out = [];
    const me = sv.self || {}, peer = sv.peer || {};
    if (!peer.reachable) out.push({ level: 'err', text: `Standby status server ${srvName(peer)} is not answering — no failover until it is back${peer.lastSeen ? ` (last seen ${ago(peer.lastSeen)})` : ''}` });
    else if (peer.role === 'replica' && (!peer.syncedAt || peer.time - peer.syncedAt > 60e3)) out.push({ level: 'warn', text: `${srvName(peer)} has not copied this server's data for ${peer.syncedAt ? duration((peer.time - peer.syncedAt) / 1000) : 'a while'}` });
    for (const x of [me, peer.reachable ? peer : null].filter(Boolean)) {
      if (x.update && x.update.state === 'error') out.push({ level: 'warn', text: `Status site update on ${srvName(x)}: ${x.update.message || 'failed'}` });
    }
    return out;
  }

  function roleLine(x, sv) {
    if (x.role === 'primary') return `<span class="pill">primary</span> <span class="muted">${x.app ? 'serving this dashboard' : '<span class="pct-bad">app not answering</span>'}${x.epoch > 1 ? ` · since ${esc(ago(x.epoch))}` : ''}</span>`;
    if (x.role === 'draining') return '<span class="pill warn">handing over</span>';
    const age = x.syncedAt && x.time ? (x.time - x.syncedAt) / 1000 : null;
    return `<span class="pill">replica</span> <span class="muted">${age == null ? 'not synced yet' : `data copied ${age < 10 ? 'just now' : `${duration(age)} ago`}`} · takes over after ${sv.failAfter || 60}&nbsp;s</span>`;
  }

  function updateLine(x, own) {
    const u = x.update || {};
    if (UPDATING.includes(u.state)) return `<span class="pill warn"><span class="spin"></span> updating</span> <span class="muted">${esc(u.message || '')}</span>`;
    if (u.state === 'error') return `<span class="pill bad">update failed</span> <span class="muted">${esc(u.message || '')}</span>`;
    if (u.state === 'available') return `<span class="pill warn">update available</span> <span class="muted">${short(u.available_commit)}</span>`;
    if (own && x.commit && own.commit && x.commit !== own.commit) return `<span class="pill warn">different version</span>`;
    return u.state === 'current' ? '<span class="pill">up to date</span>' : '<span class="muted">not checked yet</span>';
  }

  function serverCard(x, { me, sv, own }) {
    const reach = me || x.reachable;
    const u = x.update || {};
    const target = me ? 'self' : 'peer';
    const name = esc(srvName(x));
    const busy = UPDATING.includes(u.state);
    const newer = !me && reach && own.commit && x.commit !== own.commit && !busy;
    const btn = (action, label, cls = '', extra = '') => `<button class="btn small ${cls}" data-srv-act="${action}" data-target="${target}" data-name="${name}" ${extra}>${label}</button>`;
    const manage = reach ? `<div class="cd-actions srv-actions">
        ${newer ? btn('install', `⇩ Update to ${short(own.commit)}`, 'primary', `data-commit="${esc(own.commit)}" title="Install the version this server runs there (tested and backed up first; rolled back if it fails)"`) : ''}
        ${!newer && u.state === 'available' && u.available_commit && !busy ? btn('install', `⇩ Install ${short(u.available_commit)}`, 'primary', `data-commit="${esc(u.available_commit)}"`) : ''}
        ${!newer && u.state === 'error' && u.failed_commit && u.failed_commit === u.available_commit && !busy ? btn('install', '↻ Try the update again', '', `data-commit="${esc(u.available_commit)}"`) : ''}
        ${btn('check', '⌕ Check for updates', 'ghost', busy ? 'disabled' : '')}
        ${btn(x.autoInstall === false ? 'auto_on' : 'auto_off', x.autoInstall === false ? 'Install updates automatically' : 'Stop automatic updates', 'ghost')}
        ${x.role === 'replica' ? btn('sync_now', '⟳ Sync now', 'ghost', 'title="It copies the primary\'s data every few seconds by itself"') : ''}
      </div>` : `<p class="muted">It isn't answering, so it can't be changed from here right now.</p>`;
    return `<div class="card host srv">
      <div class="host-head">${dot(reach ? (x.role === 'primary' && !x.app ? 'down' : 'up') : 'down')}<div>
        <h3>${name} <span class="muted">${esc(x.ip || '')}</span></h3>
        <div class="muted">${me ? 'this server' : 'the other server'}${x.label ? ` · ${esc(x.label)}` : ''}${x.preferred ? ' · preferred primary' : ''}</div></div>
        ${reach ? '' : '<span class="pill bad">unreachable</span>'}</div>
      ${reach ? `<div class="srv-lines"><div>${roleLine(x, sv)}</div><div>${updateLine(x, own)}</div></div>
      <div class="host-meters">
        <div class="kv"><span>CPU</span>${x.cpu == null ? '<span class="muted">—</span>' : meter(x.cpu, 100)}</div>
        <div class="kv"><span>Memory</span>${x.memory == null ? '<span class="muted">—</span>' : meter(x.memory, 100)}</div>
        <div class="kv"><span>Disk</span>${x.disk == null ? '<span class="muted">—</span>' : meter(x.disk, 100)}</div>
      </div>
      <div class="meta">
        <span>Version <b>${esc(x.version || '?')}</b> <span class="muted">${short(x.commit)}</span></span>
        <span>Auto-install <b>${x.autoInstall === false ? 'off' : 'on'}</b></span>
        <span>Checked <b>${u.checked_at ? esc(ago(u.checked_at)) : '—'}</b></span>
        ${u.installed_at ? `<span>Installed <b>${esc(ago(u.installed_at))}</b></span>` : ''}
        ${x.bootedAt ? `<span>Up <b>${esc(duration((Date.now() - x.bootedAt) / 1000).split(' ').slice(0, 2).join(' '))}</b></span>` : ''}
      </div>
      ${u.state === 'error' && u.detail ? details(`srverr:${target}`, 'What went wrong', `<pre>${esc(u.detail)}</pre>`) : ''}` :
      `<p class="pct-bad">${esc(x.error || 'Not answering')}${x.lastSeen ? ` · last seen ${esc(ago(x.lastSeen))}` : ' · never reached since um-ha started'}</p>`}
      ${manage}
    </div>`;
  }

  function viewServers() {
    const sv = st.servers;
    const head = pageHead('Servers', 'The two containers that run this dashboard. The primary serves it; the replica copies its data every few seconds and takes over within a minute if the primary goes down. New versions on GitHub are tested, backed up and installed on each server by itself (unless you turn that off), and rolled back if the app doesn\'t come back. Both can be checked and updated from here.');
    if (!sv) return `${head}<div class="card empty loading"><span class="spin"></span><p class="muted">Loading…</p></div>`;
    if (!sv.available) return `${head}${empty(`This dashboard isn't running on the um-ha server pair (or um-ha isn't answering on this server: ${sv.error || 'unknown error'}). See deploy/uptime-ha/README.md.`)}`;
    const me = sv.self || {}, peer = sv.peer || {};
    const probs = serverProblems();
    const latest = (me.update || {}).available_commit;
    const behind = latest && me.commit && latest !== me.commit;
    return `${head}
      ${probs.length ? `<div class="stack">${probs.map(i => `<div class="card pad att-line ${i.level}">${esc(i.text)}</div>`).join('')}</div>` : ''}
      <div class="card pad srv-summary">
        <div><b>Status site updates</b> <span class="muted">· GitHub main ${latest ? `is at <b>${short(latest)}</b>` : 'not checked yet'}${me.update && me.update.checked_at ? `, checked ${esc(ago(me.update.checked_at))}` : ''}</span></div>
        <div class="muted">${behind ? 'A new version is waiting. ' : ''}Each server checks every 5 minutes${me.autoInstall === false ? '; this one waits for you to click Install' : ' and installs new versions by itself'}. An update restarts the app for about 2 seconds and never triggers a failover.</div>
        <div class="cd-actions"><button class="btn small" data-srv-act="check" data-target="both" data-name="both servers">⌕ Check both for updates</button>
          ${behind && peer.reachable ? `<button class="btn small primary" data-srv-act="install" data-target="both" data-commit="${esc(latest)}" data-name="both servers">⇩ Update both to ${short(latest)}</button>` : ''}</div>
      </div>
      <div class="hosts">${serverCard(me, { me: true, sv, own: me })}${serverCard(peer, { me: false, sv, own: me })}</div>`;
  }

  // ------------------------------------------------------------ WebManager (read-only status feed)
  const wmOn = () => Boolean(st.wm && st.wm.enabled);
  const pmeter = (p, title = '') => {
    if (p == null) return '<span class="muted">—</span>';
    const v = Math.max(0, Math.min(100, p));
    const cls = v >= 90 ? 'bad' : v >= 75 ? 'warn' : '';
    return `<span class="mtr" title="${esc(title || `${v.toFixed(0)}%`)}"><span class="meter ${cls}"><span style="width:${v.toFixed(1)}%"></span></span><span class="meter-txt">${v.toFixed(0)}%</span></span>`;
  };
  function wmUpdateLine(u) {
    if (!u || !u.state) return '<span class="muted">update state unknown</span>';
    if (['testing', 'backing_up', 'installing'].includes(u.state)) return `<span class="pill warn"><span class="spin"></span> ${esc(u.state.replace('_', ' '))}</span> <span class="muted">${esc(u.message || '')}</span>`;
    if (u.state === 'error') return `<span class="pill bad">update failed</span> <span class="muted">${esc(u.message || '')}</span>`;
    if (u.state === 'available') return `<span class="pill warn">update available</span> <span class="muted">${esc(u.message || '')}</span>`;
    return `<span class="pill">${esc(u.state.replace('_', ' '))}</span>${u.message ? ` <span class="muted">${esc(u.message)}</span>` : ''}`;
  }
  function wmSyncLine(rep, ref) {
    if (!rep) return '';
    const one = (label, x) => (x ? `${label} ${x.last_sync_at ? `<b>${esc(agoFrom(x.last_sync_at, ref))}</b>` : '<span class="pct-warn">not yet</span>'}${x.last_error ? ` <span class="pct-bad">${esc(x.last_error)}</span>` : ''}` : '');
    return `<div>Replica last sync: ${[one('database', rep.database), one('files', rep.data)].filter(Boolean).join(' · ')}</div>`;
  }
  function wmAgentDown(list) {
    return (list || []).map(x => `<p class="pct-bad">Agent ${esc(x.agent)} reports ${esc(x.container || '')}${x.port ? `:${x.port}` : ' (ping)'} down${x.since ? ` since ${esc(ago(x.since).replace(' ago', ''))}` : ''}</p>`).join('');
  }
  function wmServerCard(x) {
    const d = x.data;
    const sv = (d && d.server) || {};
    const reach = x.reachable;
    const ref = (d && d.generated_at) || x.checkedAt || Date.now();
    const g = x.fromGroup;
    return `<div class="card host srv">
      <div class="host-head">${dot(reach ? 'up' : 'down')}<div>
        <h3>${esc(x.name)} <span class="muted">${esc(x.url)}</span></h3>
        <div class="muted">${sv.role ? `${esc(sv.role)}${sv.replica_number ? ` ${sv.replica_number}` : ''}` : 'role unknown'}${x.sitesShown ? ' · sites below come from this server' : ''}</div></div>
        ${reach ? (sv.role === 'primary' ? '<span class="pill">primary</span>' : sv.role ? `<span class="pill">${esc(sv.role)}</span>` : '') : '<span class="pill bad">unreachable</span>'}</div>
      ${reach ? `<div class="srv-lines">
          <div>${sv.role === 'primary' && sv.promoted_at ? `Promoted ${esc(ago(sv.promoted_at))} · ` : ''}Version <b>${esc(sv.version || '?')}</b> <span class="muted">${short(sv.commit)}</span></div>
          <div>${wmUpdateLine(sv.update)}</div>
          ${wmSyncLine(d.replication, ref)}
          ${d.failover && d.failover.kind ? `<div><span class="pill bad">failover</span> ${esc(wmFailoverText(d.failover))}${d.failover.error ? ` <span class="muted">${esc(d.failover.error)}</span>` : ''}</div>` : ''}
        </div>
        <div class="host-meters">
          <div class="kv"><span>CPU</span>${pmeter(sv.cpu_percent)}</div>
          <div class="kv"><span>Memory</span>${pmeter(sv.memory_percent)}</div>
          <div class="kv"><span>Disk</span>${pmeter(sv.disk_percent, sv.disk_free_mb != null ? `${bytes(sv.disk_free_mb * 1048576)} free` : '')}</div>
        </div>
        <div class="meta">
          <span>Checked <b>${esc(ago(x.checkedAt))}</b></span>
          ${sv.update && sv.update.checked_at ? `<span>Updates checked <b>${esc(ago(sv.update.checked_at))}</b></span>` : ''}
          ${sv.update && sv.update.auto_install != null ? `<span>Auto-install <b>${sv.update.auto_install ? 'on' : 'off'}</b></span>` : ''}
          ${d.hosting && d.hosting.apps_enabled ? `<span>Apps <b>${d.hosting.apps_ready ? 'ready' : 'not ready'}</b></span>` : ''}
          <span>Sites <b>${d.siteCount}</b></span>
        </div>` :
        `<p class="pct-bad">${esc(x.error || 'Not answering')}${x.lastOkAt ? ` · last seen ${esc(ago(x.lastOkAt))}` : ' · never reached'}${x.fails ? ` · ${x.fails} failed poll${x.fails > 1 ? 's' : ''}` : ''}</p>
        ${g ? `<p class="muted">Seen by ${esc(g.by)}: ${g.reachable ? 'reachable' : 'not reachable'}${g.role ? ` · ${esc(g.role)}` : ''}${g.version ? ` · version ${esc(g.version)}` : ''}${g.last_seen ? ` · last seen ${esc(g.last_seen)}` : ''}${g.update_state ? ` · update ${esc(g.update_state)}` : ''}</p>` : ''}`}
      ${wmAgentDown(x.agentDown)}
    </div>`;
  }
  function wmSiteRow(site) {
    const m = site.monitor;
    const up = m ? m.status : site.answering == null ? 'unknown' : site.answering ? 'up' : 'down';
    const upt = m ? m.uptime30d : site.uptime_30d ? site.uptime_30d.percent : null;
    const src = site.source;
    const app = site.app;
    const mem = app && app.memory;
    const memTitle = mem ? `${mem.used || '?'} of ${app.app_memory_mb ? `${app.app_memory_mb} MB (limit)` : mem.limit || '?'}` : '';
    const stCls = site.status === 'error' ? 'pct-bad' : ['ready', 'running'].includes(site.status) ? '' : 'pct-warn';
    return `<tr>
      <td>${dot(up === 'up' ? 'up' : up === 'down' ? 'down' : '')}</td>
      <td class="wrap"><b>${esc(site.name)}</b>${m ? '' : ' <span class="badge nomon" title="No uptime monitor checks this site\'s hostnames">No public monitor</span>'}<span class="sub-host muted wm-hosts">${esc(site.hostnames.join(', ') || '—')}</span></td>
      <td>${esc(site.kind || '—')}</td>
      <td><span class="${stCls}">${esc(site.status || '—')}</span>${site.last_error ? ` <span class="muted" title="${esc(site.last_error)}">ⓘ</span>` : ''}</td>
      <td><span class="${up === 'down' ? 'pct-bad' : up === 'up' ? 'pct-good' : 'muted'}">${esc(up)}</span> <span class="muted">${m ? 'monitor' : 'WebManager'}</span></td>
      <td class="num">${pct(upt)}</td>
      <td>${src ? `<span class="${src.update_state === 'failed' ? 'pct-bad' : src.pending_commit && src.pending_commit !== src.current_commit ? 'pct-warn' : ''}">${esc(src.update_state || '—')}</span>${src.pending_commit && src.pending_commit !== src.current_commit ? ` <span class="muted">→ ${short(src.pending_commit)}</span>` : ''}${src.update_error ? ` <span class="muted" title="${esc(src.update_error)}">ⓘ</span>` : ''}` : '<span class="muted">—</span>'}</td>
      <td class="num">${app && app.cpu_percent != null ? `${app.cpu_percent}%` : '<span class="muted">—</span>'}</td>
      <td>${app ? pmeter(app.memory_pct, memTitle) : '<span class="muted">—</span>'}</td>
      <td class="num">${app && app.restarts != null ? `<span class="${site.restartsRoseAt && Date.now() - site.restartsRoseAt < HOUR ? 'pct-bad' : ''}">${app.restarts}</span>` : '<span class="muted">—</span>'}${app && app.container_status && app.container_status !== 'running' ? ` <span class="pct-warn">${esc(app.container_status)}</span>` : ''}</td>
    </tr>`;
  }
  function wmHealth(x) {
    const d = x.data;
    if (!d) return '';
    const h = d.health;
    const b = d.backups || {};
    const checks = (h && h.checks) || [];
    const bad = checks.filter(c => c.status === 'fail' || c.status === 'warn');
    const old = b.newest_created_at && Date.now() - b.newest_created_at > 26 * HOUR;
    const icon = c => (c.status === 'fail' ? dot('down') : c.status === 'warn' ? '<span class="pct-warn">▲</span>' : c.status === 'ok' ? dot('up') : '<span class="muted">i</span>');
    const row = c => `<tr><td>${icon(c)}</td><td>${esc(c.title || c.id || '')}</td><td class="muted wrap">${esc(c.detail || '')}</td></tr>`;
    return `<div class="card pad">
      <div class="att-head"><h3>${esc(x.name)}</h3><span class="muted">${h && h.checked_at ? `health checked ${esc(ago(h.checked_at))}` : 'no health checks yet'}</span></div>
      ${h ? `<p>${['fail', 'warn', 'info', 'ok'].map(k => `${h.counts && h.counts[k] != null ? h.counts[k] : checks.filter(c => c.status === k).length} ${k}`).join(' · ')}</p>` : ''}
      ${bad.length ? `<table class="mini"><tbody>${bad.map(row).join('')}</tbody></table>` : checks.length ? '<p class="pct-good">All health checks pass.</p>' : ''}
      ${checks.length ? details(`wmchecks:${x.url}`, `All ${checks.length} checks`, `<table class="mini"><tbody>${checks.map(row).join('')}</tbody></table>`) : ''}
      <p>Backups: ${b.newest_created_at ? `newest <b class="${old ? 'pct-bad' : ''}">${esc(ago(b.newest_created_at))}</b>` : '<span class="muted">none yet</span>'}${b.count != null ? ` · ${b.count} kept` : ''}${b.last_failure ? ` · <span class="pct-bad">last failure ${b.last_failure.at ? esc(ago(b.last_failure.at)) : ''}: ${esc(b.last_failure.message || '')}</span>` : ''}</p>
    </div>`;
  }
  function viewWebManager() {
    const wm = st.wm;
    const head = pageHead('WebManager', 'Read only, from each WebManager server\'s status feed, checked every 20 seconds. Sites come from the primary; up/down and uptime come from the site\'s public monitor when one matches. Nothing here changes WebManager.');
    if (!wm) return `${head}<div class="card empty loading"><span class="spin"></span><p class="muted">Loading…</p></div>`;
    if (!wm.enabled) return `${head}${empty('Not set up: set WEBMANAGER_STATUS_URLS and WEBMANAGER_STATUS_TOKEN on this server (see docs/CONFIGURATION.md).')}`;
    const att = wmAttention(wm);
    const sites = [...(wm.sites || [])].sort((a, b) => a.name.localeCompare(b.name));
    const from = wm.sitesFrom;
    return `${head}
      ${att.length ? `<div class="stack">${att.map(i => `<div class="card pad att-line ${i.level === 'error' ? 'err' : i.level}">${esc(i.text)}</div>`).join('')}</div>` : ''}
      <div class="hosts">${wm.servers.map(wmServerCard).join('')}</div>
      <div class="section-head"><h3>Sites and apps <span class="muted">· ${sites.length} · ${from ? `from ${esc(from.server)}${from.reachable ? '' : `, last answer ${esc(ago(from.checkedAt))}`}` : 'no answer yet'}</span></h3></div>
      <div class="card table-card"><div class="table-wrap"><table class="ctable ct-wm">
        <thead><tr><th></th><th>Site</th><th>Kind</th><th>Status</th><th>Up</th><th>30 days</th><th>Source update</th><th>App CPU</th><th>App memory</th><th>Restarts</th></tr></thead>
        <tbody>${sites.map(wmSiteRow).join('') || '<tr><td colspan="10" class="muted">No sites.</td></tr>'}</tbody></table></div></div>
      <div class="section-head"><h3>Health checks and backups</h3></div>
      <div class="hosts">${wm.servers.map(wmHealth).join('') || empty('No answers yet.')}</div>`;
  }

  // ------------------------------------------------------------ Local CI (GitHub Actions, read only)
  // Data from GET api/ci: this server polls GitHub (GITHUB_CI_TOKEN); the browser never talks to GitHub.
  const ciShort = s => (s == null ? '—' : duration(s).split(' ').slice(0, 2).join(' '));
  const ciLink = (url, label) => (typeof url === 'string' && url.startsWith('https://github.com/') ? `<a href="${esc(url)}" target="_blank" rel="noopener">${label}</a>` : label);
  // A repository's name; owner/name once organizations (GITHUB_CI_ORGS) are listed too, so the owner shows.
  const ciRepoText = r => (st.ci && (st.ci.orgs || []).length ? String(r || '') : String(r || '').split('/')[1] || r || '');
  const ciRepo = r => esc(ciRepoText(r));
  const ciKind = k => (k === 'none' ? '<span class="muted">—</span>' : k === 'homelab' ? '<span class="vm-tag ci-kind">homelab</span>' : '<span class="vm-tag ci-kind gh">GitHub-hosted</span>');
  const ciRef = j => (j.pr ? ciLink(`https://github.com/${j.repo}/pull/${j.pr}`, `PR #${esc(j.pr)}`) : esc(j.branch || '—'));
  const ciJob = j => `${ciLink(j.url, `<b>${esc(j.name)}</b>`)}${j.workflow ? ` <span class="muted">· ${esc(j.workflow)}</span>` : ''}`;
  const CI_FAILED = ['failure', 'timed_out', 'startup_failure'];
  function ciConclusion(c) {
    if (c === 'success') return `${dot('up')}<span class="pct-good">passed</span>`;
    if (CI_FAILED.includes(c)) return `${dot('down')}<span class="pct-bad">${c === 'failure' ? 'failed' : esc(c.replace('_', ' '))}</span>`;
    return `${dot('')}<span class="muted">${esc((c || 'unknown').replace('_', ' '))}</span>`;
  }
  // The container the runners live in (GITHUB_CI_RUNNER_CT: a name or vmid, optionally "host/…"), from the agents.
  function ciRunnerCt(spec) {
    const m = String(spec || '').match(/^(?:([^/:]+)[/:])?(.+)$/);
    if (!m) return null;
    const [, host, id] = m;
    return containers().find(c => (!host || String(c.host).toLowerCase() === host.toLowerCase())
      && (/^\d+$/.test(id) ? c.vmid === Number(id) : String(c.name).toLowerCase() === id.toLowerCase())) || null;
  }
  function ciMachine(ci) {
    const c = ciRunnerCt(ci.runnerCt);
    if (!c) return `<div class="card pad"><div class="att-head"><h3>Runner machine</h3></div><p class="muted">No container matching "${esc(ci.runnerCt)}" in the agents' reports (set GITHUB_CI_RUNNER_CT to its name or ID).</p></div>`;
    const running = c.status === 'running';
    return `<div class="card host srv">
      <div class="host-head">${dot(running ? 'up' : 'down')}<div>
        <h3>${esc(c.name)} <span class="muted">CT ${c.vmid}</span></h3>
        <div class="muted">runner machine · ${esc(c.host)} · from the ${esc(c.agent)} agent's report</div></div>
        ${running ? '' : `<span class="pill bad">${esc(c.status)}</span>`}</div>
      <div class="host-meters">
        <div class="kv"><span>CPU</span>${running ? cpuMeter(c.cpu) : '<span class="muted">—</span>'}</div>
        <div class="kv"><span>Memory</span>${running ? meter(c.mem, c.maxmem) : '<span class="muted">—</span>'}</div>
        <div class="kv"><span>Disk</span>${meter(c.disk, c.maxdisk)}</div>
      </div>
      <div class="cd-actions"><button class="btn small ghost" data-ci-ct="${esc(`${c.agent}:${c.vmid}`)}">Open in CTs &amp; VMs →</button></div>
    </div>`;
  }
  function ciStatusLine(ci) {
    const parts = [`Checked <b>${ci.polledAt ? esc(ago(ci.polledAt)) : 'not yet'}</b>`];
    if (ci.rate && ci.rate.limit) parts.push(`GitHub API <b>${esc(ci.rate.remaining)}</b> of ${esc(ci.rate.limit)} requests left this hour`);
    if (ci.lastCalls) parts.push(`last check: ${ci.lastCalls.made + ci.lastCalls.notModified} requests, ${ci.lastCalls.notModified} unchanged (free)`);
    parts.push(`${(ci.repos || []).length} repositories`);
    const repoErr = (ci.repos || []).filter(r => r.error || r.runnersError);
    // Organizations (GITHUB_CI_ORGS): a token that is missing or refused, in plain words, per organization.
    const ex = ci.extra || {};
    const orgLines = (ci.orgs || []).map(o => {
      const s = (ex.orgs || []).find(x => x.org === o.org) || {};
      const msgs = [o.error && ['err', o.error], s.error && ['err', `Starting runners: ${s.error}`], !o.error && o.note && ['warn', o.note]].filter(Boolean);
      return msgs.map(([cls, m]) => `<div class="card pad att-line ${cls}" role="${cls === 'err' ? 'alert' : 'status'}">Organization <b>${esc(o.org)}</b>: ${esc(m)}</div>`).join('');
    }).join('');
    if ((ci.orgs || []).length) parts.push(`organizations: ${ci.orgs.map(o => `<b>${esc(o.org)}</b> (${esc(o.repos)})`).join(', ')}`);
    return `${orgLines}${ci.limitedUntil ? `<div class="card pad att-line warn" role="status">Rate limited by GitHub until ${esc(fmtTime(ci.limitedUntil))} (in ${esc(ciShort((ci.limitedUntil - Date.now()) / 1000))}): showing the last answers.</div>` : ''}
      ${ci.error && !ci.limitedUntil ? `<div class="card pad att-line err" role="alert">${esc(ci.error)}</div>` : ''}
      <div class="card pad"><div class="meta">${parts.map(p => `<span>${p}</span>`).join('')}</div>
      ${repoErr.length ? details('ci:repoerr', `${repoErr.length} repositor${repoErr.length === 1 ? 'y' : 'ies'} with problems`, `<table class="mini"><tbody>${repoErr.map(r => `<tr><td>${ciLink(r.url, ciRepo(r.repo))}</td><td class="pct-warn">${esc(r.error || r.runnersError)}</td></tr>`).join('')}</tbody></table>`) : ''}</div>`;
  }
  function ciStatsRows(rows, first) {
    return rows.map(r => `<tr><td>${first(r)}</td><td class="num">${r.jobs}</td><td class="num">${r.minutes.toFixed(1)}</td>
      <td class="num">${r.passed}</td><td class="num">${r.failed ? `<span class="pct-bad">${r.failed}</span>` : 0}</td>
      <td class="num">${r.passRate == null ? '<span class="muted">—</span>' : `${r.passRate}%`}</td>
      <td class="num">${r.avgQueueSec == null ? '<span class="muted">—</span>' : esc(ciShort(r.avgQueueSec))}</td>
      <td class="num">${r.homelabMinutes.toFixed(1)}</td><td class="num">${r.githubMinutes.toFixed(1)}</td></tr>`).join('');
  }
  // Progress bar of a running job: from its usual run time (median of its last passing runs), else its steps.
  function ciProg(p) {
    if (!p) return '';
    const label = p.basis === 'time'
      ? (p.over ? `taking longer than usual (${ciShort(p.typicalSec)})` : `~${ciShort(p.leftSec)} left`)
      : `step ${Math.min(p.steps.done + 1, p.steps.total)} of ${p.steps.total}`;
    const title = [p.step ? `Now: ${p.step}` : '', p.steps ? `${p.steps.done} of ${p.steps.total} steps done` : '', p.typicalSec ? `usually takes ${ciShort(p.typicalSec)}` : ''].filter(Boolean).join(' · ');
    return `<div class="ci-prog" title="${esc(title)}"><span class="meter ${p.over ? 'warn' : ''}"><span style="width:${Math.max(2, Math.min(100, Number(p.pct) || 0))}%"></span></span>`
      + `<span class="meter-txt">${esc(String(p.pct))}%</span><span class="ci-prog-txt muted">${esc(label)}${p.step ? ` · ${esc(p.step)}` : ''}</span></div>`;
  }
  const CI_STATS_HEAD = '<th>Jobs</th><th>Job-minutes</th><th>Passed</th><th>Failed</th><th>Pass rate</th><th>Avg queue wait</th><th>Homelab min</th><th>GitHub-hosted min</th>';
  function viewCi() {
    const ci = st.ci;
    const head = pageHead('Local CI', 'GitHub Actions on the self-hosted runners (and the jobs that still run on GitHub-hosted runners), checked by this server every minute through the GitHub API. Stats count the jobs this server has seen finish.');
    if (!ci) return `${head}<div class="card empty loading"><span class="spin"></span><p class="muted">Loading…</p></div>`;
    if (!ci.enabled) return `${head}${empty('Not set up: set GITHUB_CI_TOKEN on this server to a fine-grained GitHub token with read-only Actions, Administration and Metadata access to all repositories (see docs/CONFIGURATION.md).')}`;
    const runners = ci.runners || [];
    const ex = ci.extra || { enabled: false, helpers: [] };
    const brokerUp = ex.enabled && ex.broker && ex.broker.online && !ex.broker.fallback;
    const online = runners.filter(r => r.status === 'online');
    const busy = runners.filter(r => r.busy);
    const queue = ci.queue || [];
    const s = ci.stats || { totals: {}, byRepo: [], byDay: [] };
    const t = s.totals || {};
    const share = t.homelabMinutes + t.githubMinutes ? Math.round((t.homelabMinutes / (t.homelabMinutes + t.githubMinutes)) * 100) : null;
    const longest = queue.length ? Math.max(...queue.map(q => q.waitSec || 0)) : 0;
    const kpis = `<div class="kpis">
      ${ex.enabled ? kpi('Running', `${ex.running}<span class="kpi-of">/${ex.max}</span>`, `${ex.starting ? `${ex.starting} starting · ` : ''}${!brokerUp ? 'scheduler waiting for the runner machine' : ex.running || ex.starting ? 'scheduler on' : 'waiting for jobs'}`, brokerUp ? '' : 'warn')
        : kpi('Runners online', `${online.length}<span class="kpi-of">/${runners.length}</span>`, `${runners.length - online.length} offline`, online.length < runners.length ? 'bad' : '')}
      ${kpi('Busy', busy.length, `${online.length - busy.filter(r => r.status === 'online').length} idle`)}
      ${kpi('Queued', queue.length, queue.length ? `longest ${esc(ciShort(longest))}` : 'nothing waiting', queue.length && longest > 600 ? 'warn' : '')}
      ${kpi(`Jobs (${s.days || 14} d)`, t.jobs || 0, `${(t.minutes || 0).toFixed(0)} job-minutes`)}
      ${kpi('Pass rate', t.passRate == null ? '—' : `${t.passRate}%`, `${t.passed || 0} passed · ${t.failed || 0} failed`, t.passRate != null && t.passRate < 80 ? 'warn' : '')}
      ${kpi('Avg queue wait', esc(ciShort(t.avgQueueSec)), 'created → started')}
      ${kpi('On homelab', share == null ? '—' : `${share}%`, `${(t.homelabMinutes || 0).toFixed(0)} of ${((t.homelabMinutes || 0) + (t.githubMinutes || 0)).toFixed(0)} min`)}
    </div>`;
    const runnerRow = r => {
      const j = r.job;
      const parked = r.status !== 'online' && brokerUp;
      const state = parked ? '<span class="pct-info" title="Parked: the scheduler stopped this idle always-on runner so jobs go to one-shot runners in queue order. It starts again if the scheduler goes away.">parked</span>'
        : r.status !== 'online' ? '<span class="pct-bad">offline</span>'
        : r.busy ? '<span class="pct-warn">busy</span>' : '<span class="pct-good">idle</span>';
      return `<tr>
        <td>${dot(r.status === 'online' ? 'up' : parked ? 'waiting' : 'down')}</td>
        <td><b>${esc(r.name)}</b> ${/^jit-/.test(r.name) ? '<span class="vm-tag ci-kind" title="Started by the scheduler for one job, removed when it ends">one-shot</span>' : '<span class="vm-tag ci-kind gh" title="Registered once for this repository, kept running">always-on</span>'}</td>
        <td>${state}</td>
        <td class="wrap">${j ? ciJob(j) + ciProg(j.progress) : r.busy ? '<span class="muted">job not seen yet</span>' : '<span class="muted">—</span>'}</td>
        <td>${j ? ciRef(j) : ''}</td>
        <td class="num">${j && j.startedAt ? esc(ciShort((Date.now() - j.startedAt) / 1000)) : ''}</td>
      </tr>`;
    };
    const gh = (ci.github || []).map(j => `<tr><td>${ciRepo(j.repo)}</td><td class="wrap">${ciJob(j)}${ciProg(j.progress)}</td><td>${ciRef(j)}</td><td>${esc(j.runner || '—')}</td><td class="num">${j.startedAt ? esc(ciShort((Date.now() - j.startedAt) / 1000)) : ''}</td></tr>`).join('');
    // The scheduler (lib/cibroker.js): one queue, oldest first, a fixed number of jobs at a time; "Run now" per job.
    const exActive = (ex.helpers || []).filter(h => ['pending', 'claimed', 'running'].includes(h.state));
    const canRun = ex.enabled && state.data && state.data.canControl;
    // Same rule as the scheduler: not started yet, or started after the repository's job list was fetched.
    const listedAt = repo => ((ci.repos || []).find(r => r.repo === repo) || {}).listedAt || 0;
    const startingFor = repo => (ex.helpers || []).filter(h => h.repo === repo && (['pending', 'claimed'].includes(h.state) || (h.busyAt && h.busyAt > listedAt(repo)))).length;
    const seenRepo = {};
    const queueRows = queue.map(j => {
      seenRepo[j.repo] = (seenRepo[j.repo] || 0) + 1;
      const covered = j.kind === 'homelab' && seenRepo[j.repo] <= startingFor(j.repo);
      const btn = j.kind !== 'homelab' || j.fromFork ? '' : covered ? '<span class="muted">starting…</span>'
        : canRun ? `<button class="btn small primary" data-ci-run="${esc(j.id)}" data-name="${esc(j.name)}" title="Start a runner for ${esc(ciRepoText(j.repo))} now, ahead of the queue and past the limit">▶ Run now</button>` : '';
      return `<tr><td>${ciRepo(j.repo)}</td><td class="wrap">${ciJob(j)}</td><td>${ciRef(j)}</td><td>${ciKind(j.kind)}${j.status !== 'queued' ? ` <span class="muted">${esc(j.status)}</span>` : ''}</td>
      <td class="num"><span class="${j.waitSec > 600 ? 'pct-warn' : ''}">${esc(ciShort(j.createdAt ? (Date.now() - j.createdAt) / 1000 : j.waitSec))}</span></td><td class="row-actions">${btn}</td></tr>`;
    }).join('');
    const exState = h => h.state === 'running' ? '<span class="pct-warn">running</span>' : h.state === 'pending' ? '<span class="muted">waiting for the runner machine</span>'
      : h.state === 'claimed' ? '<span class="muted">starting</span>' : h.state === 'failed' ? '<span class="pct-bad">failed</span>' : '<span class="pct-good">done</span>';
    const exRow = h => `<tr><td>${exState(h)}</td><td><b>${esc(h.name)}</b></td><td>${ciRepo(h.repo)}</td>
      <td class="wrap">${h.ran ? (h.ran.url ? `<a href="${esc(h.ran.url)}" target="_blank" rel="noopener noreferrer">${esc(h.ran.name)}</a>` : esc(h.ran.name)) : h.job ? `<span class="muted">for</span> ${esc(h.job.name)}` : ''}${h.state === 'running' ? ciProg(((runners.find(r => r.repo === h.repo && r.name === h.name) || {}).job || {}).progress) : ''}</td>
      <td>${h.reason === 'manual' ? `Run now${h.by ? ` <span class="muted">· ${esc(h.by)}</span>` : ''}` : 'queue'}</td>
      <td class="wrap muted">${esc(h.result || '')}</td><td><span title="${esc(fmtDate(h.createdAt))}">${esc(ago(h.createdAt))}</span></td></tr>`;
    const exRows = (ex.helpers || []).slice(0, 15).map(exRow).join('');
    // One collapsible row per repository (every repository, even with no runner): what runs and waits there in the
    // summary; the runners the scheduler started for it (and any always-on ones) inside.
    const alwaysOn = runners.filter(r => !/^jit-/.test(r.name));
    const repoNames = [...new Set([...(ci.repos || []).map(r => r.repo), ...runners.map(r => r.repo)])].sort((x, y) => x.localeCompare(y));
    const repoGroups = repoNames.map(repo => {
      const info = (ci.repos || []).find(r => r.repo === repo) || {};
      const hs = (ex.helpers || []).filter(h => h.repo === repo);
      const act = hs.filter(h => ['pending', 'claimed', 'running'].includes(h.state));
      const nRun = act.filter(h => h.state === 'running').length, nStart = act.length - nRun;
      const nQ = queue.filter(q => q.repo === repo).length;
      const ao = alwaysOn.filter(r => r.repo === repo);
      const aoOff = ao.filter(r => r.status !== 'online' && !brokerUp).length;
      const last = (ci.recent || []).find(j => j.repo === repo);
      const parts = [nRun && `<span class="pct-warn">${nRun} running</span>`, nStart && `<span class="pct-warn">${nStart} starting</span>`,
        nQ && `<span class="pct-warn">${nQ} queued</span>`, aoOff && `<span class="pct-bad">${aoOff} offline</span>`].filter(Boolean).join(' · ')
        || '<span class="pct-info">waiting for jobs</span>';
      const jobs = act.filter(h => h.job || h.ran).map(h => esc((h.ran || h.job).name)).join(', ');
      const summary = `<span class="ci-repo-sum">${dot(nRun || nStart ? 'up' : aoOff ? 'down' : 'waiting')}<b>${ciRepo(repo)}</b>${info.private ? ' <span class="vm-tag ci-kind gh">private</span>' : ''}
        ${parts}${jobs ? ` <span class="muted">· ${jobs}</span>` : ''}${last ? ` <span class="muted">· last job</span> ${ciConclusion(last.conclusion)} <span class="muted">${esc(ago(last.completedAt))}</span>` : ''}</span>`;
      const body = `<div class="table-wrap">${hs.length ? `<table class="ctable ct-ci"><thead><tr><th>State</th><th>Runner</th><th>Repository</th><th>Job</th><th>Why</th><th>Result</th><th>Started</th></tr></thead>
        <tbody>${hs.slice(0, 10).map(exRow).join('')}</tbody></table>` : '<p class="muted small-note">No runners scheduled here recently. One starts up when a job is queued.</p>'}
        ${ao.length ? `<table class="ctable ct-ci"><thead><tr><th></th><th>Always-on runner</th><th>State</th><th>Running now</th><th>Branch / PR</th><th>Elapsed</th></tr></thead><tbody>${ao.map(runnerRow).join('')}</tbody></table>` : ''}</div>`;
      return details(`ci-repo:${repo}`, summary, body, 'ci-repo');
    }).join('');
    const exNote = !ex.enabled ? `Scheduler off, so jobs only run on always-on runners (there may be none): ${esc(ex.reason || '')}.`
      : `One queue for every repository: jobs start oldest first, each on a fresh one-shot runner, up to ${ex.max} at a time while the runner machine's load stays under ${ex.maxLoad} and ${ex.minFreeMb} MB of memory + swap are free${ex.machine ? ` (now: ${ex.machine.loadScope === 'host' ? 'host load' : 'load'} ${ex.machine.load1 != null ? ex.machine.load1.toFixed(1) : '?'}${ex.machine.cores ? ` on ${ex.machine.cores} cores` : ''}, ${ex.machine.memFreeMb != null ? `${(ex.machine.memFreeMb / 1024).toFixed(1)} GB memory` : '?'}${ex.machine.swapFreeMb != null ? ` + ${(ex.machine.swapFreeMb / 1024).toFixed(1)} GB swap` : ''} free)` : ''}${ex.held ? ` · <span class="pct-warn">holding: ${esc(ex.held)}</span>` : ''}; <b>Run now</b> starts a job straight away, past the limits. `
        + `Inside one repository GitHub picks which of its queued jobs a new runner gets (normally the oldest). Runner machine: ${!ex.broker ? '<span class="pct-bad">never connected</span>'
          : !ex.broker.online ? `<span class="pct-bad">not connected since ${esc(ago(ex.broker.seenAt))}</span> (jobs wait in GitHub's queue until it reconnects)`
          : ex.broker.fallback ? '<span class="pct-warn">reconnected, still on fallback</span>' : `<span class="pct-good">connected</span>${ex.broker.version ? ` (broker ${esc(ex.broker.version)})` : ''}`}.`;
    const recentRows = (ci.recent || []).map(j => `<tr>
      <td>${ciConclusion(j.conclusion)}</td>
      <td>${ciRepo(j.repo)}</td>
      <td class="wrap">${ciJob(j)}</td>
      <td>${ciRef(j)}</td>
      <td class="num">${esc(ciShort(j.durationSec))}</td>
      <td class="num">${esc(ciShort(j.queueSec))}</td>
      <td>${ciKind(j.kind)}<span class="sub-host muted">${esc(j.runner || '')}</span></td>
      <td><span title="${esc(fmtDate(j.completedAt))}">${esc(ago(j.completedAt))}</span></td>
    </tr>`).join('');
    const tbl = (cls, headRow, body, cols, none) => `<div class="card table-card"><div class="table-wrap"><table class="ctable ${cls}">
      <thead><tr>${headRow}</tr></thead><tbody>${body || `<tr><td colspan="${cols}" class="muted">${none}</td></tr>`}</tbody></table></div></div>`;
    const days = (s.byDay || []).slice().reverse();
    return `${head}
      ${ciStatusLine(ci)}
      ${kpis}
      <div class="hosts">${ciMachine(ci)}</div>
      <div class="section-head"><h3>Repositories <span class="muted">· ${repoNames.length} · open one to see the runners scheduled for it${alwaysOn.length ? ` · ${alwaysOn.length} always-on runner${alwaysOn.length === 1 ? '' : 's'}` : ''}</span></h3></div>
      <div class="card ci-repos">${repoGroups || '<p class="muted">No repositories found.</p>'}</div>
      ${gh ? `<div class="section-head"><h3>Running on GitHub-hosted runners <span class="muted">· ${(ci.github || []).length}</span></h3></div>
      ${tbl('ct-ci', '<th>Repository</th><th>Job</th><th>Branch / PR</th><th>Runner</th><th>Elapsed</th>', gh, 5, '')}` : ''}
      <div class="section-head"><h3>Queue <span class="muted">· ${queue.length} · oldest first</span></h3></div>
      <p class="muted small-note">${exNote}</p>
      ${tbl('ct-ci', '<th>Repository</th><th>Job</th><th>Branch / PR</th><th>Waiting for</th><th>Waiting</th><th></th>', queueRows, 6, 'No jobs waiting.')}
      ${ex.enabled ? `<div class="section-head"><h3>Scheduled runners <span class="muted">· ${exActive.length ? `${exActive.length} active` : 'waiting for jobs'} · one per job, started when the job's turn comes</span></h3></div>
      ${tbl('ct-ci', '<th>State</th><th>Runner</th><th>Repository</th><th>Job</th><th>Why</th><th>Result</th><th>Started</th>', exRows, 7, 'Waiting for jobs: a runner starts up when a queued job\'s turn comes.')}` : ''}
      <div class="section-head"><h3>Recent jobs <span class="muted">· last ${(ci.recent || []).length}</span></h3></div>
      ${tbl('ct-ci', '<th>Result</th><th>Repository</th><th>Job</th><th>Branch / PR</th><th>Duration</th><th>Queue wait</th><th>Runner</th><th>Finished</th>', recentRows, 8, 'No finished jobs seen yet.')}
      <div class="section-head"><h3>Last ${s.days || 14} days <span class="muted">· ${ci.historySince ? `since this server started counting, ${esc(fmtDay(ci.historySince))}` : 'nothing counted yet'} · days in ${esc(s.timeZone || 'UTC')} · pass rate = passed / (passed + failed)</span></h3></div>
      ${tbl('ct-ci', `<th>Repository</th>${CI_STATS_HEAD}`, ciStatsRows(s.byRepo || [], r => ciRepo(r.repo)), 9, 'No finished jobs in this period.')}
      ${tbl('ct-ci', `<th>Day</th>${CI_STATS_HEAD}`, ciStatsRows(days, r => esc(r.day)), 9, '')}`;
  }

  // ------------------------------------------------------------ Containers
  function hostFilter(key) {
    const hosts = [...new Set(agents().map(hostOf))];
    const cur = st.filters[key];
    return `<div class="seg" data-filter="${key}">${['', ...hosts].map(h => `<button class="${cur === h ? 'on' : ''}" data-val="${esc(h)}">${esc(h || 'All hosts')}</button>`).join('')}</div>`;
  }

  // Containers and VMs share one table, the same columns and the same details. VMs are monitored only: they have
  // no update, snapshot or power buttons (the agents never touch VMs), so their update columns stay empty.
  const guestProblem = g => (g.onboot && g.status !== 'running') || ['missing', 'stale'].includes(backupState(g))
    || (g.type === 'vm' ? svcFor(g.agent, g.vmid).some(s => s.status === 'down' && !s.stale)
      : Boolean(g.lastUpdate && ['failed', 'rolled-back'].includes(g.lastUpdate.result)));
  function guests() {
    return [...containers().map(c => ({ ...c, type: 'ct' })), ...vms().map(v => ({ ...v, type: 'vm' }))];
  }
  function viewContainers() {
    const f = st.filters;
    const all = guests();
    const nCt = all.filter(g => g.type === 'ct').length, nVm = all.length - nCt;
    let gs = all;
    if (f.host) gs = gs.filter(g => g.host === f.host);
    if (f.status === 'running') gs = gs.filter(g => g.status === 'running');
    if (f.status === 'problem') gs = gs.filter(guestProblem);
    if (f.q) { const q = f.q.toLowerCase(); gs = gs.filter(g => `${g.name} ${g.vmid} ${g.host} ${g.type === 'vm' ? 'vm' : 'ct container'}`.toLowerCase().includes(q)); }
    gs.sort((x, y) => x.host.localeCompare(y.host) || x.vmid - y.vmid);
    const none = '<span class="muted">—</span>';
    const rows = gs.map(c => {
      const vm = c.type === 'vm';
      const id = `${c.agent}:${c.vmid}`;
      const open = st.expanded.has(id);
      const running = c.status === 'running';
      // A VM's services found while it ran are dropped from the count once it is shut down (they aren't down).
      const sv = svcFor(c.agent, c.vmid).filter(s => !vm || running || !s.stale);
      const svUp = sv.filter(s => s.status === 'up').length;
      const u = c.updates || {};
      const lu = c.lastUpdate;
      const age = backupAge(c);
      const notUpd = '<span class="muted" title="VMs are monitored only: the agents never update them">n/a</span>';
      return `<tr class="crow${open ? ' open' : ''}" data-ct="${esc(id)}" tabindex="0">
        <td>${dot(running ? 'up' : c.onboot ? 'down' : '')}</td>
        <td class="num">${c.vmid}</td>
        <td><b>${esc(c.name)}</b>${vm ? '<span class="vm-tag">VM</span>' : ''}${c.self ? ' <span class="muted">agent</span>' : ''}<span class="sub-host muted">${esc(c.host)} · ${c.vmid}</span></td>
        <td>${esc(c.host)}</td>
        <td>${running ? cpuMeter(c.cpu) : `<span class="${c.onboot ? 'pct-bad' : 'muted'}">${esc(c.status)}</span>`}</td>
        <td>${running ? meter(c.mem, c.maxmem) : ''}</td>
        <td>${!vm || c.disk ? meter(c.disk, c.maxdisk) : c.maxdisk ? `<span class="muted" title="Disk size (a VM's usage isn't visible from the host)">${bytes(c.maxdisk)}</span>` : none}</td>
        <td class="num">${sv.length ? `<span class="${svUp < sv.length ? 'pct-bad' : ''}">${svUp}/${sv.length}</span>` : none}</td>
        <td class="num">${vm ? notUpd : u.count == null ? none : u.count ? `${u.count}${u.security ? ` <span class="pct-bad">(${u.security}s)</span>` : ''}` : '<span class="pct-good">✓</span>'}</td>
        <td><span class="${age == null && !(c.backup && c.backup.covered) ? 'muted' : ageCls(age)}">${age == null ? (c.backup && c.backup.covered ? 'none' : 'not backed up') : ago(c.backup.last.t)}</span></td>
        <td>${vm ? notUpd : lu ? `<span class="${lu.result === 'ok' ? 'pct-good' : lu.result === 'held' ? 'pct-warn' : 'pct-bad'}">${esc(lu.result)}</span> <span class="muted">${esc(ago(lu.t))}</span>` : none}</td>
      </tr>${open ? `<tr class="cdetail"><td colspan="11">${vm ? vmDetail(c, sv) : containerDetail(c, sv)}</td></tr>` : ''}`;
    }).join('');
    return `${pageHead('Containers & VMs', `${nCt} LXC container${nCt === 1 ? '' : 's'} · ${nVm} VM${nVm === 1 ? '' : 's'} · click a row for details`)}
      <div class="toolbar">${hostFilter('host')}
        <div class="seg" data-filter="status">${[['', 'All'], ['running', 'Running'], ['problem', 'Problems']].map(([v, l]) => `<button class="${f.status === v ? 'on' : ''}" data-val="${v}">${l}</button>`).join('')}</div>
        <input type="search" class="search" data-filter-input="q" placeholder="Search containers and VMs…" value="${esc(f.q)}">
      </div>
      <div class="card table-card"><div class="table-wrap"><table class="ctable ct-containers">
        <thead><tr><th></th><th>ID</th><th>Name</th><th>Host</th><th>CPU</th><th>Memory</th><th>Disk</th><th>Services</th><th>Updates</th><th>Last backup</th><th>Last update</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="11" class="muted">No containers or VMs match.</td></tr>'}</tbody></table></div></div>`;
  }

  function vmDetail(v, sv) {
    const b = v.backup || {};
    const running = v.status === 'running';
    const fromHost = sv.some(s => s.via === 'host');
    const how = (v.guestAgent ? 'listening ports from the QEMU guest agent' : 'common ports that answer (the QEMU guest agent is off)')
      + (fromHost ? ', checked from the Proxmox host (the connector has no route to this VM\'s network)' : ', checked from the LAN');
    const svc = sv.length ? `<table class="mini"><tbody>${sv.sort((x, y) => x.port - y.port).map(s => `<tr><td>${dot(s.stale ? '' : s.status === 'up' ? 'up' : 'down')}${s.port ? `:${s.port}` : 'IP'}</td><td>${esc(s.proc || '')}</td><td class="muted">${esc(s.ip)}</td><td>${pct(s.uptime24h)}</td></tr>`).join('')}</tbody></table>`
      : `<p class="muted">${running ? 'Nothing found yet (looked up when the VM starts and every 90 minutes).' : 'The VM is not running.'}</p>`;
    return `<div class="cd-grid">
      <div><h4>Services</h4>${svc}${running ? `<p class="muted small">Found via ${how}.</p>` : ''}</div>
      <div><h4>Backups</h4>
        <div class="kvlist">
          <div><span>Covered by a job</span><b>${b.covered ? 'yes' : 'no'}</b></div>
          <div><span>Last backup</span><b>${b.last ? `${esc(fmtDate(b.last.t))} (${esc(ago(b.last.t))})` : '—'}</b></div>
          <div><span>Size</span><b>${b.last && b.last.size ? bytes(b.last.size) : '—'}</b></div>
          <div><span>Verified</span><b>${b.last ? esc(b.last.verified || 'not yet') : '—'}</b></div>
          <div><span>Backups kept</span><b>${esc(b.count || 0)}${b.size ? ` · ${bytes(b.size)}` : ''}</b></div>
        </div></div>
      <div><h4>VM</h4>
        <div class="kvlist">
          <div><span>Status</span><b>${esc(v.status || '?')}</b></div>
          <div><span>Start at boot</span><b>${v.onboot ? 'yes' : 'no'}</b></div>
          <div><span>vCPUs</span><b>${esc(v.cpus ?? '—')}</b></div>
          <div><span>Memory</span><b>${v.maxmem ? bytes(v.maxmem) : '—'}</b></div>
          <div><span>Guest agent</span><b>${v.guestAgent ? 'on' : 'off'}</b></div>
          <div><span>Uptime</span><b>${running && v.uptime ? esc(duration(v.uptime).split(' ').slice(0, 2).join(' ')) : '—'}</b></div>
          <div><span>Disk size</span><b>${v.maxdisk ? bytes(v.maxdisk) : '—'}</b></div>
        </div></div>
    </div>
    <div class="cd-actions">
      <span class="muted">VMs are monitored only: the agents don't update, snapshot, start or stop them.</span>
      <span class="spacer"></span>
      <button class="btn small" data-ask="${esc(v.agent)}" data-prefill="${esc(`About ${v.name} (VM ${v.vmid}) on ${v.host}: `)}">✦ Ask about ${esc(v.name)}</button>
    </div>`;
  }

  function containerDetail(c, sv) {
    const b = c.backup || {};
    const snaps = (c.snapshots || []).slice().sort((x, y) => y.t - x.t);
    const svc = sv.length ? `<table class="mini"><tbody>${sv.sort((x, y) => x.port - y.port).map(s => `<tr><td>${dot(s.status === 'up' ? 'up' : 'down')}${s.port ? `:${s.port}` : 'IP'}</td><td>${esc(s.proc || '')}</td><td class="muted">${esc(s.ip)}</td><td>${pct(s.uptime24h)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No listening services found.</p>';
    return `<div class="cd-grid">
      <div><h4>Services</h4>${svc}</div>
      <div><h4>Backups</h4>
        <div class="kvlist">
          <div><span>Covered by a job</span><b>${b.covered ? 'yes' : '<span class="pct-bad">no</span>'}</b></div>
          <div><span>Last backup</span><b>${b.last ? `${esc(fmtDate(b.last.t))} (${esc(ago(b.last.t))})` : '—'}</b></div>
          <div><span>Size</span><b>${b.last && b.last.size ? bytes(b.last.size) : '—'}</b></div>
          <div><span>Verified</span><b>${b.last ? esc(b.last.verified || 'not yet') : '—'}</b></div>
          <div><span>Backups kept</span><b>${esc(b.count || 0)}${b.size ? ` · ${bytes(b.size)}` : ''}</b></div>
        </div></div>
      <div><h4>Snapshots</h4>${snaps.length ? `<ul class="plain">${snaps.map(s => `<li><code>${esc(s.name)}</code> <span class="muted">${esc(fmtDate(s.t))}</span></li>`).join('')}</ul>` : '<p class="muted">None.</p>'}
        <h4>Updates</h4><p>${c.updates ? `${c.updates.count} pending${c.updates.security ? `, ${c.updates.security} security` : ''} · checked ${esc(ago(c.updates.checkedAt))}` : '<span class="muted">Not checked yet (nightly).</span>'}</p>
        ${c.lastUpdate ? `<p class="muted">Last: ${esc(c.lastUpdate.result)} — ${esc(c.lastUpdate.msg || '')}</p>` : ''}</div>
    </div>
    <div class="cd-actions">
      ${c.status === 'running'
        ? `<button class="btn small" data-act="reboot" data-agent="${esc(c.agent)}" data-vmid="${c.vmid}" data-name="${esc(c.name)}">↻ Reboot</button>
           ${c.self ? '' : `<button class="btn small" data-act="shutdown" data-agent="${esc(c.agent)}" data-vmid="${c.vmid}" data-name="${esc(c.name)}">■ Shut down</button>`}`
        : `<button class="btn small primary" data-act="start" data-agent="${esc(c.agent)}" data-vmid="${c.vmid}" data-name="${esc(c.name)}">▶ Start</button>`}
      <button class="btn small" data-act="snapshot" data-agent="${esc(c.agent)}" data-vmid="${c.vmid}" data-name="${esc(c.name)}">◷ Snapshot</button>
      <button class="btn small" data-act="backup" data-agent="${esc(c.agent)}" data-vmid="${c.vmid}" data-name="${esc(c.name)}">⛁ Back up now</button>
      ${c.status === 'running' ? `<button class="btn small" data-act="check" data-agent="${esc(c.agent)}" data-vmid="${c.vmid}" data-name="${esc(c.name)}">⌕ Check for updates</button>
        ${c.updates && c.updates.security ? `<button class="btn small" data-act="update-security" data-agent="${esc(c.agent)}" data-vmid="${c.vmid}" data-name="${esc(c.name)}">⛨ Security updates (${c.updates.security})</button>` : ''}
        <button class="btn small" data-act="update" data-agent="${esc(c.agent)}" data-vmid="${c.vmid}" data-name="${esc(c.name)}">⟳ Update everything</button>` : ''}
      <span class="spacer"></span>
      <button class="btn small" data-ask="${esc(c.agent)}" data-prefill="${esc(`About ${c.name} (container ${c.vmid}) on ${c.host}: `)}">✦ Ask about ${esc(c.name)}</button>
    </div>
    ${actionLog(c.agent, c.vmid)}`;
  }

  // "Checking…/Updating…" while one of those actions is queued or running for the container.
  function busyNote(c) {
    const a = agents().find(x => x.name === c.agent);
    const p = a && a.progress;
    if (p && p.current && p.current.vmid === c.vmid && !progStale(p)) return ` <span class="pill warn">${esc((STEP[p.step] || ['updating'])[0])}…</span>`;
    const t = ((a && a.tasks) || []).find(x => x.action && x.action.vmid === c.vmid && ['queued', 'running'].includes(x.status) && ['check', 'update', 'update-security'].includes(x.action.type));
    return t ? ` <span class="pill warn">${t.action.type === 'check' ? 'checking…' : t.action.type === 'update-security' ? 'security updates…' : 'updating…'}</span>` : '';
  }

  // Recent one-click actions for a container (or the host when vmid is null).
  const PBS_ACTS = ['check-pbs-updates', 'pbs-update-all', 'pbs-update-security'];
  function actionLog(agent, vmid, { pbs = false } = {}) {
    const a = agents().find(x => x.name === agent);
    // Host cards and the backup server card share vmid null: split them by action type.
    const acts = ((a && a.tasks) || []).filter(t => t.action && (t.action.vmid ?? null) === vmid
      && (vmid !== null || PBS_ACTS.includes(t.action.type) === pbs)).slice(0, 4);
    if (!acts.length) return '';
    return `<ul class="events act-log">${acts.map(t => {
      const out = String(t.output || '');
      if (out) copyables.set(`o:${t.id}`, out);
      const first = (out.split('\n--- log ---')[0].split('\n').filter(Boolean).slice(-1)[0] || '').slice(0, 160);
      return `<li><time>${esc(ago(t.createdAt))}</time>${statusTag(t.status)}<span>${esc(t.text)} <span class="muted">by ${esc(t.by || '')}</span>${out && t.status !== 'queued' ? `<span class="muted"> — ${esc(first)}</span>` : ''}
        ${out.includes('\n') ? `<button class="linkbtn" data-viewout="${esc(t.id)}" data-title="${esc(t.text)}">View output</button>` : ''}</span></li>`;
    }).join('')}</ul>`;
  }

  // Kept logs of finished update runs: a host's own runs, or (which = 'pbs') the backup server's.
  function updateLogs(a, which) {
    const list = (a.runs || []).filter(r => (r.target === 'pbs') === (which === 'pbs'));
    if (!list.length) return '';
    return details(`${which === 'pbs' ? 'pbsrl' : 'rl'}:${a.name}`, `Update logs (${list.length})`, `<ul class="events run-list">${list.map(r => `<li><time>${esc(fmtDate(r.t))}</time>${runTag(r.level)}<span>${esc(r.title)}${r.kind === 'run' ? ` · ${r.done}/${r.total}` : ''}${r.end && r.t ? ` · ${esc(duration((r.end - r.t) / 1000))}` : ''}${r.summary ? ` <span class="muted">— ${esc(r.summary)}</span>` : ''}
          ${r.lines ? `<button class="linkbtn" data-runlog="${esc(r.id)}" data-agent="${esc(a.name)}">View log</button>` : ''}</span></li>`).join('')}</ul>`);
  }

  // One layout for every machine on the Updates page (Proxmox hosts and the backup server): same header,
  // policy row, last run, buttons, facts row, then logs.
  function schedCard(o) {
    const w = o.waiting || {};
    const meta = o.meta.filter(([, v]) => v).map(([k, v]) => `<span>${esc(k)} <b>${esc(String(v))}</b></span>`).join('');
    return `<div class="card pad sched"><div class="host-head">${dot(o.online ? 'up' : 'down')}<div><h3>${esc(o.name)} <span class="muted">${esc(o.ip || '')}</span></h3>
        <div class="muted">Nightly at <b>${esc(o.nightly || '?')}</b> (by ${esc(o.by)}) · packages: ${esc(w.count ?? '—')} waiting${w.security ? ` (<span class="pct-bad">${esc(w.security)} security</span>)` : ''}
          · ${o.checkBtn}</div></div>
          ${o.reboot ? '<span class="pill warn">reboot needed</span>' : ''}</div>
        ${o.policy ? `<div class="policy"><span class="pol-k">Nightly run installs</span>${o.policy}</div>` : `<p class="muted">${o.policyNote || ''}</p>`}
        ${o.last ? `<p>${levelTag(o.last.level)} Last run ${esc(ago(o.last.t))}: ${esc(String(o.last.summary).split('\n')[0])}</p>` : `<p class="muted">${o.lastEmpty}</p>`}
        ${o.actions ? `<div class="cd-actions">${o.actions}</div>` : ''}
        <div class="meta">${meta}</div>
        ${o.logs}
        ${o.history}
      </div>`;
  }

  // ------------------------------------------------------------ Updates
  function viewUpdates() {
    const ag = agents().filter(a => a.report);
    const pend = [];
    for (const a of ag) for (const p of (a.report.pending || [])) pend.push({ a, p });
    const pendHtml = pend.length ? pend.map(({ a, p }) => {
      const dec = a.decisions[p.id];
      const pk = p.packages || [];
      const selKey = `${a.name}:${p.id}`;
      if (pk.length && !st.sel.has(selKey)) st.sel.set(selKey, new Set(pk.map(x => x.name)));
      const sel = st.sel.get(selKey) || new Set();
      const nSec = pk.filter(x => x.security).length;
      const act = dec ? `<span class="muted">${dec.decision === 'approve' ? `Approved${dec.packages ? ` (${dec.packages.length} selected)` : ''}` : 'Denied'} by ${esc(dec.by)} ${esc(ago(dec.at))} — ${dec.acked ? 'agent is on it' : 'sending to the agent…'}</span>`
        : pk.length
          ? `<button class="btn small primary" data-decide="approve" data-agent="${esc(a.name)}" data-pid="${esc(p.id)}" ${sel.size ? '' : 'disabled'}>${sel.size === pk.length ? `Approve all ${pk.length}` : `Approve ${sel.size} selected`}</button>
             <button class="btn small danger" data-decide="deny" data-agent="${esc(a.name)}" data-pid="${esc(p.id)}">Deny</button>`
          : `<button class="btn small primary" data-decide="approve" data-agent="${esc(a.name)}" data-pid="${esc(p.id)}">Approve</button>
             <button class="btn small danger" data-decide="deny" data-agent="${esc(a.name)}" data-pid="${esc(p.id)}">Deny</button>`;
      const picker = pk.length && !dec ? `<div class="pkg-pick" data-sel="${esc(selKey)}">
          <div class="pkg-tools"><span class="muted">${sel.size} of ${pk.length} selected</span>
            <button class="linkbtn" data-pick="all">All</button>${nSec ? `<button class="linkbtn" data-pick="security">Security only (${nSec})</button>` : ''}<button class="linkbtn" data-pick="none">None</button></div>
          ${details(`pk:${selKey}`, 'Choose packages', `<div class="pkg-list">${pk.map(x => `<label class="pkg"><input type="checkbox" data-pkg="${esc(x.name)}" ${sel.has(x.name) ? 'checked' : ''}><span class="pkg-name">${esc(x.name)}</span>${x.security ? '<span class="tag down">security</span>' : ''}<span class="muted">${esc(x.old)} → ${esc(x.new)}</span></label>`).join('')}</div>`)}
        </div>` : '';
      return `<div class="card approval">
        <div class="ap-head"><span class="pill ${p.kind === 'host-reboot' || p.kind === 'pbs-reboot' ? 'bad' : p.kind === 'host-update' || p.kind === 'pbs-update' ? 'warn' : ''}">${esc({ 'host-update': 'host update', 'host-reboot': 'host reboot', 'pbs-update': 'backup server update', 'pbs-reboot': 'backup server reboot', 'risky-update': 'held update' }[p.kind] || p.kind)}</span>
          <b class="ap-title">${esc(p.summary)}</b><span class="muted">${esc(/^pbs-/.test(p.kind) && a.report.pbsHost ? a.report.pbsHost.name : hostOf(a))} · ${esc(ago(p.t))}</span></div>
        ${picker}
        ${p.details ? details(`pd:${a.name}:${p.id}`, pk.length ? 'Why / full details' : 'Details', `<pre>${esc(p.details)}</pre>`) : ''}
        <div class="ap-actions">${act}</div></div>`;
    }).join('') : '<div class="card empty"><p class="muted">Nothing is waiting for approval.</p></div>';

    const sched = ag.map(a => {
      const runs = a.report.updateRuns || [];
      const last = runs[runs.length - 1];
      const hu = (a.report.host && a.report.host.updates) || {};
      const sch = a.report.schedule || {};
      const applied = Boolean(sch.securityOnly);
      const want = a.policy ? a.policy.securityOnly : applied;
      const oldAgent = !verGte(a.report.agentVersion, '1.9.0');
      const syncing = a.policy && !oldAgent && (!a.report.policy || a.report.policy.at !== a.policy.at);
      const ctSec = containers().filter(c => c.agent === a.name).reduce((n, c) => n + ((c.updates && c.updates.security) || 0), 0);
      const h = a.report.host || {};
      return schedCard({
        online: a.online, name: hostOf(a), ip: h.ip, reboot: h.rebootRequired, nightly: sch.updates, waiting: hu, by: a.name,
        checkBtn: `<button class="linkbtn" data-act="check-updates" data-agent="${esc(a.name)}" data-name="${esc(hostOf(a))}">check now</button>`,
        policy: `<div class="seg small" data-policy="${esc(a.name)}"><button class="${want ? '' : 'on'}" data-val="full" title="Security updates always; everything else when the agent rates it low-risk (the rest waits for approval)">Everything low-risk</button><button class="${want ? 'on' : ''}" data-val="security" title="Only security updates; nothing else is installed or queued for approval">Security only</button></div>
          ${oldAgent && a.policy ? `<span class="pct-warn pol-note">agent ${esc(a.report.agentVersion || '?')} ignores this — update it to 1.9</span>` : syncing ? '<span class="muted pol-note">sending to the agent…</span>' : ''}`,
        last, lastEmpty: 'No update run yet — the first one is tonight.',
        actions: `<button class="btn small" data-act="update-all" data-agent="${esc(a.name)}" data-name="${esc(hostOf(a))}">⟳ Update now</button>
          <button class="btn small" data-act="update-all-security" data-agent="${esc(a.name)}" data-name="${esc(hostOf(a))}" ${ctSec ? '' : 'title="No container reports security updates right now"'}>⛨ Security updates only${ctSec ? ` (${ctSec})` : ''}</button>`,
        meta: [['Version', h.pveVersion && String(h.pveVersion).split('/')[0]], ['Kernel', h.kernel], ['Up', h.uptime && duration(h.uptime).split(' ').slice(0, 2).join(' ')], ['Checked', hu.checkedAt ? ago(hu.checkedAt) : 'tonight']],
        logs: `${actionLog(a.name, null)}${updateLogs(a, 'host')}`,
        history: runs.length ? details(`runs:${a.name}`, `Run history (${runs.length})`, `<ul class="events">${runs.slice().reverse().map(u => `<li><time>${esc(fmtDate(u.t))}</time>${levelTag(u.level)}<span><pre class="inline">${esc(u.summary)}</pre></span></li>`).join('')}</ul>`) : '',
      });
    }).join('');

    // The backup server's own packages (one agent manages them, "pbs_updates" in its config): same card as a host,
    // with the same live progress, update logs and run history.
    const pbsCards = ag.filter(a => a.report.pbsHost && a.report.pbsHost.name).map(a => {
      const ph = a.report.pbsHost;
      const pu = ph.updates || {};
      const sch = a.report.schedule || {};
      const waiting = (a.report.pending || []).filter(p => (p.kind === 'pbs-update' || p.kind === 'pbs-reboot') && !a.decisions[p.id]).length;
      const newAgent = verGte(a.report.agentVersion, '1.17.0');
      const want = (a.policy && a.policy.pbs) || ph.policy || 'ask';
      const syncing = newAgent && a.policy && a.policy.pbs && ph.policy && a.policy.pbs !== ph.policy;
      const runs = ph.runs || [];
      const last = runs[runs.length - 1];
      const btn = (act, label, extra = '') => `<button class="btn small" data-act="${act}" data-agent="${esc(a.name)}" data-name="${esc(ph.name)}" ${extra}>${label}</button>`;
      return schedCard({
        online: a.online, name: ph.name, ip: ph.ip, reboot: ph.rebootRequired, nightly: sch.updates, waiting: pu, by: a.name,
        checkBtn: `<button class="linkbtn" data-act="check-pbs-updates" data-agent="${esc(a.name)}" data-name="${esc(ph.name)}">check now</button>`,
        policy: newAgent ? `<div class="seg small" data-pbspolicy="${esc(a.name)}"><button class="${want === 'ask' ? 'on' : ''}" data-val="ask" title="Nothing is installed by itself: updates wait for your approval">Ask me first</button><button class="${want === 'security' ? 'on' : ''}" data-val="security" title="The nightly run installs the backup server's security updates (after any running backup); everything else waits for approval">Security only</button></div>
          ${syncing ? '<span class="muted pol-note">sending to the agent…</span>' : ''}` : null,
        policyNote: newAgent ? '' : `Updates of this server wait for your approval (agent ${esc(a.report.agentVersion || '?')}: update it to 1.17 for the buttons).`,
        last, lastEmpty: `No update run yet${waiting ? ` — <b>${waiting}</b> waiting for approval above` : ''}.`,
        actions: newAgent ? `${btn('pbs-update-all', '⟳ Update now', pu.count === 0 ? 'title="Up to date at the last check"' : '')}
          ${btn('pbs-update-security', `⛨ Security updates only${pu.security ? ` (${pu.security})` : ''}`, pu.security ? '' : 'title="No security updates at the last check"')}` : '',
        meta: [['Version', ph.version && String(ph.version).split(' ')[0]], ['Kernel', ph.kernel], ['Up', ph.uptime && duration(ph.uptime).split(' ').slice(0, 2).join(' ')], ['Checked', pu.checkedAt ? ago(pu.checkedAt) : 'tonight']],
        logs: `${actionLog(a.name, null, { pbs: true })}${updateLogs(a, 'pbs')}`,
        history: runs.length ? details(`pbsruns:${a.name}`, `Run history (${runs.length})`, `<ul class="events">${runs.slice().reverse().map(u => `<li><time>${esc(fmtDate(u.t))}</time>${levelTag(u.level)}<span><pre class="inline">${esc(u.summary)}</pre></span></li>`).join('')}</ul>`) : '',
      });
    }).join('');

    const uf = st.filters.upd;
    const all = containers();
    const cs = all.filter(c => !uf || (uf === 'pending' ? c.updates && c.updates.count : c.updates && c.updates.security))
      .sort((x, y) => ((y.updates && y.updates.security) || 0) - ((x.updates && x.updates.security) || 0) || ((y.updates && y.updates.count) || 0) - ((x.updates && x.updates.count) || 0) || x.vmid - y.vmid);
    const nPend = all.filter(c => c.updates && c.updates.count).length, nSec = all.filter(c => c.updates && c.updates.security).length;
    const rows = cs.map(c => {
      const u = c.updates || {};
      const lu = c.lastUpdate;
      return `<tr><td>${dot(c.status === 'running' ? 'up' : 'down')}<b>${esc(c.name)}</b> <span class="muted">${c.vmid}</span><span class="sub-host muted">${esc(c.host)}</span></td><td>${esc(c.host)}</td>
        <td class="num">${u.count ?? '<span class="muted">—</span>'}</td><td class="num">${u.security ? `<span class="pct-bad">${u.security}</span>` : (u.count != null ? '0' : '')}</td>
        <td>${u.checkedAt ? esc(ago(u.checkedAt)) : '<span class="muted">tonight</span>'}</td>
        <td>${lu ? `<span class="${lu.result === 'ok' ? 'pct-good' : lu.result === 'held' ? 'pct-warn' : 'pct-bad'}">${esc(lu.result)}</span> <span class="muted">${esc(ago(lu.t))}</span>` : '<span class="muted">—</span>'}</td>
        <td class="wrap muted">${esc((lu && lu.msg) || '')}${busyNote(c)}</td>
        <td class="row-actions">${c.status === 'running' ? `<button class="btn small ghost" data-act="check" data-agent="${esc(c.agent)}" data-vmid="${c.vmid}" data-name="${esc(c.name)}" title="Refresh the package list and count pending updates">Check</button>
          ${u.security ? `<button class="btn small" data-act="update-security" data-agent="${esc(c.agent)}" data-vmid="${c.vmid}" data-name="${esc(c.name)}" title="Snapshot, install only the security updates, health-check, roll back if broken">Security only</button>` : ''}
          ${u.count !== 0 ? `<button class="btn small primary" data-act="update" data-agent="${esc(c.agent)}" data-vmid="${c.vmid}" data-name="${esc(c.name)}" title="Snapshot, install everything, health-check, roll back if broken">Update all</button>` : ''}` : ''}</td></tr>`;
    }).join('');
    const running = agents().flatMap(a => progsOf(a).map(p => ({ a, p })));
    const lease = st.data && st.data.updateLease;
    const leaseHost = lease ? (agents().find(a => a.name === lease.holder) || null) : null;
    const leaseLine = lease ? `<p class="hint">🔒 <b>${esc(leaseHost ? hostOf(leaseHost) : lease.holder)}</b> has the update turn${lease.what ? ` (${esc(lease.what)})` : ''} since ${esc(ago(lease.since))}. The other host waits, so both halves of an HA pair are never down together.</p>` : '';
    return `${pageHead('Updates', 'Security updates install every night automatically. Others install when the built-in rules rate them low-risk, unless you switch a host to <b>security only</b>; the rest wait here. Every update is snapshotted first and rolled back if services break. One host updates at a time.')}
      ${leaseLine}
      ${running.length ? `<h3 class="sec-title">In progress</h3><div class="stack">${running.map(progressCard).join('')}</div>` : ''}
      <h3 class="sec-title">Waiting for approval</h3><div class="stack">${pendHtml}</div>
      <h3 class="sec-title">Schedule</h3><div class="hosts">${sched}${pbsCards}</div>
      <h3 class="sec-title">Containers</h3>
      <div class="toolbar"><div class="seg" data-filter="upd">${[['', `All (${all.length})`], ['pending', `With updates (${nPend})`], ['security', `Security (${nSec})`]].map(([v, l]) => `<button class="${uf === v ? 'on' : ''}" data-val="${v}">${l}</button>`).join('')}</div></div>
      <div class="card table-card"><div class="table-wrap"><table class="ctable ct-updates">
        <thead><tr><th>Container</th><th>Host</th><th>Pending</th><th>Security</th><th>Checked</th><th>Last update</th><th>Notes</th><th></th></tr></thead>
        <tbody>${rows || `<tr><td colspan="8" class="muted">${all.length ? 'Nothing matches this filter.' : 'No data yet.'}</td></tr>`}</tbody></table></div></div>`;
  }

  // ------------------------------------------------------------ Backups
  function viewBackups() {
    const cs = guests();
    const covered = cs.filter(c => c.backup && c.backup.covered);
    const fresh = covered.filter(c => backupState(c) === 'ok').length;
    const uncovered = cs.filter(c => !(c.backup && c.backup.covered));
    const tasks = [];
    for (const a of agents()) for (const t of ((a.report && a.report.backups && a.report.backups.tasks) || [])) tasks.push({ ...t, host: hostOf(a) });
    tasks.sort((x, y) => y.t - x.t);
    const failed24 = tasks.filter(t => runState(t) === 'failed' && Date.now() - t.t < 24 * HOUR).length;
    const jobs = new Map();
    for (const a of agents()) for (const j of ((a.report && a.report.backups && a.report.backups.jobs) || [])) {
      const prev = jobs.get(j.id);
      jobs.set(j.id, { ...j, covers: [...new Set([...(prev ? prev.covers : []), ...j.covers])] });
    }
    const bstore = new Map();
    for (const a of agents()) for (const s of ((a.report && a.report.host && a.report.host.storage) || [])) if ([...jobs.values()].some(j => j.storage === s.name)) bstore.set(s.name, s);
    const total = cs.reduce((n, c) => n + ((c.backup && c.backup.size) || 0), 0);

    const kpis = `<div class="kpis">
      ${kpi('Fresh backups', `${fresh}<span class="kpi-of">/${covered.length}</span>`, 'containers and VMs backed up in the last 26 h', fresh < covered.length ? 'warn' : '')}
      ${kpi('Not covered', uncovered.length, uncovered.length ? esc(uncovered.map(c => (cs.filter(x => x.name === c.name).length > 1 ? `${c.name} (${c.host})` : c.name)).join(', ')) : 'every container and VM is in a job', uncovered.length ? 'warn' : '')}
      ${kpi('Failed runs (24 h)', failed24, failed24 ? 'see runs below' : 'all good', failed24 ? 'bad' : '')}
      ${kpi('Guest backups', bytes(total), 'containers and VMs, total size kept (all versions)')}
      ${[...bstore.values()].map(s => kpi(`Storage ${s.name}`, `${Math.round(s.used / s.total * 100)}%`, `${bytes(s.used)} of ${bytes(s.total)}`, s.used / s.total > 0.9 ? 'bad' : s.used / s.total > 0.75 ? 'warn' : '')).join('')}
    </div>`;

    const jobRows = bview().jobs.map(jobRowHtml).join('');

    const rows = cs.slice().sort((x, y) => (backupAge(y) ?? 9e15) - (backupAge(x) ?? 9e15)).map(c => {
      const b = c.backup || {};
      const age = backupAge(c);
      const snaps = (c.snapshots || []).length;
      return `<tr><td>${dot(c.status === 'running' ? 'up' : c.onboot ? 'down' : '')}<b>${esc(c.name)}</b>${c.type === 'vm' ? '<span class="vm-tag">VM</span>' : ''} <span class="muted">${c.vmid}</span><span class="sub-host muted">${esc(c.host)}</span></td><td>${esc(c.host)}</td>
        <td>${b.covered ? '<span class="pct-good">yes</span>' : '<span class="pct-bad">no</span>'}</td>
        <td><span class="${ageCls(age)}">${b.last ? esc(ago(b.last.t)) : 'never'}</span>${b.running ? ` <span class="tag restart" title="A backup started ${esc(ago(b.running))} is still being written">backing up</span>` : ''}</td>
        <td class="num">${b.last && b.last.size ? bytes(b.last.size) : '—'}</td>
        <td>${b.last ? (b.last.verified === 'ok' ? '<span class="pct-good">ok</span>' : `<span class="${b.last.verified === 'failed' ? 'pct-bad' : 'muted'}">${esc(b.last.verified || 'not yet')}</span>`) : ''}</td>
        <td class="num">${esc(b.count || 0)}</td><td class="num">${c.type === 'vm' ? '<span class="muted" title="The agents never snapshot VMs">n/a</span>' : snaps || '<span class="muted">0</span>'}</td></tr>`;
    }).join('');

    const taskRows = tasks.slice(0, 30).map(t => `<li><time>${esc(fmtDate(t.t))}</time>${{ ok: tag('up', 'ok'), running: tag('restart', 'running'), warn: tag('restart', 'warning') }[runState(t)] || tag('down', 'failed')}
      <span><b>${esc(t.host)}</b> ${t.vmid ? `guest ${t.vmid}` : 'backup job'}${t.end ? ` · ${duration((t.end - t.t) / 1000)}` : ''}${runState(t) === 'failed' || runState(t) === 'warn' ? ` — <span class="${runState(t) === 'warn' ? 'pct-warn' : 'pct-bad'}">${esc(t.status)}</span>` : ''}</span></li>`).join('');

    const servers = pbsServers();
    const offline = [...new Set(agents().flatMap(a => (a.report && a.report.backups && a.report.backups.unreachableStorage) || []))];
    return `${pageHead('Backups', 'Proxmox backup jobs, what each container and VM has on the backup storage, and recent runs. Agent snapshots clean themselves up: update snapshots keep the newest 2, fix snapshots go after 7 days, dashboard snapshots after 30. Snapshots you make in Proxmox are never touched.')}
      ${managedLine()}
      ${offline.length ? `<div class="card attention"><ul class="att-list"><li class="att err"><span class="att-ico">●</span><span>Backup storage ${esc(offline.join(', '))} is unreachable right now. Backups can't run, and the figures below are the last known ones.</span></li></ul></div>` : ''}
      ${kpis}
      ${servers.length ? `<div class="hosts">${servers.map(pbsCard).join('')}</div>` : ''}
      <h3 class="sec-title">Containers & VMs</h3>
      <div class="card table-card"><div class="table-wrap"><table class="ctable ct-backups">
        <thead><tr><th>Guest</th><th>Host</th><th>In a job</th><th>Last backup</th><th>Size</th><th>Verified</th><th>Kept</th><th>Snapshots</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="8" class="muted">No data yet.</td></tr>'}</tbody></table></div></div>
      <h3 class="sec-title">Next 24 hours</h3>
      <div class="card pad">${timelineHtml(bview().timeline)}</div>
      <h3 class="sec-title">Backup jobs</h3>
      <div class="card table-card"><div class="table-wrap"><table class="ctable ct-jobs">
        <thead><tr><th>Job</th><th>Schedule</th><th>Next runs</th><th>Guests</th><th>Mode</th><th>Storage</th><th>Retention</th><th>Last run took</th></tr></thead>
        <tbody>${jobRows || '<tr><td colspan="8" class="muted">No backup jobs found.</td></tr>'}</tbody></table></div></div>
      <h3 class="sec-title">Recent runs</h3>
      <div class="card pad">${taskRows ? `<ul class="events">${taskRows}</ul>` : '<p class="muted">No backup runs reported yet.</p>'}</div>
      ${planCard()}`;
  }

  // ------------------------------------------------------------ backup schedules (the server's backupView)
  const bview = () => (st.data && st.data.backups) || { jobs: [], timeline: null, tz: null };
  // One formatter per zone and format: making one is slow, and the timelines format a time for every bar.
  const fmtCache = new Map();
  function fmtIn(t, tz, opts) {
    const key = `${tz || ''}|${JSON.stringify(opts)}`;
    let f = fmtCache.get(key);
    if (!f) {
      try { f = new Intl.DateTimeFormat(undefined, { ...opts, timeZone: tz || undefined }); } catch { f = new Intl.DateTimeFormat(undefined, opts); }
      fmtCache.set(key, f);
    }
    return f.format(new Date(t));
  }
  const FMT_RUN = { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  const FMT_HM = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  const fmtRun = (t, tz) => fmtIn(t, tz, FMT_RUN);
  const fmtHm = (t, tz) => fmtIn(t, tz, FMT_HM);
  // The time axis of a timeline. Tick spacing comes from the track's real width (measured by a ResizeObserver, see
  // observeTimelines), so labels never sit on top of each other on a phone. Until it is measured: a guess from the
  // window width.
  const SC = window.ScheduleCore;
  const tlWidth = key => st.tlw[key] || Math.max(120, Math.min(window.innerWidth, 1400) - (window.innerWidth < 760 ? 170 : 470));
  function tlAxis(key, start, end, tz) {
    const { ticks } = SC.ticks(start, end, tlWidth(key), tz);
    return `<div class="tl-row tl-axis"><span class="tl-label"></span><span class="tl-track" data-tltrack="${esc(key)}">${ticks.map(x => `<span class="tl-tick" style="left:${x.pos.toFixed(2)}%">${esc(x.label)}</span>`).join('')}</span></div>`;
  }
  let tlObserver = null, tlTimer = null;
  const tlSeen = new WeakSet();
  function observeTimelines() {
    if (!window.ResizeObserver) return;
    if (!tlObserver) {
      tlObserver = new ResizeObserver(entries => {
        let changed = false;
        for (const e of entries) {
          const key = e.target.dataset.tltrack;
          const w = Math.round(e.contentRect.width);
          if (key && w > 0 && Math.abs((st.tlw[key] || 0) - w) > 4) { st.tlw[key] = w; changed = true; }
        }
        if (changed) { clearTimeout(tlTimer); tlTimer = setTimeout(rerender, 80); }
      });
    }
    for (const el of $$('[data-tltrack]')) if (!tlSeen.has(el)) { tlSeen.add(el); tlObserver.observe(el); }
  }

  // 24 hours from now: one row per backup job, host update and backup-server job (compact: three rows).
  function timelineHtml(tl, compact = false) {
    if (!tl || !tl.rows || !tl.rows.length) return '<p class="muted">Nothing scheduled in the next 24 hours.</p>';
    const tz = bview().tz;
    const span = tl.end - tl.start;
    const pos = t => Math.max(0, Math.min(100, ((t - tl.start) / span) * 100));
    let rows = tl.rows;
    if (compact) {
      const merge = (kind, label) => ({ kind, label, runs: rows.filter(r => r.kind === kind).flatMap(r => r.runs.map(x => ({ ...x, what: r.label }))) });
      rows = [merge('backup', 'Backups'), merge('update', 'Nightly updates'), merge('pbs', 'Backup server')].filter(r => r.runs.length);
    }
    const bar = r => r.runs.map(x => {
      const w = Math.max(0.35, pos(x.t + x.len) - pos(x.t));
      const title = `${x.what || r.label}: ${fmtRun(x.t, tz)}${x.len ? ` (about ${duration(x.len / 1000)})` : ''}${x.overlap ? `\n⚠ ${x.overlap}` : ''}`;
      return `<span class="tl-run k-${r.kind}${x.overlap ? ' overlap' : ''}" style="left:${pos(x.t).toFixed(2)}%;width:${w.toFixed(2)}%" title="${esc(title)}"></span>`;
    }).join('');
    return `<div class="timeline${compact ? ' compact' : ''}">
      ${tlAxis(compact ? 'overview' : 'backups', tl.start, tl.end, tz)}
      ${rows.map(r => `<div class="tl-row"><span class="tl-label" title="${esc(r.sub || '')}">${esc(r.label)}${r.sub && !compact ? `<small class="muted">${esc(r.sub)}</small>` : ''}</span><span class="tl-track">${bar(r)}</span></div>`).join('')}
      ${(tl.overlaps || []).length ? `<ul class="att-list tl-warn">${[...new Set(tl.overlaps.map(o => o.text))].map(t => `<li class="att warn"><span class="att-ico">▲</span><span>${esc(t)}</span></li>`).join('')}</ul>` : ''}
    </div>`;
  }
  function jobRowHtml(j) {
    const tz = j.tz || bview().tz;
    const next = (j.nextRuns || []).filter(t => t > Date.now() - 60e3).slice(0, 5);
    const guests = j.guestList && j.guestList.length
      ? j.guestList.map(g => `${esc(g.name || `guest ${g.vmid}`)} <span class="muted">${g.vmid}</span>`).join(', ')
      : esc(j.guests || '—');
    const lr = (j.lastRuns || []).map(r => `${j.lastRuns.length > 1 || j.source === 'cluster' ? `<b>${esc(r.host)}</b> ` : ''}${r.duration != null ? duration(r.duration / 1000) : r.status === 'running' ? 'running now' : '—'}${r.status && !/^(OK|running)$/i.test(r.status) ? ` <span class="${/^WARN/i.test(r.status) ? 'pct-warn' : 'pct-bad'}">${esc(r.status)}</span>` : ''} <span class="muted">${esc(ago(r.t))}</span>`).join('<br>');
    return `<tr>
      <td>${j.enabled ? dot('up') : dot('')}<b>${esc(j.name)}</b>${j.managed ? ' <span class="badge auto">Homelab Status</span>' : ''}${j.planSet ? ` <span class="badge auto" title="Was ${esc(j.planSet.orig || '—')} before the backup plan; put back when it is turned off">time set by the backup plan</span>` : ''}<div class="muted small">${esc(j.sourceLabel)}${j.hosts && j.hosts.length ? ` · ${esc([...new Set(j.hosts)].join(', '))}` : ''}${j.enabled ? '' : ' · disabled'}</div></td>
      <td>${j.scheduleText ? esc(j.scheduleText) : j.oldAgent ? '' : '<span class="muted">(not read: see Proxmox\'s next run)</span>'}<div><code>${esc(j.schedule || '—')}</code></div></td>
      <td class="tl-next">${next.length ? next.map((t, i) => `<div${!j.parsed && i ? ' class="muted"' : ''}>${esc(fmtRun(t, tz))}</div>`).join('') : '—'}${tz ? `<div class="muted small">${esc(tz)}</div>` : ''}</td>
      <td class="tl-guests">${guests}</td>
      <td>${esc(j.mode || '—')}</td><td>${esc(j.storage || '—')}</td>
      <td>${j.retention ? `${esc(j.retention.text)}${j.retention.from && j.retention.from !== 'job' ? `<div class="muted small">from ${esc(j.retention.from)}</div>` : ''}` : '—'}</td>
      <td>${lr || '—'}</td></tr>`;
  }

  // ------------------------------------------------------------ Schedule (every timed job; GET api/schedule)
  // Read only: nothing here creates, edits or runs a job. Filters live in the URL (#schedule?kind=...&host=...),
  // so a filtered view can be bookmarked; the sort is remembered in this browser.
  const SCHED_SORT_KEY = 'hl-schedule-sort';
  const schedFilters = () => SC.parseParams(location.hash);
  function schedSort() {
    try { const s = JSON.parse(localStorage.getItem(SCHED_SORT_KEY) || 'null'); if (s && SC.SORTS.includes(s.key)) return { key: s.key, dir: s.dir === 'desc' ? 'desc' : 'asc' }; } catch { /* storage off */ }
    return { key: 'next', dir: 'asc' };
  }
  function setSchedSort(key) {
    const cur = schedSort();
    const next = { key, dir: cur.key === key && cur.dir === 'asc' ? 'desc' : 'asc' };
    try { localStorage.setItem(SCHED_SORT_KEY, JSON.stringify(next)); } catch { /* storage off */ }
    rerender();
  }
  function setSchedFilters(patch) {
    const f = { ...schedFilters(), ...patch };
    history.replaceState(null, '', SC.buildHash(f));
    rerender();   // viewSchedule loads again when the range or the frequent-jobs switch changed
  }
  async function loadSched() {
    const f = schedFilters();
    const key = `${f.range}|${f.freq ? 1 : 0}`;
    try {
      st.sched = await api(`api/schedule?range=${encodeURIComponent(f.range)}${f.freq ? '&frequent=1&bands=1' : ''}`);
      st.schedKey = key; st.schedAt = Date.now(); st.schedErr = null;
    } catch (err) { st.schedErr = err.message; st.schedAt = Date.now(); }
  }
  const httpsUrl = u => (/^https:\/\/[^\s"'<>]+$/.test(String(u || '')) ? u : null);
  const schedTz = f => (f.tz === 'utc' ? 'UTC' : (st.sched && st.sched.tz) || undefined);
  const inWords = t => { const s = Math.round((t - Date.now()) / 1000); return s <= 0 ? 'now' : `in ${duration(s).split(' ').slice(0, 2).join(' ')}`; };
  const statusCls = s => (!s ? 'muted' : /^(ok|success|done)$/i.test(s) ? 'pct-good' : /^(running|in_progress|queued)$/i.test(s) ? 'pct-warn' : /^warn/i.test(s) ? 'pct-warn' : /^(cancelled|skipped|neutral)$/i.test(s) ? 'muted' : 'pct-bad');
  const runLine = (r, tz) => `${esc(fmtRun(r.t, tz))}${r.dayOnly ? ' <span class="muted">(day only)</span>' : ''}${r.end && r.end > r.t ? ` <span class="muted">· ${esc(duration((r.end - r.t) / 1000))}</span>` : ''}${r.status ? ` <span class="${statusCls(r.status)}">${esc(r.status)}</span>` : ''}${r.host ? ` <span class="muted">· ${esc(r.host)}</span>` : ''}`;

  function schedTimeline(jobs, view, f) {
    const tz = schedTz(f);
    const axis = `schedule-${f.range}`;
    const width = tlWidth(axis);
    const ids = new Set(jobs.map(j => j.id));
    const shown = jobs.filter(j => j.runs.length || j.band);
    const groupKey = j => (f.group === 'host' ? j.host || j.where || '—' : j.kindLabel);
    const groups = new Map();
    for (const j of shown) { const k = groupKey(j); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(j); }
    const limit = st.schedAll ? Infinity : 80;
    let n = 0;
    const bar = j => SC.bars(j, view.from, view.to, width).map(x => {
      const title = `${j.name}${j.where ? ` (${j.where})` : ''}: ${x.count > 1 ? `${x.count.toLocaleString()} runs, ${fmtRun(x.t, tz)} to ${fmtRun(x.end, tz)}` : fmtRun(x.t, tz)}${x.count === 1 && x.len ? ` (about ${duration(x.len / 1000)})` : ''}${x.overlap ? '\n⚠ overlaps another heavy job on the same host' : ''}`;
      return `<span class="tl-run k-${esc(j.kind)}${x.overlap ? ' overlap' : ''}${j.enabled ? '' : ' off'}" style="left:${x.left.toFixed(2)}%;width:${x.width.toFixed(2)}%" title="${esc(title)}"></span>`;
    }).join('');
    const rows = [];
    for (const [g, list] of groups) {
      if (n >= limit) break;
      rows.push(`<div class="tl-row tl-group"><span class="tl-label">${esc(g)} <span class="muted">${list.length}</span></span><span></span></div>`);
      for (const j of list) {
        if (n++ >= limit) break;
        rows.push(`<div class="tl-row" data-schrow="${esc(j.id)}" title="${esc(j.scheduleText || j.schedule || '')}"><span class="tl-label">${esc(j.name)}<small class="muted">${esc(j.where || '')}</small></span><span class="tl-track">${bar(j)}</span></div>`);
      }
    }
    const ov = (view.overlaps || []).filter(o => ids.has(o.a.id) || (o.b && ids.has(o.b.id)));
    const ovText = o => o.text || `${o.a.name} and ${o.b ? o.b.name : 'another job'} both run on ${o.machine} at ${fmtHm(o.at, tz)} (${fmtIn(o.at, tz, { weekday: 'short', month: 'short', day: 'numeric' })})`;
    const hiddenFreq = !f.freq ? jobs.filter(j => j.frequent).length : 0;
    return `<div class="timeline sched-tl">
      ${tlAxis(axis, view.from, view.to, tz)}
      ${rows.join('') || '<p class="muted">Nothing that matches runs in this range.</p>'}
      ${shown.length > limit ? `<div class="center more-row"><button class="btn small" data-schall>Show all ${shown.length} jobs on the timeline</button></div>` : ''}
      ${ov.length ? `<h4 class="tl-ovh">Heavy jobs at the same time on the same host (${ov.length})</h4><ul class="att-list tl-warn">${[...new Map(ov.map(o => [ovText(o), o])).keys()].slice(0, 30).map(t => `<li class="att warn"><span class="att-ico">▲</span><span>${esc(t)}</span></li>`).join('')}</ul>` : ''}
      ${hiddenFreq ? `<p class="muted small">${hiddenFreq} job${hiddenFreq === 1 ? '' : 's'} that run more often than every 15 minutes ${hiddenFreq === 1 ? 'is' : 'are'} in the table but not on the timeline (<button class="linkbtn" data-schtoggle="freq">show</button>).</p>` : ''}
    </div>`;
  }

  function schedDetail(j, tz, canCmd) {
    const kv = (k, v) => (v ? `<div><span>${esc(k)}</span><b>${v}</b></div>` : '');
    const next = (j.nextRuns || []).slice(0, 10);
    const last = (j.lastRuns || []).slice().reverse().slice(0, 10);
    return `<div class="sch-detail">
      <div class="kvlist">
        ${kv('Runs', j.command ? `<code class="sch-cmd">${esc(j.command)}</code>` : canCmd ? '' : '<span class="muted">(commands are shown to admins only)</span>')}
        ${kv('Unit', j.unit ? `<code>${esc(j.unit)}</code>${j.service ? ` → <code>${esc(j.service)}</code>` : ''}` : '')}
        ${kv('From', j.source ? esc(j.source) : '')}
        ${kv('As user', j.user ? esc(j.user) : '')}
        ${kv('Schedule', j.schedule ? `<code>${esc(j.schedule)}</code>${j.tz ? ` <span class="muted">(${esc(j.tz)})</span>` : ''}` : j.everySec ? esc(`every ${duration(j.everySec)}`) : '')}
        ${kv('Random delay', j.randomSec ? esc(`up to ${duration(j.randomSec)}`) : '')}
        ${kv('Scripts', j.scripts ? esc(j.scripts.join(', ')) : '')}
        ${(j.detail || []).map(x => `<div><span></span><b>${esc(x)}</b></div>`).join('')}
        ${kv('Read', j.scanAt ? esc(`${ago(j.scanAt)} by the agent's scan`) : '')}
      </div>
      <div class="sch-runs">
        <div><h4>Next ${next.length || ''} run${next.length === 1 ? '' : 's'}</h4>${next.length ? `<ol>${next.map(t => `<li>${esc(fmtRun(t, tz))} <span class="muted">${esc(inWords(t))}</span></li>`).join('')}</ol>` : `<p class="muted">${j.enabled ? (j.schedule ? 'Not known: the schedule can\'t be read exactly, so no time is guessed.' : 'Not at a fixed time.') : 'Disabled.'}</p>`}</div>
        <div><h4>Last ${last.length || ''} run${last.length === 1 ? '' : 's'}</h4>${last.length ? `<ol>${last.map(r => `<li>${runLine(r, tz)}${httpsUrl(r.url) ? ` <a href="${esc(r.url)}" target="_blank" rel="noopener">log</a>` : ''}</li>`).join('')}</ol>` : '<p class="muted">None seen yet.</p>'}</div>
      </div>
      <p class="muted small">Read only: change this job where it is defined${j.link === '#backups' ? ' (<a href="#backups">Backups page</a>)' : j.kind === 'ci' && httpsUrl(j.link) ? ` (<a href="${esc(j.link)}" target="_blank" rel="noopener">workflow on GitHub</a>)` : /^#[a-z]+$/.test(j.link || '') ? ` (<a href="${esc(j.link)}">open</a>)` : ''}.</p>
    </div>`;
  }

  // Narrow windows show cards instead of the table (same width as in style.css). Only the one in use is built.
  const schedNarrow = window.matchMedia('(max-width: 1100px)');
  schedNarrow.addEventListener('change', () => { if (state.data && currentView(state.data) === 'schedule') rerender(); });
  function viewSchedule(d) {
    const f = schedFilters();
    const key = `${f.range}|${f.freq ? 1 : 0}`;
    if ((!st.sched || st.schedKey !== key) && !st.schedLoading) { st.schedLoading = true; loadSched().then(() => { st.schedLoading = false; rerender(); }); }
    const head = pageHead('Schedule', 'Everything that runs on a timer: backups, updates, the backup server\'s jobs, systemd timers and cron on the hosts, the backup server and inside containers, GitHub Actions schedules and Homelab Status itself. Read only.');
    const view = st.sched;
    if (!view) return `${head}${st.schedErr ? empty(`Could not load the schedule: ${st.schedErr}`) : '<div class="card empty loading"><span class="spin"></span><p class="muted">Loading…</p></div>'}`;
    const tz = schedTz(f);
    const sort = schedSort();
    const base = SC.filterJobs(view.jobs, { ...f, kinds: [] });              // every filter but the kind chips (for their counts)
    const list = SC.sortJobs(SC.filterJobs(view.jobs, f), sort.key, sort.dir);
    const tl = SC.sortJobs(SC.filterJobs(view.jobs, f, true), sort.key, sort.dir);
    const kinds = Object.entries(view.kinds || {});
    const counts = Object.fromEntries(kinds.map(([k]) => [k, base.filter(j => j.kind === k).length]));
    const hosts = SC.hostOptions(view.jobs);
    const hk = view.jobs.filter(j => j.housekeeping).length;
    const tzName = tz || 'this browser\'s time';
    const seg = (attr, cur, opts) => `<div class="seg" ${attr}>${opts.map(([v, l]) => `<button class="${cur === v ? 'on' : ''}" data-val="${esc(v)}">${esc(l)}</button>`).join('')}</div>`;
    const toolbar = `<div class="sch-tools">
        <div class="sch-kinds">${kinds.map(([k, l]) => `<button class="chip-btn${f.kinds.includes(k) ? ' on' : ''}${counts[k] ? '' : ' none'}" data-schkind="${esc(k)}">${esc(l)} <span>${counts[k]}</span></button>`).join('')}${f.kinds.length ? '<button class="linkbtn" data-schkind="">all kinds</button>' : ''}</div>
        <div class="toolbar">
          <select data-schhost aria-label="Host or container"><option value="">All hosts and containers</option>${hosts.map(h => `<option value="${esc(h)}"${f.host === h ? ' selected' : ''}>${esc(h)}</option>`).join('')}</select>
          <input type="search" class="search" data-schq placeholder="Search jobs, commands, units…" aria-label="Search jobs" value="${esc(f.q)}">
          <label class="tgl"><input type="checkbox" data-schtoggle="hk"${f.hk ? ' checked' : ''}> System housekeeping <span class="muted">(${hk})</span></label>
          <label class="tgl"><input type="checkbox" data-schtoggle="freq"${f.freq ? ' checked' : ''}> More often than every 15 min on the timeline</label>
        </div>
      </div>`;
    const arrow = k => (sort.key === k ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '');
    const th = (k, l) => `<th><button class="th-sort${sort.key === k ? ' on' : ''}" data-schsort="${k}" aria-label="Sort by ${esc(l)}">${esc(l)}${arrow(k)}</button></th>`;
    const nextCell = j => (j.nextRuns.length ? `${esc(fmtRun(j.nextRuns[0], tz))}<div class="muted small">${esc(inWords(j.nextRuns[0]))}</div>` : `<span class="muted">${j.enabled ? (j.everySec || j.periodMs ? '—' : 'not at a fixed time') : 'disabled'}</span>`);
    const lastCell = j => (j.lastRun ? `${esc(ago(j.lastRun.t))}${j.lastRun.status ? ` <span class="${statusCls(j.lastRun.status)}">${esc(j.lastRun.status)}</span>` : ''}${j.lastRun.end && j.lastRun.end > j.lastRun.t ? `<div class="muted small">took ${esc(duration((j.lastRun.end - j.lastRun.t) / 1000))}</div>` : ''}` : '<span class="muted">—</span>');
    const schedCell = j => `${j.scheduleText ? esc(j.scheduleText) : j.schedule ? '<span class="muted">(not read: shown as written)</span>' : '—'}${j.schedule ? `<div><code>${esc(j.schedule)}</code></div>` : ''}`;
    const badges = j => `${j.housekeeping ? ' <span class="badge">housekeeping</span>' : ''}${j.frequent ? ' <span class="badge">frequent</span>' : ''}${j.heavy ? ' <span class="badge heavy">heavy</span>' : ''}`;
    const canCmd = Boolean(view.canSeeCommands);
    const narrow = schedNarrow.matches;
    const rows = narrow ? '' : list.map(j => {
      const open = st.schedOpen.has(j.id);
      return `<tr class="sch-row${open ? ' open' : ''}${j.enabled ? '' : ' off'}" data-schrow="${esc(j.id)}" tabindex="0">
          <td class="sch-name"><b>${esc(j.name)}</b>${badges(j)}</td><td><span class="kind k-${esc(j.kind)}">${esc(j.kindLabel)}</span></td><td>${esc(j.where || '—')}</td>
          <td class="wrap">${schedCell(j)}</td><td class="sch-time">${nextCell(j)}</td><td class="sch-time">${lastCell(j)}</td><td>${j.enabled ? 'yes' : '<span class="muted">no</span>'}</td>
        </tr>${open ? `<tr class="sch-detail-row"><td colspan="7">${schedDetail(j, tz, canCmd)}</td></tr>` : ''}`;
    }).join('');
    const cards = !narrow ? '' : list.map(j => {
      const open = st.schedOpen.has(j.id);
      return `<div class="card sch-card${open ? ' open' : ''}${j.enabled ? '' : ' off'}" data-schrow="${esc(j.id)}" tabindex="0">
          <div class="sch-card-top"><span class="kind k-${esc(j.kind)}">${esc(j.kindLabel)}</span><b>${esc(j.name)}</b>${badges(j)}</div>
          <div class="muted small">${esc(j.where || '')}${j.enabled ? '' : ' · disabled'}</div>
          <div class="sch-card-grid"><div><span class="sch-k">Schedule</span>${schedCell(j)}</div><div><span class="sch-k">Next</span>${nextCell(j)}</div><div><span class="sch-k">Last</span>${lastCell(j)}</div></div>
          ${open ? schedDetail(j, tz, canCmd) : ''}
        </div>`;
    }).join('');
    const sortMenu = `<label class="sch-sortmenu">Sort <select data-schsortsel>${[['next', 'Next run'], ['name', 'Name'], ['kind', 'Kind'], ['where', 'Where'], ['schedule', 'Schedule'], ['last', 'Last run'], ['enabled', 'Enabled']].map(([k, l]) => `<option value="${k}"${sort.key === k ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <button class="btn small" data-schsort="${sort.key}" aria-label="Reverse the order">${sort.dir === 'asc' ? '▲' : '▼'}</button></label>`;
    // What was read, and what wasn't
    const notes = [];
    for (const s of view.sources || []) {
      if (!s.scanned) { notes.push(`<b>${esc(s.host)}</b>: agent ${esc(s.version || '?')} doesn't scan timers and cron yet (needs 1.26+); its backups and nightly update are listed.`); continue; }
      notes.push(`<b>${esc(s.host)}</b>: read ${esc(ago(s.scanAt))}${s.guestsOn ? ` · ${s.guestsScanned} of ${s.guestsRunning} running container${s.guestsRunning === 1 ? '' : 's'} read` : ' · containers not read (schedule_scan_guests is off)'}${s.vmsSkipped ? ` · ${s.vmsSkipped} VM${s.vmsSkipped === 1 ? '' : 's'} not read (VMs are never read)` : ''}${(s.failed || []).length ? ` · <span class="pct-warn">not read: ${esc(s.failed.map(x => `${x.where}${x.error ? ` (${x.error})` : ''}`).join(', '))}</span>` : ''}${s.truncated ? ' · <span class="pct-warn">too many jobs: some were left out</span>' : ''}`);
    }
    if (view.ci && view.ci.enabled) notes.push(`<b>GitHub Actions</b>: workflows read ${view.ci.checkedAt ? esc(ago(view.ci.checkedAt)) : 'not yet (within the hour)'}${(view.ci.errors || []).length ? ` · <span class="pct-warn">${esc(view.ci.errors.map(e => `${e.repo}: ${e.error}`).join('; '))}</span>` : ''}`);
    else notes.push('<b>GitHub Actions</b>: set <code>GITHUB_CI_TOKEN</code> (Local CI) to list scheduled workflows.');
    if (view.webmanager) notes.push(`<b>WebManager</b>: ${esc(view.webmanager.note)}`);
    return `${head}
      <div class="sch-bar">${seg('data-schrange', f.range, [['6h', '6 hours'], ['24h', '24 hours'], ['7d', '7 days']])}
        ${seg('data-schgroup', f.group, [['kind', 'By kind'], ['host', 'By host']])}
        ${seg('data-schtz', f.tz, [['host', `Host time${st.sched.tz ? ` (${st.sched.tz})` : ''}`], ['utc', 'UTC']])}</div>
      ${toolbar}
      <div class="card pad">${schedTimeline(tl, view, f)}</div>
      <div class="sch-listhead"><h3 class="sec-title">${list.length} job${list.length === 1 ? '' : 's'}${list.length !== view.jobs.length ? ` <span class="muted">of ${view.jobs.length}</span>` : ''} <span class="muted">· times in ${esc(tzName)}</span></h3>${sortMenu}</div>
      <div class="card table-card sch-table"><div class="table-wrap"><table class="ctable ct-sched">
        <thead><tr>${th('name', 'Name')}${th('kind', 'Kind')}${th('where', 'Where')}${th('schedule', 'Schedule')}${th('next', 'Next run')}${th('last', 'Last run')}${th('enabled', 'Enabled')}</tr></thead>
        <tbody>${rows || '<tr><td colspan="7" class="muted">Nothing matches these filters.</td></tr>'}</tbody></table></div></div>
      <div class="sch-cards">${cards || '<div class="card empty"><p class="muted">Nothing matches these filters.</p></div>'}</div>
      <div class="card pad sch-notes"><h3>What was read</h3><ul class="plain">${notes.map(n => `<li>${n}</li>`).join('')}</ul></div>`;
  }

  // ------------------------------------------------------------ Backups > Plan (Homelab Status runs the backups)
  // The draft lives here, not in the inputs, so the page's regular re-render can't undo what you are typing.
  const bplan = () => (st.data && st.data.backupPlan) || null;
  let planDraft = null, planDraftRev = -1, planDirty = false;
  function draftPlan() {
    const bp = bplan();
    if (!bp) return null;
    if (!planDraft || (!planDirty && planDraftRev !== bp.rev)) {
      planDraft = JSON.parse(JSON.stringify(bp.plan || {}));
      planDraft.guests ||= { all: true, exclude: [] };
      planDraft.frequency ||= { kind: 'every', hours: 2, minute: 0 };
      planDraftRev = bp.rev;
      planDirty = false;
    }
    return planDraft;
  }
  function managedLine() {
    const bp = bplan();
    if (!bp) return '';
    const status = bp.status || {};
    if (bp.enabled) return `<p class="ro-note"><b>Backups are run by Homelab Status</b> (the backup plan, on since ${esc(ago(bp.enabledAt || bp.at))})${(status.managed || []).length ? `: jobs ${esc(status.managed.join(', '))}` : ''}${(status.replaced || []).length ? `; your jobs ${esc(status.replaced.join(', '))} are disabled until the plan is turned off` : ''}.</p>`;
    return `<p class="ro-note"><b>Backups are run by your own Proxmox backup jobs.</b> The backup plan is off${state.data && state.data.canControl ? ' (<a href="#backups" data-plan-jump>Plan</a>, at the bottom of this page)' : ''}.</p>`;
  }
  function planCard() {
    const bp = bplan();
    if (!bp || !(state.data && state.data.canControl)) return '';
    const d = draftPlan();
    const status = bp.status || {};
    const src = k => (bp.sources && bp.sources[k]) ? `<div class="muted small plan-src">${esc(bp.sources[k])}</div>` : '';
    const g = d.guests || {};
    const inPlan = v => (g.all ? !(g.exclude || []).includes(v) : (g.vmids || []).includes(v));
    const f = d.frequency || {};
    const r = d.retention || {};
    const pending = bp.saved && status.owner && status.planRev !== bp.rev ? 'sending the plan to the agent…'
      : bp.saved && bp.enabled && status.appliedRev !== bp.rev ? 'the agent is setting up the jobs (within 5 minutes)…' : '';
    const pv = status.preview;
    const preview = pv && pv.jobs ? `<div class="plan-preview"><b>${bp.enabled ? 'In Proxmox now' : 'Turn on will'}:</b>
      <ul>${pv.jobs.map(j => `<li>${bp.enabled ? 'job' : 'create job'} <code>${esc(j.id)}</code>: ${esc(j.scheduleText || j.schedule)} <span class="muted">(<code>${esc(j.schedule)}</code>)</span> to ${esc(j.storage)}, ${esc(j.mode)}, ${j.all ? `all guests${j.exclude ? ` except ${esc(j.exclude)}` : ''}` : `guests ${esc(j.vmid)}`}</li>`).join('')}
      ${bp.enabled ? '' : (pv.wouldReplace || []).length ? `<li>disable (not delete) your job${pv.wouldReplace.length > 1 ? 's' : ''} ${esc(pv.wouldReplace.join(', '))}; Turn off enables ${pv.wouldReplace.length > 1 ? 'them' : 'it'} again</li>` : '<li>disable none of your jobs (none is fully covered by the plan)</li>'}</ul>
      ${(pv.templates || []).length ? `<div class="muted small">"All guests" also backs up template${pv.templates.length > 1 ? 's' : ''} ${esc(pv.templates.join(', '))} (Proxmox includes templates; your old "all" job did too). Untick ${pv.templates.length > 1 ? 'them' : 'it'} above to leave ${pv.templates.length > 1 ? 'them' : 'it'} out.</div>` : ''}
      ${(pv.notes || []).map(n => `<div class="muted small">${esc(n)}</div>`).join('')}
      ${bp.saved && pv.rev !== bp.rev ? '<div class="muted small">(preview of the saved plan before your last change: it updates within 5 minutes)</div>' : ''}</div>` : '';
    const drift = Object.entries(status.drift || {}).map(([id, x]) => `<li class="att warn"><span class="att-ico">▲</span><span>Job <code>${esc(id)}</code> was changed in Proxmox: ${Object.entries(x.changed || {}).map(([k, [live, plan]]) => `${esc(k)} is <code>${esc(live ?? '—')}</code> (plan: <code>${esc(plan ?? '—')}</code>)`).join('; ')}. It is left as it is.
      <button class="btn small" data-plan-act="overwrite" data-job="${esc(id)}">Overwrite with the plan</button></span></li>`).join('');
    const guestRows = (bp.guests || []).map(x => `<label class="plan-guest"><input type="checkbox" data-pf="guest" data-vmid="${x.vmid}" ${inPlan(x.vmid) ? 'checked' : ''}> ${esc(x.name || x.vmid)} <span class="muted">${x.vmid} · ${esc(x.host)}</span>${x.type === 'vm' ? '<span class="vm-tag">VM</span>' : ''}</label>`).join('');
    const num = (k, label) => `<label class="plan-keep">${label} <input type="number" min="0" max="10000" data-pf="keep" data-k="${k}" value="${r[k] ?? ''}" ${d.retention ? '' : 'disabled'}></label>`;
    return `<div class="card pad plan-card" id="backup-plan">
      <div class="att-head"><h3>Plan: let Homelab Status run the backups</h3><span class="pill ${bp.enabled ? 'on' : ''}">${bp.enabled ? 'On' : 'Off'}</span></div>
      <p class="muted small">Off by default: nothing changes until you press <b>Turn on</b>. Then the agent that manages the backup server creates Proxmox backup jobs from this plan (marked "managed by homelab-status") and disables, never deletes, the jobs of yours it replaces. <b>Turn off</b> enables exactly those again and removes only its own jobs. ${bp.saved ? '' : 'Prefilled from your current backup jobs: check it and <b>Save</b>.'}</p>
      ${status.error ? `<ul class="att-list"><li class="att err"><span class="att-ico">●</span><span>${esc(status.error)}</span></li></ul>` : ''}
      ${drift ? `<ul class="att-list">${drift}</ul>` : ''}
      ${!bp.owner ? '<p class="pct-warn small">No agent manages a backup server (pbs_updates) yet, so nobody would create the jobs.</p>' : ''}
      <div class="plan-grid">
        <div class="plan-f"><div class="plan-k">Guests</div>
          <label><input type="radio" name="pg" data-pf="all" value="1" ${g.all ? 'checked' : ''}> All guests, VMs included (new ones too)</label>
          <label><input type="radio" name="pg" data-pf="all" value="0" ${g.all ? '' : 'checked'}> Only the ones ticked</label>
          <details class="plan-guests" data-key="plan-guests" ${st.open.has('plan-guests') ? 'open' : ''}><summary>${(bp.guests || []).filter(x => inPlan(x.vmid)).length} of ${(bp.guests || []).length} ticked</summary>${guestRows}</details>${src('guests')}</div>
        <div class="plan-f"><div class="plan-k">Storage</div>
          <select data-pf="storage">${[...new Set([...(bp.storages || []), d.storage].filter(Boolean))].map(x => `<option ${x === d.storage ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>${src('storage')}</div>
        <div class="plan-f"><div class="plan-k">How often</div>
          <label><input type="radio" name="pfk" data-pf="kind" value="every" ${f.kind !== 'times' ? 'checked' : ''}> Every <select data-pf="hours" ${f.kind === 'times' ? 'disabled' : ''}>${[1, 2, 3, 4, 6, 8, 12, 24].map(h => `<option value="${h}" ${Number(f.hours) === h ? 'selected' : ''}>${h}</option>`).join('')}</select> hours at minute <input type="number" min="0" max="59" data-pf="minute" value="${f.minute ?? 0}" class="plan-min" ${f.kind === 'times' ? 'disabled' : ''}></label>
          <label><input type="radio" name="pfk" data-pf="kind" value="times" ${f.kind === 'times' ? 'checked' : ''}> At fixed times <input type="text" data-pf="times" placeholder="01:00, 13:00" value="${esc((f.times || []).join(', '))}" ${f.kind === 'times' ? '' : 'disabled'}></label>
          <div class="muted small">Runs that would meet a host's nightly update (${esc(Object.entries(bp.updateTimes || {}).map(([h, t]) => `${h} ${t}`).join(', ') || 'none known')}) are left out.</div>${src('frequency')}</div>
        <div class="plan-f"><div class="plan-k">Mode</div>
          <select data-pf="mode">${['snapshot', 'suspend', 'stop'].map(m => `<option ${m === d.mode ? 'selected' : ''}>${m}</option>`).join('')}</select>${src('mode')}</div>
        <div class="plan-f"><div class="plan-k">Retention</div>
          <label><input type="checkbox" data-pf="keepoff" ${d.retention ? '' : 'checked'}> Leave it to the storage / backup server's prune job</label>
          <div>${num('keepLast', 'last')}${num('keepDaily', 'daily')}${num('keepWeekly', 'weekly')}${num('keepMonthly', 'monthly')}</div>${src('retention')}</div>
        <div class="plan-f"><div class="plan-k">Before updates</div>
          <label><input type="checkbox" data-pf="pre" ${d.preUpdateBackup !== false ? 'checked' : ''}> Back up a container right before its nightly update (skipped if it was backed up in the last 2 hours)</label>${src('preUpdateBackup')}</div>
      </div>
      ${planPbsHtml(bp, d, status)}
      ${preview}
      <div class="plan-actions">
        <button class="btn primary" data-plan-act="save" ${planDirty || !bp.saved ? '' : 'disabled'}>${bp.saved ? 'Save changes' : 'Save plan'}</button>
        ${bp.enabled ? '<button class="btn danger" data-plan-act="off">Turn off</button>'
          : `<button class="btn" data-plan-act="on" ${bp.saved && !planDirty && bp.owner ? '' : 'disabled'} title="${bp.saved ? planDirty ? 'Save your changes first' : '' : 'Save the plan first'}">Turn on</button>`}
        ${pending ? `<span class="muted small">${esc(pending)}</span>` : bp.saved ? `<span class="muted small">Saved ${esc(ago(bp.at))} by ${esc(bp.by || '')}</span>` : ''}
      </div></div>`;
  }

  // The backup server's GC, verify and prune on the plan's datastore (agent 1.27+): while the plan is on, the agent
  // keeps them clear of the plan's backups, the hosts' pre-update backups and each other. Each can get a fixed time
  // here (empty = automatic); the server refuses a time that would run into a backup.
  const pbsWords = j => (j.kind === 'gc' ? `Garbage collection on ${j.id}` : `${j.kind === 'verify' ? 'Verify' : 'Prune'} job ${j.id}`);
  function planPbsHtml(bp, d, status) {
    const pbs = status.pbs;
    if (!pbs) return '';
    const mine = d.pbsTimes || {};
    const rows = (pbs.jobs || []).map(j => {
      const state = j.drift ? '<span class="pct-warn">changed on the backup server: left as it is</span>'
        : j.setByPlan ? `<span class="badge auto">set by the plan</span> <span class="muted">was <code>${esc(j.orig || '—')}</code>, put back when the plan is turned off</span>`
          : j.wouldBe ? `<span class="muted">Turn on moves it to <b>${esc(j.wouldBe)}</b> (${esc(j.why || '')})</span>`
            : bp.enabled ? '<span class="muted">already clear: unchanged</span>' : '<span class="muted">already clear: Turn on leaves it</span>';
      return `<tr><td>${esc(pbsWords(j))}</td><td><code>${esc(j.schedule || '—')}</code>${j.time && j.time !== j.schedule ? ` <span class="muted">→ ${esc(j.time)}</span>` : ''}</td>
        <td>${j.len ? `about ${esc(j.len)} min` : "—"}</td><td>${state}</td>
        <td><input type="time" step="900" data-pf="pbstime" data-key="${esc(j.key)}" value="${esc(mine[j.key] || '')}" title="Empty: the agent picks a free time" ${j.drift ? 'disabled' : ''}></td></tr>`;
    }).join('');
    const busy = (pbs.busy || []);
    const backups = busy.filter(b => /^the backups/.test(b.what));
    const pre = busy.filter(b => !/^the backups/.test(b.what));
    return `<div class="plan-f plan-pbs"><div class="plan-k">Backup server jobs${pbs.store ? ` on ${esc(pbs.store)}` : ''}</div>
      <p class="muted small">While the plan is on, the agent times these so none runs during a plan backup, a host's pre-update backups or another of them. Lengths are the longest of each job's last 14 runs plus a margin${pbs.backupLen ? `; a backup run is given ${pbs.backupLen} min` : ''}${pre.length ? `, ${esc(pre.map(b => `${b.what} ${b.len} min`).join(', '))}` : ''}. A job only moves when its time clashes. Jobs on other datastores are never changed, and nothing is deleted.</p>
      ${rows ? `<div class="table-wrap"><table class="ctable ct-planpbs"><thead><tr><th>Job</th><th>Schedule</th><th>Keeps free</th><th>Now</th><th>Your time</th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}
      ${backups.length ? `<div class="muted small">Plan backups: ${esc(backups.map(b => b.what.replace('the backups at ', '')).join(', '))}.</div>` : ''}
      ${(pbs.notes || []).map(n => `<div class="muted small">${esc(n)}</div>`).join('')}</div>`;
  }

  // ------------------------------------------------------------ Uptime: internal services
  function viewServices() {
    const core = coreCards();
    const sv = services();
    if (!sv.length) return core ? `<div class="section-head"><h3>Core servers <span class="muted">· checked on the LAN by every agent</span></h3></div>${core}` : '';
    const groups = new Map();
    for (const s of sv) {
      const k = `${s.agent}:${s.vmid}`;
      if (!groups.has(k)) groups.set(k, { name: s.container, vmid: s.vmid, agent: s.agent, vm: s.guest === 'vm', list: [] });
      groups.get(k).list.push(s);
    }
    const hostName = ag => { const a = agents().find(x => x.name === ag); return a ? hostOf(a) : ag; };
    const cards = [...groups.values()].sort((x, y) => x.name.localeCompare(y.name)).map(g => {
      const down = g.list.filter(s => s.status === 'down').length;
      return `<div class="card svc-card">
        <div class="svc-head">${dot(down ? 'down' : 'up')}<b>${esc(g.name)}</b>${g.vm ? '<span class="vm-tag">VM</span>' : ''}<span class="muted">${g.vmid} · ${esc(hostName(g.agent))} · ${esc(g.list[0].ip || '')}</span></div>
        ${g.list.sort((x, y) => x.port - y.port).map(s => `<div class="svc-row${s.stale ? ' stale' : ''}">
          <span class="svc-port">${dot(s.stale ? '' : s.status === 'up' ? 'up' : 'down')}${s.port ? `:${s.port}` : 'IP'}</span>
          <span class="svc-proc">${esc(s.proc || '')}</span>
          <span class="svc-bars">${recentBars(s.recent || [], 48)}</span>
          <span class="svc-num">${s.last && s.last.ok && s.last.ms != null ? `${s.last.ms} ms` : s.status === 'down' ? `<span class="pct-bad">down ${esc(ago(s.since).replace(' ago', ''))}</span>` : '—'}</span>
          <span class="svc-num">${pct(s.uptime24h)}</span></div>`).join('')}
      </div>`;
    }).join('');
    const down = sv.filter(s => s.status === 'down' && !s.stale).length;
    return `${core ? `<div class="section-head"><h3>Core servers <span class="muted">· checked on the LAN by every agent, every 20 seconds</span></h3></div>${core}` : ''}
      <div class="section-head"><h3>Internal services <span class="muted">· found automatically, checked every 20 seconds from the LAN (or from the Proxmox host for guests only it can reach)</span></h3>
      <span class="${down ? 'pct-bad' : 'pct-good'}">${down ? `${down} down` : `all ${sv.length} answering`}</span></div>
      <div class="svc-grid">${cards}</div>`;
  }

  // ------------------------------------------------------------ Ask (chats)
  // One inbox for every chat (datacenter-wide and per host). The open chat fills the right pane; a new chat
  // picks who answers in the composer. Unread answers are remembered per browser.
  const SEEN_KEY = 'hl-chat-seen';
  let seen = null; // chat id -> time of the newest answer you have seen
  function loadSeen() {
    if (seen) return;
    let raw = null;
    try { raw = localStorage.getItem(SEEN_KEY); } catch { /* storage unavailable */ }
    try { seen = raw ? JSON.parse(raw) || {} : null; } catch { seen = null; }
    if (!seen) { // first visit: everything that already exists counts as read
      seen = {};
      for (const c of allChats()) seen[c.id] = chatInfo(c).lastAnswer || 1;
      saveSeen();
    }
  }
  const saveSeen = () => { try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch { /* ignore */ } };
  const allChats = () => (st.data && st.data.chats) || [];
  const scopeLabel = scope => { if (scope === '_all') return 'Datacenter'; const a = agents().find(x => x.name === scope); return a ? hostOf(a) : scope; };
  const shortAgo = t => (!t ? '' : Date.now() - t < 60e3 ? 'now' : duration((Date.now() - t) / 1000).split(' ')[0]);
  const plain = t => String(t || '').replace(/```[\s\S]*?```/g, ' ').replace(/^\s*([-*+]|\d+[.)])\s+/gm, '').replace(/[#*_`>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 110);
  const isBusy = t => t.status === 'queued' || t.status === 'running';
  const copyables = new Map(); // key -> text for the Copy buttons

  function chatTasks(chatId) {
    const out = [];
    for (const a of agents()) for (const t of (a.tasks || [])) if (t.chat === chatId && !t.action) out.push({ a, t });
    return out;
  }
  function chatInfo(c) {
    let last = c.updatedAt || 0, lastAnswer = 0, working = false, newest = null;
    for (const { t } of chatTasks(c.id)) {
      last = Math.max(last, t.createdAt || 0, t.finishedAt || 0);
      if (t.output && t.finishedAt) lastAnswer = Math.max(lastAnswer, t.finishedAt);
      if (isBusy(t)) working = true;
      const better = t.output && !t.notMine && !(newest && newest.output && !newest.notMine);
      if (!newest || t.createdAt > newest.createdAt || (t.createdAt === newest.createdAt && better)) newest = t;
    }
    // A Datacenter host's part is not the answer while another host (or the combined answer) is still on its way.
    const partial = newest && newest.group && !newest.merge && working;
    const preview = newest ? (newest.output && !isBusy(newest) && !partial ? plain(newest.output) : `You: ${plain(newest.text)}`) : 'No messages yet';
    const unread = Boolean(seen && lastAnswer > (seen[c.id] || 0) && !(st.askChat === c.id && currentView(state.data) === 'ask'));
    return { last, lastAnswer, working, preview, unread };
  }
  function unreadCount() { loadSeen(); return allChats().filter(c => chatInfo(c).unread).length; }

  const pendingText = (a, t) => (t.status === 'queued'
    ? (a.online ? (a.live ? 'Sending to the agent…' : 'Queued — the agent picks it up at its next check-in…') : `${hostOf(a)} is offline — this runs when it is back`)
    : `Working on it${t.startedAt ? ` · ${duration((Date.now() - t.startedAt) / 1000)}` : ''} — answers usually take 1–3 minutes`);
  const typing = '<span class="typing" aria-hidden="true"><i></i><i></i><i></i></span>';

  function viewAsk() {
    const ag = agents().filter(a => a.configured);
    if (!ag.length) return `${pageHead('Ask agents', '')}${empty('No agents configured. Set AGENT_TOKENS and install an agent on each Proxmox host.')}`;
    loadSeen();
    const chats = allChats();
    if (st.askChat && st.askChat !== 'new' && !chats.some(c => c.id === st.askChat)) st.askChat = null;
    if (!st.askChat) st.askChat = chats.length ? chats[0].id : 'new';
    if (st.askTo !== '_all' && !ag.some(a => a.name === st.askTo)) st.askTo = '_all';
    const chat = st.askChat === 'new' ? null : chats.find(c => c.id === st.askChat);
    if (chat) { const i = chatInfo(chat); if (i.lastAnswer > (seen[chat.id] || 0)) { seen[chat.id] = i.lastAnswer; saveSeen(); } }

    // ---- left: the inbox
    const f = st.askFilter, q = st.askQ.trim().toLowerCase();
    const shown = chats.filter(c => (!f || c.scope === f) && (!q || c.title.toLowerCase().includes(q)));
    const filterSeg = `<div class="seg small scroll" data-askfilter>${[['', 'All'], ['_all', 'Datacenter'], ...ag.map(a => [a.name, hostOf(a)])]
      .map(([v, l]) => `<button class="${f === v ? 'on' : ''}" data-val="${esc(v)}">${esc(l)}</button>`).join('')}</div>`;
    const items = shown.map(c => {
      const i = chatInfo(c);
      return `<div class="chat-item${chat && chat.id === c.id ? ' on' : ''}${i.unread ? ' unread' : ''}" data-chat="${esc(c.id)}" tabindex="0" role="button">
        <div class="ci-top"><span class="ci-scope${c.scope === '_all' ? ' dc' : ''}">${esc(scopeLabel(c.scope))}</span><span class="ci-time">${i.working ? '<span class="spin" title="Working"></span>' : esc(shortAgo(i.last))}</span></div>
        <div class="ci-title">${i.unread ? '<span class="unread-dot" title="New answer"></span>' : ''}${esc(c.title)}</div>
        <div class="ci-prev">${esc(i.preview)}</div>
      </div>`;
    }).join('');
    const side = `<aside class="ask-side">
        <div class="as-top"><button class="btn primary small" data-newchat>＋ New chat</button>
          <input type="search" class="search" data-askq placeholder="Search chats" aria-label="Search chats" value="${esc(st.askQ)}"></div>
        ${filterSeg}
        <div class="chat-list">${items || `<p class="muted small-note">${chats.length ? 'No chats match.' : 'No chats yet.'}</p>`}</div>
      </aside>`;

    // ---- right: the open chat (or a new one)
    const scope = chat ? chat.scope : st.askTo;
    const target = scope === '_all' ? ag : ag.filter(a => a.name === scope);
    const offline = target.filter(a => !a.online).map(hostOf);
    const sub = scope === '_all' ? `Datacenter · one answer covering every host (${ag.map(a => esc(hostOf(a))).join(', ')})` : `${esc(scopeLabel(scope))} · agent ${esc(scope)}`;
    const head = `<div class="chat-head">
        <button class="icon-btn back" data-askback aria-label="Back to chats">‹</button>
        <div class="ch-title"><h3>${chat ? esc(chat.title) : 'New chat'}</h3><div class="muted">${chat ? sub : 'Choose who answers below, then ask'}</div></div>
        <button class="btn small ghost new-m" data-newchat aria-label="New chat">＋</button>
        ${chat ? `<div class="ch-actions"><button class="btn small ghost" data-renamechat="${esc(chat.id)}" title="Rename chat" aria-label="Rename chat">✎<span class="bl"> Rename</span></button><button class="btn small ghost danger" data-delchat="${esc(chat.id)}" title="Delete chat" aria-label="Delete chat">✕<span class="bl"> Delete</span></button></div>` : ''}
      </div>`;
    let msgs = '';
    if (chat) {
      if (scope === '_all') msgs = groupMessages(agents(), chat.id);
      else { const a = agents().find(x => x.name === scope); msgs = a ? agentMessages(a, chat.id) : ''; }
    }
    const sugg = scope === '_all'
      ? ['Which containers use the most disk?', 'Are any services failing right now?', 'Which containers have security updates waiting?', 'Summarise last night\'s update run']
      : ['What is using the most memory on this host?', 'Are all containers healthy?', 'Check that every container has a recent backup', 'Why did the last update roll back?'];
    const welcome = chat
      ? '<p class="muted center convo-empty">No messages left in this chat.</p>'
      : `<div class="chat-welcome"><div class="cw-ico">✦</div><h3>Ask ${scope === '_all' ? 'every agent' : esc(scopeLabel(scope))}</h3>
          <p class="muted">Answers come from live data on the host. Ask it to fix something and it snapshots the container first; the Proxmox host itself is only changed when you ask for that explicitly. If it can't fix something, you get a plan to paste into Claude Code.</p>
          <div class="sugg">${sugg.map(x => `<button type="button" class="sugg-btn" data-sugg="${esc(x)}">${esc(x)}</button>`).join('')}</div></div>`;
    const draftKey = chat ? chat.id : 'new';
    const toSeg = chat ? '' : `<div class="to-row"><span class="muted">To</span><div class="seg small scroll" data-askto>${[['_all', 'Datacenter (all)'], ...ag.map(a => [a.name, hostOf(a)])]
      .map(([v, l]) => { const a = ag.find(x => x.name === v); return `<button type="button" class="${st.askTo === v ? 'on' : ''}" data-val="${esc(v)}">${a ? dot(a.online ? 'up' : 'down') : '◎ '}${esc(l)}</button>`; }).join('')}</div></div>`;
    const readOnly = !(state.data && state.data.canControl);
    const form = readOnly ? '<p class="composer-hint muted ro-composer">View only: only the emails in ADMIN_EMAILS can send the agents messages.</p>' : `<form class="ask-form composer" data-agent="${esc(scope)}" data-chat="${chat ? esc(chat.id) : ''}" data-draft="${esc(draftKey)}">
        ${toSeg}
        <div class="composer-box"><textarea name="text" rows="1" maxlength="4000" aria-label="Message" placeholder="${chat ? 'Reply — the agent remembers this conversation…' : 'Ask a question or describe what to fix…'}">${esc(st.drafts[draftKey] || '')}</textarea>
          <button class="btn primary send" type="submit">Send</button></div>
        <div class="composer-hint muted">${coarse() ? 'Tap Send to send' : 'Enter to send · Shift+Enter for a new line'} ${ag.some(a => !a.report || a.report.quickAnswers !== false) ? '· simple requests (ping, status, restart, disk, updates…) are answered by a script for free; start with <code>/ai</code> to always ask Claude' : '· every message is answered by Claude'}${offline.length ? ` · <span class="pct-bad">${esc(offline.join(', '))} offline — runs when back</span>` : ''}</div>
      </form>`;
    const main = `<section class="ask-main">${head}<div class="convo" data-convo="${esc(draftKey)}">${msgs || welcome}</div>${form}</section>`;

    // ---- below: usage and the agents' own auto-fixes
    const auto = [];
    for (const a of target) for (const t of ((a.report && a.report.autoTasks) || [])) auto.push({ ...t, host: hostOf(a) });
    auto.sort((x, y) => y.t - x.t);
    const u = usageSum(target, 'today');
    return `${pageHead('Ask agents', 'Ask about your hosts and containers, or tell an agent what to fix. <b>Datacenter</b> chats ask every host and give you one combined answer.')}
      <div class="ask-app card${st.askPane === 'chat' ? ' show-chat' : ''}">${side}${main}</div>
      ${details(`usage:${scope}`, `Claude usage${target.length === 1 ? ` · ${esc(scopeLabel(scope))}` : ''} — today ${kTok(usageTotal(u))} tokens · ≈ $${u.cost.toFixed(2)}`, usagePanel(target), 'card pad')}
      ${auto.length ? details(`auto:${scope}`, `Automatic fixes the agent${target.length > 1 ? 's' : ''} started (${auto.length})`, `<div class="convo">${auto.map(t => `<div class="msg">
          <div class="q-meta left">${esc(t.host)} · ${esc(ago(t.t))} ${statusTag(t.status)}</div><div class="q auto"><div class="q-text">${esc(t.text)}</div></div>
          ${t.output ? `<div class="ans">${md(t.output)}</div>` : ''}</div>`).join('')}</div>`, 'card pad') : ''}`;
  }
  const coarse = () => window.matchMedia && matchMedia('(pointer: coarse)').matches;

  // Buttons under your message: copy, retry, cancel (only before an agent picked it up), delete.
  function msgTools({ copyKey, retry, cancel, del }) {
    return `<span class="msg-tools">
      <button class="linkbtn" data-copy="${esc(copyKey)}">Copy</button>
      ${retry ? `<button class="linkbtn" data-retry="${esc(retry)}">Ask again</button>` : ''}
      ${cancel || ''}
      ${del}
    </span>`;
  }
  function ansBlock(a, t, label) {
    copyables.set(`a:${t.id}`, t.output || '');
    rememberPlan({ ...t, agentName: a.name });
    const meta = `<div class="ans-meta"><span class="who">✦ ${esc(label)}</span>${t.finishedAt ? ` · ${esc(ago(t.finishedAt))}` : ''}${t.status === 'failed' ? ` ${statusTag('failed')}` : ''} ${usageLine(t.usage)}
      <button class="linkbtn copy" data-copy="a:${esc(t.id)}">Copy</button></div>`;
    if (t.output) return `<div class="ans${t.status === 'failed' ? ' failed' : ''}">${meta}${answer(t.output, t.id)}${isBusy(t) ? `<div class="ans-wait">${typing}</div>` : ''}</div>`;
    if (t.status === 'cancelled') return `<div class="ans pending">✦ ${esc(label)}: cancelled</div>`;
    return `<div class="ans pending">${typing}<span><b>${esc(label)}</b> · ${esc(pendingText(a, t))}</span></div>`;
  }

  function agentMessages(a, chatId) {
    const tasks = (a.tasks || []).filter(t => t.chat === chatId && !t.action).sort((x, y) => x.createdAt - y.createdAt);
    return tasks.map(t => {
      copyables.set(`q:${t.id}`, t.text);
      const tools = msgTools({
        copyKey: `q:${t.id}`,
        retry: isBusy(t) ? null : t.id,
        cancel: t.status === 'queued' ? `<button class="linkbtn" data-cancel="${esc(t.id)}" data-agent="${esc(a.name)}">Cancel</button>` : '',
        del: `<button class="linkbtn danger" data-delmsg="${esc(t.id)}" data-agent="${esc(a.name)}">Delete</button>`,
      });
      return `<div class="msg" data-key="m:${esc(t.id)}">
        <div class="q"><div class="q-text">${esc(t.text)}</div></div>
        <div class="q-meta">${esc(t.by || '')} · ${esc(ago(t.createdAt))}${t.status === 'cancelled' ? ` ${statusTag('cancelled')}` : ''} ${tools}</div>
        ${ansBlock(a, t, hostOf(a))}
      </div>`;
    }).join('');
  }

  function groupMessages(ag, chatId) {
    const groups = new Map();
    for (const a of ag) for (const t of (a.tasks || [])) {
      if (t.chat !== chatId || !t.group) continue;
      if (!groups.has(t.group)) groups.set(t.group, { id: t.group, text: t.text, by: t.by, t: t.createdAt, parts: [], merge: null });
      const g = groups.get(t.group);
      if (t.merge) { g.merge = { a, t }; continue; } // the one combined answer (agent 1.16+), not a host's part
      g.t = Math.min(g.t, t.createdAt);
      g.parts.push({ a, t });
    }
    for (const [id, g] of groups) if (!g.parts.length) groups.delete(id);
    return [...groups.values()].sort((x, y) => x.t - y.t).map(g => {
      copyables.set(`q:${g.id}`, g.text);
      const queued = g.parts.filter(p => p.t.status === 'queued');
      const tools = msgTools({
        copyKey: `q:${g.id}`,
        retry: g.parts.some(p => isBusy(p.t)) ? null : g.parts[0].t.id,
        cancel: queued.length ? `<button class="linkbtn" data-cancelgroup="${esc(g.id)}">Cancel</button>` : '',
        del: `<button class="linkbtn danger" data-delgroup="${esc(g.id)}">Delete</button>`,
      });
      return `<div class="msg" data-key="m:${esc(g.id)}">
        <div class="q"><div class="q-text">${esc(g.text)}</div></div>
        <div class="q-meta">◎ all hosts · ${esc(g.by || '')} · ${esc(ago(g.t))} ${tools}</div>
        ${groupAnswer(g.parts.sort((x, y) => hostOf(x.a).localeCompare(hostOf(y.a))), g.id, g.merge)}
      </div>`;
    }).join('');
  }

  // A Datacenter message goes to every agent; their answers are folded into ONE reply here. Hosts that had nothing
  // to do with it (the agent marks those notMine) are left out, the "answered by a script" note shows once, and
  // answers that are each a single table with the same columns become one table with a Host column. When more than
  // one host had something to say, one agent's Claude then rewrites the parts as ONE reply (the merge task): that is
  // what is shown, with each host's own answer folded away under it.
  const SCRIPT_FOOT = /\s*\*⚡ Answered by a script[^\n]*\*\s*$/;
  const isTableLine = l => /^\s*\|/.test(l);
  function splitAnswer(a, text) {
    const lines = String(text || '').replace(SCRIPT_FOOT, '').trim().split('\n');
    const head = /^#{1,4}\s/.test(lines[0] || '') ? lines.shift() : '';
    const body = lines.filter(l => l.trim());
    const table = body.length >= 2 && body.every(isTableLine) ? body : null;
    return { head, table, text: [head, ...lines].join('\n').trim() };
  }
  function mergedTable(items) {
    const cols = items[0].s.table[0];
    if (!items.every(x => x.s.table && x.s.table[0] === cols)) return null;
    // "### Containers on pve1 (12)" -> "### Containers on all hosts"
    const a0 = items[0].a;
    const names = [hostOf(a0), a0.report && a0.report.host && a0.report.host.node, a0.name].filter(Boolean);
    let head = items[0].s.head;
    for (const n of names) head = head.split(n).join('all hosts');
    head = head.replace(/\s*\(\d+\)\s*$/, '');
    const rows = items.flatMap(x => x.s.table.slice(2).map(r => `| ${hostOf(x.a)} ${r.trim()}`));
    return [head, '', `| Host ${cols.trim()}`, `|---${items[0].s.table[1].trim()}`, ...rows].join('\n').trim();
  }
  function sumUsage(list) {
    const us = list.map(p => p.t.usage).filter(Boolean);
    if (!us.length) return null;
    if (us.every(u => u.script)) return { script: true };
    const o = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, ms: 0 };
    for (const u of us) if (!u.script) for (const k in o) o[k] += Number(u[k]) || 0;
    return o;
  }
  function groupAnswer(parts, gid, merge = null) {
    const live = parts.filter(p => p.t.status !== 'cancelled');
    if (!live.length) return '<div class="ans pending">✦ Datacenter: cancelled</div>';
    const busy = live.filter(p => isBusy(p.t));
    const done = live.filter(p => !isBusy(p.t));
    const relevant = done.filter(p => !p.t.notMine && (p.t.output || p.t.status === 'failed'));
    const waitLine = busy.length
      ? `<div class="ans-wait">${typing}<span class="muted"> ${esc(busy.map(p => hostOf(p.a)).join(', '))} · ${esc(pendingText(busy[0].a, busy[0].t))}</span></div>` : '';
    if (!relevant.length && busy.length) return `<div class="ans pending">${typing}<span><b>Datacenter</b> · ${esc(pendingText(busy[0].a, busy[0].t))}</span></div>`;
    const mt = merge && merge.t.status !== 'cancelled' ? merge.t : null;
    const mergeOk = mt && mt.status === 'done' && mt.output;
    const merging = mt && isBusy(mt);
    // Still waiting on a host that is online: show one "working" line, not half an answer (an offline host's
    // part runs when it is back, so then what has arrived is shown as before).
    const waiting = busy.some(p => p.a.online) && relevant.length;
    if (merging || mergeOk || waiting) {
      const hosts = relevant.map(p => hostOf(p.a));
      for (const p of relevant) rememberPlan({ ...p.t, agentName: p.a.name });
      const detail = details(`dc:${gid}`, `Each host's answer (${esc(hosts.join(', '))})`, relevant.map(x => `<div class="dc-part${x.t.status === 'failed' ? ' failed' : ''}"><div class="dc-host">${esc(hostOf(x.a))}${x.t.status === 'failed' ? ` ${statusTag('failed')}` : ''}</div>${answer(String(x.t.output || '').replace(SCRIPT_FOOT, '').trim(), x.t.id)}</div>`).join(''), 'dc-detail');
      const used = sumUsage(mt ? [...relevant, merge] : relevant);
      const meta = m => `<div class="ans-meta"><span class="who">✦ Datacenter</span>${m} ${mergeOk ? usageLine(used) : ''}${mergeOk ? `<button class="linkbtn copy" data-copy="a:${esc(gid)}">Copy</button>` : ''}</div>`;
      // Until the one combined answer is there, only a progress line: no host's answer is shown on its own.
      if (waiting && !mergeOk) {
        return `<div class="ans">${meta('')}<div class="ans-wait">${typing}<span class="muted"> ${esc(hosts.join(', '))} answered · waiting for ${esc(busy.map(p => hostOf(p.a)).join(', '))} — ${esc(pendingText(busy[0].a, busy[0].t))}</span></div></div>`;
      }
      if (merging) {
        return `<div class="ans">${meta('')}<div class="ans-wait">${typing}<span class="muted"> Combining the answers from ${esc(hosts.join(' and '))} into one…</span></div></div>`;
      }
      rememberPlan({ ...mt, agentName: 'Datacenter' });
      copyables.set(`a:${gid}`, mt.output);
      return `<div class="ans">${meta(mt.finishedAt ? ` · ${esc(ago(mt.finishedAt))}` : '')}${answer(mt.output, mt.id)}${detail}</div>`;
    }
    let body, copy;
    if (!relevant.length) {
      const why = done.map(p => `- **${hostOf(p.a)}**: ${String(p.t.output || 'nothing to report').replace(SCRIPT_FOOT, '').trim()}`).join('\n');
      copy = `None of the hosts had anything for this.\n\n${why}`;
      body = md(copy);
    } else {
      for (const p of relevant) rememberPlan({ ...p.t, agentName: p.a.name });
      const items = relevant.map(p => ({ ...p, s: splitAnswer(p.a, p.t.output) }));
      const merged = items.length > 1 && items.every(x => x.s.table) ? mergedTable(items) : null;
      if (merged) {
        copy = merged;
        body = md(merged);
      } else if (items.length === 1) {
        copy = items[0].s.text;
        body = answer(items[0].s.text, items[0].t.id);
      } else {
        copy = items.map(x => `## ${hostOf(x.a)}\n${x.s.text}`).join('\n\n');
        body = items.map(x => `<div class="dc-part${x.t.status === 'failed' ? ' failed' : ''}"><div class="dc-host">${esc(hostOf(x.a))}${x.t.status === 'failed' ? ` ${statusTag('failed')}` : ''}</div>${answer(x.s.text, x.t.id)}</div>`).join('');
      }
    }
    copyables.set(`a:${gid}`, copy);
    const anyScript = relevant.some(p => p.t.usage && p.t.usage.script);
    const from = relevant.length && relevant.length < live.length ? ` · from ${relevant.map(p => hostOf(p.a)).join(', ')}` : '';
    const last = Math.max(0, ...done.map(p => p.t.finishedAt || 0));
    const failed = relevant.length === 1 && relevant[0].t.status === 'failed';
    const meta = `<div class="ans-meta"><span class="who">✦ Datacenter</span>${esc(from)}${last && !busy.length ? ` · ${esc(ago(last))}` : ''}${failed ? ` ${statusTag('failed')}` : ''} ${usageLine(sumUsage(relevant))}
      <button class="linkbtn copy" data-copy="a:${esc(gid)}">Copy</button></div>`;
    const foot = anyScript && !busy.length ? md(SCRIPT_NOTE_MD) : '';
    return `<div class="ans${failed ? ' failed' : ''}">${meta}${body}${foot}${waitLine}</div>`;
  }
  const SCRIPT_NOTE_MD = '*⚡ Answered by a script from live data — no Claude tokens used. Start a message with `/ai` to ask Claude instead.*';

  const statusTag = s => tag(s === 'done' ? 'up' : s === 'failed' ? 'down' : s === 'cancelled' ? '' : 'restart', s);

  // How much Claude the agents used (from each run's own token report).
  function usageSum(list, key) {
    const o = { runs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, scripted: 0 };
    for (const a of list) { const u = a.report && a.report.usage && a.report.usage[key]; if (u) for (const k in o) o[k] += u[k] || 0; }
    return o;
  }
  function usagePanel(list) {
    const today = usageSum(list, 'today'), week = usageSum(list, 'week'), month = usageSum(list, 'month');
    const days = new Map();
    for (const a of list) for (const [d, v] of Object.entries((a.report && a.report.usage && a.report.usage.daily) || {})) {
      const cur = days.get(d) || { tokens: 0, cost: 0, runs: 0 };
      cur.tokens += usageTotal(v); cur.cost += v.cost || 0; cur.runs += v.runs || 0;
      days.set(d, cur);
    }
    const keys = [];
    for (let i = 29; i >= 0; i--) keys.push(new Date(Date.now() - i * 86400e3).toLocaleDateString('en-CA'));
    const max = Math.max(1, ...keys.map(k => (days.get(k) || {}).tokens || 0));
    const bars = keys.map(k => { const v = days.get(k) || { tokens: 0, cost: 0, runs: 0 }; return `<span style="height:${Math.max(2, (v.tokens / max) * 100)}%" class="${v.tokens ? '' : 'none'}" title="${esc(`${k}: ${kTok(v.tokens)} tokens · ${v.runs} run(s) · $${v.cost.toFixed(2)}`)}"></span>`; }).join('');
    const recent = [];
    for (const a of list) for (const r of ((a.report && a.report.usage && a.report.usage.recent) || [])) recent.push({ ...r, agent: a.name });
    recent.sort((x, y) => y.t - x.t);
    const tile = (label, u) => `<div class="kpi"><div class="kpi-k">${label}</div><div class="kpi-v">${kTok(usageTotal(u))}</div><div class="kpi-s">${u.runs} Claude run${u.runs === 1 ? '' : 's'} · ≈ $${u.cost.toFixed(2)} at API prices${u.scripted ? ` · <span class="pct-good">⚡ ${u.scripted} answered by scripts</span>` : ''}</div></div>`;
    return `<div class="usage">
      <div class="kpis">${tile('Today', today)}${tile('Last 7 days', week)}${tile('Last 30 days', month)}</div>
      <div><div class="usage-bars">${bars}</div><div class="bars-legend"><span>30 days ago</span><span>Today</span></div></div>
      <p class="hint">Tokens used for answers, auto-fixes and nightly update reviews. This counts against your Claude plan's limits; your plan's overall usage is on claude.ai → Settings → Usage.</p>
      ${recent.length ? `<div class="table-wrap"><table class="mini"><tbody>${recent.slice(0, 25).map(r => `<tr><td class="muted">${esc(ago(r.t))}</td><td>${esc(r.agent)}</td><td>${tag(r.kind === 'review' ? '' : r.kind === 'autofix' ? 'restart' : 'up', r.kind || 'task')}</td><td class="wrap">${esc(r.label || '')}</td><td class="num">${kTok(usageTotal(r))}</td><td class="num">$${Number(r.cost || 0).toFixed(2)}</td></tr>`).join('')}</tbody></table></div>` : ''}
    </div>`;
  }

  // ------------------------------------------------------------ Logs
  // Agent log lines are { t, p (process: report, update, task, ...), l (info/warn/error), m }.
  const runTag = l => tag(l === 'error' ? 'down' : l === 'warn' ? 'restart' : 'up', l === 'error' ? 'problems' : l === 'warn' ? 'warnings' : 'ok');
  const sameDay = t => new Date(t).toDateString() === new Date().toDateString();
  const fmtClock = t => new Date(t).toLocaleString(undefined, sameDay(t)
    ? { hour: '2-digit', minute: '2-digit', second: '2-digit' }
    : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  function logBox(lines, key, { host = false, proc = true, empty: none = 'No log lines yet.' } = {}) {
    const rows = lines.map(l => `<div class="ll ${l.l || 'info'}"><time>${esc(fmtClock(l.t))}</time>${host ? `<span class="lh">${esc(l.host || '')}</span>` : ''}${proc && l.p ? `<span class="lp">${esc(l.p)}</span>` : ''}<span class="lm">${esc(l.m)}</span></div>`).join('');
    return `<div class="logbox" data-logbox="${esc(key)}">${rows || `<div class="ll muted">${esc(none)}</div>`}</div>`;
  }
  const logPlain = (lines, host = false) => lines.map(l => `${new Date(l.t).toISOString().replace('T', ' ').slice(0, 19)}  ${host && l.host ? `${l.host}  ` : ''}${l.p ? `[${l.p}] ` : ''}${l.l && l.l !== 'info' ? `${l.l.toUpperCase()}: ` : ''}${l.m}`).join('\n');

  async function loadLogs() {
    if (st.logsLoading) return;
    st.logsLoading = true;
    try {
      const ag = agents().filter(a => a.report);
      await Promise.all(ag.map(async a => { st.logLines[a.name] = (await api(`api/infra/${encodeURIComponent(a.name)}/logs`)).lines || []; }));
      st.logsAt = Date.now(); st.logErr = null;
    } catch (err) { st.logErr = err.message; st.logsAt = Date.now(); } finally { st.logsLoading = false; }
  }

  // Activity history kept by the dashboard (survives restarts; reports only carry the newest events).
  async function loadEvents() {
    if (st.evLoading) return;
    st.evLoading = true;
    try {
      const ag = agents().filter(a => a.report);
      await Promise.all(ag.map(async a => { st.evLines[a.name] = (await api(`api/infra/${encodeURIComponent(a.name)}/events`)).events || []; }));
    } catch { /* older server: Activity falls back to the events in the reports */ } finally { st.evAt = Date.now(); st.evLoading = false; }
  }

  function runRows(list) {
    return list.map(({ a, r }) => `<tr><td>${esc(fmtDate(r.t))}</td><td>${esc(r.target === 'pbs' ? pbsNameOf(a) : hostOf(a))}</td><td class="wrap"><b>${esc(r.title)}</b>${r.summary ? `<div class="muted small">${esc(r.summary)}</div>` : ''}</td>
      <td>${runTag(r.level)}</td><td class="num">${r.kind === 'run' ? `${r.done}/${r.total}` : ''}</td><td class="num">${r.end && r.t ? esc(duration((r.end - r.t) / 1000)) : '—'}</td>
      <td class="row-actions">${r.lines ? `<button class="btn small" data-runlog="${esc(r.id)}" data-agent="${esc(a.name)}">View log</button>` : '<span class="muted small">not kept</span>'}</td></tr>`).join('');
  }

  function viewLogs() {
    const ag = agents().filter(a => a.report);
    const f = st.logf;
    if (f.agent && !ag.some(a => a.name === f.agent)) f.agent = '';
    const sel = f.agent ? ag.filter(a => a.name === f.agent) : ag;
    if (!st.logsAt && !st.logsLoading) loadLogs().then(rerender);
    let lines = [];
    for (const a of sel) for (const l of (st.logLines[a.name] || [])) lines.push({ ...l, host: hostOf(a) });
    lines.sort((x, y) => x.t - y.t);
    const total = lines.length;
    if (f.level) lines = lines.filter(l => l.l !== 'info');
    if (f.q) { const q = f.q.toLowerCase(); lines = lines.filter(l => `${l.m} ${l.p}`.toLowerCase().includes(q)); }
    lines = lines.slice(-1500);
    const old = sel.filter(a => !verGte(a.report.agentVersion, '1.9.0'));
    const runs = [];
    for (const a of sel) for (const r of (a.runs || [])) runs.push({ a, r });
    runs.sort((x, y) => (y.r.t || 0) - (x.r.t || 0));
    const running = sel.flatMap(a => progsOf(a).map(p => ({ a, p })));
    return `${pageHead('Logs', 'What the agents are doing: every update run step by step (including apt output), one-click actions, answers, auto-fixes and errors.')}
      <div class="toolbar">
        <div class="seg" data-logf="agent">${[['', 'All hosts'], ...ag.map(a => [a.name, hostOf(a)])].map(([v, l]) => `<button class="${f.agent === v ? 'on' : ''}" data-val="${esc(v)}">${esc(l)}</button>`).join('')}</div>
        <div class="seg" data-logf="level">${[['', 'Everything'], ['problems', 'Warnings & errors']].map(([v, l]) => `<button class="${f.level === v ? 'on' : ''}" data-val="${v}">${l}</button>`).join('')}</div>
        <input type="search" class="search" data-logq placeholder="Search the log…" aria-label="Search the log" value="${esc(f.q)}">
      </div>
      ${old.length ? `<p class="hint">${esc(old.map(a => `${hostOf(a)} (agent ${a.report.agentVersion || '?'})`).join(', '))}: logs need agent 1.9 — re-run install.sh on that connector.</p>` : ''}
      ${running.map(({ a, p }) => `<div class="card pad"><div class="att-head"><h3><span class="spin"></span> Live: ${esc(p.title || `update on ${hostOf(a)}`)}</h3><a href="#updates">Progress →</a></div>${logBox(p.log || [], `live:${a.name}${p.kind === 'host' ? ':host' : ''}`, { proc: false })}</div>`).join('')}
      <h3 class="sec-title">Update runs</h3>
      <div class="card table-card"><div class="table-wrap"><table class="ctable ct-runs">
        <thead><tr><th>Started</th><th>Host</th><th>What</th><th>Result</th><th>Done</th><th>Took</th><th></th></tr></thead>
        <tbody>${runRows(runs) || '<tr><td colspan="7" class="muted">No update runs logged yet. They appear here after the next update (agent 1.9+).</td></tr>'}</tbody></table></div></div>
      <h3 class="sec-title">Agent log</h3>
      <div class="card pad log-card">
        <div class="att-head"><span class="muted">${st.logErr ? `<span class="pct-bad">${esc(st.logErr)}</span>` : `${lines.length}${lines.length !== total ? ` of ${total}` : ''} line${total === 1 ? '' : 's'} · newest at the bottom · refreshes every 5 s`}</span>
          <span><button class="linkbtn" data-logcopy>Copy</button> · <button class="linkbtn" data-logdl>Download</button></span></div>
        ${logBox(lines, 'agent', { host: sel.length > 1, empty: st.logsAt ? 'Nothing logged yet.' : 'Loading…' })}
      </div>`;
  }

  // ---- log viewer dialog
  let dlgText = '', dlgName = 'log.txt';
  function openLogDialog(title, sub, html, text, name) {
    $('#logTitle').textContent = title;
    $('#logSub').textContent = sub || '';
    $('#logBody').innerHTML = html;
    dlgText = text; dlgName = name || 'log.txt';
    const d = $('#logDialog');
    if (!d.open) d.showModal();
    const box = $('#logBody .logbox, #logBody pre');
    if (box) box.scrollTop = box.scrollHeight;
  }
  function download(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  // (runs before app.js defines $, so plain DOM calls here)
  document.getElementById('logCopy').addEventListener('click', async () => { await copyText(dlgText); toast('Copied'); });
  document.getElementById('logDownload').addEventListener('click', () => download(dlgName, dlgText));

  // ------------------------------------------------------------ Activity
  function viewActivity() {
    const f = st.filters;
    const items = [];
    if (!st.evAt && !st.evLoading) loadEvents().then(rerender);
    for (const a of agents()) {
      const r = a.report || {};
      const seen = new Set();
      for (const e of [...(st.evLines[a.name] || []), ...(r.events || [])]) {
        if (e.id && seen.has(e.id)) continue;
        if (e.id) seen.add(e.id);
        items.push({ t: e.t, level: e.level, host: hostOf(a), msg: e.msg });
      }
      for (const u of (r.updateRuns || [])) items.push({ t: u.t, level: u.level, host: hostOf(a), msg: `Update run: ${u.summary}` });
    }
    let list = items.sort((x, y) => y.t - x.t);
    if (f.ahost) list = list.filter(i => i.host === f.ahost);
    if (f.level) list = list.filter(i => (f.level === 'problems' ? i.level !== 'info' : true));
    const shown = list.slice(0, st.actLimit);
    const li = shown.map(i => `<li><time>${esc(fmtDate(i.t))}</time>${levelTag(i.level)}<span><b>${esc(i.host)}</b> <span class="pre-line">${esc(i.msg)}</span></span></li>`).join('');
    return `${pageHead('Activity', 'Everything the agents did or noticed: restarts, updates, rollbacks, approvals, backup failures.')}
      <div class="toolbar">${hostFilter('ahost')}
        <div class="seg" data-filter="level">${[['', 'Everything'], ['problems', 'Warnings & errors']].map(([v, l]) => `<button class="${f.level === v ? 'on' : ''}" data-val="${v}">${l}</button>`).join('')}</div></div>
      <div class="card pad">${li ? `<ul class="events">${li}</ul>` : '<p class="muted">Nothing yet.</p>'}
        ${list.length > shown.length ? `<div class="center more-row"><button class="btn small" data-actmore>Show older (${list.length - shown.length} more)</button></div>` : list.length ? `<p class="muted center small">${list.length} entries · kept for 30 days</p>` : ''}</div>`;
  }

  // ------------------------------------------------------------ navigation & render
  function currentView(d) {
    const v = (location.hash || '').replace(/^#\/?/, '').split('?')[0];   // #schedule?kind=... keeps its filters after "?"

    if (!enabled(d)) return 'uptime';
    return VIEWS.includes(v) ? v : 'overview';
  }

  function badges(d) {
    if (!enabled(d)) return;
    const att = attention(d);
    const set = (k, n, cls = '') => { const el = $(`[data-badge="${k}"]`); if (el) { el.textContent = n ? String(n) : ''; el.className = `nb ${n ? cls : ''}`; } };
    set('overview', att.filter(i => i.level === 'err').length, 'bad');
    set('containers', [...containers(), ...vms()].filter(c => c.onboot && c.status !== 'running').length, 'bad');
    set('updates', agents().reduce((n, a) => n + ((a.report && a.report.pending) || []).filter(p => !a.decisions[p.id]).length, 0), 'warn');
    set('backups', att.filter(i => i.view === 'backups').length, 'warn');
    set('uptime', ((d.monitors || []).filter(m => m.status === 'down').length) + services().filter(s => s.status === 'down' && !s.stale).length + coreServers().filter(c => c.status === 'down' || c.status === 'degraded').length, 'bad');
    const wa = wmAttention(st.wm);
    set('webmanager', wa.filter(i => i.level !== 'info').length, wa.some(i => i.level === 'error') ? 'bad' : 'warn');
    // Runners the scheduler parked are fine (not offline): count them only when the scheduler isn't running jobs.
    const ciEx = (st.ci && st.ci.extra) || {};
    const ciParking = ciEx.enabled && ciEx.broker && ciEx.broker.online && !ciEx.broker.fallback;
    // With no always-on runners, a scheduler that can't reach the runner machine means no CI at all: flag it.
    const ciOff = !(st.ci && st.ci.enabled) || ciParking ? 0
      : (st.ci.runners || []).filter(r => r.status !== 'online' && !/^jit-/.test(r.name)).length || (ciEx.enabled ? 1 : 0);
    set('ci', ciOff, 'bad');
    const sp = serverProblems();
    set('servers', sp.filter(i => i.level !== 'info').length, sp.some(i => i.level === 'err') ? 'bad' : 'warn');
    const unread = unreadCount();
    set('ask', unread || agents().reduce((n, a) => n + (a.tasks || []).filter(t => !t.action && isBusy(t)).length, 0), unread ? 'new' : '');
    const errs = att.filter(i => i.level === 'err').length;
    const hs = $('#headStatus');
    hs.hidden = false;
    hs.className = `head-status ${errs ? 'bad' : att.length ? 'warn' : 'ok'}`;
    hs.textContent = errs ? `${errs} problem${errs > 1 ? 's' : ''}` : att.length ? `${att.length} to check` : 'all good';
    document.title = `${errs ? `(${errs}) ` : ''}${d.title}`;
  }

  function render(d) {
    const on = enabled(d);
    const view = currentView(d);
    $('#sidenav').hidden = !on;
    const wmLink = $('#sidenav a[data-view="webmanager"]');
    if (wmLink) wmLink.hidden = !wmOn();
    document.body.classList.toggle('with-nav', on);
    if (d && d.locked) { $$('.view').forEach(v => { v.hidden = true; }); return; }
    $$('.view').forEach(v => { v.hidden = v.dataset.view !== view; });
    $$('#sidenav a').forEach(a => a.classList.toggle('active', a.dataset.view === view));
    if (!on) { $('#v-services').innerHTML = ''; return; }
    if (!st.data) {
      const el = $(`#v-${view}`);
      if (el) morph(el, st.error ? empty(`Could not load the agents' data: ${st.error}`) : '<div class="card empty loading"><span class="spin"></span><p class="muted">Loading…</p></div>');
      if (!st.loading) { st.loading = true; load(d).then(() => { st.loading = false; if (st.data) render(d); }); }
      return;
    }
    badges(d);
    const target = view === 'uptime' ? $('#v-services') : $(`#v-${view}`);
    if (selectingIn(target)) return;
    const fn = { overview: viewOverview, containers: viewContainers, updates: viewUpdates, backups: viewBackups, schedule: viewSchedule, ask: viewAsk, activity: viewActivity, uptime: viewServices, logs: viewLogs, servers: viewServers, webmanager: viewWebManager, ci: viewCi }[view];
    // Log boxes stay scrolled to the newest line unless you scrolled up to read.
    const boxes = new Map($$('.logbox', target).map(b => [b.dataset.logbox, b.scrollHeight - b.scrollTop - b.clientHeight < 30]));
    // Chat: stay pinned to the newest message unless you scrolled up to read.
    const cv = view === 'ask' && $('.convo', target);
    const pin = !cv || st.stickBottom || cv.scrollHeight - cv.scrollTop - cv.clientHeight < 60 || cv.dataset.convo !== (st.askChat || '');
    morph(target, fn(d));
    observeTimelines();
    for (const b of $$('.logbox', target)) if (boxes.get(b.dataset.logbox) !== false) b.scrollTop = b.scrollHeight;
    if (view === 'ask') {
      const nv = $('.ask-main .convo', target);
      if (nv && pin) nv.scrollTop = nv.scrollHeight;
      st.stickBottom = false;
      fitComposer();
    }
  }

  const rerender = () => state.data && render(state.data);

  // ------------------------------------------------------------ events
  window.addEventListener('hashchange', () => { rerender(); window.scrollTo(0, 0); });

  // While an agent is working on something, refresh every 3 s so answers and progress show up quickly.
  const anyBusy = () => agents().some(a => progsOf(a).some(p => !progStale(p)) || (a.tasks || []).some(isBusy));
  setInterval(async () => {
    const d = typeof state !== 'undefined' && state.data;
    if (!enabled(d) || document.hidden || document.querySelector('dialog[open]') || st.loading || !anyBusy()) return;
    st.loading = true;
    try { await load(d); } finally { st.loading = false; }
    rerender();
  }, 3000);

  // The Logs page tails the agent logs.
  setInterval(async () => {
    const d = typeof state !== 'undefined' && state.data;
    if (!enabled(d) || document.hidden || document.querySelector('dialog[open]')) return;
    const v = currentView(d);
    if (v === 'logs' && Date.now() - st.logsAt >= 4500) { await loadLogs(); rerender(); }
    if (v === 'activity' && Date.now() - st.evAt >= 20000) { await loadEvents(); rerender(); }
    if (v === 'servers' && Date.now() - st.serversAt >= 4500) { await loadServers(); rerender(); }
    if (v === 'schedule' && Date.now() - st.schedAt >= 30000 && !st.schedLoading) { st.schedLoading = true; try { await loadSched(); } finally { st.schedLoading = false; } rerender(); }
  }, 5000);

  document.addEventListener('toggle', e => {
    const el = e.target;
    if (!(el instanceof HTMLDetailsElement) || !el.dataset.key) return;
    if (el.open) st.open.add(el.dataset.key); else st.open.delete(el.dataset.key);
  }, true);

  document.addEventListener('change', e => {
    const cb = e.target.closest && e.target.closest('input[data-pkg]');
    if (!cb) return;
    const key = cb.closest('[data-sel]').dataset.sel;
    const set = st.sel.get(key) || new Set();
    if (cb.checked) set.add(cb.dataset.pkg); else set.delete(cb.dataset.pkg);
    st.sel.set(key, set);
    rerender();
  });

  function fitComposer(ta = $('.composer textarea')) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight + 2, 220)}px`;
  }

  function planInput(t) {
    const d = draftPlan();
    if (!d) return false;
    const k = t.dataset.pf;
    const g = d.guests;
    if (k === 'all') {
      const ticked = (bplan().guests || []).map(x => x.vmid).filter(v => (g.all ? !(g.exclude || []).includes(v) : (g.vmids || []).includes(v)));
      const all = (bplan().guests || []).map(x => x.vmid);
      d.guests = t.value === '1' ? { all: true, exclude: all.filter(v => !ticked.includes(v)) } : { all: false, vmids: ticked };
    } else if (k === 'guest') {
      const v = Number(t.dataset.vmid);
      if (g.all) g.exclude = t.checked ? (g.exclude || []).filter(x => x !== v) : [...new Set([...(g.exclude || []), v])];
      else g.vmids = t.checked ? [...new Set([...(g.vmids || []), v])] : (g.vmids || []).filter(x => x !== v);
    } else if (k === 'storage' || k === 'mode') d[k] = t.value;
    else if (k === 'kind') d.frequency = t.value === 'times' ? { kind: 'times', times: d.frequency.times || ['01:00'] } : { kind: 'every', hours: d.frequency.hours || 2, minute: d.frequency.minute || 0 };
    else if (k === 'hours') d.frequency.hours = Number(t.value);
    else if (k === 'minute') d.frequency.minute = t.value === '' ? 0 : Number(t.value);
    else if (k === 'times') d.frequency.times = t.value.split(/[\s,]+/).filter(Boolean);
    else if (k === 'keepoff') d.retention = t.checked ? null : (d.retention || { keepLast: 12, keepDaily: 14, keepWeekly: 8, keepMonthly: 6 });
    else if (k === 'keep') { d.retention ||= {}; if (t.value === '') delete d.retention[t.dataset.k]; else d.retention[t.dataset.k] = Number(t.value); }
    else if (k === 'pre') d.preUpdateBackup = t.checked;
    else if (k === 'pbstime') {
      d.pbsTimes = { ...(d.pbsTimes || {}) };
      if (t.value) d.pbsTimes[t.dataset.key] = t.value.slice(0, 5); else delete d.pbsTimes[t.dataset.key];
      if (!Object.keys(d.pbsTimes).length) delete d.pbsTimes;
    } else return false;
    planDirty = true;
    return true;
  }
  document.addEventListener('change', e => {
    const t = e.target;
    if (t.matches && t.matches('[data-schhost]')) { setSchedFilters({ host: t.value }); return; }
    if (t.matches && t.matches('[data-schsortsel]')) { try { localStorage.setItem(SCHED_SORT_KEY, JSON.stringify({ key: t.value, dir: 'asc' })); } catch { /* storage off */ } rerender(); return; }
    if (t.matches && t.matches('input[data-schtoggle]')) { setSchedFilters({ [t.dataset.schtoggle]: t.checked }); return; }
    if (t.matches && t.matches('[data-pf]') && !['minute', 'times', 'keep'].includes(t.dataset.pf) && planInput(t)) rerender();
  });

  document.addEventListener('input', e => {
    const t = e.target;
    if (t.matches && t.matches('[data-schq]')) { setSchedFilters({ q: t.value }); return; }
    if (t.matches && t.matches('[data-pf]') && ['minute', 'times', 'keep'].includes(t.dataset.pf)) { if (planInput(t)) rerender(); return; }
    if (t.matches && t.matches('[data-filter-input]')) { st.filters[t.dataset.filterInput] = t.value; rerender(); return; }
    if (t.matches && t.matches('[data-askq]')) { st.askQ = t.value; rerender(); return; }
    if (t.matches && t.matches('[data-logq]')) { st.logf.q = t.value; rerender(); return; }
    const form = t.closest && t.closest('.ask-form');
    if (form) {
      st.drafts[form.dataset.draft] = t.value;
      if (t.value) t.dataset.dirty = '1'; else delete t.dataset.dirty;
      fitComposer(t);
    }
  });

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const ta = document.createElement('textarea'); ta.value = text; document.body.append(ta); ta.select();
      document.execCommand('copy'); ta.remove();
    }
  }

  function focusComposer() {
    setTimeout(() => { const ta = $('.composer textarea'); if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); fitComposer(ta); } }, 40);
  }

  async function sendMessage(agent, chatId, text) {
    const r = await api(`api/infra/${encodeURIComponent(agent)}/tasks`, { method: 'POST', body: { text, ...(chatId ? { chat: chatId } : {}) } });
    const id = agent === '_all' ? (r.tasks && r.tasks[0] && r.tasks[0].chat) : r.chat;
    if (id) st.askChat = id;
    st.askPane = 'chat';
    st.stickBottom = true;
    return r;
  }

  const ACT_TEXT = {
    start: n => [`Start ${n}?`, ''],
    shutdown: n => [`Shut down ${n}?`, 'Its services stop until you start it again.'],
    reboot: n => [`Reboot ${n}?`, 'Its services are briefly unavailable.'],
    snapshot: n => [`Take a snapshot of ${n}?`, ''],
    backup: n => [`Back up ${n} now?`, 'Runs a backup to the backup storage of its job.'],
    check: n => [`Check ${n} for updates?`, 'Refreshes its package list. Nothing is installed.'],
    update: n => [`Install all updates on ${n}?`, 'A snapshot is taken first, and it rolls back automatically if services break.'],
    'update-security': n => [`Install only the security updates on ${n}?`, 'A snapshot is taken first, and it rolls back automatically if services break. Other updates stay pending.'],
    'update-all': n => [`Run the nightly update on ${n} now?`, 'Every container is snapshotted, updated and checked one by one, following this host\'s nightly setting.'],
    'update-all-security': n => [`Install security updates on every container on ${n}?`, 'Each container is snapshotted, gets only its security updates, and is checked one by one.'],
    'check-updates': n => [`Check ${n} for host package updates?`, ''],
    'check-pbs-updates': n => [`Check backup server ${n} for package updates?`, 'Nothing is installed: updates wait for your approval.'],
    'pbs-update-all': n => [`Install all updates on backup server ${n} now?`, 'Runs apt full-upgrade on the backup server (keeping config files), after any running backup or restore finishes. It does not reboot: a needed reboot waits for your approval.'],
    'pbs-update-security': n => [`Install only the security updates on backup server ${n}?`, 'Waits for any running backup or restore to finish. Other updates stay pending; a needed reboot waits for your approval.'],
  };
  const ACT_OK = { update: 'Update', 'update-security': 'Install', 'update-all': 'Run now', 'update-all-security': 'Install', 'pbs-update-all': 'Update', 'pbs-update-security': 'Install', shutdown: 'Shut down', reboot: 'Reboot' };

  document.addEventListener('click', async e => {
    const sk = e.target.closest('[data-schkind]');
    if (sk) {
      const k = sk.dataset.schkind, f = schedFilters();
      setSchedFilters({ kinds: !k ? [] : f.kinds.includes(k) ? f.kinds.filter(x => x !== k) : [...f.kinds, k] });
      return;
    }
    const ss = e.target.closest('[data-schsort]');
    if (ss) { setSchedSort(ss.dataset.schsort); return; }
    if (e.target.closest('button[data-schtoggle]')) { const k = e.target.closest('button[data-schtoggle]').dataset.schtoggle; setSchedFilters({ [k]: !schedFilters()[k] }); return; }
    if (e.target.closest('[data-schall]')) { st.schedAll = true; rerender(); return; }
    const sseg = e.target.closest('[data-schrange] button, [data-schgroup] button, [data-schtz] button');
    if (sseg) {
      const wrap = sseg.closest('.seg');
      const k = wrap.hasAttribute('data-schrange') ? 'range' : wrap.hasAttribute('data-schgroup') ? 'group' : 'tz';
      setSchedFilters({ [k]: sseg.dataset.val });
      return;
    }
    const srow = e.target.closest('[data-schrow]');
    if (srow && !e.target.closest('a, button, input, select, .sch-detail')) {
      const id = srow.dataset.schrow;
      if (st.schedOpen.has(id)) st.schedOpen.delete(id); else st.schedOpen.add(id);
      // a timeline row opens the job in the list below
      if (srow.classList.contains('tl-row')) setTimeout(() => { const el = $(`.sch-table [data-schrow="${CSS.escape(id)}"], .sch-cards [data-schrow="${CSS.escape(id)}"]`); if (el && el.offsetParent) el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 60);
      rerender();
      return;
    }
    if (e.target.closest('[data-plan-jump]')) { e.preventDefault(); const c = document.getElementById('backup-plan'); if (c) c.scrollIntoView({ behavior: 'smooth' }); return; }
    const pa = e.target.closest('[data-plan-act]');
    if (pa) {
      const act = pa.dataset.planAct;
      try {
        if (act === 'save') {
          st.data.backupPlan = await api('api/backup-plan', { method: 'PUT', body: { plan: draftPlan() } });
          planDirty = false; planDraft = null;
          toast('Backup plan saved' + (st.data.backupPlan.enabled ? ': the agent applies it within 5 minutes' : ' (it is off: nothing changes until you turn it on)'));
        } else if (act === 'on' || act === 'off') {
          const pv = (bplan().status || {}).preview || {};
          const ok = await uiConfirm(act === 'on' ? 'Let Homelab Status run the backups?' : 'Turn the backup plan off?',
            act === 'on' ? `The agent that manages the backup server creates ${(pv.jobs || []).map(j => j.id).join(', ') || 'the managed jobs'} and then disables (not deletes) ${(pv.wouldReplace || []).join(', ') || 'none of your jobs'}. Turn off undoes exactly that.`
              : 'Your disabled jobs are enabled again first, then the managed jobs are removed. Jobs it did not create are never touched.',
            { ok: act === 'on' ? 'Turn on' : 'Turn off', danger: act === 'off' });
          if (!ok) return;
          st.data.backupPlan = await api('api/backup-plan/state', { method: 'POST', body: { enabled: act === 'on' } });
          toast(act === 'on' ? 'Backup plan on: the agent sets up the jobs within 5 minutes' : 'Backup plan off: your jobs come back within 5 minutes');
        } else if (act === 'overwrite') {
          if (!await uiConfirm(`Overwrite ${pa.dataset.job} with the plan?`, 'The changes made to it in Proxmox are replaced by the plan\'s settings.', { ok: 'Overwrite', danger: true })) return;
          st.data.backupPlan = await api('api/backup-plan/overwrite', { method: 'POST', body: { job: pa.dataset.job } });
          toast('The agent puts the plan back on that job within 5 minutes');
        }
        rerender();
      } catch (err) { toast(err.message, true); }
      return;
    }
    const seg = e.target.closest('.seg button');
    if (seg) {
      const wrap = seg.closest('.seg');
      const val = seg.dataset.val;
      if (wrap.dataset.pbspolicy) {
        const agent = wrap.dataset.pbspolicy;
        const a = agents().find(x => x.name === agent);
        const ph = (a && a.report && a.report.pbsHost) || {};
        const cur = (a && a.policy && a.policy.pbs) || ph.policy || 'ask';
        if (cur === val) return;
        try {
          await api(`api/infra/${encodeURIComponent(agent)}/policy`, { method: 'POST', body: { pbs: val } });
          toast(val === 'security' ? `${ph.name || 'Backup server'}: nightly run installs security updates` : `${ph.name || 'Backup server'}: updates wait for your approval`);
          await load(state.data); rerender();
        } catch (err) { toast(err.message, true); }
        return;
      }
      if (wrap.dataset.policy) {
        const agent = wrap.dataset.policy;
        const securityOnly = val === 'security';
        const a = agents().find(x => x.name === agent);
        const cur = a && (a.policy ? a.policy.securityOnly : Boolean(a.report && a.report.schedule && a.report.schedule.securityOnly));
        if (cur === securityOnly) return;
        try {
          await api(`api/infra/${encodeURIComponent(agent)}/policy`, { method: 'POST', body: { securityOnly } });
          toast(securityOnly ? `${hostOf(a || { name: agent })}: nightly run installs security updates only` : `${hostOf(a || { name: agent })}: nightly run installs everything low-risk`);
          await load(state.data); rerender();
        } catch (err) { toast(err.message, true); }
        return;
      }
      if (wrap.dataset.logf) { st.logf[wrap.dataset.logf] = val; if (wrap.dataset.logf === 'agent') loadLogs().then(rerender); }
      if (wrap.dataset.filter !== undefined) st.filters[wrap.dataset.filter] = val;
      if (wrap.hasAttribute('data-askfilter')) st.askFilter = val;
      if (wrap.hasAttribute('data-askto')) { st.askTo = val; rerender(); focusComposer(); return; }
      rerender();
      return;
    }
    const ciCt = e.target.closest('[data-ci-ct]');
    if (ciCt) {
      // Local CI → the runner container's row in CTs & VMs, opened.
      const id = ciCt.dataset.ciCt;
      st.expanded.add(id);
      Object.assign(st.filters, { host: '', status: '', q: '' });
      location.hash = '#containers';
      setTimeout(() => { const r = document.querySelector(`tr.crow[data-ct="${CSS.escape(id)}"]`); if (r) { r.scrollIntoView({ block: 'center' }); r.focus({ preventScroll: true }); } }, 60);
      return;
    }
    const row = e.target.closest('tr.crow');
    if (row && !e.target.closest('button, a, input')) { const id = row.dataset.ct; if (st.expanded.has(id)) st.expanded.delete(id); else st.expanded.add(id); rerender(); return; }

    // ---- Ask agents
    const ask = e.target.closest('[data-ask]');
    if (ask) {
      st.askChat = 'new'; st.askTo = ask.dataset.ask; st.askPane = 'chat';
      st.drafts.new = ask.dataset.prefill;
      location.hash = '#ask';
      focusComposer();
      return;
    }
    if (e.target.closest('[data-newchat]')) { st.askChat = 'new'; st.askPane = 'chat'; rerender(); focusComposer(); return; }
    if (e.target.closest('[data-askback]')) { st.askPane = 'list'; rerender(); return; }
    const item = e.target.closest('.chat-item');
    if (item) { st.askChat = item.dataset.chat; st.askPane = 'chat'; st.stickBottom = true; rerender(); return; }
    const sugg = e.target.closest('[data-sugg]');
    if (sugg) { st.drafts.new = sugg.dataset.sugg; rerender(); focusComposer(); return; }
    const copy = e.target.closest('[data-copy]');
    if (copy) { await copyText(copyables.get(copy.dataset.copy) || ''); toast('Copied'); return; }
    const rl = e.target.closest('[data-runlog]');
    if (rl) {
      try {
        const a = agents().find(x => x.name === rl.dataset.agent);
        const r = await api(`api/infra/${encodeURIComponent(rl.dataset.agent)}/runs/${rl.dataset.runlog}`);
        const lines = r.log || [];
        openLogDialog(r.title, `${a ? hostOf(a) : rl.dataset.agent} · ${fmtDate(r.t)}${r.end ? ` · took ${duration((r.end - r.t) / 1000)}` : ''}${r.summary ? ` · ${r.summary}` : ''}`,
          logBox(lines, 'dialog', { proc: false }), logPlain(lines), `update-${rl.dataset.agent}-${new Date(r.t).toISOString().slice(0, 16).replace('T', '-').replace(':', '')}.log`);
      } catch (err) { toast(err.message, true); }
      return;
    }
    const vo = e.target.closest('[data-viewout]');
    if (vo) {
      const text = copyables.get(`o:${vo.dataset.viewout}`) || '';
      openLogDialog(vo.dataset.title || 'Output', '', `<pre class="ld-pre">${esc(text)}</pre>`, text, `action-${vo.dataset.viewout}.log`);
      return;
    }
    if (e.target.closest('[data-actmore]')) { st.actLimit += 300; rerender(); return; }
    if (e.target.closest('[data-logcopy], [data-logdl]')) {
      const sel = st.logf.agent ? agents().filter(a => a.name === st.logf.agent) : agents();
      const lines = [];
      for (const a of sel) for (const l of (st.logLines[a.name] || [])) lines.push({ ...l, host: hostOf(a) });
      lines.sort((x, y) => x.t - y.t);
      const text = logPlain(lines, sel.length > 1);
      if (e.target.closest('[data-logcopy]')) { await copyText(text); toast('Copied'); } else download(`agent-log-${new Date().toISOString().slice(0, 10)}.txt`, text);
      return;
    }
    const cp = e.target.closest('[data-copy-plan]');
    if (cp) { await copyText(plans.get(cp.dataset.copyPlan) || ''); toast('Plan copied. Paste it into Claude Code.'); return; }

    const chatBtn = e.target.closest('[data-delchat], [data-renamechat], [data-delmsg], [data-delgroup], [data-retry], [data-cancelgroup]');
    if (chatBtn) {
      const c = allChats().find(x => x.id === (chatBtn.dataset.delchat || chatBtn.dataset.renamechat || st.askChat));
      try {
        if (chatBtn.dataset.delchat) {
          if (!await uiConfirm(`Delete "${c ? c.title : 'this chat'}"?`, 'All of its messages and answers are deleted. This can\'t be undone.', { ok: 'Delete', danger: true })) return;
          await api(`api/infra/chats/${encodeURIComponent(chatBtn.dataset.delchat)}`, { method: 'DELETE' });
          st.askChat = null; st.askPane = 'list';
          toast('Chat deleted');
        } else if (chatBtn.dataset.renamechat) {
          const title = await uiPrompt('Rename chat', c ? c.title : '');
          if (!title) return;
          await api(`api/infra/chats/${encodeURIComponent(chatBtn.dataset.renamechat)}/rename`, { method: 'POST', body: { title } });
        } else if (chatBtn.dataset.delmsg) {
          if (!await uiConfirm('Delete this message?', 'Its answer is deleted too.', { ok: 'Delete', danger: true })) return;
          await api(`api/infra/${encodeURIComponent(chatBtn.dataset.agent)}/tasks/${chatBtn.dataset.delmsg}`, { method: 'DELETE' });
        } else if (chatBtn.dataset.delgroup) {
          if (!await uiConfirm('Delete this message?', 'Every agent\'s answer to it is deleted too.', { ok: 'Delete', danger: true })) return;
          await api(`api/infra/_all/groups/${chatBtn.dataset.delgroup}`, { method: 'DELETE' });
        } else if (chatBtn.dataset.cancelgroup) {
          for (const a of agents()) for (const t of (a.tasks || [])) {
            if (t.group === chatBtn.dataset.cancelgroup && t.status === 'queued') await api(`api/infra/${encodeURIComponent(a.name)}/tasks/${t.id}/cancel`, { method: 'POST', body: {} }).catch(() => {});
          }
          toast('Cancelled');
        } else if (chatBtn.dataset.retry) {
          const text = (agents().flatMap(a => a.tasks || []).find(t => t.id === chatBtn.dataset.retry) || {}).text;
          if (!text || !c) return;
          chatBtn.disabled = true;
          await sendMessage(c.scope, c.id, text);
          toast('Asked again');
        }
        await load(state.data); rerender();
      } catch (err) { toast(err.message, true); }
      return;
    }

    // ---- package picker on approvals
    const pick = e.target.closest('[data-pick]');
    if (pick) {
      const key = pick.closest('[data-sel]').dataset.sel;
      const [agent, ...rest] = key.split(':');
      const id = rest.join(':');
      const a = agents().find(x => x.name === agent);
      const p = ((a && a.report && a.report.pending) || []).find(x => x.id === id);
      const pk = (p && p.packages) || [];
      st.sel.set(key, new Set(pick.dataset.pick === 'all' ? pk.map(x => x.name) : pick.dataset.pick === 'security' ? pk.filter(x => x.security).map(x => x.name) : []));
      rerender();
      return;
    }

    // ---- Servers page: check / install / auto-install / sync on one or both status servers
    const sa = e.target.closest('[data-srv-act]');
    if (sa) {
      const { srvAct: action, target, commit, name } = sa.dataset;
      const texts = {
        install: [`Update ${name} to ${short(commit)}?`, 'It tests the new version first, backs up the data, installs it and restarts the app (about 2 seconds on the primary). If the app does not come back, the previous version is put back.'],
        auto_off: [`Stop automatic updates on ${name}?`, 'New versions will wait here until you click Install.'],
      };
      if (texts[action] && !await uiConfirm(texts[action][0], texts[action][1], { ok: action === 'install' ? 'Update' : 'Yes' })) return;
      sa.disabled = true;
      try {
        const targets = target === 'both' ? ['self', 'peer'] : [target];
        const msgs = [];
        for (const t of targets) {
          const r = await api('api/servers/control', { method: 'POST', body: { action, target: t, commit } });
          msgs.push(r.message);
        }
        toast(msgs[0] || 'Done');
        setTimeout(async () => { await loadServers(); rerender(); }, 1500);
      } catch (err) { toast(err.message, true); sa.disabled = false; }
      return;
    }

    // ---- Local CI: Run now (an extra one-shot runner for the job's repository)
    const ciRun = e.target.closest('[data-ci-run]');
    if (ciRun) {
      ciRun.disabled = true;
      try {
        await api('api/ci/promote', { method: 'POST', body: { job: Number(ciRun.dataset.ciRun) } });
        toast('Starting an extra runner — the job should start within a few seconds.');
        st.ci = await api('api/ci'); rerender();
      } catch (err) { toast(err.message, true); ciRun.disabled = false; }
      return;
    }

    // ---- one-click container / host actions
    const act = e.target.closest('[data-act]');
    if (act) {
      const { agent, vmid, name } = act.dataset;
      const type = act.dataset.act;
      const [title, text] = (ACT_TEXT[type] || (n => [`${type} ${n}?`, '']))(name);
      if (!await uiConfirm(title, text, { ok: ACT_OK[type] || 'Yes', danger: type === 'shutdown' })) return;
      act.disabled = true;
      try {
        await api(`api/infra/${encodeURIComponent(agent)}/actions`, { method: 'POST', body: { type, vmid: vmid ? Number(vmid) : null } });
        toast('Sent to the agent. Progress shows here.');
        await load(state.data); rerender();
      } catch (err) { toast(err.message, true); act.disabled = false; }
      return;
    }

    // ---- approvals and task cancel
    const dec = e.target.closest('[data-decide]');
    const cancel = e.target.closest('[data-cancel]');
    try {
      if (dec) {
        const { agent, pid: id } = dec.dataset;
        const approve = dec.dataset.decide === 'approve';
        const sel = st.sel.get(`${agent}:${id}`);
        const what = dec.closest('.approval').querySelector('.ap-title').textContent;
        if (!await uiConfirm(`${approve ? 'Approve' : 'Deny'}: ${what}?`, approve && sel ? `${sel.size} package${sel.size === 1 ? '' : 's'} selected.` : '', { ok: approve ? 'Approve' : 'Deny', danger: !approve })) return;
        dec.disabled = true;
        const body = { id, decision: dec.dataset.decide };
        if (approve && sel) body.packages = [...sel];
        await api(`api/infra/${encodeURIComponent(agent)}/decision`, { method: 'POST', body });
        toast(approve ? `Approved. ${agent} is starting on it.` : 'Denied.');
      } else if (cancel) {
        await api(`api/infra/${encodeURIComponent(cancel.dataset.agent)}/tasks/${cancel.dataset.cancel}/cancel`, { method: 'POST', body: {} });
        toast('Cancelled');
      } else return;
      await load(state.data); rerender();
    } catch (err) { toast(err.message, true); }
  });

  document.addEventListener('keydown', e => {
    const t = e.target;
    if ((e.key === 'Enter' || e.key === ' ') && t.matches && t.matches('tr.crow, .chat-item')) { e.preventDefault(); t.click(); return; }
    if (e.key === 'Enter' && t.closest && t.closest('.ask-form') && t.tagName === 'TEXTAREA' && !e.isComposing) {
      // Enter sends (Shift+Enter = new line). On touch screens Enter is a new line and the Send button sends.
      if (e.ctrlKey || e.metaKey || (!e.shiftKey && !coarse())) { e.preventDefault(); t.closest('form').requestSubmit(); }
    }
  });

  document.addEventListener('submit', async e => {
    const form = e.target.closest('.ask-form');
    if (!form) return;
    e.preventDefault();
    const agent = form.dataset.agent;
    const text = form.text.value.trim();
    if (!text) return;
    const btn = form.querySelector('button[type="submit"]');
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await sendMessage(agent, form.dataset.chat || null, text);
      st.drafts[form.dataset.draft] = '';
      form.text.value = '';
      delete form.text.dataset.dirty;
      await load(state.data); rerender();
      focusComposer();
    } catch (err) { toast(err.message, true); } finally { btn.disabled = false; }
  });

  return { load, render, fitComposer };
})();
