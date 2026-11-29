'use strict';
// DNS lookup for monitors that also understands HTTPS records (RFC 9460, type 65).
//
// Some hostnames have no A/AAAA record at all, only an HTTPS record with address hints (WebManager's domains on
// Cloudflare are set up that way). Browsers use those hints, so the site opens; a plain getaddrinfo() lookup finds
// nothing ("DNS lookup failed"). This lookup does what a browser does: the normal lookup first, and only when the
// name has no addresses, the HTTPS record's ipv4hint/ipv6hint (or its target name), asked from the system's own
// resolvers over plain DNS. Nothing else changes: TLS still verifies the certificate against the real hostname.
const dgram = require('dgram');
const dns = require('dns');
const net = require('net');

const TYPE_HTTPS = 65;
const TIMEOUT_MS = 3000;
const CACHE_MS = 30e3;
const NO_ADDRESS = new Set(['ENOTFOUND', 'ENODATA', 'EAI_NONAME', 'EAI_NODATA']);

const opts = { servers: null, baseLookup: dns.lookup };
const cache = new Map();   // hostname -> { t, addrs }

// Tests point it at a fake resolver; the app uses the system's.
function configure({ servers, baseLookup } = {}) {
  if (servers !== undefined) opts.servers = servers;
  if (baseLookup !== undefined) opts.baseLookup = baseLookup;
  cache.clear();
}

function encodeQuery(id, name, type) {
  const labels = name.replace(/\.$/, '').split('.').map(l => Buffer.from(l, 'ascii'));
  if (labels.some(l => !l.length || l.length > 63)) throw new Error('bad name');
  const q = Buffer.concat([...labels.flatMap(l => [Buffer.from([l.length]), l]), Buffer.from([0])]);
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0);
  head.writeUInt16BE(0x0100, 2);   // recursion desired
  head.writeUInt16BE(1, 4);        // one question
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(1, 2);        // class IN
  return Buffer.concat([head, q, tail]);
}

// Reads a (possibly compressed) name at `off`; returns [name, offset after it].
function readName(buf, off) {
  const parts = [];
  let end = null;
  for (let jumps = 0; jumps < 20; jumps++) {
    if (off >= buf.length) throw new Error('truncated');
    const len = buf[off];
    if (len === 0) { off++; break; }
    if ((len & 0xc0) === 0xc0) {
      if (end === null) end = off + 2;
      off = ((len & 0x3f) << 8) | buf[off + 1];
      continue;
    }
    parts.push(buf.toString('ascii', off + 1, off + 1 + len));
    off += 1 + len;
  }
  return [parts.join('.'), end === null ? off : end];
}

// The HTTPS records in a DNS answer: [{ priority, target, v4: [...], v6: [...] }].
function parseHttpsAnswer(buf, id) {
  if (buf.length < 12 || buf.readUInt16BE(0) !== id) throw new Error('not our answer');
  const rcode = buf[3] & 0x0f;
  if (rcode !== 0) return [];
  const qd = buf.readUInt16BE(4), an = buf.readUInt16BE(6);
  let off = 12;
  for (let i = 0; i < qd; i++) off = readName(buf, off)[1] + 4;
  const out = [];
  for (let i = 0; i < an; i++) {
    off = readName(buf, off)[1];
    const type = buf.readUInt16BE(off), len = buf.readUInt16BE(off + 8);
    const rd = off + 10;
    off = rd + len;
    if (type !== TYPE_HTTPS || off > buf.length) continue;
    const priority = buf.readUInt16BE(rd);
    let [target, p] = readName(buf, rd + 2);
    const rec = { priority, target, v4: [], v6: [] };
    while (p + 4 <= off) {
      const key = buf.readUInt16BE(p), vlen = buf.readUInt16BE(p + 2);
      const v = buf.subarray(p + 4, p + 4 + vlen);
      if (key === 4) for (let j = 0; j + 4 <= v.length; j += 4) rec.v4.push(Array.from(v.subarray(j, j + 4)).join('.'));
      if (key === 6) for (let j = 0; j + 16 <= v.length; j += 16) rec.v6.push(v.subarray(j, j + 16).toString('hex').match(/.{4}/g).join(':').replace(/(^|:)0+(?=[0-9a-f])/g, '$1'));
      p += 4 + vlen;
    }
    out.push(rec);
  }
  return out;
}

function queryHttps(name, server) {
  return new Promise((resolve, reject) => {
    const [host, port] = server.includes(']:') ? [server.slice(1, server.indexOf(']')), Number(server.split(']:')[1])]
      : /^[^:]+:\d+$/.test(server) ? [server.split(':')[0], Number(server.split(':')[1])] : [server.replace(/^\[|\]$/g, ''), 53];
    const sock = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    const id = Math.floor(Math.random() * 65536);
    const timer = setTimeout(() => { sock.close(); reject(new Error('DNS timeout')); }, TIMEOUT_MS);
    sock.on('message', msg => {
      try { const recs = parseHttpsAnswer(msg, id); clearTimeout(timer); sock.close(); resolve(recs); } catch { /* not ours: keep waiting */ }
    });
    sock.on('error', err => { clearTimeout(timer); sock.close(); reject(err); });
    sock.send(encodeQuery(id, name, TYPE_HTTPS), port, host);
  });
}

// Addresses from the name's HTTPS records ([] if it has none). ServiceMode hints first; otherwise (or for
// AliasMode) the target name's own addresses.
async function httpsRecordAddresses(name) {
  const hit = cache.get(name);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.addrs;
  const servers = opts.servers || dns.getServers();
  let recs = null, lastErr = null;
  for (const s of servers.slice(0, 3)) {
    try { recs = await queryHttps(name, s); break; } catch (err) { lastErr = err; }
  }
  if (!recs) throw lastErr || new Error('no DNS servers');
  recs.sort((a, b) => (a.priority || 65536) - (b.priority || 65536));
  let addrs = [];
  for (const r of recs) {
    addrs = [...r.v4.map(address => ({ address, family: 4 })), ...r.v6.map(address => ({ address, family: 6 }))];
    if (addrs.length) break;
    if (r.target && r.target !== name) {
      addrs = await new Promise(res => opts.baseLookup(r.target, { all: true }, (err, list) => res(err ? [] : list)));
      if (addrs.length) break;
    }
  }
  cache.set(name, { t: Date.now(), addrs });
  return addrs;
}

// Drop-in for dns.lookup (the `lookup` option of http.request / net.connect).
function lookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  if (typeof options === 'number') options = { family: options };
  options = options || {};
  opts.baseLookup(hostname, options, (err, address, family) => {
    if (!err || !NO_ADDRESS.has(err.code) || net.isIP(hostname)) return callback(err, address, family);
    httpsRecordAddresses(hostname).then(all => {
      const list = all.filter(a => !options.family || a.family === options.family);
      if (!list.length) return callback(err);
      if (options.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    }, () => callback(err));
  });
}

module.exports = { lookup, configure, httpsRecordAddresses, encodeQuery, parseHttpsAnswer };
