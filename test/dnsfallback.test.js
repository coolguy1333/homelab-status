'use strict';
// Monitors reach hostnames that have only an HTTPS DNS record (no A/AAAA), like a browser does (lib/dnsfallback.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('dgram');
const http = require('http');
const dnsfallback = require('../lib/dnsfallback');
const { runCheck } = require('../lib/checks');

// HTTPS record rdata: priority, target name, then key/value params (4 = ipv4hint, 6 = ipv6hint).
function rdata(priority, target, { v4 = [], v6 = [] } = {}) {
  const name = target === '.' ? Buffer.from([0]) : Buffer.concat([...target.split('.').flatMap(l => [Buffer.from([l.length]), Buffer.from(l)]), Buffer.from([0])]);
  const params = [];
  const param = (key, value) => { const h = Buffer.alloc(4); h.writeUInt16BE(key, 0); h.writeUInt16BE(value.length, 2); params.push(h, value); };
  param(1, Buffer.from([2, 0x68, 0x32]));   // alpn="h2", skipped
  if (v4.length) param(4, Buffer.from(v4.flatMap(a => a.split('.').map(Number))));
  if (v6.length) param(6, Buffer.concat(v6.map(() => Buffer.from('00000000000000000000000000000001', 'hex'))));
  const p = Buffer.alloc(2);
  p.writeUInt16BE(priority, 0);
  return Buffer.concat([p, name, ...params]);
}

// A fake resolver: records[name] = [rdata, ...] answered for type 65 queries (with a compressed owner name).
async function fakeDns(records) {
  const sock = dgram.createSocket('udp4');
  const seen = [];
  sock.on('message', (msg, rinfo) => {
    let off = 12;
    const labels = [];
    while (msg[off]) { labels.push(msg.toString('ascii', off + 1, off + 1 + msg[off])); off += 1 + msg[off]; }
    const qend = off + 5;
    const name = labels.join('.');
    const type = msg.readUInt16BE(off + 1);
    seen.push(`${name}/${type}`);
    const answers = type === 65 ? (records[name] || []) : [];
    const head = Buffer.from(msg.subarray(0, 12));
    head.writeUInt16BE(0x8180, 2);
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(answers.length, 6);
    head.writeUInt32BE(0, 8);
    const rrs = answers.map(rd => { const h = Buffer.alloc(12); h.writeUInt16BE(0xc00c, 0); h.writeUInt16BE(65, 2); h.writeUInt16BE(1, 4); h.writeUInt32BE(300, 6); h.writeUInt16BE(rd.length, 10); return Buffer.concat([h, rd]); });
    sock.send(Buffer.concat([head, msg.subarray(12, qend), ...rrs]), rinfo.port, rinfo.address);
  });
  await new Promise(r => sock.bind(0, '127.0.0.1', r));
  return { server: `127.0.0.1:${sock.address().port}`, seen, close: () => sock.close() };
}

// System lookup stand-in: only "has-a.test" has an A record.
const baseLookup = (host, options, cb) => {
  if (typeof options === 'function') cb = options;
  if (host === 'has-a.test' || host === 'alias-target.test') return options && options.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4);
  const e = new Error(`getaddrinfo ENOTFOUND ${host}`); e.code = 'ENOTFOUND'; cb(e);
};

test('parses HTTPS records: hints, target name, compression, other params skipped', () => {
  const q = dnsfallback.encodeQuery(0x1234, 'site.test', 65);
  const rd = rdata(1, '.', { v4: ['192.0.2.1', '192.0.2.2'], v6: ['::1'] });
  const head = Buffer.from(q.subarray(0, 12));
  head.writeUInt16BE(0x8180, 2); head.writeUInt16BE(1, 6);
  const rr = Buffer.alloc(12); rr.writeUInt16BE(0xc00c, 0); rr.writeUInt16BE(65, 2); rr.writeUInt16BE(1, 4); rr.writeUInt16BE(rd.length, 10);
  const recs = dnsfallback.parseHttpsAnswer(Buffer.concat([head, q.subarray(12), rr, rd]), 0x1234, 'site.test');
  assert.deepEqual(recs, [{ priority: 1, target: '', v4: ['192.0.2.1', '192.0.2.2'], v6: ['0:0:0:0:0:0:0:1'] }]);
  assert.throws(() => dnsfallback.parseHttpsAnswer(Buffer.concat([head, q.subarray(12)]), 0x9999, 'site.test'), /not our answer/);
});

