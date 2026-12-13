'use strict';
// Schedules in JavaScript, matching the agent's Python (agent/hl_agent.py: parse_calendar, parse_cron, describe_calendar,
// calendar_next) so the dashboard can work out runs the agents don't send: GitHub Actions' cron schedules, and backup
// jobs, the backup server's jobs and nightly updates over the Schedule tab's 7-day range.
//
// Calendar events are Proxmox's / systemd's forms: "[weekdays] [[year-]month-day] [hour:]minute[:00]", e.g. "*/2:00",
// "21:30", "mon..fri 02:00", "*-*-* 6,18:00:00", "sat,sun 3:15", and the words daily, hourly, weekly, ... Cron is the
// usual five fields (with @daily and friends). A form that can't be read gives null: callers then show the raw text
// and never a guessed time. Times are wall-clock in an IANA time zone (DST-safe).
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const WEEKDAY_NAMES = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const CAL_WORDS = {
  minutely: '*:*', hourly: '*:0', daily: '0:0', weekly: 'mon 0:0', monthly: '*-*-01 0:0', yearly: '*-01-01 0:0',
  annually: '*-01-01 0:0', quarterly: '*-01,04,07,10-01 0:0', semiannually: '*-01,07-01 0:0', 'semi-annually': '*-01,07-01 0:0',
};
const CRON_WORDS = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *' };
const range = (a, b, step = 1) => { const out = []; for (let i = a; i <= b; i += step) out.push(i); return out; };

// The set of values one field allows, or null if it can't be read.
function calField(spec, lo, hi, names = null) {
  const num = x => {
    if (names) {
      x = x.toLowerCase();
      for (let i = 0; i < names[0].length; i++) if (names.some(n => n[i] === x)) return i + (names.base || 0);
      return null;
    }
    return /^\d+$/.test(x) ? Number(x) : null;
  };
  const vals = new Set();
  for (const part of String(spec).split(',')) {
    const [rng, step, extra] = part.split('/');
    if (extra !== undefined) return null;
    if (step !== undefined && (!/^\d+$/.test(step) || Number(step) === 0)) return null;
    const k = step !== undefined ? Number(step) : 1;
    let a, b;
    if (rng === '*') [a, b] = [lo, hi];
    else if (rng.includes('..')) {
      [a, b] = rng.split('..').map(num);
      if (a === null || b === null || a > b) return null;
    } else {
      a = num(rng);
      if (a === null) return null;
      b = step !== undefined ? hi : a;
    }
    if (a < lo || b > hi) return null;
    for (const v of range(a, b, k)) vals.add(v);
  }
  return vals.size ? vals : null;
}

function parseCalendar(event) {
  let ev = String(event || '').split(/\s+/).filter(Boolean).join(' ').toLowerCase();
  ev = CAL_WORDS[ev] || ev;
  const toks = ev ? ev.split(' ') : [];
  if (!toks.length) return null;
  const spec = { wd: null, year: null, month: new Set(range(1, 12)), day: new Set(range(1, 31)), hour: new Set([0]), minute: new Set([0]) };
  if (/^[a-z]/.test(toks[0])) {
    spec.wd = calField(toks.shift(), 0, 6, Object.assign([WEEKDAYS, WEEKDAY_NAMES], { base: 0 }));
    if (!spec.wd) return null;
  }
  if (toks.length && toks[0].includes('-')) {
    let parts = toks.shift().split('-');
    if (parts.length === 3) {
      if (parts[0] !== '*') { spec.year = calField(parts[0], 1970, 9999); if (!spec.year) return null; }
      parts = parts.slice(1);
    }
    if (parts.length !== 2) return null;
    spec.month = calField(parts[0], 1, 12);
    spec.day = calField(parts[1], 1, 31);
    if (!spec.month || !spec.day) return null;
  }
  if (toks.length) {
    let parts = toks.shift().split(':');
    if (parts.length === 1) parts = ['*', ...parts];   // one value is the minute
    if (parts.length === 3) {                           // seconds: only ":00"
      const sec = calField(parts[2], 0, 59);
      if (!sec || sec.size !== 1 || !sec.has(0)) return null;
      parts = parts.slice(0, 2);
    }
    if (parts.length !== 2) return null;
    spec.hour = calField(parts[0], 0, 23);
    spec.minute = calField(parts[1], 0, 59);
    if (!spec.hour || !spec.minute) return null;
  }
  return toks.length ? null : spec;
}

