// app.js — routing, UI rendering and user interactions for Pause.

import * as db from './db.js';
import * as T from './timer.js';
import * as I from './insights.js';

const APP_VERSION = '1.1.0';
const CHECK_AGAIN_MS = 5 * T.MIN;  // urge flow "check again" timer
const RING_LEN = 2 * Math.PI * 88; // ring circumference (r=88)

const ICON = { smoke: '🚬', water: '💧', meal: '🍽️', urge_resisted: '🌿' };
const LABEL = { smoke: 'Cigarette', water: 'Water', meal: 'Meal', urge_resisted: 'Urge resisted' };
const MEAL_ICON = { breakfast: '🥣', lunch: '🍛', dinner: '🍲', snack: '🍪' };

const state = {
  events: [],          // sorted ascending by timestamp
  settings: null,
  route: 'home',
  insightsWeek: null,  // null = current week
  historyDays: 30,     // days shown in History before "Show more"
  urge: null,          // urge flow state { phase, waitUntil }
  wakeLock: null,
  wakePending: false,
  toastTimer: null,
  lastReviewCheck: 0,
};

// ---------- helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cap = s => s ? s[0].toUpperCase() + s.slice(1) : '';
const uid = () => db.newId(); // UUID v4 — safe for future cloud sync
const sortEvents = list => list.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
const fmtTime = d => new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const pad = n => String(n).padStart(2, '0');
function toLocalInput(d) {
  const x = new Date(d);
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}T${pad(x.getHours())}:${pad(x.getMinutes())}`;
}
function dayLabel(d) {
  const today = T.startOfDay(new Date());
  const day = T.startOfDay(d);
  const diff = Math.round((today - day) / T.DAY);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return day.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}
function eventText(e) {
  if (e.type === 'meal') return `${cap(e.mealType || 'meal')}${e.withTeaCoffee ? ' ☕' : ''}`;
  if (e.type === 'water') return `Water · ${e.amountMl || state.settings.glassMl} ml`;
  return LABEL[e.type] || e.type;
}

// Light haptic tap (Android Chrome). Silently ignored where unsupported.
function haptic(ms = 18) {
  try { if (navigator.vibrate) navigator.vibrate(ms); } catch { /* ignore */ }
}

// ---------- persistence ----------
async function saveSettings() {
  const ok = await db.putSettings(state.settings);
  if (!ok) showToast("Couldn't save settings on this device");
}

async function addEvent(partial, msg) {
  const nowIso = new Date().toISOString(); // ISO UTC
  const ev = { id: uid(), timestamp: nowIso, ...partial, createdAt: nowIso, updatedAt: nowIso };
  if (ev.type === 'water' && !ev.amountMl) ev.amountMl = state.settings.glassMl;
  if (['smoke', 'water', 'meal'].includes(ev.type)) haptic();
  state.events.push(ev);
  sortEvents(state.events);
  const ok = await db.putEvent(ev);
  refresh();
  if (!ok) showToast("Couldn't save — storage unavailable");
  else if (msg) showToast(msg, () => removeEvent(ev.id, true));
  return ev;
}

async function updateEvent(ev) {
  ev = { ...ev, updatedAt: new Date().toISOString() };
  const i = state.events.findIndex(e => e.id === ev.id);
  if (i >= 0) state.events[i] = ev;
  sortEvents(state.events);
  await db.putEvent(ev);
  refresh();
}

async function removeEvent(id, silent = false) {
  const ev = state.events.find(e => e.id === id);
  if (!ev) return;
  state.events = state.events.filter(e => e.id !== id);
  await db.deleteEvent(id);
  refresh();
  if (!silent) showToast(`${LABEL[ev.type]} deleted`, async () => {
    state.events.push(ev); sortEvents(state.events); await db.putEvent(ev); refresh();
  });
}

// ---------- routing ----------
const ROUTES = ['home', 'history', 'insights', 'settings'];

function route() {
  const name = (location.hash || '#home').slice(1);
  state.route = ROUTES.includes(name) ? name : 'home';
  ROUTES.forEach(r => { $(`#view-${r}`).hidden = r !== state.route; });
  $$('.tabbar a').forEach(a => a.classList.toggle('active', a.dataset.tab === state.route));
  closeSheet();
  render();
  window.scrollTo(0, 0);
  updateWakeLock();
}

function render() {
  if (state.route === 'home') renderHome();
  else if (state.route === 'history') renderHistory();
  else if (state.route === 'insights') renderInsights();
  else if (state.route === 'settings') renderSettings();
}
// Re-render after data changes (keeps scroll position on list views).
function refresh() { render(); }

// ---------- HOME ----------
function renderHome() {
  const s = state.settings;
  const week = T.weekIndex(s) + 1;
  $('#home-week').textContent = `Week ${week}`;
  $('#gap-line').textContent = `Current gap: ${T.fmtDur(T.gapMin(s))} · Week ${week}`;

  // One-time banner after a weekly review
  $('#banner').hidden = !s.pendingBanner;
  $('#banner-text').textContent = s.pendingBanner || '';

  // Gentle backup reminder (> 7 days since last backup, or since start if never backed up)
  const since = Date.now() - Date.parse(s.lastBackupAt || s.startDate);
  const snoozed = s.backupSnoozeUntil && Date.now() < Date.parse(s.backupSnoozeUntil);
  const showBackup = state.events.length > 0 && since > 7 * T.DAY && !snoozed;
  $('#backup-reminder').hidden = !showBackup;
  if (showBackup) {
    $('#backup-text').textContent = s.lastBackupAt
      ? `Last backup was ${Math.floor(since / T.DAY)} days ago. Your data lives only on this phone — save a copy?`
      : 'You haven\'t backed up yet. Your data lives only on this phone — save a copy?';
  }

  // Today strip
  const today = I.inRange(state.events, T.startOfDay(new Date()), T.addDays(T.startOfDay(new Date()), 1));
  $('#t-smoke').textContent = today.filter(e => e.type === 'smoke').length;
  $('#t-water').textContent = today.filter(e => e.type === 'water').length;
  $('#t-meal').textContent = today.filter(e => e.type === 'meal').length;

  tickHome();
}

