'use strict';
// Email alerts over SMTP (no dependencies). Built for Cloudflare Email Sending
// (smtp.mx.cloudflare.net:465, implicit TLS, user "api_token", the API token as password) but works with any
// SMTP relay that accepts AUTH PLAIN/LOGIN over TLS (port 465) or STARTTLS (587).
//
// SMTP_HOST, SMTP_PORT (465), SMTP_USER, SMTP_PASSWORD, SMTP_FROM ("Name <alerts@example.com>"),
// ALERT_EMAILS (comma separated recipients; Cloudflare's free plan only sends to verified addresses).
// SMTP_SECURE=starttls forces STARTTLS; the default is implicit TLS on 465 and STARTTLS on any other port.

const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

const MAX_PER_HOUR = 30;

function bareAddress(a) { const m = String(a).match(/<([^<>]+)>/); return (m ? m[1] : String(a)).trim(); }
function clean(s) { return String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').trim(); }
function encodeHeader(s) { s = clean(s); return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`; }

function buildMessage({ from, to, subject, text, domain }) {
  const body = Buffer.from(String(text).replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  return [
    `From: ${clean(from)}`,
    `To: ${to.map(clean).join(', ')}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomBytes(12).toString('hex')}@${domain}>`,
    'Auto-Submitted: auto-generated',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '', body, '',
  ].join('\r\n');
}

// A tiny SMTP conversation: resolves with the reply (code + text) of every command, rejects on any 4xx/5xx.
function smtpSend(cfg, mail, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    let sock, buf = '', waiting = null, done = false, upgraded = false;
    const finish = err => {
      if (done) return; done = true; clearTimeout(timer);
      try { sock && sock.destroy(); } catch { /* ignore */ }
      err ? reject(err) : resolve();
    };
    const timer = setTimeout(() => finish(new Error('SMTP timed out')), timeoutMs);
    const onData = d => {
      buf += d.toString('utf8');
      for (;;) {
        const lines = buf.split('\r\n');
        const idx = lines.findIndex(l => /^\d{3} /.test(l)); // the last line of a reply has a space after the code
        if (idx < 0) return;
        const reply = lines.slice(0, idx + 1);
        buf = lines.slice(idx + 1).join('\r\n');
        if (waiting) { const w = waiting; waiting = null; w({ code: Number(reply[idx].slice(0, 3)), lines: reply }); }
      }
    };
    const bind = s => { sock = s; s.on('data', onData); s.on('error', finish); s.on('close', () => finish(new Error('SMTP connection closed'))); };
    const read = () => new Promise(r => { waiting = r; });
    const cmd = async (line, ok) => {
      sock.write(`${line}\r\n`);
      const r = await read();
      if (!ok.includes(r.code)) throw new Error(`SMTP ${line.split(' ')[0]} failed: ${r.lines[r.lines.length - 1].slice(0, 200)}`);
      return r;
    };
    (async () => {
      const implicit = cfg.secure === 'tls' || (!cfg.secure && cfg.port === 465);
      const plainOnly = cfg.secure === 'none'; // tests only
      await new Promise((res, rej) => {
        const opts = { host: cfg.host, port: cfg.port, servername: cfg.host };
        const s = implicit ? tls.connect(opts, res) : net.connect(opts, res);
        s.once('error', rej); bind(s);
      });
      let r = await read();
      if (r.code !== 220) throw new Error(`SMTP greeting: ${r.lines[0].slice(0, 200)}`);
      let ehlo = await cmd(`EHLO ${cfg.domain}`, [250]);
      if (!implicit && !plainOnly && !upgraded) {
        await cmd('STARTTLS', [220]);
        const plain = sock; plain.removeAllListeners('data'); plain.removeAllListeners('close'); plain.removeAllListeners('error');
        buf = '';
        await new Promise((res, rej) => { const s = tls.connect({ socket: plain, servername: cfg.host }, res); s.once('error', rej); bind(s); });
        upgraded = true;
        ehlo = await cmd(`EHLO ${cfg.domain}`, [250]);
      }
      if (cfg.user) {
        const plain = Buffer.from(`\0${cfg.user}\0${cfg.password}`).toString('base64');
        await cmd(`AUTH PLAIN ${plain}`, [235]);
      }
      await cmd(`MAIL FROM:<${bareAddress(cfg.from)}>`, [250]);
      for (const t of mail.to) await cmd(`RCPT TO:<${bareAddress(t)}>`, [250, 251]);
      await cmd('DATA', [354]);
      sock.write(`${mail.message.replace(/^\./gm, '..')}\r\n.\r\n`);
      r = await read();
      if (r.code !== 250) throw new Error(`SMTP message refused: ${r.lines[r.lines.length - 1].slice(0, 200)}`);
      try { sock.write('QUIT\r\n'); } catch { /* ignore */ }
      void ehlo;
      finish();
    })().catch(finish);
  });
}

class Mailer {
  constructor(env = process.env, send = smtpSend) {
    this.send = send;
    this.cfg = {
      host: String(env.SMTP_HOST || '').trim(),
      port: Number(env.SMTP_PORT) || 465,
      user: String(env.SMTP_USER || '').trim(),
      password: String(env.SMTP_PASSWORD || ''),
      from: String(env.SMTP_FROM || '').trim(),
      secure: String(env.SMTP_SECURE || '').toLowerCase() === 'starttls' ? 'starttls' : '',
    };
    this.to = String(env.ALERT_EMAILS || '').split(',').map(s => s.trim()).filter(Boolean);
    const fromAddr = bareAddress(this.cfg.from);
    this.cfg.domain = (fromAddr.split('@')[1] || 'localhost').replace(/[^a-z0-9.-]/gi, '') || 'localhost';
    this.sent = [];      // timestamps of recent sends, for the hourly cap
    this.dropped = 0;
    this.last = null;    // { at, ok, error } of the latest attempt
  }

  get enabled() { return Boolean(this.cfg.host && this.cfg.from && this.to.length); }

  status() {
    return { enabled: this.enabled, from: this.cfg.from || null, recipients: this.to.length, last: this.last };
  }

  // Never throws. Resolves {ok, error?}. `force` skips the hourly cap (the test button).
  async mail(subject, text, { force = false } = {}) {
    if (!this.enabled) return { ok: false, error: 'Email is not configured' };
    const now = Date.now();
    this.sent = this.sent.filter(t => now - t < 3600e3);
    if (!force && this.sent.length >= MAX_PER_HOUR) {
      this.dropped++;
      return { ok: false, error: 'Hourly email limit reached' };
    }
    let body = text;
    if (this.dropped && !force) { body += `\n\n(${this.dropped} alert email${this.dropped === 1 ? ' was' : 's were'} skipped earlier because of the hourly limit; see the dashboard.)`; this.dropped = 0; }
    this.sent.push(now);
    try {
      const message = buildMessage({ from: this.cfg.from, to: this.to, subject, text: body, domain: this.cfg.domain });
      await this.send(this.cfg, { to: this.to, message });
      this.last = { at: now, ok: true };
      return { ok: true };
    } catch (err) {
      this.last = { at: now, ok: false, error: err.message };
      console.error(`[mailer] Sending failed: ${err.message}`);
      return { ok: false, error: err.message };
    }
  }
}

module.exports = { Mailer, buildMessage, smtpSend, bareAddress };