// systemd timers may end their calendar with a zone ("*-*-* 01:15:00 America/Chicago"): [event, zone or null].
function splitCalendarTz(event) {
  const toks = String(event || '').split(/\s+/).filter(Boolean);
  const last = toks[toks.length - 1] || '';
  if (toks.length > 1 && ((last.includes('/') && /^[A-Za-z]/.test(last)) || ['UTC', 'GMT'].includes(last.toUpperCase()))) return [toks.slice(0, -1).join(' '), last];
  return [toks.join(' '), null];
}

// A cron schedule ("m h dom mon dow", or @daily...) -> spec, or null. Day-of-month AND weekday both set means
// "either" in cron, which is not one calendar event: null (shown raw, never guessed).
function parseCronSpec(expr) {
  let parts = String(expr || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  if (CRON_WORDS[parts[0]]) parts = [...CRON_WORDS[parts[0]].split(' '), ...parts.slice(1)];
  else if (parts[0].startsWith('@')) return null;
  if (parts.length < 5) return null;
  const f = parts.slice(0, 5).map(p => p.replace(/-/g, '..'));
  let dow = f[4].toLowerCase();
  ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].forEach((n, i) => { dow = dow.split(n).join(String(i)); });
  let mon = f[3].toLowerCase();
  MONTHS.forEach((n, i) => { mon = mon.split(n).join(String(i + 1)); });
  if (f[2] !== '*' && dow !== '*') return null;
  const spec = { wd: null, year: null, minute: calField(f[0], 0, 59), hour: calField(f[1], 0, 23), day: calField(f[2], 1, 31), month: calField(mon, 1, 12) };
  if (dow !== '*') {
    const d = calField(dow, 0, 7);
    if (!d) return null;
    spec.wd = new Set([...d].map(x => (x + 6) % 7));   // cron 0/7 = Sunday; ours 0 = Monday
  }
  if (!spec.minute || !spec.hour || !spec.day || !spec.month) return null;
  return spec;
}

// ---- words (same as the agent's describe_calendar)
function ranges(vals) {
  vals = [...vals].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < vals.length;) {
    let j = i;
    while (j + 1 < vals.length && vals[j + 1] === vals[j] + 1) j++;
    out.push(j === i ? String(vals[i]) : j > i + 1 ? `${vals[i]}–${vals[j]}` : `${vals[i]}, ${vals[j]}`);
    i = j + 1;
  }
  return out.join(', ');
}
function stepOf(vals, size) {
  vals = [...vals].sort((a, b) => a - b);
  if (vals.length < 2) return null;
  const k = vals[1] - vals[0];
  if (k <= 0 || size % k || vals[0] >= k) return null;
  const want = range(vals[0], size - 1, k);
  return want.length === vals.length && want.every((v, i) => v === vals[i]) ? k : null;
}
const p2 = n => String(n).padStart(2, '0');

function describe(spec) {
  if (!spec) return null;
  const hours = [...spec.hour].sort((a, b) => a - b), minutes = [...spec.minute].sort((a, b) => a - b);
  const allh = hours.length === 24;
  let when = null;
  if (minutes.length === 60) when = allh ? 'every minute' : null;
  else if (minutes.length > 1) {
    const k = stepOf(minutes, 60);
    when = k && allh && minutes[0] === 0 ? `every ${k} minutes` : k && allh ? `every ${k} minutes from :${p2(minutes[0])}` : null;
  } else {
    const m = minutes[0];
    let k = allh ? 1 : stepOf(hours, 24);
    if (k && k !== 1 && hours[0] !== 0 && hours.length <= 4) k = null;
    if (k === 1) when = m === 0 ? 'every hour, on the hour' : `every hour at :${p2(m)}`;
    else if (k) when = m === 0 && hours[0] === 0 ? `every ${k} hours, on the hour` : hours[0] === 0 ? `every ${k} hours at :${p2(m)}` : `every ${k} hours from ${p2(hours[0])}:${p2(m)}`;
    else if (hours.length === 1) when = `at ${p2(hours[0])}:${p2(m)}`;
    else if (hours.length <= 6) when = `at ${hours.map(h => `${p2(h)}:${p2(m)}`).join(', ')}`;
    else {
      for (const kk of [2, 3, 4, 6, 1]) {
        const full = range(hours[0] % kk, 23, kk);
        const missing = full.filter(h => !hours.includes(h));
        if (hours.every(h => full.includes(h)) && missing.length > 0 && missing.length <= 3) {
          const base = (kk === 1 ? 'every hour' : `every ${kk} hours`) + (m === 0 && full[0] === 0 ? ', on the hour' : full[0] === 0 ? ` at :${p2(m)}` : ` from ${p2(full[0])}:${p2(m)}`);
          when = `${base}, except ${missing.map(h => `${p2(h)}:${p2(m)}`).join(', ')}`;
          break;
        }
      }
    }
  }
  if (when === null) return null;
  const days = [];
  const wd = spec.wd;
  if (wd && wd.size < 7) {
    const s = [...wd].sort().join(',');
    days.push(s === '0,1,2,3,4' ? 'on weekdays (Mon–Fri)' : s === '5,6' ? 'on weekends' : `on ${[...wd].sort().map(i => WEEKDAYS[i][0].toUpperCase() + WEEKDAYS[i].slice(1)).join(', ')}`);
  }
  if (spec.day.size < 31) days.push(`on day ${ranges(spec.day)} of the month`);
  if (spec.month.size < 12) {
    const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    days.push(`in ${[...spec.month].sort((a, b) => a - b).map(i => names[i - 1]).join(', ')}`);
  }
  if (spec.year) days.push(`in ${ranges(spec.year)}`);
  if (when.startsWith('at ') && !days.length) return `daily ${when}`;
  return when.startsWith('every') ? [when, ...days].join(', ') : [...days, when].join(' ');
}