function tickHome() {
  const g = T.gapState(state.events, state.settings);
  const ring = $('#ring-progress');
  const label = $('#ring-label'), time = $('#ring-time'), sub = $('#ring-sub');
  ring.classList.remove('amber', 'green', 'none');
  time.classList.remove('green', 'small-text');

  if (g.status === 'none') {
    ring.classList.add('none');
    ring.style.strokeDashoffset = RING_LEN;
    label.textContent = '';
    time.textContent = 'Ready';
    time.classList.add('small-text');
    sub.textContent = 'No cigarette logged yet';
  } else if (g.status === 'locked') {
    const frac = Math.min(1, Math.max(0, 1 - g.remaining / g.gapMs)); // elapsed fraction
    ring.style.strokeDashoffset = RING_LEN * (1 - frac);
    if (g.remaining <= g.gapMs * 0.25) ring.classList.add('amber');
    label.textContent = 'Gap active';
    time.textContent = T.fmtHMS(g.remaining);
    sub.textContent = 'to go';
  } else {
    ring.classList.add('green');
    ring.style.strokeDashoffset = 0;
    label.textContent = 'Clear';
    time.textContent = T.fmtHMS(g.since);
    time.classList.add('green');
    sub.textContent = `Clear · ${T.fmtDur(Math.floor(g.since / T.MIN))} since last cigarette`;
  }
}

function onWater() { addEvent({ type: 'water' }, `💧 Water logged · ${state.settings.glassMl} ml`); }

function onSmoke() {
  const g = T.gapState(state.events, state.settings);
  if (g.status === 'locked') openUrge();
  else addEvent({ type: 'smoke', early: false }, '🚬 Logged · timer restarted');
}

// ---------- URGE FLOW ----------
function openUrge() {
  state.urge = { phase: 'main', waitUntil: 0, rendered: null };
  $('#modal').className = 'modal';
  $('#modal').hidden = false;
  renderUrge();
}

function closeUrge() {
  state.urge = null;
  $('#modal').hidden = true;
  $('#modal').innerHTML = '';
}

// Full render only when the phase changes; tickUrge() updates live text every second.
function renderUrge() {
  const u = state.urge; if (!u) return;
  const g = T.gapState(state.events, state.settings);
  if (u.phase === 'main' && g.status !== 'locked') u.phase = 'done';
  if (u.rendered === u.phase) return tickUrge();
  u.rendered = u.phase;
  let body = '';
  if (u.phase === 'main') {
    body = `
      <div class="big-emoji">💧</div>
      <p class="headline"><span data-live="remaining"></span> to go. Drink a glass of water first.</p>
      <p class="muted">Most urges are thirst in disguise. Give water a chance.</p>
      <div class="stack">
        <button class="btn water" data-act="water">💧 Drink water</button>
        <button class="btn" data-act="resisted">🌿 I resisted</button>
        <button class="btn secondary" data-act="smoke-anyway">Smoke anyway</button>
      </div>`;
  } else if (u.phase === 'wait') {
    body = `
      <div class="big-emoji">⏳</div>
      <p class="headline">Water logged. Let's check again in</p>
      <p class="countdown" data-live="wait"></p>
      <p class="muted">Breathe slowly. The urge usually fades in a few minutes.</p>
      <div class="stack">
        <button class="btn" data-act="resisted">🌿 Urge passed</button>
      </div>`;
  } else if (u.phase === 'ask') {
    body = `
      <div class="big-emoji">🤔</div>
      <p class="headline">Still want to smoke?</p>
      <div class="stack">
        <button class="btn primary" data-act="still-no">No, urge passed</button>
        <button class="btn" data-act="still-yes">Yes</button>
      </div>`;
  } else if (u.phase === 'done') {
    body = `
      <div class="big-emoji">✅</div>
      <p class="headline">Your gap is complete.</p>
      <div class="stack">
        <button class="btn" data-act="log-smoke">🚬 Log cigarette</button>
        <button class="btn ghost" data-act="close">Close</button>
      </div>`;
  }
  $('#modal').innerHTML = `<button class="icon-btn modal-close" data-act="close" aria-label="Close">✕</button><div class="modal-inner">${body}</div>`;
  tickUrge();
}

function tickUrge() {
  const u = state.urge; if (!u) return;
  const g = T.gapState(state.events, state.settings);
  if (u.phase === 'main') {
    if (g.status !== 'locked') { u.phase = 'done'; return renderUrge(); }
    const el = $('[data-live="remaining"]'); if (el) el.textContent = T.fmtRemainingWords(g.remaining);
  } else if (u.phase === 'wait') {
    const left = u.waitUntil - Date.now();
    if (left <= 0) { u.phase = 'ask'; return renderUrge(); }
    const el = $('[data-live="wait"]'); if (el) el.textContent = T.fmtMS(left);
  }
}

async function onUrgeAction(act) {
  const u = state.urge; if (!u) return;
  switch (act) {
    case 'water':
      await addEvent({ type: 'water' }, `💧 Water logged · ${state.settings.glassMl} ml`);
      u.phase = 'wait'; u.waitUntil = Date.now() + CHECK_AGAIN_MS; renderUrge(); break;
    case 'resisted':
    case 'still-no':
      closeUrge(); await addEvent({ type: 'urge_resisted' }, '🌿 Urge resisted. Well done.'); break;
    case 'still-yes':
      u.phase = 'main'; renderUrge(); break;
    case 'smoke-anyway':
      closeUrge(); await addEvent({ type: 'smoke', early: true }, 'Logged · timer restarted'); break;
    case 'log-smoke':
      closeUrge(); await addEvent({ type: 'smoke', early: false }, '🚬 Logged · timer restarted'); break;
    case 'close':
      closeUrge(); break;
  }
}

