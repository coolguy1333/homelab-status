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
    body = JSON.stringify({ content: text });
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
    return this.emit({ event: 'monitor_down', status: 'down', title, text: `${title}\n${msg}`, monitor: pick(m), message: msg, time: new Date().toISOString() });
  }

  monitorUp(m, msg, downForMs) {
    const title = `🟢 ${m.name} is UP`;
    const extra = downForMs ? ` (was down for ${formatDuration(downForMs)})` : '';
    return this.emit({ event: 'monitor_up', status: 'up', title, text: `${title}${extra}\n${msg}`, monitor: pick(m), message: msg, downForMs, time: new Date().toISOString() });
  }

  certExpiring(m, cert) {
    const d = cert.daysLeft;
    const when = d < 0 ? `expired ${-d} day${d === -1 ? '' : 's'} ago` : d === 0 ? 'expires today' : `expires in ${d} day${d === 1 ? '' : 's'}`;
    const title = `🟠 TLS certificate for ${m.name} ${when}`;
    const text = `${title}\nValid until ${cert.validTo}${cert.issuer ? ` (issuer: ${cert.issuer})` : ''}`;
    return this.emit({ event: 'cert_expiring', status: 'warning', title, text, monitor: pick(m), cert, time: new Date().toISOString() });
  }

  selfRecovered(downForMs) {
    const title = `🟡 ${this.store.settings.title} restarted`;
    const text = `${title} after being offline for ${formatDuration(downForMs)}. Checks have resumed.`;
    return this.emit({ event: 'self_recovered', status: 'up', title, text, downForMs, time: new Date().toISOString() });
  }

  // WebManager status feed (lib/webmanager.js): the feed hasn't answered for 2 minutes / answers again.
  wmUnreachable(name, msg, downForMs) {
    const title = `🔴 WebManager ${name} is not answering`;
    const text = `${title}\nIts status feed has failed for ${formatDuration(downForMs)}${msg ? `: ${msg}` : ''}`;
    return this.emit({ event: 'wm_unreachable', status: 'down', title, text, server: name, message: msg || null, downForMs, time: new Date().toISOString() });
  }

  wmRecovered(name, downForMs) {
    const title = `🟢 WebManager ${name} is answering again`;
    const text = `${title}${downForMs ? ` (was unreachable for ${formatDuration(downForMs)})` : ''}`;
    return this.emit({ event: 'wm_recovered', status: 'up', title, text, server: name, downForMs, time: new Date().toISOString() });
  }

  // Settings → webmanagerAlerts: an attention error from the feed appeared (or cleared).
  wmAttention(issue, resolved) {
    const title = resolved ? `🟢 ${issue.label}: resolved` : `🔴 ${issue.label}`;
    const text = resolved ? `${title}\nNo longer: ${issue.text}` : `${title}\n${issue.text}`;
    return this.emit({ event: resolved ? 'wm_problem_resolved' : 'wm_problem', status: resolved ? 'up' : 'down', title, text, rule: issue.rule, message: issue.text, time: new Date().toISOString() });
  }

  // An update run finished (done, with warnings or failed) on a Proxmox host.
  updateRun(agent, run) {
    const what = run.title || 'Update';
    const bad = run.level === 'error', warn = run.level === 'warn';
    const title = bad ? `🔴 ${agent}: ${what} failed` : warn ? `🟠 ${agent}: ${what} finished with warnings` : `✅ ${agent}: ${what} finished`;
    const status = bad ? 'down' : warn ? 'warning' : 'up';
    const text = `${title}${run.summary ? `\n${run.summary}` : ''}${run.total ? `\n${run.done} of ${run.total} done.` : ''}`;
    return this.emit({ event: bad ? 'update_failed' : 'update_done', status, title, text, agent, run: { id: run.id, kind: run.kind, level: run.level }, time: new Date().toISOString() });
  }

  test() {
    const title = `✅ Test notification from ${this.store.settings.title}`;
    return this.emit({ event: 'test', status: 'up', title, text: `${title}\n${this.mailer && this.mailer.enabled ? 'Webhooks and email are working.' : 'Webhooks are working.'}`, time: new Date().toISOString() });
  }
}

function pick(m) { return { id: m.id, name: m.name, type: m.type, target: m.target, port: m.port }; }

module.exports = { Notifier, formatDuration };