// ---- wall-clock time in a zone
const fmtCache = new Map();
function partsFmt(tz) {
  if (!fmtCache.has(tz)) fmtCache.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short' }));
  return fmtCache.get(tz);
}
function zoneOk(tz) { try { partsFmt(tz); return true; } catch { return false; } }
// {y, m, d, h, mi, s, wd (0 = Monday)} of the instant t in tz
function zoneParts(t, tz) {
  const p = Object.fromEntries(partsFmt(tz).formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second, wd: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday) };
}
// Epoch ms of a wall-clock time in tz (a time skipped by a DST change lands just after it, like the agent's zoneinfo).
function zonedEpoch(y, m, d, h, mi, tz) {
  const want = Date.UTC(y, m - 1, d, h, mi);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const p = zoneParts(t, tz);
    const diff = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - want;
    if (!diff) return t;
    t -= diff;
  }
  return t;
}

// The runs of spec after `after` (exclusive) and up to `until` (inclusive), at most `max`, in tz.
function runsBetween(spec, after, until, tz, max = 500) {
  if (!spec || !tz || !zoneOk(tz)) return [];
  const out = [];
  const hours = [...spec.hour].sort((a, b) => a - b), minutes = [...spec.minute].sort((a, b) => a - b);
  const start = zoneParts(after, tz);
  let day = Date.UTC(start.y, start.m - 1, start.d);
  const lastDay = until + 2 * 864e5;
  for (let n = 0; n < 1500 && out.length < max; n++, day += 864e5) {
    const dt = new Date(day);
    const y = dt.getUTCFullYear(), m = dt.getUTCMonth() + 1, d = dt.getUTCDate(), wd = (dt.getUTCDay() + 6) % 7;
    if (zonedEpoch(y, m, d, 0, 0, tz) > lastDay) break;
    if (spec.wd && !spec.wd.has(wd)) continue;
    if (!spec.month.has(m) || !spec.day.has(d) || (spec.year && !spec.year.has(y))) continue;
    // One offset for the whole day unless a DST change falls in it (then every time is converted on its own).
    const mid = zonedEpoch(y, m, d, 0, 0, tz);
    const steady = zonedEpoch(y, m, d, 23, 59, tz) - mid === (23 * 60 + 59) * 60e3;
    for (const h of hours) {
      for (const mi of minutes) {
        const t = steady ? mid + (h * 60 + mi) * 60e3 : zonedEpoch(y, m, d, h, mi, tz);
        if (t > until) return out;
        if (t > after) { out.push(t); if (out.length >= max) return out; }
      }
    }
  }
  return out;
}
const nextRuns = (spec, after, n, tz) => runsBetween(spec, after, after + 1500 * 864e5, tz, n);

// Evenly spaced runs (a spec like "every 5 minutes"): the gap, else null.
function periodOf(spec) {
  if (!spec || spec.wd || spec.year || spec.day.size < 31 || spec.month.size < 12) return null;
  const hours = [...spec.hour].sort((a, b) => a - b), minutes = [...spec.minute].sort((a, b) => a - b);
  const hk = hours.length === 24 ? 1 : stepOf(hours, 24);
  if (minutes.length === 1) return hk && hours[0] < hk ? hk * 3600e3 : null;
  const mk = minutes.length === 60 ? 1 : stepOf(minutes, 60);
  return mk && hours.length === 24 && minutes[0] < mk ? mk * 60e3 : null;
}

module.exports = { parseCalendar, parseCronSpec, splitCalendarTz, describe, runsBetween, nextRuns, periodOf, zoneParts, zonedEpoch, zoneOk, WEEKDAYS };