// ---------- SHEETS / DIALOGS ----------
function openSheet(html, onMount) {
  const sheet = $('#sheet');
  sheet.innerHTML = html;
  sheet.hidden = false;
  $('#backdrop').hidden = false;
  if (onMount) onMount(sheet);
}
function closeSheet() {
  $('#sheet').hidden = true;
  $('#sheet').innerHTML = '';
  $('#backdrop').hidden = true;
}

// Generic confirmation dialog → Promise<boolean>
function confirmDialog({ title, body, ok = 'Confirm', danger = false }) {
  return new Promise(resolve => {
    const m = $('#modal');
    m.className = 'modal confirm';
    m.innerHTML = `<div class="modal-inner">
      <h2>${esc(title)}</h2><p class="muted">${esc(body)}</p>
      <div class="btn-row"><button class="btn ghost" data-c="no">Cancel</button>
      <button class="btn ${danger ? 'danger' : 'primary'}" data-c="yes">${esc(ok)}</button></div></div>`;
    m.hidden = false;
    m.onclick = e => {
      const b = e.target.closest('[data-c]');
      if (!b && e.target !== m) return;
      m.hidden = true; m.innerHTML = ''; m.onclick = null; m.className = 'modal';
      resolve(b ? b.dataset.c === 'yes' : false);
    };
  });
}

// ---------- MEAL SHEET ----------
function mealButtons(selected) {
  return I.MEAL_TYPES.map(t => `<button type="button" class="meal-opt ${t === selected ? 'selected' : ''}" data-meal="${t}">
    <span class="emoji">${MEAL_ICON[t]}</span><span>${cap(t)}</span></button>`).join('');
}
function teaToggle(id, checked = false) {
  return `<label class="check-row" for="${id}"><span>☕ with tea/coffee</span>
    <span class="switch"><input type="checkbox" id="${id}" ${checked ? 'checked' : ''}><span></span></span></label>`;
}

function openMealSheet() {
  const pre = T.defaultMealType(new Date());
  openSheet(`<h2>Log a meal</h2>
    <div class="meal-grid">${mealButtons(pre)}</div>
    ${teaToggle('meal-tea')}
    <p class="muted small">Tap a meal to log it. Meals don't affect your timer.</p>`, root => {
    $$('[data-meal]', root).forEach(b => b.addEventListener('click', () => {
      const tea = $('#meal-tea', root).checked;
      const type = b.dataset.meal;
      closeSheet();
      addEvent({ type: 'meal', mealType: type, withTeaCoffee: tea }, `${MEAL_ICON[type]} ${cap(type)} logged`);
    }));
  });
}

// ---------- HISTORY ----------
function renderHistory() {
  const view = $('#view-history');
  const groups = new Map();
  [...state.events].reverse().forEach(e => {
    const k = T.dayKey(e.timestamp);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e); // newest first within the day
  });
  const keys = [...groups.keys()];
  const shown = keys.slice(0, state.historyDays);

  const cards = shown.map(k => {
    const evs = groups.get(k);
    const st = I.dayStats(evs);
    const list = evs.map(e => `<li class="ev" data-id="${e.id}">
        <span class="ic">${ICON[e.type]}</span>
        <span class="what">${esc(eventText(e))}${e.type === 'smoke' && e.early ? '<span class="tag early">early</span>' : ''}</span>
        <span class="time">${fmtTime(e.timestamp)}</span></li>`).join('');
    return `<div class="card">
      <div class="card-head"><h3>${dayLabel(evs[0].timestamp)}</h3><span class="muted small">${evs.length} entries</span></div>
      <div class="stats">
        <span>🚬 <b>${st.smokes}</b></span>
        <span>Avg gap <b>${st.avgGap != null ? T.fmtDur(st.avgGap) : '—'}</b></span>
        <span>Early <b>${st.early}</b></span>
        <span>💧 <b>${st.glasses}</b> glasses · <b>${st.waterMl}</b> ml</span>
        <span>🌿 Resisted <b>${st.urges}</b></span>
      </div>
      ${I.timelineStrip(evs)}
      <ul class="ev-list">${list}</ul>
    </div>`;
  }).join('');

  view.innerHTML = `
    <header class="topbar"><h1>History</h1></header>
    <p class="muted small">Tap or long-press an entry to edit its time. Swipe left to delete.</p>
    ${cards || '<div class="empty">Nothing logged yet.<br>Entries you log will show up here.</div>'}
    ${keys.length > shown.length ? '<button class="btn ghost" id="more-days">Show older days</button>' : ''}
    <div class="dock"><button class="btn primary" id="add-past">＋ Add past entry</button></div>`;
  view.classList.add('has-dock');

  $('#add-past').onclick = openAddPastSheet;
  const more = $('#more-days');
  if (more) more.onclick = () => { state.historyDays += 30; renderHistory(); };
  $$('.ev', view).forEach(attachRowGestures);
}

// Tap / long-press → edit sheet; swipe left → delete (with undo).
function attachRowGestures(li) {
  const id = li.dataset.id;
  let x0 = 0, y0 = 0, dx = 0, swiping = false, pressTimer = null, handled = false;
  li.addEventListener('pointerdown', e => {
    x0 = e.clientX; y0 = e.clientY; dx = 0; swiping = false; handled = false;
    pressTimer = setTimeout(() => { handled = true; openEditSheet(id); }, 550);
  });
  li.addEventListener('pointermove', e => {
    const mx = e.clientX - x0, my = e.clientY - y0;
    if (Math.abs(mx) > 10 || Math.abs(my) > 10) clearTimeout(pressTimer);
    if (!swiping && Math.abs(mx) > 14 && Math.abs(mx) > Math.abs(my)) swiping = true;
    if (swiping) { dx = Math.min(0, mx); li.style.transform = `translateX(${dx}px)`; }
  });
  const end = () => {
    clearTimeout(pressTimer);
    if (swiping) {
      handled = true;
      if (dx < -90) { li.style.transform = 'translateX(-100%)'; setTimeout(() => removeEvent(id), 150); }
      else li.style.transform = '';
    }
  };
  li.addEventListener('pointerup', end);
  li.addEventListener('pointercancel', () => { clearTimeout(pressTimer); li.style.transform = ''; });
  li.addEventListener('contextmenu', e => e.preventDefault());
  li.addEventListener('click', () => { if (!handled) openEditSheet(id); });
}

