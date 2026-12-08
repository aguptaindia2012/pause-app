// insights.js — calculations and hand-drawn SVG charts (no external libraries, works offline).

import { MIN, addDays, avgGapMin, gapAt, weekRange, weekIndex, fmtDur } from './timer.js';

export const MEAL_TYPES = ['breakfast', 'lunch', 'dinner', 'snack'];
const ts = e => Date.parse(e.timestamp);

export function inRange(events, a, b) {
  const A = +a, B = +b;
  return events.filter(e => { const t = ts(e); return t >= A && t < B; });
}

// ---- per-day stats (History) ----
export function dayStats(dayEvents) {
  const smokes = dayEvents.filter(e => e.type === 'smoke');
  const water = dayEvents.filter(e => e.type === 'water');
  return {
    smokes: smokes.length,
    avgGap: avgGapMin(smokes),
    early: smokes.filter(e => e.early).length,
    glasses: water.length,
    waterMl: water.reduce((a, e) => a + (Number(e.amountMl) || 0), 0),
    urges: dayEvents.filter(e => e.type === 'urge_resisted').length,
    meals: dayEvents.filter(e => e.type === 'meal').length,
  };
}

// Horizontal 24h strip with markers; three lanes (meal / water / smoke+urge) so markers don't overlap.
export function timelineStrip(dayEvents) {
  const lane = { meal: 0, water: 1, smoke: 2, urge_resisted: 2 };
  const icon = { meal: '🍽️', water: '💧', smoke: '🚬', urge_resisted: '🌿' };
  const marks = [...dayEvents].sort((a, b) => ts(a) - ts(b)).map(e => {
    const d = new Date(e.timestamp);
    const pct = ((d.getHours() * 60 + d.getMinutes()) / 1440) * 100;
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return `<span class="tl-mark lane-${lane[e.type]}" style="left:${pct.toFixed(2)}%" title="${time}">${icon[e.type]}</span>`;
  }).join('');
  const ticks = [0, 6, 12, 18, 24].map(h => `<span class="tl-tick" style="left:${(h / 24) * 100}%">${h}</span>`).join('');
  return `<div class="timeline" aria-label="24 hour timeline">${marks}<div class="tl-axis">${ticks}</div></div>`;
}

// ---- weekly data (Insights) ----
export function weekData(events, s, k) {
  const [a, b] = weekRange(s, k);
  const wk = inRange(events, a, b);
  const smokes = wk.filter(e => e.type === 'smoke');
  const urges = wk.filter(e => e.type === 'urge_resisted');
  const meals = events.filter(e => e.type === 'meal');
  const water = events.filter(e => e.type === 'water');

  // Cigarettes per day
  const days = [];
  for (let i = 0; i < 7; i++) {
    const d0 = addDays(a, i), d1 = addDays(a, i + 1);
    const ds = inRange(smokes, d0, d1);
    days.push({ date: d0, early: ds.filter(e => e.early).length, onTime: ds.filter(e => !e.early).length });
  }

  // Post-meal: cigarette within 30 min after the most recent meal
  const byType = Object.fromEntries(MEAL_TYPES.map(t => [t, { cigs: 0, meals: 0, mealsFollowed: 0 }]));
  let postMeal = 0, afterTea = 0, afterNoTea = 0;
  for (const sm of smokes) {
    const t = ts(sm);
    let meal = null;
    for (const m of meals) {
      const mt = ts(m);
      if (mt <= t && t - mt <= 30 * MIN && (!meal || mt > ts(meal))) meal = m;
    }
    if (meal) {
      postMeal++;
      if (byType[meal.mealType]) byType[meal.mealType].cigs++;
      if (meal.withTeaCoffee) afterTea++; else afterNoTea++;
    }
  }
  // How often each meal type was followed by a cigarette within 30 min
  for (const m of inRange(meals, a, b)) {
    const bt = byType[m.mealType]; if (!bt) continue;
    bt.meals++;
    const mt = ts(m);
    if (smokes.some(sm => ts(sm) >= mt && ts(sm) - mt <= 30 * MIN)) bt.mealsFollowed++;
  }

  // Water in the 60 min before each cigarette vs before each resisted urge
  const waterBefore = list => {
    if (!list.length) return null;
    const total = list.reduce((acc, e) => {
      const t = ts(e);
      return acc + water.filter(w => ts(w) < t && t - ts(w) <= 60 * MIN && w.id !== e.id)
        .reduce((x, w) => x + (Number(w.amountMl) || 0), 0);
    }, 0);
    return total / list.length;
  };

  // Peak hours
  const hourSmokes = Array(24).fill(0), hourUrges = Array(24).fill(0);
  smokes.forEach(e => hourSmokes[new Date(e.timestamp).getHours()]++);
  urges.forEach(e => hourUrges[new Date(e.timestamp).getHours()]++);

  return {
    start: a, end: b, days,
    total: smokes.length,
    early: smokes.filter(e => e.early).length,
    onTime: smokes.filter(e => !e.early).length,
    urges: urges.length,
    avgGap: avgGapMin(smokes),
    target: gapAt(s, a),
    postMeal, afterTea, afterNoTea, byType,
    waterBeforeSmoke: waterBefore(smokes),
    waterBeforeUrge: waterBefore(urges),
    hourSmokes, hourUrges,
  };
}