test('a monitor reaches a hostname that has only an HTTPS record, like a browser', async t => {
  const dns = await fakeDns({ 'only-https.test': [rdata(1, '.', { v4: ['127.0.0.1'] })], 'alias.test': [rdata(0, 'alias-target.test')] });
  const web = http.createServer((req, res) => { res.writeHead(200); res.end(`hello ${req.headers.host}`); });
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  t.after(() => { dns.close(); web.close(); dnsfallback.configure({ servers: null, baseLookup: require('dns').lookup }); });
  dnsfallback.configure({ servers: [dns.server], baseLookup });
  const port = web.address().port;
  const check = host => runCheck({ type: 'http', target: `http://${host}:${port}/`, timeout: 5, method: 'GET', acceptedStatus: '200-399', keyword: `hello ${host}` });

  let r = await check('only-https.test');
  assert.equal(r.ok, true, r.msg);
  assert.equal(r.msg, 'HTTP 200, keyword found', 'the Host header is still the real hostname');
  r = await runCheck({ type: 'tcp', target: 'only-https.test', port, timeout: 5 });
  assert.equal(r.ok, true, r.msg);
  r = await check('alias.test');
  assert.equal(r.ok, true, `AliasMode follows the target name: ${r.msg}`);

  // A normal A record never asks for the HTTPS record.
  const before = dns.seen.length;
  assert.equal((await check('has-a.test')).ok, true);
  assert.equal(dns.seen.length, before);
  // No A record and no HTTPS record: still "DNS lookup failed".
  r = await check('nothing.test');
  assert.equal(r.ok, false);
  assert.equal(r.msg, 'DNS lookup failed');
  assert.ok(dns.seen.includes('nothing.test/65'));
});

test('an unreachable resolver keeps the original DNS error', async t => {
  t.after(() => dnsfallback.configure({ servers: null, baseLookup: require('dns').lookup }));
  dnsfallback.configure({ servers: ['127.0.0.1:9'], baseLookup });
  const err = await new Promise(r => dnsfallback.lookup('only-https.test', {}, e => r(e)));
  assert.equal(err.code, 'ENOTFOUND');
});

// ------------------------------------------------------------ only the answer to the question we asked, from where we asked
// A DNS answer to `query` (our id, unless `id` is given), with `qname`/`qtype` in its question section.
function reply(query, { qname, qtype = 65, qclass = 1, id, flags = 0x8180, answers = [] } = {}) {
  let off = 12;
  const labels = [];
  while (query[off]) { labels.push(query.toString('ascii', off + 1, off + 1 + query[off])); off += 1 + query[off]; }
  const name = qname ?? labels.join('.');
  const q = Buffer.concat([...name.split('.').flatMap(l => [Buffer.from([l.length]), Buffer.from(l)]), Buffer.from([0]), Buffer.from([qtype >> 8, qtype & 255, qclass >> 8, qclass & 255])]);
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id ?? query.readUInt16BE(0), 0);
  head.writeUInt16BE(flags, 2);
  head.writeUInt16BE(1, 4);
  head.writeUInt16BE(answers.length, 6);
  const rrs = answers.map(rd => { const h = Buffer.alloc(12); h.writeUInt16BE(0xc00c, 0); h.writeUInt16BE(65, 2); h.writeUInt16BE(1, 4); h.writeUInt32BE(300, 6); h.writeUInt16BE(rd.length, 10); return Buffer.concat([h, rd]); });
  return Buffer.concat([head, q, ...rrs]);
}
const real = rdata(1, '.', { v4: ['192.0.2.10'] });
const fake = rdata(1, '.', { v4: ['203.0.113.66'] });

// A resolver that, for each query, first lets `before(query, rinfo)` send its packets, then sends the real answer.
async function scriptedDns(before, { host = '127.0.0.1', answer = q => reply(q, { answers: [real] }) } = {}) {
  const sock = dgram.createSocket('udp4');
  sock.on('message', async (msg, rinfo) => {
    await before(msg, rinfo);
    await new Promise(r => setTimeout(r, 20));
    const a = answer(msg);
    if (a) sock.send(a, rinfo.port, rinfo.address);
  });
  await new Promise(r => sock.bind(0, host, r));
  return { sock, server: `${host}:${sock.address().port}`, port: sock.address().port, close: () => sock.close() };
}
const sendFrom = (sock, buf, rinfo) => new Promise(r => sock.send(buf, rinfo.port, rinfo.address, r));
const hints = recs => recs.flatMap(r => r.v4);