function openEditSheet(id) {
  const ev = state.events.find(e => e.id === id);
  if (!ev) return;
  let extra = '';
  if (ev.type === 'meal') extra = `<div class="meal-grid">${mealButtons(ev.mealType)}</div>${teaToggle('ed-tea', ev.withTeaCoffee)}`;
  if (ev.type === 'water') extra = `<div class="field"><label for="ed-ml">Amount (ml)</label><input id="ed-ml" type="number" min="10" max="2000" step="10" value="${ev.amountMl || state.settings.glassMl}"></div>`;
  if (ev.type === 'smoke') extra = `<label class="check-row" for="ed-early"><span>Logged before gap ended (early)</span>
      <span class="switch"><input type="checkbox" id="ed-early" ${ev.early ? 'checked' : ''}><span></span></span></label>`;
  openSheet(`<h2>${ICON[ev.type]} Edit ${LABEL[ev.type].toLowerCase()}</h2>
    <div class="field"><label for="ed-time">Time</label><input id="ed-time" type="datetime-local" value="${toLocalInput(ev.timestamp)}"></div>
    <div class="stack">${extra}
      <button class="btn primary" id="ed-save">Save</button>
      <button class="btn danger" id="ed-del">Delete</button>
    </div>`, root => {
    let meal = ev.mealType;
    $$('[data-meal]', root).forEach(b => b.addEventListener('click', () => {
      meal = b.dataset.meal;
      $$('[data-meal]', root).forEach(x => x.classList.toggle('selected', x === b));
    }));
    $('#ed-save', root).onclick = () => {
      const t = new Date($('#ed-time', root).value);
      if (isNaN(t)) return showToast('Please pick a valid time');
      if (+t > Date.now() + T.MIN) return showToast("Time can't be in the future");
      const next = { ...ev, timestamp: t.toISOString() };
      if (ev.type === 'meal') { next.mealType = meal; next.withTeaCoffee = $('#ed-tea', root).checked; }
      if (ev.type === 'water') next.amountMl = Math.max(10, parseInt($('#ed-ml', root).value, 10) || state.settings.glassMl);
      if (ev.type === 'smoke') next.early = $('#ed-early', root).checked;
      closeSheet();
      updateEvent(next);
      showToast('Entry updated');
    };
    $('#ed-del', root).onclick = () => { closeSheet(); removeEvent(id); };
  });
}

function openAddPastSheet() {
  let type = 'smoke', meal = T.defaultMealType(new Date());
  const typeBtns = ['smoke', 'water', 'meal', 'urge_resisted'].map(t =>
    `<button type="button" data-type="${t}" class="${t === type ? 'selected' : ''}"><span class="emoji">${ICON[t]}</span><span>${LABEL[t]}</span></button>`).join('');
  openSheet(`<h2>Add a past entry</h2>
    <div class="seg">${typeBtns}</div>
    <div class="field"><label for="ap-time">When</label><input id="ap-time" type="datetime-local" value="${toLocalInput(new Date())}"></div>
    <div id="ap-meal" hidden><div class="meal-grid">${mealButtons(meal)}</div>${teaToggle('ap-tea')}</div>
    <div id="ap-water" class="field" hidden><label for="ap-ml">Amount (ml)</label><input id="ap-ml" type="number" min="10" max="2000" step="10" value="${state.settings.glassMl}"></div>
    <p id="ap-note" class="muted small">Early/on-time is worked out from your gap at that time.</p>
    <button class="btn primary" id="ap-save">Add entry</button>`, root => {
    const sync = () => {
      $$('[data-type]', root).forEach(b => b.classList.toggle('selected', b.dataset.type === type));
      $('#ap-meal', root).hidden = type !== 'meal';
      $('#ap-water', root).hidden = type !== 'water';
      $('#ap-note', root).hidden = type !== 'smoke';
    };
    $$('[data-type]', root).forEach(b => b.addEventListener('click', () => { type = b.dataset.type; sync(); }));
    $$('[data-meal]', root).forEach(b => b.addEventListener('click', () => {
      meal = b.dataset.meal; $$('[data-meal]', root).forEach(x => x.classList.toggle('selected', x === b));
    }));
    sync();
    $('#ap-save', root).onclick = () => {
      const t = new Date($('#ap-time', root).value);
      if (isNaN(t)) return showToast('Please pick a valid time');
      if (+t > Date.now() + T.MIN) return showToast("Time can't be in the future");
      const ev = { type, timestamp: t.toISOString() };
      if (type === 'smoke') ev.early = T.wasEarly(state.events, t, state.settings);
      if (type === 'meal') { ev.mealType = meal; ev.withTeaCoffee = $('#ap-tea', root).checked; }
      if (type === 'water') ev.amountMl = Math.max(10, parseInt($('#ap-ml', root).value, 10) || state.settings.glassMl);
      closeSheet();
      addEvent(ev, `${ICON[type]} Past entry added`);
    };
  });
}

