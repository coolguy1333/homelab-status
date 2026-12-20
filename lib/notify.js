'use strict';
// Notifications: webhooks (Discord, Slack, ntfy, generic JSON) and email (lib/mailer.js, SMTP_* + ALERT_EMAILS).

const { Mailer } = require('./mailer');

function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${sec}s`;
  return `${sec}s`;
}

async function send(url, event) {
  const text = event.text;
  let body, headers = { 'Content-Type': 'application/json' };
  if (/discord(app)?\.com\/api\/webhooks/i.test(url)) {
    const color = { down: 0xe5484d, warning: 0xf5a524, up: 0x30a46c }[event.status] || 0x5865f2;
    const fields = [];
    if (event.where) fields.push({ name: 'Where', value: String(event.where).slice(0, 1000), inline: true });
    fields.push({ name: 'When', value: `<t:${Math.floor(Date.parse(event.time || '') / 1000 || Date.now() / 1000)}:f>`, inline: true });
    if (event.next) fields.push({ name: 'What to do next', value: String(event.next).slice(0, 1000) });
    body = JSON.stringify({
      username: event.siteTitle || 'Homelab Status',
      allowed_mentions: { parse: [] },
      embeds: [{
        title: String(event.title).slice(0, 250),
        description: String(event.description || '').slice(0, 3500) || undefined,
        color,
        fields,
        url: event.link || undefined,
        footer: { text: `${event.siteTitle || 'Homelab Status'} · ${event.event || 'alert'}` },
        timestamp: event.time || new Date().toISOString(),
      }],
    });
  } else if (/hooks\.slack\.com/i.test(url)) {
    body = JSON.stringify({ text });
  } else if (/ntfy/i.test(url)) {
    // HTTP headers can't carry emoji/UTF-8 directly: drop the emoji (ntfy tags add one) and
    // RFC 2047-encode anything else outside printable ASCII (ntfy decodes it).
    const plainTitle = event.title.replace(/^\S+\s/, '');
    const title = /^[\x20-\x7e]*$/.test(plainTitle) ? plainTitle : `=?UTF-8?B?${Buffer.from(plainTitle).toString('base64')}?=`;
    body = text.split('\n').slice(1).join('\n') || text;
    headers = {
      'Content-Type': 'text/plain; charset=utf-8',
      Title: title,
      Priority: event.status === 'down' ? 'high' : 'default',
      Tags: { down: 'rotating_light', warning: 'warning' }[event.status] || 'white_check_mark',
    };
  } else {
    body = JSON.stringify(event);
  }
  const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

class Notifier {
  constructor(store, mailer = new Mailer()) { this.store = store; this.mailer = mailer; }

  urls() {
    const fromEnv = (process.env.NOTIFY_WEBHOOK_URL || '').split(',').map(s => s.trim()).filter(Boolean);
    return [...new Set([...fromEnv, ...(this.store.settings.webhooks || [])])];
  }

  // Returns [{url, ok, error}] - used by the "send test" button.
  async emit(event) {
    const results = [];
    event.siteTitle = this.store.settings.title;
    if (this.store.settings.publicUrl || process.env.PUBLIC_URL) event.link = event.link || (process.env.PUBLIC_URL || '');
    // Plain-text form (email, Slack, ntfy): headline, details, where, and what to do next.
    if (event.description !== undefined || event.next) {
      event.text = [event.title, event.description, event.where ? `Where: ${event.where}` : '', event.next ? `What to do next: ${event.next}` : ''].filter(Boolean).join('\n');
    }
    // Email goes out alongside the webhooks (it never blocks them, and a failure only shows in the results).
    const mailing = this.mailer && this.mailer.enabled
      ? this.mailer.mail(event.title, `${event.text}\n\n${this.store.settings.title} · ${event.time || new Date().toISOString()}`, { force: event.event === 'test' })
      : null;
    for (const url of this.urls()) {
      try {
        await send(url, event);
        results.push({ url, ok: true });
      } catch (err) {
        console.error(`[notify] Webhook failed (${url.replace(/\/[^/]{12,}$/, '/…')}): ${err.message}`);
        results.push({ url, ok: false, error: err.message });
      }
    }
    if (mailing) {
      const r = await mailing;
      results.push({ url: `email: ${this.mailer.to.join(', ')}`, ok: r.ok, ...(r.ok ? {} : { error: r.error }) });
    }
    return results;
  }

  monitorDown(m, msg) {
    const title = `🔴 ${m.name} is DOWN`;
    const target = m.target ? `${m.target}${m.port ? `:${m.port}` : ''}` : m.type;
    const hint = m.type === 'http' || m.type === 'https' ? 'Open the site in a browser; if it fails, check the app\'s container/service and its tunnel or proxy.' : 'Check that the host is powered on and the service is running, then look at the check details on the dashboard.';
    return this.emit({ event: 'monitor_down', status: 'down', title, description: `The ${m.type || 'service'} check for ${m.name} failed: ${msg}`, where: target, next: `${hint} You will get a "back up" message when it recovers.`, monitor: pick(m), message: msg, time: new Date().toISOString() });
  }

  monitorUp(m, msg, downForMs) {
    const title = `🟢 ${m.name} is UP`;
    const extra = downForMs ? ` It was down for ${formatDuration(downForMs)}.` : '';
    const target = m.target ? `${m.target}${m.port ? `:${m.port}` : ''}` : m.type;
    return this.emit({ event: 'monitor_up', status: 'up', title, description: `${m.name} is answering again (${msg}).${extra}`, where: target, next: 'Nothing. If it keeps flapping, look at its history on the dashboard.', monitor: pick(m), message: msg, downForMs, time: new Date().toISOString() });
  }

  certExpiring(m, cert) {
    const d = cert.daysLeft;
    const when = d < 0 ? `expired ${-d} day${d === -1 ? '' : 's'} ago` : d === 0 ? 'expires today' : `expires in ${d} day${d === 1 ? '' : 's'}`;
    const title = `🟠 TLS certificate for ${m.name} ${when}`;
    return this.emit({ event: 'cert_expiring', status: 'warning', title, description: `The HTTPS certificate is valid until ${cert.validTo}${cert.issuer ? ` (issuer: ${cert.issuer})` : ''}.`, where: m.target || m.name, next: d < 0 ? 'Renew or re-issue the certificate now: visitors see browser warnings.' : 'Check that automatic renewal works (Cloudflare, Caddy or certbot) and renew it before it expires.', monitor: pick(m), cert, time: new Date().toISOString() });
  }

  selfRecovered(downForMs) {
    const title = `🟡 ${this.store.settings.title} restarted`;
    return this.emit({ event: 'self_recovered', status: 'warning', title, description: `This monitoring site was offline for ${formatDuration(downForMs)} and has restarted. Checks have resumed, but nothing was watched during the gap, so outages in that time were not reported.`, next: 'If you did not restart it, look at the monitor container (the monitor container) logs and whether the other copy took over.', downForMs, time: new Date().toISOString() });
  }

  // WebManager status feed (lib/webmanager.js): the feed hasn't answered for 2 minutes / answers again.
  wmUnreachable(name, msg, downForMs) {
    const title = `🔴 WebManager ${name} is not answering`;
    return this.emit({ event: 'wm_unreachable', status: 'down', title, description: `Its status feed has failed for ${formatDuration(downForMs)}${msg ? `: ${msg}` : ''}.`, where: `WebManager ${name}`, next: 'Open the WebManager site; if it is down check its container (the WebManager container) and whether the HA failover moved to the replica.', server: name, message: msg || null, downForMs, time: new Date().toISOString() });
  }

  wmRecovered(name, downForMs) {
    const title = `🟢 WebManager ${name} is answering again`;
    return this.emit({ event: 'wm_recovered', status: 'up', title, description: downForMs ? `It was unreachable for ${formatDuration(downForMs)}.` : 'Its status feed works again.', where: `WebManager ${name}`, next: 'Nothing.', server: name, downForMs, time: new Date().toISOString() });
  }

  // Settings → webmanagerAlerts: an attention error from the feed appeared (or cleared).
  wmAttention(issue, resolved) {
    const title = resolved ? `🟢 ${issue.label}: resolved` : `🔴 ${issue.label}`;
    return this.emit({ event: resolved ? 'wm_problem_resolved' : 'wm_problem', status: resolved ? 'up' : 'down', title, description: resolved ? `No longer a problem: ${issue.text}` : issue.text, where: 'WebManager', next: resolved ? 'Nothing.' : 'Open WebManager and fix the item named above (the Sites or Health page shows it).', rule: issue.rule, message: issue.text, time: new Date().toISOString() });
  }

  // An update run finished (done, with warnings or failed) on a Proxmox host.
  updateRun(agent, run) {
    const what = run.title || 'Update';
    const bad = run.level === 'error', warn = run.level === 'warn';
    const title = bad ? `🔴 ${agent}: ${what} failed` : warn ? `🟠 ${agent}: ${what} finished with warnings` : `✅ ${agent}: ${what} finished`;
    const status = bad ? 'down' : warn ? 'warning' : 'up';
    const description = `${run.summary || (bad ? 'The run stopped with an error.' : 'The run completed.')}${run.total ? ` ${run.done} of ${run.total} steps done.` : ''}`;
    const next = bad ? 'Open the update run on the dashboard, read the log of the failed step, and re-run it once fixed.' : warn ? 'Open the run log and check the warnings; nothing is broken unless a step says failed.' : 'Nothing.';
    return this.emit({ event: bad ? 'update_failed' : 'update_done', status, title, description, where: agent, next, agent, run: { id: run.id, kind: run.kind, level: run.level }, time: new Date().toISOString() });
  }

  test() {
    const title = `✅ Test notification from ${this.store.settings.title}`;
    return this.emit({ event: 'test', status: 'up', title, text: `${title}\n${this.mailer && this.mailer.enabled ? 'Webhooks and email are working.' : 'Webhooks are working.'}`, description: `${this.mailer && this.mailer.enabled ? 'Webhooks and email are working.' : 'Webhooks are working.'} Real alerts say what happened, where, and what to do next.`, next: 'Nothing, this was a test.', time: new Date().toISOString() });
  }
}

function pick(m) { return { id: m.id, name: m.name, type: m.type, target: m.target, port: m.port }; }

module.exports = { Notifier, formatDuration };
