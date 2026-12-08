// db.js — storage layer.
// Uses IndexedDB (stores: "events" keyed by UUID, "kv" for settings + schemaVersion) with a
// localStorage fallback when IndexedDB is unavailable (e.g. some private modes).
// Every call is wrapped in try/catch so storage problems never crash the UI.
//
// Data safety rules:
//  - Object stores are only ever CREATED, never deleted, in onupgradeneeded.
//  - Data migrations run in a single readwrite transaction (all-or-nothing), so an
//    interrupted update can never leave half-migrated / corrupted data.
//  - Nothing here is touched by the service worker; app updates only replace cached files.

export const SCHEMA_VERSION = 2; // bump + add a step in migrateEvent() when the event shape changes
const DB_NAME = 'pause-db';
const DB_VERSION = 2;            // IndexedDB structural version (stores)
const LS_EVENTS = 'pause.events';
const LS_SETTINGS = 'pause.settings';
const LS_SCHEMA = 'pause.schemaVersion';

let db = null;      // IDBDatabase when available
let useLS = false;  // true => localStorage fallback mode
let persisted = null;

// ---- ids & migrations ----
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function newId() {
  if (self.crypto && crypto.randomUUID) return crypto.randomUUID();
  // Fallback (non-secure contexts): RFC 4122 v4 from getRandomValues
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export const isUUID = id => typeof id === 'string' && UUID_RE.test(id);

// Deterministic UUID-shaped id for legacy (non-UUID) ids, so re-importing the same old
// backup maps to the same records instead of creating duplicates.
export function legacyIdToUUID(seed) {
  const str = String(seed);
  let h1 = 0x811c9dc5, h2 = 0x01000193, h3 = 0xdeadbeef, h4 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 ^ c, 2246822507);
    h3 = Math.imul(h3 ^ c, 3266489909); h4 = Math.imul(h4 ^ c, 668265263);
  }
  const hex = [h1, h2, h3, h4].map(h => (h >>> 0).toString(16).padStart(8, '0')).join('');
  const v = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${v}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// Bring a single event from any older schema up to SCHEMA_VERSION. Pure; never drops fields.
export function migrateEvent(e) {
  const out = { ...e };
  // v1 -> v2: UUID ids, ISO UTC timestamps, createdAt/updatedAt
  if (!isUUID(out.id)) out.id = legacyIdToUUID(out.id ?? `${out.type}|${out.timestamp}`);
  out.timestamp = new Date(out.timestamp).toISOString();
  out.createdAt = out.createdAt ? new Date(out.createdAt).toISOString() : out.timestamp;
  out.updatedAt = out.updatedAt ? new Date(out.updatedAt).toISOString() : out.createdAt;
  return out;
}

function openIDB() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in self)) return reject(new Error('IndexedDB unsupported'));
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      // Structural changes only: create missing stores. Never delete existing data here.
      const d = req.result;
      if (!d.objectStoreNames.contains('events')) d.createObjectStore('events', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
    };
    req.onsuccess = () => {
      const d = req.result;
      d.onversionchange = () => d.close(); // let a newer tab upgrade cleanly
      resolve(d);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
}

// Run fn(stores) inside one transaction; resolves with the result of the request fn returns (if any).
function tx(storeNames, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(storeNames, mode);
    const stores = Array.isArray(storeNames) ? storeNames.map(n => t.objectStore(n)) : t.objectStore(storeNames);
    let result;
    const req = fn(stores, t);
    if (req) req.onsuccess = () => { result = req.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  });
}

// ---- localStorage helpers ----
function lsGet(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
  catch { return fallback; }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch (e) { console.warn('localStorage write failed', e); return false; }
}

// ---- data migration (runs on every launch, no-op when up to date) ----
async function migrateIDB() {
  const current = (await tx('kv', 'readonly', s => s.get('schemaVersion'))) || 1;
  if (current >= SCHEMA_VERSION) return;
  const events = (await tx('events', 'readonly', s => s.getAll())) || [];
  // One atomic transaction: rewrite events, then stamp the new schemaVersion.
  await tx(['events', 'kv'], 'readwrite', ([evStore, kv]) => {
    for (const e of events) {
      const m = migrateEvent(e);
      evStore.put(m);
      if (m.id !== e.id) evStore.delete(e.id); // id changed -> remove the old copy in the same tx
    }
    kv.put(SCHEMA_VERSION, 'schemaVersion');
  });
  console.info(`Pause: migrated ${events.length} events from schema ${current} to ${SCHEMA_VERSION}`);
}

function migrateLS() {
  const current = lsGet(LS_SCHEMA, 1);
  if (current >= SCHEMA_VERSION) return;
  const events = lsGet(LS_EVENTS, []).map(migrateEvent);
  // Write events first; only bump the version once they're safely stored.
  if (lsSet(LS_EVENTS, events)) lsSet(LS_SCHEMA, SCHEMA_VERSION);
}

// ---- public API ----
export async function init() {
  try {
    db = await openIDB();
    useLS = false;
  } catch (e) {
    console.warn('Falling back to localStorage:', e);
    useLS = true;
  }
  try { if (useLS) migrateLS(); else await migrateIDB(); }
  catch (e) { console.error('Migration failed — data left untouched', e); }
  // Ask the browser not to auto-clear our data.
  try {
    if (navigator.storage && navigator.storage.persist) {
      persisted = (await navigator.storage.persisted?.()) || (await navigator.storage.persist());
    }
  } catch { /* ignore */ }
  return useLS ? 'localStorage' : 'indexedDB';
}

export const isPersisted = () => persisted;

export async function getAllEvents() {
  try {
    if (useLS) return lsGet(LS_EVENTS, []);
    return (await tx('events', 'readonly', s => s.getAll())) || [];
  } catch (e) { console.warn('getAllEvents failed', e); return []; }
}

export async function putEvent(ev) { return putEvents([ev]); }

// Bulk upsert in one transaction (used by import merge).
export async function putEvents(list) {
  try {
    if (useLS) {
      const map = new Map(lsGet(LS_EVENTS, []).map(e => [e.id, e]));
      list.forEach(e => map.set(e.id, e));
      return lsSet(LS_EVENTS, [...map.values()]);
    }
    await tx('events', 'readwrite', s => { list.forEach(e => s.put(e)); });
    return true;
  } catch (e) { console.warn('putEvents failed', e); return false; }
}

export async function deleteEvent(id) {
  try {
    if (useLS) return lsSet(LS_EVENTS, lsGet(LS_EVENTS, []).filter(x => x.id !== id));
    await tx('events', 'readwrite', s => s.delete(id));
    return true;
  } catch (e) { console.warn('deleteEvent failed', e); return false; }
}

export async function getSettings() {
  try {
    if (useLS) return lsGet(LS_SETTINGS, null);
    return (await tx('kv', 'readonly', s => s.get('settings'))) || null;
  } catch (e) { console.warn('getSettings failed', e); return null; }
}

export async function putSettings(settings) {
  try {
    if (useLS) return lsSet(LS_SETTINGS, settings);
    await tx('kv', 'readwrite', s => s.put(settings, 'settings'));
    return true;
  } catch (e) { console.warn('putSettings failed', e); return false; }
}

// Wipe all data (used by Reset). Keeps the schemaVersion stamp.
export async function clearAll() {
  try {
    if (useLS) { localStorage.removeItem(LS_EVENTS); localStorage.removeItem(LS_SETTINGS); return true; }
    await tx(['events', 'kv'], 'readwrite', ([ev, kv]) => { ev.clear(); kv.delete('settings'); });
    return true;
  } catch (e) { console.warn('clearAll failed', e); return false; }
}