// ---------- INSIGHTS ----------
function renderInsights() {
  const s = state.settings;
  const current = T.weekIndex(s);
  const k = state.insightsWeek == null ? current : Math.min(state.insightsWeek, current);
  const w = I.weekData(state.events, s, k);
  const series = I.weeksSeries(state.events, s, k);
  const range = `${w.start.toLocaleDateString([], { day: 'numeric', month: 'short' })} – ${T.addDays(w.end, -1).toLocaleDateString([], { day: 'numeric', month: 'short' })}`;
  const pct = (a, b) => b ? Math.round((a / b) * 100) : 0;
  const ml = v => v == null ? '—' : `${Math.round(v)} ml`;

  const mealRows = I.MEAL_TYPES.map(t => {
    const b = w.byType[t];
    return `<div class="row"><span>${MEAL_ICON[t]} ${cap(t)}</span>
      <span>${b.cigs} cig${b.cigs === 1 ? '' : 's'} (${pct(b.cigs, w.total)}%)${b.meals ? ` · after ${b.mealsFollowed} of ${b.meals} meals` : ''}</span></div>`;
  }).join('');

  $('#view-insights').innerHTML = `
    <header class="topbar"><h1>Insights</h1></header>
    <div class="dock"><div class="week-nav">
      <button id="wk-prev" aria-label="Previous week" ${k <= 0 ? 'disabled' : ''}>‹</button>
      <div class="label"><b>Week ${k + 1}${k === current ? ' · this week' : ''}</b><span class="muted small">${range}</span></div>
      <button id="wk-next" aria-label="Next week" ${k >= current ? 'disabled' : ''}>›</button>
    </div></div>

    <div class="card">
      <h3>Cigarettes per day</h3>
      ${I.barChart(w.days)}
    </div>

    <div class="card">
      <h3>Target gap vs actual average</h3>
      <p class="muted small">This week: target ${T.fmtDur(w.target)} · actual ${w.avgGap != null ? T.fmtDur(w.avgGap) : '—'} (overnight gaps excluded)</p>
      ${I.gapLineChart(series)}
    </div>

    <div class="card">
      <h3>Early vs on time</h3>
      <div class="kpis">
        <div class="kpi"><b>${w.onTime}</b><span>On time</span></div>
        <div class="kpi amber"><b>${w.early}</b><span>Early</span></div>
        <div class="kpi green"><b>${w.urges}</b><span>Urges resisted</span></div>
      </div>
      ${w.total ? `<div class="split"><i style="width:${pct(w.onTime, w.total)}%;background:var(--accent)"></i><i style="width:${pct(w.early, w.total)}%;background:var(--amber)"></i></div>
      <p class="muted small">${pct(w.early, w.total)}% early this week. The gap goes up when early is 30% or less.</p>` : '<p class="muted small">No cigarettes logged this week.</p>'}
    </div>

    <div class="card">
      <h3>After meals</h3>
      <p><b>${pct(w.postMeal, w.total)}%</b> <span class="muted">of cigarettes were within 30 min after a meal (${w.postMeal} of ${w.total}).</span></p>
      <div class="rows">${mealRows}
        <div class="row"><span>☕ After tea/coffee meals</span><span>${w.afterTea} cig${w.afterTea === 1 ? '' : 's'}</span></div>
        <div class="row"><span>Without tea/coffee</span><span>${w.afterNoTea} cig${w.afterNoTea === 1 ? '' : 's'}</span></div>
      </div>
    </div>

    <div class="card">
      <h3>Water vs urges</h3>
      <p class="muted small">Average water in the 60 minutes before…</p>
      <div class="rows">
        <div class="row"><span>🚬 each cigarette</span><span>${ml(w.waterBeforeSmoke)}</span></div>
        <div class="row"><span>🌿 each resisted urge</span><span>${ml(w.waterBeforeUrge)}</span></div>
      </div>
    </div>

    <div class="card">
      <h3>Peak urge hours</h3>
      <p class="muted small">Cigarettes + resisted urges by hour of day.</p>
      ${I.heatStrip(w.hourSmokes, w.hourUrges)}
    </div>`;

  $('#view-insights').classList.add('has-dock');
  $('#wk-prev').onclick = () => { state.insightsWeek = k - 1; renderInsights(); };
  $('#wk-next').onclick = () => { state.insightsWeek = k + 1 >= current ? null : k + 1; renderInsights(); };
}

// ---------- SETTINGS ----------
function switchHtml(id, checked) {
  return `<span class="switch"><input type="checkbox" id="${id}" ${checked ? 'checked' : ''}><span></span></span>`;
}