// Target vs actual average gap for each week up to `upto` (last 12 weeks).
export function weeksSeries(events, s, upto = weekIndex(s)) {
  const out = [];
  for (let k = Math.max(0, upto - 11); k <= upto; k++) {
    const [a, b] = weekRange(s, k);
    const smokes = inRange(events, a, b).filter(e => e.type === 'smoke');
    out.push({ k, target: gapAt(s, a), actual: avgGapMin(smokes) });
  }
  return out;
}

// ---- SVG charts ----
const W = 320, H = 170, PAD = { l: 28, r: 8, t: 18, b: 24 };

// Stacked bars (on-time + early) per day
export function barChart(days) {
  const max = Math.max(1, ...days.map(d => d.early + d.onTime));
  const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
  const bw = iw / days.length;
  const y = v => PAD.t + ih - (v / max) * ih;
  let g = '';
  const step = Math.max(1, Math.ceil(max / 4));
  for (let v = 0; v <= max; v += step) {
    g += `<line class="grid" x1="${PAD.l}" x2="${W - PAD.r}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${PAD.l - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  }
  days.forEach((d, i) => {
    const x = PAD.l + i * bw + bw * 0.18, w = bw * 0.64;
    const hOn = (d.onTime / max) * ih, hEarly = (d.early / max) * ih;
    if (d.onTime) g += `<rect class="bar-on" x="${x}" y="${PAD.t + ih - hOn}" width="${w}" height="${hOn}" rx="3"/>`;
    if (d.early) g += `<rect class="bar-early" x="${x}" y="${PAD.t + ih - hOn - hEarly}" width="${w}" height="${hEarly}" rx="3"/>`;
    const total = d.onTime + d.early;
    if (total) g += `<text class="val" x="${x + w / 2}" y="${PAD.t + ih - hOn - hEarly - 4}" text-anchor="middle">${total}</text>`;
    const lbl = d.date.toLocaleDateString([], { weekday: 'narrow' });
    g += `<text class="axis" x="${x + w / 2}" y="${H - 6}" text-anchor="middle">${lbl}</text>`;
  });
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Cigarettes per day">${g}</svg>
    <div class="legend"><span><i class="sw on"></i>On time</span><span><i class="sw early"></i>Early</span></div>`;
}

// Line chart for target vs actual gap (minutes)
export function gapLineChart(series) {
  const vals = series.flatMap(p => [p.target, p.actual]).filter(v => v != null);
  const max = Math.max(60, ...vals) * 1.1, min = 0;
  const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
  const n = series.length;
  const x = i => PAD.l + (n === 1 ? iw / 2 : (i / (n - 1)) * iw);
  const y = v => PAD.t + ih - ((v - min) / (max - min)) * ih;
  let g = '';
  const stepMin = max > 300 ? 120 : 60;
  for (let v = 0; v <= max; v += stepMin) {
    g += `<line class="grid" x1="${PAD.l}" x2="${W - PAD.r}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${PAD.l - 6}" y="${y(v) + 4}" text-anchor="end">${v / 60}h</text>`;
  }
  const path = (key, cls) => {
    let d = '', dots = '', pen = false;
    series.forEach((p, i) => {
      const v = p[key];
      if (v == null) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)} `; pen = true;
      dots += `<circle class="${cls}-dot" cx="${x(i)}" cy="${y(v)}" r="3"><title>Week ${p.k + 1}: ${fmtDur(v)}</title></circle>`;
    });
    return `<path class="${cls}" d="${d}"/>${dots}`;
  };
  g += path('target', 'line-target') + path('actual', 'line-actual');
  series.forEach((p, i) => {
    if (n <= 6 || i % 2 === 0 || i === n - 1) g += `<text class="axis" x="${x(i)}" y="${H - 6}" text-anchor="middle">W${p.k + 1}</text>`;
  });
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Target versus actual average gap">${g}</svg>
    <div class="legend"><span><i class="sw target"></i>Target gap</span><span><i class="sw actual"></i>Actual average</span></div>`;
}

// 24-cell heat strip (cigarettes + urges by hour)
export function heatStrip(hourSmokes, hourUrges) {
  const totals = hourSmokes.map((v, i) => v + hourUrges[i]);
  const max = Math.max(1, ...totals);
  const cells = totals.map((v, h) => {
    const a = v ? 0.15 + 0.85 * (v / max) : 0;
    return `<div class="heat-cell" style="--a:${a.toFixed(2)}" title="${String(h).padStart(2, '0')}:00 — ${hourSmokes[h]} cigarettes, ${hourUrges[h]} urges resisted"></div>`;
  }).join('');
  const labels = [0, 6, 12, 18, 23].map(h => `<span style="left:${((h + 0.5) / 24) * 100}%">${h}</span>`).join('');
  return `<div class="heat">${cells}</div><div class="heat-labels">${labels}</div>`;
}
