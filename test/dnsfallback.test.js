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
  const recs = dnsfallback.parseHttpsAnswer(Buffer.concat([head, q.subarray(12), rr, rd]), 0x1234);
  assert.deepEqual(recs, [{ priority: 1, target: '', v4: ['192.0.2.1', '192.0.2.2'], v6: ['0:0:0:0:0:0:0:1'] }]);
  assert.throws(() => dnsfallback.parseHttpsAnswer(Buffer.concat([head, q.subarray(12)]), 0x9999), /not our answer/);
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