function renderSettings() {
  const s = state.settings;
  const capOn = s.gapCapMin != null;
  const notifSupported = 'Notification' in window;
  const view = $('#view-settings');
  view.classList.add('settings');
  view.innerHTML = `
    <header class="topbar"><h1>Settings</h1><span class="muted small">Week ${T.weekIndex(s) + 1}</span></header>

    <div class="card">
      <h3>Gap</h3>
      <div class="field"><span class="lbl">Current gap<span class="hint">${s.manualAdjustMin ? `Includes ${s.manualAdjustMin} min manual step back` : 'Rises weekly when early cigarettes ≤ 30%'}</span></span><b>${T.fmtDur(T.gapMin(s))}</b></div>
      <button class="btn" id="step-back">⏪ Step back 10 min</button>
      <div class="field"><label for="base-gap">Base gap (minutes)<span class="hint">Changing this resets your current gap to it</span></label><input id="base-gap" type="number" min="15" max="720" step="5" value="${s.baseGapMin}"></div>
      <div class="field"><label for="inc">Weekly increase (minutes)</label><input id="inc" type="number" min="0" max="120" step="5" value="${s.weeklyIncrementMin}"></div>
      <div class="field"><label for="cap-on">Cap the gap<span class="hint">Stop increasing once this is reached</span></label>${switchHtml('cap-on', capOn)}</div>
      <div class="field" ${capOn ? '' : 'hidden'}><label for="cap">Cap (minutes)</label><input id="cap" type="number" min="15" max="1440" step="10" value="${s.gapCapMin ?? 240}"></div>
      <div class="field"><label for="paused">Pause automatic increase</label>${switchHtml('paused', s.reductionPaused)}</div>
    </div>

    <div class="card">
      <h3>Logging</h3>
      <div class="field"><label for="glass">Glass size (ml)</label><input id="glass" type="number" min="50" max="1000" step="10" value="${s.glassMl}"></div>
      <div class="field"><label for="notif">End-of-gap notification<span class="hint">${notifSupported ? 'Says "Your gap is complete". Works while the app is open or in the background.' : 'Not supported in this browser.'}</span></label>${switchHtml('notif', s.endOfGapNotification)}</div>
      <div class="field"><label for="theme">Light mode</label>${switchHtml('theme', s.theme === 'light')}</div>
    </div>

    <div class="card">
      <h3>Your data</h3>
      <p class="muted small">Everything is stored only on this device. Back up regularly.</p>
      <div class="field"><span class="lbl">Last backup<span class="hint">${db.isPersisted() ? 'Storage is protected from automatic clearing' : 'Browser may clear data if storage runs low — keep backups'}</span></span>
        <b id="last-backup">${s.lastBackupAt ? new Date(s.lastBackupAt).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Never'}</b></div>
      <div class="actions-list">
        <button class="btn primary" id="exp-json">💾 Back up now (JSON)</button>
        <button class="btn" id="imp-json">⬆️ Import / restore backup</button>
        <button class="btn" id="exp-csv">⬇️ Export CSV</button>
        <button class="btn danger" id="reset">Reset all data</button>
      </div>
    </div>

    <p class="muted small" style="text-align:center">Pause v${APP_VERSION} · started ${new Date(s.startDate).toLocaleDateString()} · works offline</p>`;

  const num = (id, min, max, fallback) => {
    const v = parseInt($(id).value, 10);
    return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  };
  const commit = async (msg) => { T.recordGap(state.settings); await saveSettings(); renderSettings(); if (msg) showToast(msg); };

  $('#step-back').onclick = () => {
    if (T.gapMin(s) <= 10) return showToast('Gap is already at the minimum');
    s.manualAdjustMin = (s.manualAdjustMin || 0) - 10;
    commit(`Gap is now ${T.fmtDur(T.gapMin(s))}`);
  };
  $('#base-gap').onchange = () => {
    s.baseGapMin = num('#base-gap', 15, 720, s.baseGapMin);
    s.currentGapMin = s.baseGapMin; s.manualAdjustMin = 0;
    commit(`Gap set to ${T.fmtDur(s.baseGapMin)}`);
  };
  $('#inc').onchange = () => { s.weeklyIncrementMin = num('#inc', 0, 120, s.weeklyIncrementMin); commit('Saved'); };
  $('#cap-on').onchange = e => { s.gapCapMin = e.target.checked ? 240 : null; commit(); };
  const capEl = $('#cap'); if (capEl) capEl.onchange = () => { s.gapCapMin = num('#cap', 15, 1440, 240); commit('Saved'); };
  $('#paused').onchange = e => { s.reductionPaused = e.target.checked; commit(e.target.checked ? 'Automatic increase paused' : 'Automatic increase on'); };
  $('#glass').onchange = () => { s.glassMl = num('#glass', 50, 1000, s.glassMl); commit('Saved'); };
  $('#theme').onchange = e => { s.theme = e.target.checked ? 'light' : 'dark'; applyTheme(); saveSettings(); };
  $('#notif').onchange = async e => {
    if (!e.target.checked) { s.endOfGapNotification = false; return commit(); }
    if (!notifSupported) { e.target.checked = false; return showToast('Notifications are not supported here'); }
    try {
      const perm = await Notification.requestPermission();
      s.endOfGapNotification = perm === 'granted';
      if (perm !== 'granted') showToast('Permission not granted');
    } catch { s.endOfGapNotification = false; }
    // Don't notify for a gap that already ended before enabling.
    const last = T.lastSmoke(state.events);
    if (last && T.gapState(state.events, s).status === 'clear') s.lastNotifiedSmokeId = last.id;
    commit(s.endOfGapNotification ? 'Notifications on' : null);
  };
  $('#exp-csv').onclick = exportCSV;
  $('#exp-json').onclick = backupNow;
  $('#imp-json').onclick = () => { $('#import-file').value = ''; $('#import-file').click(); };
  $('#reset').onclick = resetAll;
}

function applyTheme() {
  const theme = state.settings?.theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  $('meta[name="theme-color"]').setAttribute('content', theme === 'light' ? '#f4f7f8' : '#000000');
}

// ---------- EXPORT / IMPORT ----------
function download(name, content, type) {
  try {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (e) { showToast('Export failed'); console.warn(e); }
}
const stamp = () => T.dayKey(new Date());

function exportCSV() {
  const q = v => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [['id', 'type', 'timestamp', 'local_date', 'local_time', 'early', 'mealType', 'withTeaCoffee', 'amountMl']];
  state.events.forEach(e => {
    const d = new Date(e.timestamp);
    rows.push([e.id, e.type, e.timestamp, T.dayKey(d), `${pad(d.getHours())}:${pad(d.getMinutes())}`,
      e.type === 'smoke' ? !!e.early : '', e.mealType ?? '', e.type === 'meal' ? !!e.withTeaCoffee : '', e.amountMl ?? '']);
  });
  download(`pause-events-${stamp()}.csv`, rows.map(r => r.map(q).join(',')).join('\n'), 'text/csv');
}

// Backup file: all events + settings + schemaVersion + export date.
function buildBackup() {
  const exportedAt = new Date().toISOString();
  const data = {
    app: 'pause', schemaVersion: db.SCHEMA_VERSION, appVersion: APP_VERSION, exportedAt,
    settings: { ...state.settings, lastBackupAt: exportedAt },
    events: state.events,
  };
  return { exportedAt, json: JSON.stringify(data, null, 2) };
}

// One tap: open the share sheet (Drive / WhatsApp / Files) when supported, else download.
async function backupNow() {
  const { exportedAt, json } = buildBackup();
  const name = `pause-backup-${stamp()}.json`;
  let done = false;
  try {
    const file = new File([json], name, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: 'Pause backup', text: `Pause backup ${stamp()}` });
      done = true;
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return showToast('Backup cancelled'); // user closed the share sheet
    console.warn('Share failed, falling back to download', e);
  }
  if (!done) { download(name, json, 'application/json'); done = true; }
  state.settings.lastBackupAt = exportedAt;
  state.settings.backupSnoozeUntil = null;
  await saveSettings();
  render();
  showToast('Backup saved');
}

