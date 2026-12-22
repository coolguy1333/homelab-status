'use strict';
// Phone and tablet apps, paired with a code.
//
// Someone signed in on the dashboard opens Settings > Phone app and gets a pairing code (8 characters, 10 minutes,
// one use). They type it into the app next to this server's address. The app trades it at POST /api/app/pair for a
// long random device token, and from then on calls the same API under /api/app/... with
// "Authorization: Bearer <token>". No password or Cloudflare sign-in ever reaches the phone, and this works the
// same on every install: plain LAN, AUTH_MODE=password, or Cloudflare Access (where /api/app/ must be in the Access
// bypass application, next to /api/agent/; see docs/CLOUDFLARE_ACCESS.md).
//
//   - Only the token's SHA-256 is kept (DATA_DIR/devices.json, mode 600). The token is shown to nobody, ever.
//   - A device is its pairer on a phone: it can view what they can view, and control only if they could control
//     when they paired it AND still can now (taken out of ADMIN_EMAILS = their devices drop to nothing at once).
//   - Settings lists the devices with when each was last used, and Revoke.
//   - A device that is not used for 90 days stops working. One paired with the dashboard password stops when the
//     password changes. Every pairing is announced through the notifications (onPair).
//   - Wrong codes and wrong tokens count against a per-address limit (10 a minute). After 2000 wrong codes at the
//     server as a whole the waiting codes are void, so 40 bits of code can't be searched from many addresses,
//     while a handful of junk requests can't stop anyone pairing.
//   - A known token is never refused for the address's wrong guesses (256 bits need no throttle), so nobody can
//     lock a phone out; and the app is only told "revoked" when its token really is unknown.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { RateLimiter } = require('./ratelimit');

const CODE_TTL = 10 * 60e3;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no I, L, O, 0, 1: easy to read aloud and type
const MAX_DEVICES = 50;
const MAX_PER_PERSON = 10;
const IDLE_TTL = 90 * 24 * 3600e3;   // unused this long: the device has to be paired again
const WRONG_CODES_MAX = 2000;
const MAX_CODES = 5;
const sha256hex = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const normCode = v => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

