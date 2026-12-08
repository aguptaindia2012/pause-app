// timer.js — gap logic, countdown maths and the weekly gap review.
// Everything is computed from stored timestamps (never a running counter),
// so the countdown stays correct after the app is closed or the phone sleeps.

export const MIN = 60 * 1000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const OVERNIGHT_GAP_MIN = 8 * 60; // gaps longer than this are treated as sleep and ignored in averages

export const DEFAULT_SETTINGS = {
  startDate: null,
  baseGapMin: 120,
  weeklyIncrementMin: 10,
  gapCapMin: 240,            // number or null (no cap)
  reductionPaused: false,
  manualAdjustMin: 0,        // negative after "step back 10 min"; folded in at the next review
  glassMl: 250,
  endOfGapNotification: false,
  currentGapMin: 120,
  lastGapReviewDate: null,
  // App extras
  gapHistory: [],            // [{ weekStart: ISO, gapMin }] — target gap per week, for insights
  pendingBanner: null,       // one-time message after a weekly review
  theme: 'dark',
  lastNotifiedSmokeId: null,
  lastBackupAt: null,        // ISO; drives the "back up" reminder
  backupSnoozeUntil: null,   // ISO; "Later" on the reminder hides it for a day
};

// ---- date helpers (local time) ----
export function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
export function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
export function dayKey(d) {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}

// ---- settings ----
export function createSettings(now = new Date()) {
  const start = startOfDay(now).toISOString(); // weeks align to local midnight
  return {
    ...DEFAULT_SETTINGS,
    startDate: start,
    lastGapReviewDate: start,
    currentGapMin: DEFAULT_SETTINGS.baseGapMin,
    gapHistory: [{ weekStart: start, gapMin: DEFAULT_SETTINGS.baseGapMin }],
  };
}

// Fill any missing fields (e.g. older backups) with defaults.
export function normalizeSettings(s, now = new Date()) {
  if (!s || typeof s !== 'object') return createSettings(now);
  const out = { ...DEFAULT_SETTINGS, ...s };
  if (!out.startDate) out.startDate = startOfDay(now).toISOString();
  if (!out.lastGapReviewDate) out.lastGapReviewDate = out.startDate;
  if (!Number.isFinite(out.currentGapMin)) out.currentGapMin = out.baseGapMin;
  if (!Array.isArray(out.gapHistory) || !out.gapHistory.length) {
    out.gapHistory = [{ weekStart: out.startDate, gapMin: gapMin(out) }];
  }
  return out;
}

// Effective gap right now = current gap + any manual step-back (never below 10 min).
export function gapMin(s) {
  return Math.max(10, Math.round((s.currentGapMin || 0) + (s.manualAdjustMin || 0)));
}

// Week number (0-based) = whole weeks since startDate.
export function weekIndex(s, now = new Date()) {
  const days = Math.round((startOfDay(now) - startOfDay(s.startDate)) / DAY);
  return Math.max(0, Math.floor(days / 7));
}

export function weekRange(s, k) {
  const start = addDays(startOfDay(s.startDate), 7 * k);
  return [start, addDays(start, 7)];
}

// Record the effective gap for the current week (used when settings change mid-week).
export function recordGap(s, now = new Date()) {
  const [weekStart] = weekRange(s, weekIndex(s, now));
  const iso = weekStart.toISOString();
  s.gapHistory = (s.gapHistory || []).filter(h => h.weekStart !== iso);
  s.gapHistory.push({ weekStart: iso, gapMin: gapMin(s) });
  s.gapHistory.sort((a, b) => Date.parse(a.weekStart) - Date.parse(b.weekStart));
}

// Target gap that applied at a given moment.
export function gapAt(s, date) {
  const t = +new Date(date);
  let g = s.baseGapMin;
  for (const h of s.gapHistory || []) if (Date.parse(h.weekStart) <= t) g = h.gapMin;
  return g;
}

// ---- events ----
export function smokesOf(events) { return events.filter(e => e.type === 'smoke'); }

export function lastSmoke(events) {
  let last = null;
  for (const e of events) if (e.type === 'smoke' && (!last || Date.parse(e.timestamp) > Date.parse(last.timestamp))) last = e;
  return last;
}