const VALID_TYPES = new Set(['smoke', 'water', 'meal', 'urge_resisted']);
const MEAL_SET = new Set(I.MEAL_TYPES);

// Validate + migrate a parsed backup. Returns { events, invalid, settings, schemaVersion, exportedAt }.
function parseBackup(data) {
  const events = Array.isArray(data) ? data : data && data.events;
  if (!Array.isArray(events)) throw new Error('This file is not a Pause backup (no events found).');
  if (data && !Array.isArray(data) && data.app && data.app !== 'pause') throw new Error('This file is from a different app.');
  const ver = Array.isArray(data) ? 1 : (Number(data.schemaVersion ?? data.schema) || 1);
  if (ver > db.SCHEMA_VERSION) throw new Error('This backup was made by a newer version of Pause. Update the app first.');
  let invalid = 0;
  const valid = [];
  for (const e of events) {
    const ok = e && typeof e === 'object' && VALID_TYPES.has(e.type) && !isNaN(Date.parse(e.timestamp))
      && (e.type !== 'meal' || !e.mealType || MEAL_SET.has(e.mealType));
    if (!ok) { invalid++; continue; }
    valid.push(db.migrateEvent(e)); // bring old-schema records up to date (deterministic ids)
  }
  // Collapse duplicates inside the file itself (keep the newest edit).
  const byId = new Map();
  for (const e of valid) {
    const prev = byId.get(e.id);
    if (!prev || Date.parse(e.updatedAt) > Date.parse(prev.updatedAt)) byId.set(e.id, e);
  }
  return {
    events: [...byId.values()], invalid, schemaVersion: ver,
    settings: !Array.isArray(data) && data.settings ? data.settings : null,
    exportedAt: !Array.isArray(data) ? data.exportedAt : null,
  };
}

// Merge plan: new records, records where the backup copy is newer, and records already here.
function planMerge(incoming) {
  const local = new Map(state.events.map(e => [e.id, e]));
  const add = [], update = [];
  let same = 0;
  for (const e of incoming) {
    const cur = local.get(e.id);
    if (!cur) add.push(e);
    else if (Date.parse(e.updatedAt) > Date.parse(cur.updatedAt || 0)) update.push(e);
    else same++;
  }
  return { add, update, same };
}

function importPreview(parsed, plan) {
  return new Promise(resolve => {
    const ts = parsed.events.map(e => Date.parse(e.timestamp));
    const fmt = t => new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
    const range = ts.length ? `${fmt(Math.min(...ts))} – ${fmt(Math.max(...ts))}` : '—';
    const canSettings = !!parsed.settings;
    const m = $('#modal');
    m.className = 'modal confirm';
    m.innerHTML = `<div class="modal-inner">
      <h2>Import backup</h2>
      <div class="preview">
        <div class="row"><span>Records in file</span><span>${parsed.events.length}</span></div>
        <div class="row"><span>Date range</span><span>${range}</span></div>
        ${parsed.exportedAt ? `<div class="row"><span>Backed up</span><span>${new Date(parsed.exportedAt).toLocaleString()}</span></div>` : ''}
        <div class="row"><span>New records to add</span><span><b>${plan.add.length}</b></span></div>
        <div class="row"><span>Newer versions to update</span><span>${plan.update.length}</span></div>
        <div class="row"><span>Already on this phone (skipped)</span><span>${plan.same}</span></div>
        ${parsed.invalid ? `<div class="row"><span>Invalid records (ignored)</span><span>${parsed.invalid}</span></div>` : ''}
      </div>
      <p class="muted small">Nothing on this phone is deleted. Records are matched by ID, so no duplicates are created.</p>
      ${canSettings ? `<label class="check-row" for="imp-settings"><span>Also restore gap &amp; settings from backup</span>
        <span class="switch"><input type="checkbox" id="imp-settings" ${state.events.length === 0 ? 'checked' : ''}><span></span></span></label>` : ''}
      <div class="btn-row"><button class="btn ghost" data-c="no">Cancel</button>
        <button class="btn primary" data-c="yes" ${plan.add.length + plan.update.length || canSettings ? '' : 'disabled'}>Merge</button></div></div>`;
    m.hidden = false;
    m.onclick = e => {
      const b = e.target.closest('[data-c]');
      if (!b) return;
      const restoreSettings = !!$('#imp-settings', m)?.checked;
      m.hidden = true; m.innerHTML = ''; m.onclick = null; m.className = 'modal';
      resolve(b.dataset.c === 'yes' ? { restoreSettings } : null);
    };
  });
}

async function importJSON(file) {
  try {
    let data;
    try { data = JSON.parse(await file.text()); } catch { throw new Error('File is not valid JSON.'); }
    const parsed = parseBackup(data);
    const plan = planMerge(parsed.events);
    const choice = await importPreview(parsed, plan);
    if (!choice) return;
    const changes = [...plan.add, ...plan.update];
    if (changes.length && !(await db.putEvents(changes))) throw new Error('Could not write to storage.');
    const map = new Map(state.events.map(e => [e.id, e]));
    changes.forEach(e => map.set(e.id, e));
    state.events = sortEvents([...map.values()]);
    if (choice.restoreSettings && parsed.settings) {
      const keep = { lastBackupAt: state.settings.lastBackupAt, lastNotifiedSmokeId: state.settings.lastNotifiedSmokeId };
      state.settings = T.normalizeSettings({ ...parsed.settings, ...keep });
    }
    state.settings = T.runWeeklyReviews(state.events, state.settings, new Date()).settings;
    await saveSettings();
    applyTheme();
    render();
    showToast(`Added ${plan.add.length}, updated ${plan.update.length}`);
  } catch (e) {
    console.warn(e);
    showToast(`Import failed: ${e.message}`);
  }
}

