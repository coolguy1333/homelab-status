'use strict';
/* Pure helpers for the timelines (Schedule tab, Backups page, Overview card) and the Schedule table: tick spacing
   from the timeline's real width, sorting, filtering and the filters kept in the URL. Loaded by the page before
   dashboard.js (window.ScheduleCore) and by the tests (require). No DOM here. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ScheduleCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const MIN = 60e3, HOUR = 3600e3, DAY = 24 * HOUR;
  // Tick steps, smallest first. A step is used only if its labels fit with room to spare at the real width.
  const STEPS = [15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 4 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY];
  const LABEL_PX = { time: 40, day: 52 };   // "18:00" / "Mon 14" at the timeline's 11 px font, plus a little air
  const GAP_PX = 14;

  // The smallest step whose labels don't touch at widthPx (a 6 h range on a phone: 2 h; 7 days: 1 or 2 days).
  function tickStep(spanMs, widthPx) {
    const w = Math.max(60, Number(widthPx) || 0);
    for (const s of STEPS) {
      const label = s >= DAY ? LABEL_PX.day : LABEL_PX.time;
      if ((s / spanMs) * w >= label + GAP_PX) return s;
    }
    return STEPS[STEPS.length - 1];
  }

  const fmts = new Map();
  function fmt(tz, opts) {
    const key = `${tz || ''}|${JSON.stringify(opts)}`;
    if (!fmts.has(key)) {
      try { fmts.set(key, new Intl.DateTimeFormat('en-GB', { ...opts, ...(tz ? { timeZone: tz } : {}) })); } catch { fmts.set(key, new Intl.DateTimeFormat('en-GB', opts)); }
    }
    return fmts.get(key);
  }
  function clock(t, tz) {
    const p = Object.fromEntries(fmt(tz, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short', day: 'numeric' }).formatToParts(new Date(t)).map(x => [x.type, x.value]));
    return { h: Number(p.hour) % 24, mi: Number(p.minute), wd: p.weekday, d: Number(p.day) };
  }

  // Ticks on round clock times in tz (whole hours, midnights) between start and end, spaced so no two labels
  // overlap at widthPx, and none hanging off either edge. On ranges over a day, midnights show the day ("Mon 14").
  // [{ t, pos (0-100 %), label }]
  function ticksAt(start, end, w, tz, step) {
    const span = end - start;
    const multiDay = span > 30 * HOUR;
    const labelPx = step >= DAY || multiDay ? LABEL_PX.day : LABEL_PX.time;
    const scan = step < HOUR ? 15 * MIN : HOUR;
    const cands = [];
    let dayN = 0;
    for (let t = Math.ceil(start / scan) * scan; t < end; t += scan) {
      const c = clock(t, tz);
      if (c.mi % 15) continue;   // zones with :30/:45 offsets: only quarter hours
      const mins = c.h * 60 + c.mi;
      const ok = step >= DAY ? mins === 0 && (dayN++ % (step / DAY)) === 0 : mins % (step / MIN) === 0;
      if (!ok) continue;
      const px = ((t - start) / span) * w;
      if (px < labelPx / 2 || px > w - labelPx / 2) continue;
      const label = step >= DAY || (multiDay && mins === 0) ? `${c.wd} ${c.d}` : `${String(c.h).padStart(2, '0')}:${String(c.mi).padStart(2, '0')}`;
      cands.push({ t, px, label, day: mins === 0 });
    }
    // Midnights first on ranges over a day (the day names matter most there), then the times that still fit.
    if (multiDay) cands.sort((a, b) => (b.day - a.day) || (a.t - b.t));
    const placed = [];
    for (const c of cands) if (placed.every(p => Math.abs(p.px - c.px) >= labelPx + GAP_PX / 2)) placed.push(c);
    return placed.sort((a, b) => a.t - b.t).map(c => ({ t: c.t, pos: (c.px / w) * 100, label: c.label }));
  }
  function ticks(start, end, widthPx, tz) {
    const w = Math.max(60, Number(widthPx) || 0);
    let step = tickStep(end - start, w);
    if (end - start > 30 * HOUR && step < DAY) step = Math.max(step, 6 * HOUR);   // a week of 2-hour ticks is noise
    let out = ticksAt(start, end, w, tz, step);
    // Too few round times at that step (a narrow 7-day range): smaller steps, still never overlapping.
    for (let i = STEPS.indexOf(step) - 1; out.length < 2 && i >= 0; i--) {
      const more = ticksAt(start, end, w, tz, STEPS[i]);
      if (more.length > out.length) { out = more; step = STEPS[i]; }
    }
    return { step, ticks: out };
  }

  // The bars of one timeline row at widthPx. Runs too close together to tell apart become one band, so a job that
  // runs every 20 seconds is a single bar instead of thousands (a page full of those froze the browser for seconds).
  // Overlapping runs (marked by the server) are never merged with normal ones. job.band (from the server, for jobs
  // with too many runs to send) is one band too. [{ t, end, len, count, overlap, left, width }], left/width in %.
  const MIN_BAR_PX = 3, MIN_GAP_PX = 2;
  function bars(job, from, to, widthPx) {
    const w = Math.max(60, Number(widthPx) || 0);
    const px = t => Math.max(0, Math.min(w, ((t - from) / (to - from)) * w));
    const out = [];
    const add = (t, end, len, count, overlap) => {
      const a = px(t), b = Math.max(a + MIN_BAR_PX, px(end));
      const last = out[out.length - 1];
      if (last && last.overlap === overlap && a - last.b < MIN_GAP_PX) { last.b = Math.max(last.b, b); last.end = Math.max(last.end, end); last.count += count; } else out.push({ t, end, len, count, overlap, a, b });
    };
    if (job.band) add(job.band.from, job.band.to, 0, job.band.count, false);
    for (const x of job.runs || []) add(x.t, x.t + (x.len || 0), x.len || 0, 1, Boolean(x.overlap));
    return out.map(({ a, b, ...x }) => ({ ...x, left: (a / w) * 100, width: ((b - a) / w) * 100 }));
  }

  // ------------------------------------------------------------ table: sorting and filtering
  const SORTS = ['next', 'name', 'kind', 'where', 'schedule', 'last', 'enabled'];
  const firstNext = j => (j.nextRuns && j.nextRuns.length ? j.nextRuns[0] : null);
  const lastAt = j => (j.lastRun && j.lastRun.t ? j.lastRun.t : null);
  const text = v => String(v == null ? '' : v).toLowerCase();
  const cmpNum = (a, b) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a - b);   // unknowns last, whichever way
  function sortJobs(jobs, key = 'next', dir = 'asc') {
    const k = SORTS.includes(key) ? key : 'next';
    const sign = dir === 'desc' ? -1 : 1;
    const by = {
      next: (a, b) => cmpNum(firstNext(a), firstNext(b)),
      last: (a, b) => cmpNum(lastAt(a), lastAt(b)),
      name: (a, b) => text(a.name).localeCompare(text(b.name)),
      kind: (a, b) => text(a.kindLabel || a.kind).localeCompare(text(b.kindLabel || b.kind)),
      where: (a, b) => text(a.where).localeCompare(text(b.where)),
      schedule: (a, b) => text(a.scheduleText || a.schedule).localeCompare(text(b.scheduleText || b.schedule)),
      enabled: (a, b) => Number(b.enabled) - Number(a.enabled),
    }[k];
    return jobs.slice().sort((a, b) => {
      const nullA = (k === 'next' && firstNext(a) === null) || (k === 'last' && lastAt(a) === null);
      const nullB = (k === 'next' && firstNext(b) === null) || (k === 'last' && lastAt(b) === null);
      if (nullA !== nullB) return nullA ? 1 : -1;                 // jobs with no next/last run stay at the bottom
      return sign * by(a, b) || text(a.name).localeCompare(text(b.name)) || text(a.id).localeCompare(text(b.id));
    });
  }

  // f: { kinds: [..] (empty = all), host, q, hk (show housekeeping), freq (frequent jobs on the timeline) }.
  // forTimeline also hides jobs that run more often than every 15 minutes unless f.freq.
  function filterJobs(jobs, f = {}, forTimeline = false) {
    const kinds = f.kinds && f.kinds.length ? new Set(f.kinds) : null;
    const host = text(f.host);
    const words = text(f.q).split(/\s+/).filter(Boolean);
    return jobs.filter(j => {
      if (kinds && !kinds.has(j.kind)) return false;
      if (!f.hk && j.housekeeping) return false;
      if (forTimeline && !f.freq && j.frequent) return false;
      if (host && ![j.host, j.where, j.guest && j.guest.name, j.agent].some(x => x && text(x) === host)) return false;
      if (words.length) {
        const hay = [j.name, j.where, j.host, j.kindLabel, j.schedule, j.scheduleText, j.unit, j.service, j.command, j.guest && j.guest.name].map(text).join(' ');
        if (!words.every(w => hay.includes(w))) return false;
      }
      return true;
    });
  }

  // Hosts and containers to filter by: hosts first, then "container (vmid)" under each, then the rest.
  function hostOptions(jobs) {
    const hosts = new Set(), guests = new Set(), other = new Set();
    for (const j of jobs) {
      if (j.guest && j.where) guests.add(j.where);
      if (j.host && ['Homelab Status', 'GitHub', 'All hosts'].includes(j.host)) other.add(j.host);
      else if (j.host) hosts.add(j.host);
      if (j.kind === 'ci' && j.where) other.add(j.where);
    }
    const s = x => [...x].sort((a, b) => a.localeCompare(b));
    return [...s(hosts), ...s(guests), ...s(other)];
  }

  // ------------------------------------------------------------ filters in the URL (#schedule?kind=backup,update&host=pve1&q=apt&hk=1&freq=1&range=7d&group=host&tz=utc)
  const RANGES = ['6h', '24h', '7d'];
  function parseParams(hash) {
    const q = String(hash || '').split('?')[1] || '';
    const p = new URLSearchParams(q);
    return {
      kinds: (p.get('kind') || '').split(',').map(s => s.trim()).filter(Boolean),
      host: p.get('host') || '', q: p.get('q') || '',
      hk: p.get('hk') === '1', freq: p.get('freq') === '1',
      range: RANGES.includes(p.get('range')) ? p.get('range') : '24h',
      group: p.get('group') === 'host' ? 'host' : 'kind',
      tz: p.get('tz') === 'utc' ? 'utc' : 'host',
    };
  }
  function buildHash(f) {
    const p = new URLSearchParams();
    if (f.kinds && f.kinds.length) p.set('kind', f.kinds.join(','));
    if (f.host) p.set('host', f.host);
    if (f.q) p.set('q', f.q);
    if (f.hk) p.set('hk', '1');
    if (f.freq) p.set('freq', '1');
    if (f.range && f.range !== '24h') p.set('range', f.range);
    if (f.group === 'host') p.set('group', 'host');
    if (f.tz === 'utc') p.set('tz', 'utc');
    const s = p.toString();
    return `#schedule${s ? `?${s}` : ''}`;
  }

  return { tickStep, ticks, bars, sortJobs, filterJobs, hostOptions, parseParams, buildHash, STEPS, SORTS, RANGES, LABEL_PX };
});