// Current gap status: none | locked | clear.
export function gapState(events, s, now = Date.now()) {
  const last = lastSmoke(events);
  const gapMs = gapMin(s) * MIN;
  if (!last) return { status: 'none', gapMs };
  const t = Date.parse(last.timestamp);
  const end = t + gapMs;
  const remaining = end - now;
  return { status: remaining > 0 ? 'locked' : 'clear', remaining, since: now - t, gapMs, end, last };
}

// Was a cigarette at `ts` inside the gap after the previous one? (for back-dated entries)
export function wasEarly(events, ts, s, excludeId = null) {
  const t = +new Date(ts);
  let prev = null;
  for (const e of events) {
    if (e.type !== 'smoke' || e.id === excludeId) continue;
    const et = Date.parse(e.timestamp);
    if (et < t && (prev === null || et > prev)) prev = et;
  }
  return prev !== null && t - prev < gapAt(s, t) * MIN;
}

// Average minutes between consecutive cigarettes, ignoring overnight gaps.
export function avgGapMin(smokes) {
  const ts = smokes.map(e => Date.parse(e.timestamp)).sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < ts.length; i++) {
    const g = (ts[i] - ts[i - 1]) / MIN;
    if (g <= OVERNIGHT_GAP_MIN) gaps.push(g);
  }
  return gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null;
}

// ---- weekly review ----
// Runs every missed 7-day review in order. Returns { settings, changed }.
export function runWeeklyReviews(events, settings, now = new Date()) {
  const s = { ...settings, gapHistory: [...(settings.gapHistory || [])] };
  let changed = false;
  let next = addDays(new Date(s.lastGapReviewDate), 7);
  while (next <= now) {
    const weekStart = addDays(next, -7);
    const smokes = smokesOf(events).filter(e => {
      const t = Date.parse(e.timestamp);
      return t >= +weekStart && t < +next;
    });
    const early = smokes.filter(e => e.early).length;
    const avg = avgGapMin(smokes);

    // Fold any manual step-back into the current gap.
    const base = gapMin(s);
    s.currentGapMin = base;
    s.manualAdjustMin = 0;

    const cap = s.gapCapMin == null ? Infinity : s.gapCapMin;
    const earlyOk = smokes.length > 0 && early / smokes.length <= 0.3;
    let newGap = base;
    if (earlyOk && !s.reductionPaused && base < cap) newGap = Math.min(cap, base + s.weeklyIncrementMin);

    const avgText = avg != null ? ` Last week you averaged ${fmtDur(avg)} between cigarettes.` : '';
    if (newGap > base) {
      s.pendingBanner = `New gap: ${fmtDur(newGap)}.${avgText}`;
    } else if (s.reductionPaused) {
      s.pendingBanner = `Automatic increase is paused. Holding at ${fmtDur(base)} this week.${avgText}`;
    } else if (earlyOk && base >= cap) {
      s.pendingBanner = `You're at your cap of ${fmtDur(cap)}. Holding steady — great work.${avgText}`;
    } else {
      s.pendingBanner = `Holding at ${fmtDur(base)} this week. You've got this.${avgText}`;
    }

    s.currentGapMin = newGap;
    s.gapHistory = s.gapHistory.filter(h => h.weekStart !== next.toISOString());
    s.gapHistory.push({ weekStart: next.toISOString(), gapMin: newGap });
    s.lastGapReviewDate = next.toISOString();
    changed = true;
    next = addDays(next, 7);
  }
  return { settings: s, changed };
}

// Meal pre-selection by time of day.
export function defaultMealType(d = new Date()) {
  const h = d.getHours();
  if (h < 11) return 'breakfast';
  if (h < 16) return 'lunch';
  if (h >= 19 && h < 23) return 'dinner';
  return 'snack';
}

// ---- formatting ----
export function fmtDur(min) {
  min = Math.max(0, Math.round(min));
  const h = Math.floor(min / 60), m = min % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

export function fmtHMS(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = total % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function fmtMS(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

// "47 minutes" / "1h 12m"
export function fmtRemainingWords(ms) {
  const mins = Math.max(1, Math.ceil(ms / MIN));
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'}`;
  return fmtDur(mins);
}