async function resetAll() {
  const ok = await confirmDialog({
    title: 'Reset all data?',
    body: 'This permanently deletes every entry and setting on this device. Consider exporting a backup first.',
    ok: 'Delete everything', danger: true,
  });
  if (!ok) return;
  await db.clearAll();
  state.events = [];
  state.settings = T.createSettings(new Date());
  await saveSettings();
  applyTheme();
  render();
  showToast('All data reset');
}

// ---------- TOAST ----------
function showToast(msg, undo) {
  const t = $('#toast');
  clearTimeout(state.toastTimer);
  t.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button type="button">Undo</button>' : ''}`;
  t.hidden = false;
  if (undo) t.querySelector('button').onclick = () => { t.hidden = true; clearTimeout(state.toastTimer); undo(); };
  state.toastTimer = setTimeout(() => { t.hidden = true; }, undo ? 5000 : 2500);
}

// ---------- WAKE LOCK (keep screen on while Home is visible) ----------
async function updateWakeLock() {
  const want = state.route === 'home' && document.visibilityState === 'visible';
  try {
    if (want && !state.wakeLock && !state.wakePending && 'wakeLock' in navigator) {
      state.wakePending = true;
      const lock = await navigator.wakeLock.request('screen');
      state.wakeLock = lock;
      lock.addEventListener('release', () => { if (state.wakeLock === lock) state.wakeLock = null; });
      // Route may have changed while waiting.
      if (state.route !== 'home') { await lock.release(); state.wakeLock = null; }
    } else if (!want && state.wakeLock) {
      const lock = state.wakeLock; state.wakeLock = null;
      await lock.release();
    }
  } catch { state.wakeLock = null; /* unsupported or denied: fail silently */ }
  finally { state.wakePending = false; }
}

// ---------- NOTIFICATIONS (opt-in) ----------
async function checkNotification() {
  const s = state.settings;
  if (!s.endOfGapNotification || !('Notification' in window) || Notification.permission !== 'granted') return;
  const g = T.gapState(state.events, s);
  if (g.status !== 'clear' || s.lastNotifiedSmokeId === g.last.id) return;
  s.lastNotifiedSmokeId = g.last.id;
  saveSettings();
  if (Date.now() - g.end > 10 * T.MIN) return; // too stale (app was closed) — skip silently
  const opts = { body: 'Your gap is complete.', icon: './icons/icon-192.png', badge: './icons/icon-192.png', tag: 'pause-gap' };
  try {
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (reg) await reg.showNotification('Pause', opts);
    else new Notification('Pause', opts);
  } catch (e) { console.warn('Notification failed', e); }
}

// ---------- WEEKLY REVIEW CHECK ----------
async function checkReviews() {
  const res = T.runWeeklyReviews(state.events, state.settings, new Date());
  if (res.changed) {
    state.settings = res.settings;
    await saveSettings();
    render();
  }
}

// ---------- TICK (every second) ----------
function tick() {
  if (state.route === 'home') tickHome();
  if (state.urge) tickUrge();
  checkNotification();
  if (Date.now() - state.lastReviewCheck > 60 * 1000) { state.lastReviewCheck = Date.now(); checkReviews(); }
}

// ---------- SERVICE WORKER ----------
function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('./service-worker.js').catch(e => console.warn('SW registration failed', e));
  // When an updated worker takes over, reload once so the new version shows.
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded) return;
    reloaded = true;
    location.reload();
  });
}

// ---------- BOOT ----------
function bindStatic() {
  $('#btn-water').onclick = onWater;
  $('#btn-meal').onclick = openMealSheet;
  $('#btn-smoke').onclick = onSmoke;
  $('#banner-close').onclick = async () => { state.settings.pendingBanner = null; await saveSettings(); renderHome(); };
  $('#backup-now').onclick = backupNow;
  $('#backup-later').onclick = async () => {
    state.settings.backupSnoozeUntil = new Date(Date.now() + T.DAY).toISOString();
    await saveSettings(); renderHome();
  };
  $('#backdrop').onclick = closeSheet;
  $('#modal').addEventListener('click', e => {
    const b = e.target.closest('[data-act]');
    if (b && state.urge) onUrgeAction(b.dataset.act);
  });
  $('#import-file').onchange = e => { const f = e.target.files[0]; if (f) importJSON(f); };
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (!$('#sheet').hidden) closeSheet();
    else if (state.urge) closeUrge();
  });
  window.addEventListener('hashchange', route);
  document.addEventListener('visibilitychange', () => {
    updateWakeLock();
    if (document.visibilityState === 'visible') { checkReviews(); render(); }
  });
}

async function boot() {
  await db.init();
  state.events = sortEvents(await db.getAllEvents());
  const now = new Date();
  const stored = await db.getSettings();
  const settings = stored ? T.normalizeSettings(stored, now) : T.createSettings(now);
  state.settings = T.runWeeklyReviews(state.events, settings, now).settings;
  await saveSettings();
  applyTheme();
  bindStatic();
  route();
  setInterval(tick, 1000);
  tick();
  registerSW();
}

boot().catch(e => {
  console.error(e);
  document.body.insertAdjacentHTML('afterbegin', `<p style="padding:16px;color:#f87171">Pause failed to start: ${esc(e.message)}</p>`);
});