test('an answer from another port or address is ignored, even with our id and question', async t => {
  const other = dgram.createSocket('udp4');
  await new Promise(r => other.bind(0, '127.0.0.1', r));
  let sameIp;   // same port number as the real server, another address
  const dns = await scriptedDns(async (q, rinfo) => {
    await sendFrom(other, reply(q, { answers: [fake] }), rinfo);
    if (sameIp) await sendFrom(sameIp, reply(q, { answers: [fake] }), rinfo);
  });
  sameIp = dgram.createSocket('udp4');
  await new Promise((r, j) => { sameIp.once('error', j); sameIp.bind(dns.port, '127.0.0.2', r); });
  t.after(() => { dns.close(); other.close(); sameIp.close(); });
  assert.deepEqual(hints(await dnsfallback.queryHttps('spoofed.test', dns.server)), ['192.0.2.10']);
});

test('an answer whose question is another name, type or class is ignored, as is one with another id or a query', async t => {
  const dns = await scriptedDns(async (q, rinfo) => {
    for (const bad of [
      reply(q, { qname: 'other.test', answers: [fake] }),
      reply(q, { qtype: 1, answers: [fake] }),
      reply(q, { qclass: 3, answers: [fake] }),
      reply(q, { id: (q.readUInt16BE(0) + 1) & 0xffff, answers: [fake] }),
      reply(q, { flags: 0x0100, answers: [fake] }),          // QR not set: a query, not an answer
      Buffer.concat([q.subarray(0, 12), Buffer.from([0x3f])]), // malformed question
    ]) await sendFrom(dns.sock, bad, rinfo);
  });
  t.after(() => dns.close());
  assert.deepEqual(hints(await dnsfallback.queryHttps('asked.test', dns.server)), ['192.0.2.10']);
  // DNS names are case-insensitive: a resolver that changes the case (0x20 randomisation) still matches.
  const mixed = await scriptedDns(async () => {}, { answer: q => reply(q, { qname: 'Asked.TEST', answers: [real] }) });
  t.after(() => mixed.close());
  assert.deepEqual(hints(await dnsfallback.queryHttps('asked.test', mixed.server)), ['192.0.2.10']);
});

test('only wrong answers: times out and keeps the original DNS error', async t => {
  const dns = await scriptedDns(async (q, rinfo) => { await sendFrom(dns.sock, reply(q, { qname: 'other.test', answers: [fake] }), rinfo); }, { answer: () => null });
  t.after(() => { dns.close(); dnsfallback.configure({ servers: null, baseLookup: require('dns').lookup }); });
  dnsfallback.configure({ servers: [dns.server], baseLookup });
  const err = await new Promise(r => dnsfallback.lookup('wrong-only.test', {}, (e, address) => r(e || address)));
  assert.equal(err.code, 'ENOTFOUND', 'the fake hint is never used');
});

test('SERVFAIL from the first resolver asks the next one; bad server addresses are refused', async t => {
  const failing = await scriptedDns(async () => {}, { answer: q => reply(q, { flags: 0x8182 }) });
  const good = await scriptedDns(async () => {});
  t.after(() => { failing.close(); good.close(); dnsfallback.configure({ servers: null, baseLookup: require('dns').lookup }); });
  dnsfallback.configure({ servers: [failing.server, good.server], baseLookup });
  assert.deepEqual(await dnsfallback.httpsRecordAddresses('servfail.test'), [{ address: '192.0.2.10', family: 4 }]);
  await assert.rejects(dnsfallback.queryHttps('x.test', 'dns.example.com'), /bad DNS server/);
  await assert.rejects(dnsfallback.queryHttps('x.test', '127.0.0.1:99999'), /bad DNS server/);
});

test('parseHttpsAnswer checks the question and survives malformed packets', () => {
  const q = dnsfallback.encodeQuery(7, 'site.test', 65);
  const ok = reply(q, { answers: [real] });
  assert.deepEqual(hints(dnsfallback.parseHttpsAnswer(ok, 7, 'site.test')), ['192.0.2.10']);
  assert.deepEqual(hints(dnsfallback.parseHttpsAnswer(ok, 7, 'SITE.test.')), ['192.0.2.10']);
  assert.throws(() => dnsfallback.parseHttpsAnswer(ok, 7, 'other.test'), /not our answer/);
  assert.throws(() => dnsfallback.parseHttpsAnswer(reply(q, { qtype: 28 }), 7, 'site.test'), /not our answer/);
  // A compression pointer loop or a truncated record never hangs or crashes.
  const loop = Buffer.from(ok); loop.writeUInt16BE(0xc00c, 12);
  assert.throws(() => dnsfallback.parseHttpsAnswer(loop, 7, 'site.test'), /not our answer/);
  assert.deepEqual(dnsfallback.parseHttpsAnswer(ok.subarray(0, ok.length - 5), 7, 'site.test'), []);
});
