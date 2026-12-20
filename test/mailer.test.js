'use strict';
// Email alerts: the SMTP client talks to a fake server (STARTTLS-free plain socket on a spare port), the notifier mails
// events, and finished update runs raise one email each.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { Mailer, buildMessage } = require('../lib/mailer');
const { Notifier } = require('../lib/notify');
const { Infra } = require('../lib/infra');

function fakeSmtp(refuse = false) {
  const got = { cmds: [], data: '' };
  const server = net.createServer(sock => {
    let inData = false, buf = '';
    sock.write('220 fake ESMTP\r\n');
    sock.on('data', d => {
      buf += d;
      if (inData) {
        if (buf.endsWith('\r\n.\r\n')) { got.data = buf; buf = ''; inData = false; sock.write(refuse ? '554 5.7.1 refused\r\n' : '250 queued\r\n'); }
        return;
      }
      for (const line of buf.split('\r\n').slice(0, -1)) {
        got.cmds.push(line);
        if (line.startsWith('EHLO')) sock.write('250-fake\r\n250 AUTH PLAIN\r\n');
        else if (line.startsWith('AUTH')) sock.write('235 ok\r\n');
        else if (line === 'DATA') { sock.write('354 go\r\n'); inData = true; }
        else if (line === 'QUIT') sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
      if (!inData) buf = '';
    });
  });
  return new Promise(res => server.listen(0, '127.0.0.1', () => res({ server, got, port: server.address().port })));
}

const env = port => ({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port), SMTP_USER: 'api_token', SMTP_PASSWORD: 'secret', SMTP_FROM: 'Uptime <alerts@example.com>', ALERT_EMAILS: 'a@example.com, b@example.com' });

test('not configured = disabled, no mail', async () => {
  const m = new Mailer({});
  assert.equal(m.enabled, false);
  assert.equal((await m.mail('x', 'y')).ok, false);
});

test('buildMessage encodes UTF-8 subjects and strips header injection', () => {
  const msg = buildMessage({ from: 'A <a@x.dev>', to: ['b@x.dev'], subject: '🔴 down\r\nBcc: evil@x.dev', text: 'hi', domain: 'x.dev' });
  assert.match(msg, /^Subject: =\?UTF-8\?B\?/m);
  assert.ok(!/^Bcc:/m.test(msg));
});

test('sends to every recipient with AUTH and the right envelope', async () => {
  const { server, got, port } = await fakeSmtp();
  try {
    const m = new Mailer(env(port));
    // plain socket on a non-465 port makes the client try STARTTLS: force the test through a stub of that step
    m.cfg.secure = 'none';
    const r = await m.mail('🔴 X is DOWN', 'X is down\nsince now');
    assert.equal(r.ok, true, r.error);
    assert.ok(got.cmds.some(c => c.startsWith('AUTH PLAIN ')));
    assert.ok(got.cmds.includes('MAIL FROM:<alerts@example.com>'));
    assert.ok(got.cmds.includes('RCPT TO:<a@example.com>') && got.cmds.includes('RCPT TO:<b@example.com>'));
    assert.match(got.data, /Subject: =\?UTF-8\?B\?/);
  } finally { server.close(); }
});

test('a refused message reports the error and never throws', async () => {
  const { server, port } = await fakeSmtp(true);
  try {
    const m = new Mailer(env(port)); m.cfg.secure = 'none';
    const r = await m.mail('s', 't');
    assert.equal(r.ok, false);
    assert.match(r.error, /refused/);
    assert.equal(m.status().last.ok, false);
  } finally { server.close(); }
});

test('hourly cap drops extra mail and the next one mentions it', async () => {
  const sent = [];
  const m = new Mailer(env(1), async (_c, mail) => { sent.push(mail.message); });
  for (let i = 0; i < 32; i++) await m.mail(`s${i}`, 't');
  assert.equal(sent.length, 30);
  assert.equal(m.dropped, 2);
});

test('notifier mails events and finished update runs', async () => {
  const mails = [];
  const mailer = new Mailer(env(1), async (_c, mail) => { mails.push(mail.message); });
  const store = { settings: { title: 'Homelab Status', webhooks: [] } };
  const n = new Notifier(store, mailer);
  const res = await n.monitorDown({ id: 1, name: 'Site', type: 'http', target: 'x' }, 'timeout');
  assert.equal(res.length, 1);
  assert.equal(mails.length, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailer-'));
  const infra = new Infra(dir, n);
  const now = Date.now();
  const run = (id, level, end = now) => ({ id, t: now - 60e3, end, kind: 'update', title: 'Nightly update', level, summary: 'x', done: 3, total: 4, log: [] });
  infra.storeRunLogs('agent1', [run('aaaaaa01', 'error')]);
  infra.storeRunLogs('agent1', [run('aaaaaa01', 'error')]); // same run again: no second mail
  infra.storeRunLogs('agent1', [run('aaaaaa02', 'info')]);
  infra.storeRunLogs('agent1', [run('aaaaaa03', 'info', now - 3 * 3600e3)]); // old run (backlog): no mail
  await new Promise(r => setTimeout(r, 50));
  assert.equal(mails.length, 3);
  infra.stop();
});