class DeviceStore {
  // auth: lib/auth.js (who may still view/control). now: clock for tests.
  constructor(dataDir, { auth, now = Date.now, onPair = null } = {}) {
    this.onPair = onPair;
    this.file = path.join(dataDir, 'devices.json');
    this.auth = auth;
    this.now = now;
    this.devices = [];            // { id, name, platform, hash, by: { method, email, name }, control, createdAt, lastUsedAt }
    this.codes = new Map();       // code -> { by, control, exp }
    this.failures = new RateLimiter(10);
    this.wrongCodes = 0;          // wrong guesses since the newest code was made
    this.dirty = false;
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(d.devices)) this.devices = d.devices.filter(x => x && typeof x.id === 'string' && typeof x.hash === 'string');
    } catch { /* first start */ }
    setInterval(() => this.flush(), 60e3).unref();
  }

  save() {
    try {
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ devices: this.devices }), { mode: 0o600 });
      fs.renameSync(`${this.file}.tmp`, this.file);
      this.dirty = false;
    } catch (err) { console.error(`[devices] Could not save ${this.file}: ${err.message}`); }
  }
  flush() { if (this.dirty) this.save(); }

  // May this signed-in user pair a device? People only: not the API token, not another device.
  canPair(user) { return Boolean(user && (user.method === 'cloudflare' || user.method === 'password')); }

  // Ties a password pairing to the password of the day: change ADMIN_PASSWORD and those devices are out.
  passwordMark() { return this.auth.hash ? sha256hex(`device-pairing:${Buffer.from(this.auth.hash).toString('hex')}`).slice(0, 16) : null; }
  who(by) { return by.email || by.name; }
  full(by) {
    this.prune();
    if (this.devices.length >= MAX_DEVICES) return `${MAX_DEVICES} devices are paired already. Revoke one in Settings first.`;
    if (this.devices.filter(d => this.who(d.by) === this.who(by)).length >= MAX_PER_PERSON) return `You have ${MAX_PER_PERSON} devices paired already. Revoke one in Settings first.`;
    return null;
  }
  // Devices nobody used for 90 days are dropped.
  prune() {
    const n = this.devices.length;
    this.devices = this.devices.filter(d => this.now() - (d.lastUsedAt || d.createdAt) < IDLE_TTL);
    if (this.devices.length !== n) this.save();
  }

  // A new pairing code for this user. Returns { code: 'ABCD-EFGH', expiresAt }.
  createCode(user) {
    const now = this.now();
    const by = { method: user.method, email: user.email || null, name: user.name || 'admin' };
    if (user.method === 'password') by.mark = this.passwordMark();
    const no = this.full(by);
    if (no) throw Object.assign(new Error(no), { status: 409 });
    for (const [k, c] of this.codes) if (c.exp < now) this.codes.delete(k);
    while (this.codes.size >= MAX_CODES) this.codes.delete(this.codes.keys().next().value);
    let code = '';
    for (const b of crypto.randomBytes(8)) code += CODE_ALPHABET[b % CODE_ALPHABET.length];   // 31 symbols: bias is negligible here
    this.codes.set(code, { by, control: this.auth.canControl(user), exp: now + CODE_TTL });
    this.wrongCodes = 0;
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: now + CODE_TTL };
  }

  // The app trades a code for a token. Returns { token, device } or throws an Error with .status.
  pair(code, { name, platform } = {}, ip = '') {
    const fail = (status, message) => Object.assign(new Error(message), { status });
    if (this.failures.blocked(ip)) throw fail(429, 'Too many wrong codes. Wait a minute.');
    const key = normCode(code);
    const c = this.codes.get(key);
    if (!c || c.exp < this.now()) {
      this.failures.hit(ip);
      if (++this.wrongCodes >= WRONG_CODES_MAX) { this.codes.clear(); this.wrongCodes = 0; }   // a search from many addresses: every waiting code is void
      throw fail(401, 'That code is not valid or has expired. Get a new one in Settings on the dashboard.');
    }
    const no = this.full(c.by);
    if (no) throw fail(409, no);
    this.codes.delete(key);
    const token = `hsd_${crypto.randomBytes(32).toString('base64url')}`;
    const device = {
      id: `d${crypto.randomBytes(8).toString('hex')}`, name: clean(name, 60) || 'Phone', platform: clean(platform, 30) || 'app',
      hash: sha256hex(token), by: c.by, control: c.control, createdAt: this.now(), lastUsedAt: null,
    };
    this.devices.push(device);
    this.save();
    console.log(`[devices] ${c.by.email || c.by.name} paired "${device.name}" (${device.platform})${c.control ? '' : ', view only'}`);
    if (this.onPair) { try { Promise.resolve(this.onPair(this.row(device))).catch(() => {}); } catch { /* telling is best effort */ } }
    return { token, device: this.row(device) };
  }

  // Is the person who paired it still allowed in, and may they still control?
  standing(d) {
    const a = this.auth;
    if (d.by.method === 'password') { const ok = a.mode === 'password' && (d.by.mark || null) === this.passwordMark(); return { view: ok, control: ok }; }
    const view = Boolean(a.access) && a.mode !== 'password' && Boolean(d.by.email) && a.isAllowedEmail(d.by.email);
    return { view, control: view && a.canControl({ method: 'cloudflare', email: d.by.email }) };
  }

  // Who is behind "Authorization: Bearer hsd_..."? { user } or { status, error, revoked? }.
  // A token that matches is accepted whatever its address did before; only unknown tokens are counted and throttled.
  check(req, ip = '') {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return { status: 401, error: 'This app is not paired with the server. Pair it with a code from Settings on the dashboard.' };
    this.prune();
    const hash = Buffer.from(sha256hex(token), 'hex');
    let found = null;
    for (const d of this.devices) if (crypto.timingSafeEqual(hash, Buffer.from(d.hash, 'hex'))) found = d;
    if (!found) {
      if (this.failures.blocked(ip)) return { status: 429, error: 'Too many wrong tries from this address. Wait a minute.' };
      this.failures.hit(ip);
      return { status: 401, revoked: true, error: 'This device is not paired (any more). Pair it again with a code from Settings on the dashboard.' };
    }
    const s = this.standing(found);
    if (!s.view) return { status: 403, error: `${this.who(found.by)}, who paired this device, may not sign in to this server right now.` };
    if (this.now() - (found.lastUsedAt || 0) > 60e3) { found.lastUsedAt = this.now(); this.dirty = true; }
    return { user: { method: 'device', deviceId: found.id, name: this.who(found.by), email: found.by.email || null, device: found.name, control: Boolean(found.control && s.control) } };
  }
  userFrom(req, ip = '') { return this.check(req, ip).user || null; }

  row(d) {
    const s = this.standing(d);
    return { id: d.id, name: d.name, platform: d.platform, by: this.who(d.by), canControl: Boolean(d.control && s.control), active: s.view, createdAt: d.createdAt, lastUsedAt: d.lastUsedAt };
  }
  list() { return this.devices.map(d => this.row(d)).sort((a, b) => b.createdAt - a.createdAt); }

  revoke(id) {
    const n = this.devices.length;
    this.devices = this.devices.filter(d => d.id !== id);
    if (this.devices.length === n) return false;
    this.save();
    return true;
  }
}

module.exports = { DeviceStore, normCode };
