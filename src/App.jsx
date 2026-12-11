import React, { useState, useEffect, useRef, useCallback } from "react";
import * as XLSX from "xlsx";
import DormRoomsTab, { DORM_KEYS, PhoneAdmin } from "./DormRooms";

/* ---------- Design tokens ---------- */
const C = {
  ink: "var(--c-ink)",
  paper: "var(--c-paper)",
  kraft: "var(--c-kraft)",
  kraftDark: "var(--c-kraftDark)",
  stamp: "var(--c-stamp)",
  mustard: "var(--c-mustard)",
  sage: "var(--c-sage)",
  steel: "var(--c-steel)",
  accent: "var(--c-accent)",
  accent2: "var(--c-accent2)",
  brand: "var(--c-brand)",   // dark surface for primary buttons/headers (stays dark in both themes)
};
const RADIUS = "20px";

const CATEGORY_COLORS = [
  "#7C5CFC", "#FF7EB6", "#2EC4B6", "#FFB347", "#FF5A5F", "#4F86F7", "#38C172", "#F7B733",
];
function categoryColor(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return CATEGORY_COLORS[hash % CATEGORY_COLORS.length];
}

const FONTS = `
@import url('https://fonts.googleapis.com/css2?family=Rubik:wght@500;700;900&family=Heebo:wght@300;400;500;700&display=swap');
.wh-display { font-family: 'Rubik', sans-serif; }
.wh-body { font-family: 'Heebo', sans-serif; }
:root {
  --c-ink:#14213D; --c-paper:#F3F6FB; --c-kraft:#FFFFFF; --c-kraftDark:#DCE4F0;
  --c-stamp:#FF5A5F; --c-mustard:#FFB347; --c-sage:#5CB85C; --c-steel:#5B6B85;
  --c-accent:#2E86C4; --c-accent2:#5CB85C;
  --c-brand:#14213D;
}
html.dark-mode {
  --c-ink:#E7ECF5; --c-paper:#0E1424; --c-kraft:#182031; --c-kraftDark:#2C3648;
  --c-stamp:#FF6B6F; --c-mustard:#E8A84D; --c-sage:#57B45E; --c-steel:#9BA8C2;
  --c-accent:#4A9FE0; --c-accent2:#57B45E; --c-brand:#2F5A8C;
}
html.dark-mode, html.dark-mode body { background: #0E1424; }
/* App name in the header: logo colours in light mode ("ישי" white, "בוס" green,
   the ב split half white / half green). Dark mode keeps the plain colour. */
html:not(.dark-mode) .yb-title {
  display: inline-block; background: #0B1F3F; padding: 1px 10px 3px;
  border-radius: 10px; box-shadow: 0 2px 6px rgba(10,25,50,0.3);
}
html:not(.dark-mode) .yb-title .yb-w { color: #FFFFFF; }
html:not(.dark-mode) .yb-title .yb-g { color: #62CC5A; }
html:not(.dark-mode) .yb-title .yb-b {
  background: linear-gradient(to left, #FFFFFF 50%, #62CC5A 50%);
  -webkit-background-clip: text; background-clip: text; color: transparent;
}
`;

/* ---------- Storage helpers ---------- */
const KEYS = {
  users: "kitchen-users",
  products: "kitchen-products",
  tasks: "kitchen-tasks",
  settings: "kitchen-settings",
  notifications: "kitchen-notifications",
  menuItems: "kitchen-menu-items",
  weeklyMenu: "kitchen-weekly-menu",
  savedMenus: "kitchen-saved-menus",
  mapRooms: "kitchen-map-rooms",
  reminders: "kitchen-reminders",
  stockLog: "kitchen-stock-log",
  orderHistory: "kitchen-order-history",
  locations: "kitchen-locations",
  dishTypes: "kitchen-dish-types",
  taskCategories: "kitchen-task-categories",
  orderRequests: "kitchen-order-requests",
  orderDrafts: "kitchen-order-drafts",
  unitRequests: "kitchen-unit-requests",
  unitTemplates: "kitchen-unit-templates",
  personalPurchases: "kitchen-personal-purchases",
  messages: "kitchen-messages",
  chatReads: "kitchen-chat-reads",
  repairShopping: "kitchen-repair-shopping",
};

const SETUP_SQL = `create table kv_store (
  key text not null,
  shared boolean not null default true,
  value jsonb not null,
  updated_at timestamptz default now(),
  primary key (key, shared)
);

alter table kv_store enable row level security;

create policy allow_all on kv_store for all using (true) with check (true);`;

const WEEK_DAYS = [
  ["sunday", "יום ראשון"],
  ["monday", "יום שני"],
  ["tuesday", "יום שלישי"],
  ["wednesday", "יום רביעי"],
  ["thursday", "יום חמישי"],
  ["friday", "יום שישי"],
  ["saturday", "שבת"],
];
function weekdayDateLabel(idx, weekStart) {
  const d = weekStart ? parseIsoLocal(weekStart) : parseIsoLocal(weekStartIso());
  d.setDate(d.getDate() + idx);
  return d.toLocaleDateString("he-IL", { day: "numeric", month: "numeric" });
}
const MEAL_SLOTS = [
  ["lunch", "צהריים"],
  ["dinner", "ערב"],
];

/* Units of measure offered in the quantity pickers. The manager can edit the list in
   Settings; it's stored in settings.units. Falls back to this default set. */
const DEFAULT_UNITS = ["יח׳", "קרטון", "ארגז", "שק", 'ק"ג', "קופסה", "בקבוק", "מארז"];
function unitOptions(settings, extra) {
  const base = settings && Array.isArray(settings.units) && settings.units.length ? settings.units : DEFAULT_UNITS;
  return Array.from(new Set([...base, ...((extra || []).filter(Boolean))]));
}

/* ---------- Offline layer ----------
   Everything is mirrored into IndexedDB (not localStorage - photos would blow past
   the 5MB quota). Writes go to the cache first and are queued when there's no
   network, then flushed to Supabase automatically once we're back online.
   Conflict policy: last-write-wins per key, and a key with unflushed local changes
   is never overwritten by a remote read. */

const IDB_NAME = "kitchen-offline";
const IDB_STORE = "kv";
const DIRTY_KEYS_LS = "kitchen-dirty-keys";
// Counts writes currently in flight per namespaced key, so the dirty guard stays
// on until the last concurrent write to that key commits (prevents a realtime
// reload from reverting an optimistic update mid-write).
const inFlightWrites = new Map();

let idbPromise = null;
function openIdb() {
  if (idbPromise) return idbPromise;
  idbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return idbPromise;
}

async function cacheGet(key) {
  try {
    const db = await openIdb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    console.error("cacheGet failed", key, e);
    return undefined;
  }
}

async function cacheSet(key, value) {
  try {
    const db = await openIdb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.error("cacheSet failed", key, e);
  }
}

/* The dirty list is tiny, so plain localStorage is fine and lets us read it synchronously. */
function getDirtyKeys() {
  try {
    return JSON.parse(localStorage.getItem(DIRTY_KEYS_LS) || "[]");
  } catch (e) {
    return [];
  }
}
function setDirtyKeys(keys) {
  try {
    localStorage.setItem(DIRTY_KEYS_LS, JSON.stringify(keys));
  } catch (e) {}
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("kitchen-sync-changed", { detail: keys.length }));
  }
}
function markDirty(key) {
  const d = getDirtyKeys();
  if (!d.includes(key)) setDirtyKeys([...d, key]);
}
function clearDirty(key) {
  setDirtyKeys(getDirtyKeys().filter((k) => k !== key));
}

/* ---------- Roles & permissions ----------
   manager    - full access, the only role that can send an order to a supplier
   supervisor - "מנהל מטבח": sees exactly the tabs and admin screens the manager grants,
                and submits order requests for approval instead of sending them out
   worker     - tab-level permissions only */
const ROLES = [
  { id: "manager", label: "מנהל ראשי", desc: "גישה מלאה, מאשר הזמנות" },
  { id: "supervisor", label: "מנהל מטבח", desc: "גישה חלקית, שולח בקשות הזמנה לאישור" },
  { id: "staff", label: "עובד", desc: "גישה בסיסית לפי הרשאות" },
];
function roleLabel(role) {
  return ROLES.find((r) => r.id === role)?.label || "עובד";
}

/* Admin screens a supervisor can be granted. Managers always get all of them. */
const ADMIN_SECTIONS = [
  { id: "products", label: "מוצרים" },
  { id: "menu", label: "תפריט" },
  { id: "dishtypes", label: "סוגי מנות" },
  { id: "taskcats", label: "קטגוריות משימות" },
  { id: "locations", label: "מקומות" },
  { id: "reminders", label: "תזכורות" },
  { id: "analytics", label: "אנליטיקה" },
  { id: "personal", label: "קניות פרטיות" },
  { id: "orderrequests", label: "בקשות הזמנה" },
  { id: "unitrequests", label: "בקשות מהמחסן" },
  { id: "reqhistory", label: "היסטוריית בקשות" },
  { id: "recovery", label: "🛟 סל שחזור" },
  { id: "users", label: "עובדים" },
  { id: "settings", label: "הגדרות" },
];

/* New users start locked down: tasks only. The manager opens up whatever else they need
   per-user in the employees screen. */
const DEFAULT_PERMISSIONS = {
  inventory: false,
  order: false,
  tasks: true,
  unitRequest: false,
  dorms: false,                // ניהול חדרים (פנימייה)
  taskScope: "own",            // "own" | "categories" | "all"
  visibleTaskCategories: [],   // used only when taskScope === "categories"
  hideDashboard: false,        // true -> this worker never sees the home dashboard
  admin: {},
};

/**
 * Which tasks may this user see? Managers see everything.
 * "own"        - only what's assigned to them (the default for a new worker)
 * "categories" - their own tasks, plus anything in the categories the manager opened
 * "all"        - everything
 */
function visibleTasksFor(user, tasks) {
  if (isManager(user)) return tasks;
  const perms = { ...DEFAULT_PERMISSIONS, ...(user?.permissions || {}) };
  const scope = perms.taskScope || "own";

  if (scope === "all") return tasks;

  // Anyone always sees the tasks they opened themselves (e.g. a kitchen manager who
  // assigns a task to a worker keeps seeing it and its status).
  const mineOrCreated = (t) => t.assignedToId === user.id || (!!user?.id && t.createdById === user.id);

  if (scope === "categories") {
    const allowed = perms.visibleTaskCategories || [];
    return tasks.filter(
      (t) => mineOrCreated(t) || (t.categoryId && allowed.includes(t.categoryId))
    );
  }

  return tasks.filter(mineOrCreated);
}

/** A "unit" (e.g. the daycare) requests goods out of OUR stock, not from a supplier. */
function canRequestFromStock(user) {
  return isManager(user) || user?.permissions?.unitRequest === true;
}

/** ניהול חדרים בפנימייה - מנהל, או עובד שקיבל הרשאה */
function canManageDorms(user) {
  return isManager(user) || user?.permissions?.dorms === true;
}

const isManager = (u) => u?.role === "manager";
/** Order reminders ("🛒 להזמין צ'יפס") live in the tasks store so the reminder engine
    fires them, but they are shown in their own place (הזמנות ← תזכורות), not in tasks. */
const isOrderReminder = (t) => !!t && t.kind === "order-reminder";
const isSupervisor = (u) => u?.role === "supervisor";

/** Can this user open a given admin screen? */
function canSeeAdminSection(user, sectionId) {
  if (isManager(user)) return true;
  if (!isSupervisor(user)) return false;
  return !!user?.permissions?.admin?.[sectionId];
}
/** Does this user have any admin screen at all (i.e. should the "ניהול" menu item show)? */
function hasAnyAdminSection(user) {
  if (isManager(user)) return true;
  if (!isSupervisor(user)) return false;
  return ADMIN_SECTIONS.some((s) => user?.permissions?.admin?.[s.id]);
}

/** Has the manager chosen that this worker shouldn't see the home dashboard at all? */
function hidesDashboard(user) {
  if (!user || isManager(user)) return false;
  return (user.permissions || {}).hideDashboard === true;
}

/** The list of main areas a worker can reach, in landing-priority order. */
function workerAreas(user) {
  const perms = { ...DEFAULT_PERMISSIONS, ...(user?.permissions || {}) };
  const areas = [];
  if (perms.tasks !== false) areas.push("tasks");
  if (perms.inventory !== false) areas.push("inventory");
  if (perms.order !== false) areas.push("order");
  if (perms.unitRequest === true) areas.push("unitrequest");
  if (perms.dorms === true) areas.push("dorms");
  if (hasAnyAdminSection(user)) areas.push("admin");
  return areas;
}

/** The screen a user should land on. If the manager turned off the home dashboard for
 *  this worker, they always land on their first area. Otherwise, a worker with access to
 *  exactly one area opens straight on it; managers and multi-area users get the home. */
function computeLandingTab(user) {
  if (!user || isManager(user)) return "dashboard";
  const areas = workerAreas(user);
  if (hidesDashboard(user)) return areas[0] || "tasks";
  return areas.length === 1 ? areas[0] : "dashboard";
}
/** Only a manager may push an order out to a supplier. Everyone else requests approval. */
function canSendOrders(user) {
  return isManager(user);
}

// navigator.onLine can get stuck on "offline" (network switch while the app was in the
// background, VPN / filter apps). So when it says offline we also trust a recent real
// check that actually reached the server.
let netProbeOkAt = 0;
const isOnline = () => {
  if (typeof navigator === "undefined" || navigator.onLine !== false) return true;
  return Date.now() - netProbeOkAt < 120000;
};
/** Really try to reach the server. Any answer (even an error status) means we are online. */
async function probeConnection() {
  try {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const t = ctrl ? setTimeout(() => ctrl.abort(), 6000) : null;
    await fetch("https://axkgksyoaysvhthbxoee.supabase.co/auth/v1/health?t=" + Date.now(), {
      method: "GET", mode: "no-cors", cache: "no-store", ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (t) clearTimeout(t);
    netProbeOkAt = Date.now();
    return true;
  } catch (e) {
    netProbeOkAt = 0;
    return false;
  }
}
/** Before reading/writing the server: if the phone claims "offline", verify once (shared,
    throttled) so a stuck flag doesn't keep the app in device-only mode. */
let netProbeFailAt = 0;
let netProbeInFlight = null;
async function netReady() {
  if (typeof navigator === "undefined" || navigator.onLine !== false) return;
  if (Date.now() - netProbeOkAt < 120000) return;
  if (Date.now() - netProbeFailAt < 15000) return;
  if (!netProbeInFlight) {
    netProbeInFlight = probeConnection().then((ok) => { if (!ok) netProbeFailAt = Date.now(); netProbeInFlight = null; return ok; });
  }
  await netProbeInFlight;
}
/** Online status, double-checked against the server when the phone claims to be offline. */
async function checkOnline() {
  if (typeof navigator !== "undefined" && navigator.onLine !== false) return true;
  return probeConnection();
}

const PROFILE_CACHE_KEY = "kitchen-cached-profile";
function cachedProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

/* ---------- Per-organization data isolation ----------
   Every stored key is namespaced by the logged-in user's org, so two institutions
   never share the same row in kv_store. The base keys (KEYS.*) are used everywhere
   in the app; the org prefix is added ONLY here, at the storage boundary, so all
   call sites and the offline cache and the dirty queue are isolated automatically.
   Legacy rows written before this change carry no prefix and are migrated per-org
   from the backup screen. */
let ACTIVE_ORG = null;
const ACTIVE_ORG_LS = "kitchen-active-org";
function getActiveOrg() {
  if (ACTIVE_ORG) return ACTIVE_ORG;
  try {
    ACTIVE_ORG = localStorage.getItem(ACTIVE_ORG_LS) || null;
  } catch (e) {}
  return ACTIVE_ORG;
}
function setActiveOrg(orgId) {
  ACTIVE_ORG = orgId || null;
  try {
    if (orgId) localStorage.setItem(ACTIVE_ORG_LS, orgId);
    else localStorage.removeItem(ACTIVE_ORG_LS);
  } catch (e) {}
}
const ORG_SEP = "::";
/** Turn a base key (e.g. "kitchen-products") into an org-scoped key. */
function nsKey(baseKey) {
  const org = getActiveOrg();
  return org ? `${org}${ORG_SEP}${baseKey}` : baseKey;
}

/* Read the FRESHEST task list for a safe read-modify-write. Unlike loadKey, this always
   hits the server (bypassing the dirty-cache guard) and then UNIONS in any locally-cached
   task the server is missing — so a write built on this can never wipe tasks created on
   another device, and also never loses this device's own unsynced changes. Returns null
   only if we truly have nothing (offline with no cache). */
/* Freshest copy of any shared key straight from the server (falls back to the cache when
   offline), for read-modify-write of lists that several people add to. */
async function loadKeyFresh(baseKey, fallback) {
  try {
    await netReady();
    if (isOnline()) {
      const res = await window.storage.get(nsKey(baseKey), true);
      return res ? JSON.parse(res.value) : fallback;
    }
  } catch (e) { /* fall back to cache */ }
  return loadKey(baseKey, fallback);
}

async function loadTasksFresh() {
  const key = nsKey(KEYS.tasks);
  const cached = await cacheGet(key);
  let serverList = null;
  await netReady();
  if (isOnline()) {
    try {
      const res = await window.storage.get(key, true);
      if (res) serverList = JSON.parse(res.value);
    } catch (e) { /* fall through to cache */ }
  }
  if (!Array.isArray(serverList)) {
    return Array.isArray(cached) ? cached : null;
  }
  const byId = new Map();
  serverList.forEach((t) => { if (t && t.id) byId.set(t.id, t); });
  (Array.isArray(cached) ? cached : []).forEach((lt) => {
    if (!lt || !lt.id) return;
    const st = byId.get(lt.id);
    if (!st) { byId.set(lt.id, lt); return; }
    if ((lt.statusAt || 0) > (st.statusAt || 0)) {
      byId.set(lt.id, { ...st, status: lt.status, completedAt: lt.completedAt, statusAt: lt.statusAt });
    }
  });
  const merged = [...byId.values()];
  try { await cacheSet(key, merged); } catch (e) {}
  return merged;
}

/* Generic version of loadTasksFresh for any list of id'd items (map rooms, locations):
   server truth unioned with local cache by id, so a read-modify-write never drops items
   another device added and never loses this device's unsynced additions. */
async function loadListFresh(baseKey) {
  const key = nsKey(baseKey);
  const cached = await cacheGet(key);
  let server = null;
  await netReady();
  if (isOnline()) {
    try { const res = await window.storage.get(key, true); if (res) server = JSON.parse(res.value); } catch (e) {}
  }
  if (!Array.isArray(server)) return Array.isArray(cached) ? cached : null;
  const byId = new Map();
  server.forEach((x) => { if (x && x.id) byId.set(x.id, x); });
  (Array.isArray(cached) ? cached : []).forEach((x) => { if (x && x.id && !byId.has(x.id)) byId.set(x.id, x); });
  const merged = [...byId.values()];
  try { await cacheSet(key, merged); } catch (e) {}
  return merged;
}

async function loadKey(baseKey, fallback) {
  const key = nsKey(baseKey);
  const cached = await cacheGet(key);

  // Local changes that haven't reached the server yet must win over whatever the
  // server still has, otherwise a refresh would silently discard the user's work.
  if (getDirtyKeys().includes(key)) {
    return cached !== undefined ? cached : fallback;
  }

  await netReady();
  if (isOnline()) {
    try {
      const res = await window.storage.get(key, true);
      if (res) {
        const value = JSON.parse(res.value);
        await cacheSet(key, value);
        return value;
      }
      // Nothing on the server for this key.
      return cached !== undefined ? cached : fallback;
    } catch (e) {
      console.error("remote load failed, using cache", key, e);
    }
  }

  return cached !== undefined ? cached : fallback;
}

async function saveKey(baseKey, value) {
  const key = nsKey(baseKey);
  await cacheSet(key, value); // always land locally first, so nothing is ever lost

  await netReady();
  if (!isOnline()) {
    markDirty(key);
    return { synced: false };
  }

  // Protect the in-flight window: mark dirty BEFORE the network write so that any
  // realtime reload firing mid-write (including the echo of our own change) returns
  // the fresh local value from cache instead of stale server data. We only clear the
  // guard once the LAST in-flight write to this key has committed, so rapid successive
  // saves don't uncover the window prematurely.
  markDirty(key);
  inFlightWrites.set(key, (inFlightWrites.get(key) || 0) + 1);
  try {
    await window.storage.set(key, JSON.stringify(value), true);
    const remaining = (inFlightWrites.get(key) || 1) - 1;
    if (remaining <= 0) {
      inFlightWrites.delete(key);
      clearDirty(key);
    } else {
      inFlightWrites.set(key, remaining);
    }
    return { synced: true };
  } catch (e) {
    const remaining = (inFlightWrites.get(key) || 1) - 1;
    inFlightWrites.set(key, Math.max(0, remaining));
    console.error("storage save failed, queued for sync", key, e);
    markDirty(key); // stays dirty for the retry queue
    return { synced: false };
  }
}

/** Read a legacy, un-namespaced row straight from the server (used only by the
    one-time migration in the backup screen). Returns undefined if absent. */
async function loadLegacyRaw(baseKey) {
  try {
    const res = await window.storage.get(baseKey, true);
    return res ? JSON.parse(res.value) : undefined;
  } catch (e) {
    console.error("legacy read failed", baseKey, e);
    return undefined;
  }
}

/** Push every queued key to the server. Re-reads the cache so the latest value wins. */
async function flushPendingWrites() {
  await netReady();
  if (!isOnline()) return { flushed: 0, remaining: getDirtyKeys().length };

  const dirty = getDirtyKeys();
  let flushed = 0;

  for (const key of dirty) {
    const value = await cacheGet(key);
    if (value === undefined) {
      clearDirty(key);
      continue;
    }
    try {
      await window.storage.set(key, JSON.stringify(value), true);
      clearDirty(key);
      flushed++;
    } catch (e) {
      console.error("flush failed", key, e);
    }
  }

  return { flushed, remaining: getDirtyKeys().length };
}

const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/**
 * מספר רץ לכל משימה (num), כדי לזהות כפילויות ולדבר על משימה לפי מספר.
 * משימה בלי מספר מקבלת את הבא בתור (לפי סדר הפתיחה). אם שני מכשירים נתנו בטעות אותו מספר,
 * המשימה הוותיקה שומרת אותו והשנייה מקבלת מספר חדש.
 */
function numberTasks(list) {
  if (!Array.isArray(list)) return list;
  const seen = new Map();
  let max = 0;
  list.forEach((t) => { if (t && Number(t.num) > max) max = Number(t.num); });
  const byAge = list.filter(Boolean).slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
  const fix = new Map();
  byAge.forEach((t) => {
    const n = Number(t.num) || 0;
    if (n > 0 && !seen.has(n)) { seen.set(n, t.id); return; }
    fix.set(t.id, ++max);
  });
  if (!fix.size) return list;
  return list.map((t) => (t && fix.has(t.id) ? { ...t, num: fix.get(t.id) } : t));
}

/** תגית קטנה עם מספר המשימה */
function TaskNum({ task, style }) {
  if (!task || !task.num) return null;
  return (
    <span className="text-xs font-bold px-1.5 py-0.5 rounded-full whitespace-nowrap" dir="ltr"
      style={{ background: C.paper, color: C.steel, border: `1px solid ${C.kraftDark}`, ...(style || {}) }}>
      #{task.num}
    </span>
  );
}
const todayStr = () => new Date().toLocaleDateString("he-IL");

/* ---------- Send channels (WhatsApp / SMS / Email) ---------- */
const CHANNELS = [
  { id: "whatsapp", label: "וואטסאפ", icon: "💬", color: "#25D366" },
  { id: "sms", label: "SMS", icon: "✉️", color: "#4F86F7" },
  { id: "email", label: "מייל", icon: "📧", color: "#EA4335" },
];
function channelMeta(id) {
  return CHANNELS.find((c) => c.id === id) || CHANNELS[0];
}

/** Normalize an Israeli/any phone to bare international digits (0501234567 -> 972501234567). */
function cleanPhoneDigits(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2); // 00972... -> 972...
  if (d.startsWith("9720")) d = "972" + d.slice(4); // +972-050... (extra 0 typed) -> 97250...
  else if (d.startsWith("0")) d = "972" + d.slice(1);
  return d;
}

/**
 * Open the given text in the chosen channel.
 * Returns { ok } or { ok:false, error } so callers can showToast the reason.
 */
/* Opens WhatsApp, honoring the user's chosen app (regular / Business / ask).
   "regular"/"business" use an Android intent targeting that app's package, with a
   wa.me fallback if it isn't installed; "wa" (default) uses the normal wa.me link. */
function openWhatsapp(digits, text) {
  const enc = encodeURIComponent(text || "");
  const pref = (typeof window !== "undefined" && window.__waApp) || "wa";
  const waUrl = digits ? `https://wa.me/${digits}?text=${enc}` : `https://wa.me/?text=${enc}`;
  const isAndroid = typeof navigator !== "undefined" && /android/i.test(navigator.userAgent || "");
  if ((pref === "business" || pref === "regular") && isAndroid) {
    const pkg = pref === "business" ? "com.whatsapp.w4b" : "com.whatsapp";
    const q = digits ? `send?phone=${digits}&text=${enc}` : `send?text=${enc}`;
    const intent = `intent://${q}#Intent;scheme=whatsapp;package=${pkg};S.browser_fallback_url=${encodeURIComponent(waUrl)};end`;
    try { window.location.href = intent; return; } catch (e) {}
  }
  window.open(waUrl, "_blank");
}

function sendViaChannel(channel, { phone, email, text, subject }) {
  if (channel === "email") {
    const to = String(email || "").trim();
    if (!to) return { ok: false, error: "לא הוגדרה כתובת מייל ליעד הזה" };
    window.location.href = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(
      subject || ""
    )}&body=${encodeURIComponent(text)}`;
    return { ok: true };
  }
  if (channel === "sms") {
    const digits = cleanPhoneDigits(phone);
    if (!digits) return { ok: false, error: "לא הוגדר מספר טלפון ליעד הזה" };
    // "?&body=" is the form that works on both iOS and Android
    window.location.href = `sms:+${digits}?&body=${encodeURIComponent(text)}`;
    return { ok: true };
  }
  const digits = cleanPhoneDigits(phone);
  openWhatsapp(digits, text);
  return { ok: true };
}

/** Small 3-way channel selector used in the order screen and the invite box. */
function ChannelPicker({ value, onChange, label = "שלח דרך" }) {
  return (
    <div>
      {label && (
        <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>
          {label}
        </label>
      )}
      <div className="flex gap-2">
        {CHANNELS.map((c) => {
          const active = value === c.id;
          return (
            <button
              key={c.id}
              onClick={() => onChange(c.id)}
              className="flex-1 py-2 rounded-2xl text-sm font-bold"
              style={{
                background: active ? c.color : C.kraft,
                color: active ? "#fff" : c.color,
                border: `1.5px solid ${c.color}`,
              }}
            >
              {c.icon} {c.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/* ---------- Building / room locations ---------- */
function range(from, to) {
  const arr = [];
  for (let i = from; i <= to; i++) arr.push(String(i));
  return arr;
}
function buildDefaultLocations() {
  const groups = [
    { group: "בניין ישן - קומה 1", rooms: [...range(101, 113), "שירותים קומה 1", "מקלחות קומה 1"] },
    { group: "בניין ישן - קומה 2", rooms: [...range(201, 212), "שירותים קומה 2", "מקלחות קומה 2"] },
    { group: "בניין ישן - קומה 3", rooms: [...range(301, 313), "שירותים קומה 3", "מקלחות קומה 3"] },
    { group: "בניין ישן - קומה 4", rooms: [...range(401, 412), "שירותים קומה 4", "מקלחות קומה 4"] },
    { group: "בניין חדש - קומה 1", rooms: range(501, 509) },
    { group: "בניין חדש - קומה 2", rooms: range(601, 609) },
    { group: "בניין חדש - קומה 3", rooms: ["מרפסת", "חדר כביסה"] },
    { group: "דירות רבנים", rooms: ["דירת רבנים חדשה - ימין", "דירת רבנים חדשה - שמאל", "דירת רבנים ישנה"] },
    {
      group: "בית מדרש",
      rooms: [
        "בית מדרש",
        ...range(1, 5).map((n) => `שירותים בית מדרש - ימין ${n}`),
        ...range(1, 5).map((n) => `שירותים בית מדרש - שמאל ${n}`),
      ],
    },
    { group: "מטבחים וחדרי אוכל", rooms: ["מטבח בשרי", "מטבח חלבי", "חדר אוכל גדול", "חדר אוכל רבנים", "חדר אוכל קטן"] },
    {
      group: "מעון ילדים",
      rooms: [
        "כיתת תינוקות - ימין (חדר כחול)",
        "כיתת פעוטות - שמאל (חדר ורוד)",
        "כיתת בוגרים - למעלה (חדר ירוק)",
        "כיתת תינוקות - קומה מינוס (חדר סגול)",
        "מטבח מעון",
      ],
    },
  ];
  const flat = [];
  groups.forEach((g) => {
    g.rooms.forEach((r) => flat.push({ id: genId(), name: r, group: g.group, imageData: null }));
  });
  return flat;
}

/* ---------- Shelf-tag card (signature element) ---------- */
function ShelfTag({ children, accent = C.steel, style = {} }) {
  return (
    <div
      className="relative wh-body"
      style={{
        background: C.kraft,
        borderRadius: RADIUS,
        border: `1px solid ${C.kraftDark}`,
        boxShadow: "0 4px 16px rgba(124,92,252,0.08)",
        padding: "16px 18px 16px 18px",
        borderRight: `5px solid ${accent}`,
        ...style,
      }}
    >
      {children}
    </div>
  );
}

/* ---------- Barcode Scanner ---------- */
const QUAGGA_SRC = "https://cdnjs.cloudflare.com/ajax/libs/quagga/0.12.1/quagga.min.js";
function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) {
      if (window.Quagga) return resolve();
      // script tag exists but may still be loading
      const check = setInterval(() => {
        if (window.Quagga) {
          clearInterval(check);
          resolve();
        }
      }, 100);
      return;
    }
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("script load failed"));
    document.head.appendChild(s);
  });
}

function BarcodeScanner({ onDetected, onClose }) {
  const videoRef = useRef(null);
  const quaggaTargetRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(null);
  const [mode, setMode] = useState("loading"); // loading | native | quagga | manual
  const [manual, setManual] = useState("");
  const [error, setError] = useState("");
  const detectedRef = useRef(false);

  const finish = useCallback((code) => {
    if (detectedRef.current) return;
    detectedRef.current = true;
    onDetected(code);
  }, [onDetected]);

  useEffect(() => {
    let cancelled = false;
    let quaggaHandler = null;

    function stopStream() {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    }

    async function nativeDetectorAvailable() {
      if (!("BarcodeDetector" in window)) return false;
      try {
        const supported = await window.BarcodeDetector.getSupportedFormats();
        return supported && supported.length > 0 ? supported : false;
      } catch (e) {
        console.error("BarcodeDetector.getSupportedFormats failed:", e);
        return false;
      }
    }

    async function startNative(supportedFormats) {
      const wanted = ["ean_13", "ean_8", "upc_a", "upc_e", "code_128", "code_39", "qr_code"];
      const formats = wanted.filter((f) => supportedFormats.includes(f));
      if (formats.length === 0) throw new Error("No overlapping supported barcode formats");
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
      if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      const detector = new window.BarcodeDetector({ formats });
      const scanLoop = async () => {
        if (cancelled || !videoRef.current) return;
        try {
          const codes = await detector.detect(videoRef.current);
          if (codes && codes.length > 0) { finish(codes[0].rawValue); return; }
        } catch (e) { /* ignore per-frame errors */ }
        rafRef.current = requestAnimationFrame(scanLoop);
      };
      scanLoop();
    }

    async function startQuagga() {
      await loadScriptOnce(QUAGGA_SRC);
      if (cancelled || !window.Quagga || !quaggaTargetRef.current) throw new Error("Quagga failed to load or mount point missing");
      await new Promise((resolve, reject) => {
        window.Quagga.init(
          {
            inputStream: {
              type: "LiveStream",
              target: quaggaTargetRef.current,
              constraints: { facingMode: "environment", width: { min: 480 }, height: { min: 480 } },
            },
            locator: { patchSize: "medium", halfSample: true },
            numOfWorkers: 2,
            frequency: 10,
            decoder: { readers: ["ean_reader", "ean_8_reader", "code_128_reader", "upc_reader", "codabar_reader"] },
            locate: true,
          },
          (err) => {
            if (cancelled) return resolve();
            if (err) { reject(err); return; }
            window.Quagga.start();
            resolve();
          }
        );
      });
      quaggaHandler = (result) => {
        if (result && result.codeResult && result.codeResult.code) {
          finish(result.codeResult.code);
        }
      };
      window.Quagga.onDetected(quaggaHandler);
    }

    async function start() {
      const supportedFormats = await nativeDetectorAvailable();
      if (supportedFormats) {
        try {
          await startNative(supportedFormats);
          if (!cancelled) { setMode("native"); return; }
        } catch (e) {
          console.error("Native barcode scan failed:", e);
          stopStream();
        }
      }
      try {
        setMode("quagga");
        await startQuagga();
      } catch (e) {
        console.error("Quagga scan failed:", e);
        setError("לא ניתן להפעיל סריקת מצלמה במכשיר/דפדפן הזה. הזן ברקוד ידנית. (פרטים טכניים בקונסול)");
        setMode("manual");
      }
    }
    start();

    return () => {
      cancelled = true;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      stopStream();
      if (window.Quagga && window.Quagga.offDetected && quaggaHandler) {
        try { window.Quagga.offDetected(quaggaHandler); } catch (e) {}
      }
      if (window.Quagga && window.Quagga.stop) {
        try { window.Quagga.stop(); } catch (e) {}
      }
    };
  }, [finish]);

  return (
    <div className="fixed inset-0 z-50 flex flex-col wh-body" style={{ background: "rgba(31,42,36,0.92)" }}>
      <div className="flex items-center justify-between p-4">
        <span className="wh-display text-lg font-bold" style={{ color: C.paper }}>
          סריקת ברקוד
        </span>
        <button onClick={onClose} className="px-3 py-1 rounded-2xl" style={{ background: C.paper, color: C.ink }}>
          סגור
        </button>
      </div>

      {(mode === "loading" || mode === "native") && (
        <div className="flex-1 flex flex-col items-center justify-center px-4 gap-3">
          <video
            ref={videoRef}
            className="rounded-lg w-full max-w-sm"
            style={{ background: "#000" }}
            muted
            playsInline
            autoPlay
          />
          {mode === "loading" && (
            <p style={{ color: C.paper }} className="text-sm">מפעיל מצלמה...</p>
          )}
        </div>
      )}

      <div
        ref={quaggaTargetRef}
        className="flex-1 flex items-center justify-center px-4"
        style={{ display: mode === "quagga" ? "flex" : "none" }}
      />

      {mode === "manual" && (
        <div className="flex-1 flex flex-col items-center justify-center gap-4 px-6">
          {error && <p style={{ color: C.paper }} className="text-center text-sm">{error}</p>}
          <input
            value={manual}
            onChange={(e) => setManual(e.target.value)}
            placeholder="הזן מספר ברקוד"
            className="w-full max-w-xs p-3 rounded-2xl text-lg text-center"
            style={{ direction: "ltr" }}
            autoFocus
          />
          <button
            onClick={() => manual.trim() && finish(manual.trim())}
            className="px-6 py-2 rounded-2xl font-bold wh-display"
            style={{ background: C.mustard, color: C.ink }}
          >
            אישור
          </button>
        </div>
      )}
    </div>
  );
}

/* ---------- Organization Gate ---------- */
/* ---------- Biometric device lock (WebAuthn) ---------- */
const BIOMETRIC_ENABLED_KEY = "warehouse-app-biometric-enabled";
const BIOMETRIC_CRED_KEY = "warehouse-app-biometric-cred-id";

function isBiometricEnabled() {
  try {
    return localStorage.getItem(BIOMETRIC_ENABLED_KEY) === "true";
  } catch (e) {
    return false;
  }
}

async function isBiometricSupported() {
  if (!window.PublicKeyCredential) return false;
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch (e) {
    return false;
  }
}

async function registerBiometric(displayName) {
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userId = crypto.getRandomValues(new Uint8Array(16));
  const publicKey = {
    challenge,
    rp: { name: "ישיבוס" },
    user: { id: userId, name: displayName || "user", displayName: displayName || "user" },
    pubKeyCredParams: [
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -257 },
    ],
    authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required" },
    timeout: 60000,
    attestation: "none",
  };
  const cred = await navigator.credentials.create({ publicKey });
  const rawIdBytes = new Uint8Array(cred.rawId);
  let binary = "";
  rawIdBytes.forEach((b) => (binary += String.fromCharCode(b)));
  const credId = btoa(binary);
  localStorage.setItem(BIOMETRIC_CRED_KEY, credId);
  localStorage.setItem(BIOMETRIC_ENABLED_KEY, "true");
}

async function verifyBiometric() {
  const credId = localStorage.getItem(BIOMETRIC_CRED_KEY);
  if (!credId) return false;
  const binary = atob(credId);
  const rawId = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) rawId[i] = binary.charCodeAt(i);
  const publicKey = {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    allowCredentials: [{ id: rawId, type: "public-key" }],
    userVerification: "required",
    timeout: 60000,
  };
  try {
    await navigator.credentials.get({ publicKey });
    return true;
  } catch (e) {
    return false;
  }
}

function disableBiometric() {
  localStorage.removeItem(BIOMETRIC_ENABLED_KEY);
  localStorage.removeItem(BIOMETRIC_CRED_KEY);
}

/* ---------- OS-level notifications ---------- */
const NOTIF_PROMPTED_KEY = "warehouse-app-notif-prompted";

function notificationsSupported() {
  return typeof window !== "undefined" && "Notification" in window;
}
function notificationPermission() {
  if (!notificationsSupported()) return "unsupported";
  return Notification.permission; // "default" | "granted" | "denied"
}
async function requestNotificationPermission() {
  if (!notificationsSupported()) return "unsupported";
  try {
    return await Notification.requestPermission();
  } catch (e) {
    console.error("Notification.requestPermission failed", e);
    return "denied";
  }
}
function hasPromptedNotifications() {
  try {
    return localStorage.getItem(NOTIF_PROMPTED_KEY) === "true";
  } catch (e) {
    return true;
  }
}
function markPromptedNotifications() {
  try {
    localStorage.setItem(NOTIF_PROMPTED_KEY, "true");
  } catch (e) {}
}

/**
 * Show a system notification.
 * On Android Chrome `new Notification()` throws ("Illegal constructor"), so we must
 * go through the service worker registration when one is available.
 */
async function showOsNotification(title, body, tag, extra) {
  if (!notificationsSupported() || Notification.permission !== "granted") return;
  const options = {
    body,
    icon: "/yeshivus-icon-192.png",
    badge: "/badge-96.png",
    tag: tag || undefined,
    dir: "rtl",
    lang: "he",
    vibrate: [200, 100, 200],
    data: { url: (extra && extra.url) || "/" },
  };
  // Optional action buttons (e.g. a "✓ בוצע" button that also mirrors to a Wear OS watch).
  if (extra && Array.isArray(extra.actions) && extra.actions.length) options.actions = extra.actions;
  try {
    const reg = navigator.serviceWorker ? await navigator.serviceWorker.getRegistration() : null;
    if (reg && typeof reg.showNotification === "function") {
      await reg.showNotification(title, options);
      return;
    }
    new Notification(title, options);
  } catch (e) {
    console.error("showOsNotification failed", e);
  }
}

/** Ask for permission, then register this device with the push server.
    Returns the permission result. */
async function enablePushOnThisDevice() {
  const result = await requestNotificationPermission();
  markPromptedNotifications();
  if (result !== "granted") return result;
  try {
    if (window.auth?.registerPush) await window.auth.registerPush();
  } catch (e) {
    // Permission is granted, so in-app + foreground notifications still work.
    // Only true background push is unavailable (e.g. VAPID key not configured yet).
    console.error("push registration failed", e);
  }
  return result;
}

function NotificationsToggle({ showToast }) {
  const [perm, setPerm] = useState(() => notificationPermission());

  if (perm === "unsupported") return null;

  async function enable() {
    const result = await enablePushOnThisDevice();
    setPerm(result);
    if (result === "granted") {
      showToast("התראות הופעלו במכשיר הזה");
      showOsNotification("ההתראות פעילות ✓", "לבדיקת השעון: לחץ על ✓ בוצע מהשעון", "test", { actions: [{ action: "done-test", title: "✓ בוצע (בדיקה)" }] });
    } else if (result === "denied") {
      showToast("ההתראות חסומות - יש לאפשר אותן בהגדרות הדפדפן/האפליקציה");
    }
  }

  if (perm === "granted") {
    return (
      <div
        className="mx-3 mb-2 py-2 rounded-2xl font-bold text-sm text-center"
        style={{ background: C.sage, color: "#fff" }}
      >
        🔔 התראות פעילות במכשיר הזה
      </div>
    );
  }

  if (perm === "denied") {
    return (
      <div
        className="mx-3 mb-2 py-2 px-3 rounded-2xl text-xs text-center"
        style={{ background: C.kraft, color: C.steel, border: `1px solid ${C.kraftDark}` }}
      >
        🔕 ההתראות חסומות. כדי להפעיל: הגדרות הטלפון ← אפליקציות ← ישיבוס ← התראות (או בדפדפן: הגדרות אתר ← התראות).
      </div>
    );
  }

  return (
    <button
      onClick={enable}
      className="mx-3 mb-2 py-2 rounded-2xl font-bold text-sm text-center"
      style={{ background: C.paper, color: C.ink, border: `1px solid ${C.kraftDark}` }}
    >
      🔔 הפעל התראות למכשיר הזה
    </button>
  );
}

const BIOMETRIC_PROMPTED_KEY = "warehouse-app-biometric-prompted";function hasPromptedBiometric() {
  try {
    return localStorage.getItem(BIOMETRIC_PROMPTED_KEY) === "true";
  } catch (e) {
    return true;
  }
}
function markPromptedBiometric() {
  try {
    localStorage.setItem(BIOMETRIC_PROMPTED_KEY, "true");
  } catch (e) {}
}

const HAS_ACCOUNT_KEY = "warehouse-app-has-account";
function hasExistingAccount() {
  try {
    return localStorage.getItem(HAS_ACCOUNT_KEY) === "true";
  } catch (e) {
    return false;
  }
}
/* ---------- Terms of use ----------
   Bump TERMS_VERSION when the text changes materially — every user is then asked
   to approve again on their next entry. Acceptances live in the org's kv key
   "terms-acceptances" ({ [userId]: { version, at, name } }). */
const TERMS_VERSION = "2026-11-04";
const TERMS_PENDING_KEY = "yeshivus-terms-pending";
function termsLocalKey(userId) { return `yeshivus-terms::${userId}`; }

function TermsContent() {
  const H = ({ children }) => <div className="font-bold mt-3 mb-1" style={{ color: C.ink }}>{children}</div>;
  return (
    <div className="text-xs leading-relaxed text-right" style={{ color: C.steel }}>
      <p className="mb-2">ברוכים הבאים לישיבוס ("האפליקציה"), מערכת לניהול משק, רכש ותחזוקה במוסדות. השירות מופעל על ידי נפתלי קמפה ("המפעיל"). פתיחת חשבון או שימוש באפליקציה מהווים הסכמה לתנאים אלה.</p>
      <H>1. מהות השירות</H>
      <p>האפליקציה מאפשרת לנהל מלאי, הזמנות מספקים, תפריטים, משימות ותזכורות, דיווחי תקלות והתראות לצוות המוסד. האפליקציה נמצאת בשלבי פיתוח, וייתכנו בה שינויים, תוספות והסרה של תכונות.</p>
      <H>2. החשבון והארגון</H>
      <p>כל ארגון מקבל מרחב נתונים נפרד. מי שפותח ארגון הוא מנהל הארגון, והוא אחראי על צירוף עובדים, על ההרשאות שלהם ועל הנתונים שמוזנים בארגון. המשתמש אחראי לשמור על סודיות הסיסמה ולא למסור אותה לאחרים.</p>
      <H>3. עלות</H>
      <p>בשלב זה השימוש ניתן ללא עלות. המפעיל רשאי לקבוע בעתיד תשלום עבור השירות או חלקים ממנו, בהודעה מראש. לא ייגבה תשלום ללא הסכמה מפורשת.</p>
      <H>4. פרטיות ושמירת מידע</H>
      <p>המידע שמוזן באפליקציה (פרטי משתמשים, מלאי, הזמנות, משימות, תמונות וכדומה) נשמר אצל ספקי ענן חיצוניים (כגון Supabase ו-Vercel), שהשרתים שלהם עשויים להיות מחוץ לישראל. המידע משמש לתפעול האפליקציה בלבד, אינו נמכר ואינו מועבר לצד שלישי לצורכי פרסום.</p>
      <p className="mt-1">בסריקת חשבוניות, תמונת החשבונית נשלחת לעיבוד אוטומטי בשירות בינה מלאכותית חיצוני, לצורך זיהוי הפריטים בלבד. אין לסרוק מסמכים שאינם חשבוניות ספקים.</p>
      <p className="mt-1">מנהל הארגון יכול לראות את הנתונים של הארגון שלו. המפעיל עשוי לגשת לנתונים רק לצורך תמיכה, תיקון תקלות או גיבוי. ניתן לבקש מחיקה של חשבון או של נתוני הארגון בפנייה למפעיל.</p>
      <H>5. התראות</H>
      <p>האפליקציה שולחת התראות (משימות, תזכורות, בקשות) למכשירים שאישרו זאת. ניתן לבטל התראות בהגדרות המכשיר.</p>
      <H>6. שימוש הוגן</H>
      <p>אין להשתמש באפליקציה לכל מטרה שאינה חוקית, להזין תוכן פוגעני, לנסות לגשת לנתונים של ארגון אחר או לפגוע בפעולת המערכת. המפעיל רשאי להשעות חשבון שמפר תנאים אלה.</p>
      <H>7. זמינות ואחריות</H>
      <p>השירות ניתן כמות שהוא (AS IS). המפעיל משתדל לשמור על זמינות ועל גיבוי הנתונים, אך אינו מתחייב לזמינות רציפה, להיעדר תקלות או לשמירת נתונים באופן מוחלט. מומלץ להשתמש באפשרויות הגיבוי שבאפליקציה. האחריות על החלטות שמתקבלות על סמך המידע באפליקציה (הזמנות, כמויות, מחירים) היא של המשתמש והארגון. המפעיל לא יישא באחריות לנזק עקיף או תוצאתי הנובע מהשימוש באפליקציה או מאי-זמינותה.</p>
      <H>8. שינויים בתנאים</H>
      <p>התנאים עשויים להתעדכן. במקרה של שינוי מהותי תוצג הודעה באפליקציה ויתבקש אישור מחדש.</p>
      <H>9. יצירת קשר</H>
      <p>לשאלות, בקשות מחיקה או הצעות: נפתלי קמפה, טלפון 0585120140.</p>
      <p className="mt-3" style={{ opacity: 0.8 }}>גרסת תנאים: {TERMS_VERSION}</p>
    </div>
  );
}

function TermsModal({ onClose }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center" style={{ background: "rgba(35,31,61,0.5)" }} onClick={onClose} dir="rtl">
      <div
        className="w-full max-w-md wh-body"
        style={{ background: C.paper, borderRadius: "24px 24px 0 0", maxHeight: "85vh", overflowY: "auto", padding: 16 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-between items-center mb-2">
          <div className="wh-display font-bold" style={{ color: C.ink }}>תנאי שימוש ומדיניות פרטיות</div>
          <button onClick={onClose} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.brand, color: "#fff" }}>סגור</button>
        </div>
        <TermsContent />
      </div>
    </div>
  );
}

function TermsCheckbox({ checked, onChange, onOpen }) {
  return (
    <label className="flex items-start gap-2 text-xs text-right p-2 rounded-xl" style={{ color: C.ink, background: checked ? "rgba(87,180,94,0.12)" : C.kraft, border: `1px solid ${checked ? C.sage : C.kraftDark}` }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 2, width: 18, height: 18, flexShrink: 0 }} />
      <span>
        קראתי ואני מסכים ל
        <button type="button" onClick={(e) => { e.preventDefault(); onOpen(); }} className="underline font-bold" style={{ color: C.accent }}>תנאי השימוש ומדיניות הפרטיות</button>
      </span>
    </label>
  );
}

/** Shown once after login to anyone who hasn't approved the current terms version. */
function TermsAcceptScreen({ onAccept, onLogout }) {
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  async function accept() {
    if (!agree) return;
    setBusy(true);
    try { await onAccept(); } finally { setBusy(false); }
  }
  return (
    <div className="min-h-screen flex justify-center wh-body py-6 px-4" style={{ background: C.paper }} dir="rtl">
      <style>{FONTS}</style>
      <div className="w-full max-w-md flex flex-col gap-3">
        <h1 className="wh-display text-xl font-black text-center" style={{ color: C.ink }}>תנאי שימוש</h1>
        <p className="text-sm text-center" style={{ color: C.steel }}>לפני שממשיכים, יש לקרוא ולאשר את תנאי השימוש.</p>
        <div className="p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, maxHeight: "55vh", overflowY: "auto" }}>
          <TermsContent />
        </div>
        <label className="flex items-start gap-2 text-sm text-right p-2 rounded-xl" style={{ color: C.ink, background: agree ? "rgba(87,180,94,0.12)" : C.kraft, border: `1px solid ${agree ? C.sage : C.kraftDark}` }}>
          <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} style={{ marginTop: 2, width: 20, height: 20, flexShrink: 0 }} />
          <span>קראתי ואני מסכים לתנאי השימוש ומדיניות הפרטיות</span>
        </label>
        <button onClick={accept} disabled={!agree || busy} className="p-3 rounded-2xl font-bold wh-display" style={{ background: agree ? C.brand : C.kraftDark, color: "#fff", opacity: busy ? 0.7 : 1 }}>
          {busy ? "שומר..." : "אישור והמשך"}
        </button>
        <button onClick={onLogout} className="text-xs underline" style={{ color: C.steel }}>לא מסכים – התנתק</button>
      </div>
    </div>
  );
}

function markHasAccount() {
  try {
    localStorage.setItem(HAS_ACCOUNT_KEY, "true");
  } catch (e) {}
}

function BiometricToggle({ currentUser, showToast }) {
  const [enabled, setEnabled] = useState(() => isBiometricEnabled());
  const [supported, setSupported] = useState(null); // null = checking
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    isBiometricSupported().then(setSupported);
  }, []);

  async function toggle() {
    if (enabled) {
      disableBiometric();
      setEnabled(false);
      showToast("נעילת טביעת אצבע בוטלה במכשיר הזה");
      return;
    }
    setBusy(true);
    try {
      await registerBiometric(currentUser.name);
      setEnabled(true);
      showToast("נעילת טביעת אצבע הופעלה למכשיר הזה");
    } catch (e) {
      showToast("לא ניתן היה להפעיל טביעת אצבע במכשיר הזה");
    } finally {
      setBusy(false);
    }
  }

  if (supported === false) return null;

  return (
    <button
      onClick={toggle}
      disabled={busy || supported === null}
      className="mx-3 mb-2 py-2 rounded-2xl font-bold text-sm text-center"
      style={{ background: enabled ? C.sage : C.paper, color: enabled ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
    >
      {busy ? "..." : enabled ? "✓ נעילת טביעת אצבע פעילה (לחץ לביטול)" : "👆 הפעל נעילת טביעת אצבע למכשיר הזה"}
    </button>
  );
}

function LockScreen({ onUnlock, onUseLogout }) {
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function tryUnlock() {
    setErr("");
    setBusy(true);
    try {
      const ok = await verifyBiometric();
      if (ok) onUnlock();
      else setErr("האימות נכשל, נסה שוב");
    } catch (e) {
      setErr("האימות נכשל, נסה שוב");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    tryUnlock();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="min-h-screen flex items-center justify-center wh-body" style={{ background: C.paper }} dir="rtl">
      <style>{FONTS}</style>
      <div className="w-full max-w-xs text-center">
        <div className="text-5xl mb-4">🔒</div>
        <h1 className="wh-display text-xl font-black mb-2" style={{ color: C.ink }}>נעול</h1>
        <p className="text-sm mb-6" style={{ color: C.steel }}>אמת עם טביעת אצבע כדי להיכנס</p>
        {err && <p className="text-sm mb-3" style={{ color: C.stamp }}>{err}</p>}
        <button
          onClick={tryUnlock}
          disabled={busy}
          className="w-full p-3 rounded-2xl font-bold wh-display mb-3"
          style={{ background: C.brand, color: "#fff" }}
        >
          {busy ? "מאמת..." : "👆 אמת עם טביעת אצבע"}
        </button>
        <button onClick={onUseLogout} className="text-xs underline" style={{ color: C.accent }}>
          לא ניתן לאמת? התחבר מחדש עם מייל וסיסמה
        </button>
      </div>
    </div>
  );
}

function SetNewPasswordScreen({ onDone }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  async function save() {
    if (password.length < 6) {
      setErr("הסיסמה חייבת להיות לפחות 6 תווים");
      return;
    }
    if (password !== confirm) {
      setErr("הסיסמאות לא תואמות");
      return;
    }
    setErr("");
    setBusy(true);
    try {
      await window.auth.updatePassword(password);
      setDone(true);
      window.location.hash = "";
      await window.auth.signOut();
    } catch (e) {
      setErr(e?.message || "שגיאה בעדכון הסיסמה");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center wh-body" style={{ background: C.paper }} dir="rtl">
      <style>{FONTS}</style>
      <div className="w-full max-w-xs">
        <h1 className="wh-display text-xl font-black mb-4 text-center" style={{ color: C.ink }}>קביעת סיסמה חדשה</h1>
        {done ? (
          <ShelfTag accent={C.sage} style={{ textAlign: "center" }}>
            <p className="text-sm mb-3" style={{ color: C.ink }}>הסיסמה עודכנה בהצלחה!</p>
            <button onClick={onDone} className="w-full p-3 rounded-2xl font-bold wh-display" style={{ background: C.brand, color: "#fff" }}>
              עבור להתחברות
            </button>
          </ShelfTag>
        ) : (
          <ShelfTag accent={C.ink} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" placeholder="סיסמה חדשה" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark }} autoFocus />
            <input value={confirm} onChange={(e) => setConfirm(e.target.value)} type="password" placeholder="אימות סיסמה" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark }} />
            {err && <p style={{ color: C.stamp }} className="text-sm">{err}</p>}
            <button onClick={save} disabled={busy} className="p-3 rounded-2xl font-bold wh-display" style={{ background: C.brand, color: "#fff" }}>
              {busy ? "מעדכן..." : "שמור סיסמה חדשה"}
            </button>
          </ShelfTag>
        )}
      </div>
    </div>
  );
}

/** An invite link looks like https://site/?join=<orgId> - pull the code out of it. */
function orgIdFromUrl() {
  try {
    return new URLSearchParams(window.location.search).get("join") || "";
  } catch (e) {
    return "";
  }
}

function AuthGate({ onAuthed }) {
  const invitedOrgId = orgIdFromUrl();
  const [mode, setMode] = useState(() => {
    if (invitedOrgId) return "join"; // arrived via an invite link
    return hasExistingAccount() ? "login" : "choose";
  });
  const [showTerms, setShowTerms] = useState(false);
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [phone, setPhone] = useState("");
  const [orgName, setOrgName] = useState("");
  const [joinOrgId, setJoinOrgId] = useState(invitedOrgId);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmNotice, setConfirmNotice] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);

  async function doResetPassword() {
    if (!email.trim()) {
      setErr("הזן את המייל שלך למעלה קודם, ואז לחץ שוב על 'שכחת סיסמה'");
      return;
    }
    setErr("");
    setResetBusy(true);
    try {
      await window.auth.resetPasswordForEmail(email.trim());
      setResetSent(true);
    } catch (e) {
      setErr(e?.message || "שגיאה בשליחת המייל");
    } finally {
      setResetBusy(false);
    }
  }

  async function doCreate() {
    if (!agreeTerms) {
      setErr("יש לאשר את תנאי השימוש כדי להירשם");
      return;
    }
    if (!email.trim() || !password.trim() || !orgName.trim() || !displayName.trim()) {
      setErr("יש למלא את כל השדות");
      return;
    }
    setErr("");
    setBusy(true);
    try {
      const data = await window.auth.signUpCreateOrg({ email: email.trim(), password, orgName: orgName.trim(), displayName: displayName.trim(), phone: phone.trim() });
      try { localStorage.setItem(TERMS_PENDING_KEY, JSON.stringify({ version: TERMS_VERSION, at: Date.now() })); } catch (e) {}
      markHasAccount();
      if (data?.session) onAuthed();
      else setConfirmNotice(true);
    } catch (e) {
      setErr(e?.message || "שגיאה בהרשמה");
    } finally {
      setBusy(false);
    }
  }

  async function doJoin() {
    if (!agreeTerms) {
      setErr("יש לאשר את תנאי השימוש כדי להירשם");
      return;
    }
    if (!email.trim() || !password.trim() || !joinOrgId.trim() || !displayName.trim()) {
      setErr("יש למלא את כל השדות");
      return;
    }
    setErr("");
    setBusy(true);
    try {
      const data = await window.auth.signUpJoinOrg({ email: email.trim(), password, orgId: joinOrgId.trim(), displayName: displayName.trim(), phone: phone.trim() });
      try { localStorage.setItem(TERMS_PENDING_KEY, JSON.stringify({ version: TERMS_VERSION, at: Date.now() })); } catch (e) {}
      markHasAccount();
      if (data?.session) onAuthed();
      else setConfirmNotice(true);
    } catch (e) {
      setErr(e?.message || "שגיאה בהרשמה");
    } finally {
      setBusy(false);
    }
  }

  async function doLogin() {
    if (!email.trim() || !password.trim()) {
      setErr("יש להזין מייל וסיסמה");
      return;
    }
    setErr("");
    setBusy(true);
    try {
      await window.auth.signIn(email.trim(), password);
      markHasAccount();
      onAuthed();
    } catch (e) {
      setErr(e?.message || "מייל או סיסמה שגויים");
    } finally {
      setBusy(false);
    }
  }

  if (confirmNotice) {
    return (
      <div className="min-h-screen flex items-center justify-center wh-body" style={{ background: C.paper }} dir="rtl">
        <style>{FONTS}</style>
        <div className="w-full max-w-xs text-center">
          <ShelfTag accent={C.sage}>
            <p className="font-bold mb-2" style={{ color: C.ink }}>נשלח מייל אימות</p>
            <p className="text-sm" style={{ color: C.steel }}>
              בדוק את תיבת הדואר שלך ({email}) ולחץ על הקישור לאימות, ואז חזור לכאן ותתחבר.
            </p>
          </ShelfTag>
          <button onClick={() => { setMode("login"); setConfirmNotice(false); }} className="mt-3 text-sm underline" style={{ color: C.accent }}>
            עבור להתחברות
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center wh-body py-8" style={{ background: C.paper, position: "relative" }} dir="rtl">
      <style>{FONTS}</style>
      <div
        style={{
          position: "fixed",
          inset: 0,
          backgroundImage: "url(/yeshivus-icon-512.png)",
          backgroundRepeat: "no-repeat",
          backgroundPosition: "center",
          backgroundSize: "70vw",
          opacity: 0.06,
          pointerEvents: "none",
        }}
      />
      <div className="w-full max-w-xs" style={{ position: "relative" }}>
        <h1 className="wh-display text-2xl font-black mb-1 text-center" style={{ color: C.ink }}>
          ישיבוס
        </h1>
        <p className="text-center text-sm mb-6" style={{ color: C.steel }}>
          כל ארגון מקבל מרחב נתונים נפרד ומאובטח משלו
        </p>

        {mode === "choose" && (
          <div className="flex flex-col gap-3">
            <button onClick={() => setMode("create")} className="p-4 rounded-2xl font-bold wh-display text-right" style={{ background: C.accent, color: "#fff" }}>
              🏢 צור ארגון חדש
              <div className="text-xs font-normal mt-1 opacity-90">אם זו הפעם הראשונה שלך כאן</div>
            </button>
            <button onClick={() => setMode("join")} className="p-4 rounded-2xl font-bold wh-display text-right" style={{ background: C.kraft, color: C.ink, border: `1.5px solid ${C.kraftDark}` }}>
              🔑 הצטרף לארגון קיים
              <div className="text-xs font-normal mt-1" style={{ color: C.steel }}>אם קיבלת קוד ארגון ממנהל</div>
            </button>
            <button onClick={() => setMode("login")} className="p-3 rounded-2xl font-bold text-sm text-center" style={{ background: "transparent", color: C.accent }}>
              כבר יש לי חשבון - התחבר
            </button>
          </div>
        )}

        {mode === "create" && (
          <ShelfTag accent={C.accent} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <input value={orgName} onChange={(e) => setOrgName(e.target.value)} placeholder="שם הארגון/המטבח" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark }} autoFocus />
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="השם שלך" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark }} />
            <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="טלפון (אופציונלי)" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark, direction: "ltr" }} />
            <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" placeholder="מייל" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark, direction: "ltr" }} />
            <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" placeholder="סיסמה" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark }} />
            <TermsCheckbox checked={agreeTerms} onChange={setAgreeTerms} onOpen={() => setShowTerms(true)} />
            {err && <p style={{ color: C.stamp }} className="text-sm">{err}</p>}
            <button onClick={doCreate} disabled={busy} className="p-3 rounded-2xl font-bold wh-display" style={{ background: agreeTerms ? C.brand : C.kraftDark, color: "#fff" }}>
              {busy ? "יוצר..." : "צור ארגון והירשם"}
            </button>
            <button onClick={() => setMode("choose")} className="text-xs" style={{ color: C.steel }}>חזרה</button>
          </ShelfTag>
        )}

        {mode === "join" && (
          <ShelfTag accent={C.sage} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {invitedOrgId ? (
              <div className="p-2 rounded-xl text-center" style={{ background: "rgba(87,180,94,0.15)", border: `1px solid ${C.sage}` }}>
                <div className="text-sm font-bold" style={{ color: C.sage }}>✓ הוזמנת לארגון</div>
                <div className="text-xs" style={{ color: C.steel }}>קוד הארגון כבר מולא. רק מלא את הפרטים שלך למטה.</div>
              </div>
            ) : (
              <p className="text-xs" style={{ color: C.steel }}>בקש מהמנהל שלך את קוד/מזהה הארגון (Org ID) שיש לו במסך ניהול.</p>
            )}
            <input
              value={joinOrgId}
              onChange={(e) => setJoinOrgId(e.target.value)}
              placeholder="Org ID"
              className="p-3 rounded-2xl border"
              style={{
                borderColor: invitedOrgId ? C.sage : C.kraftDark,
                direction: "ltr",
                background: invitedOrgId ? "#F4FBF4" : C.kraft,
              }}
              autoFocus={!invitedOrgId}
            />
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="השם שלך" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark }} autoFocus={!!invitedOrgId} />
            <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="טלפון (אופציונלי)" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark, direction: "ltr" }} />
            <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" placeholder="מייל" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark, direction: "ltr" }} />
            <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" placeholder="סיסמה" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark }} />
            <TermsCheckbox checked={agreeTerms} onChange={setAgreeTerms} onOpen={() => setShowTerms(true)} />
            {err && <p style={{ color: C.stamp }} className="text-sm">{err}</p>}
            <button onClick={doJoin} disabled={busy} className="p-3 rounded-2xl font-bold wh-display" style={{ background: agreeTerms ? C.brand : C.kraftDark, color: "#fff" }}>
              {busy ? "מצטרף..." : "הצטרף והירשם"}
            </button>
            <button onClick={() => setMode("login")} className="text-xs underline" style={{ color: C.accent }}>
              כבר יש לי חשבון - התחבר
            </button>
            <button onClick={() => setMode("choose")} className="text-xs" style={{ color: C.steel }}>חזרה</button>
          </ShelfTag>
        )}

        {mode === "login" && (
          <ShelfTag accent={C.ink} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" placeholder="מייל" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark, direction: "ltr" }} autoFocus />
            <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" placeholder="סיסמה" className="p-3 rounded-2xl border" style={{ borderColor: C.kraftDark }} />
            {err && <p style={{ color: C.stamp }} className="text-sm">{err}</p>}
            {resetSent && <p style={{ color: C.sage }} className="text-sm">נשלח מייל לאיפוס הסיסמה - בדוק את תיבת הדואר שלך.</p>}
            <button onClick={doLogin} disabled={busy} className="p-3 rounded-2xl font-bold wh-display" style={{ background: C.brand, color: "#fff" }}>
              {busy ? "מתחבר..." : "התחבר"}
            </button>
            <button onClick={doResetPassword} disabled={resetBusy} className="text-xs underline" style={{ color: C.accent }}>
              {resetBusy ? "שולח..." : "שכחת סיסמה?"}
            </button>
            <button onClick={() => setMode("choose")} className="text-xs underline" style={{ color: C.accent }}>
              אין לי חשבון / רוצה לפתוח ארגון אחר
            </button>
          </ShelfTag>
        )}
        <p className="text-center text-xs mt-6" style={{ color: C.steel }}>
          © כל הזכויות שמורות לנפתלי קמפה · ת.ז. 313****31
        </p>
        <p className="text-center text-xs">
          <a
            href={`https://wa.me/972585120140?text=${encodeURIComponent("שלום, רציתי לפתח/להוסיף:")}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
            style={{ color: C.accent }}
          >
            המלצות/פניות לפיתוח: 0585120140
          </a>
        </p>
        <div className="text-center mt-2">
          <button onClick={() => setShowTerms(true)} className="text-xs underline" style={{ color: C.accent }}>
            תנאי שימוש ומדיניות פרטיות
          </button>
          {showTerms && <TermsModal onClose={() => setShowTerms(false)} />}
        </div>
      </div>
    </div>
  );
}


/* ---------- Login ---------- */
function Login({ users, onLogin, onFirstRun, onDisconnect }) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");

  function submit(e) {
    if (e) e.preventDefault();
    let finalName = name;
    let finalPassword = password;
    if (e?.target) {
      try {
        const fd = new FormData(e.target);
        finalName = (fd.get("username") || name || "").toString();
        finalPassword = (fd.get("password") || password || "").toString();
      } catch (err) {
        // fall back to React state if FormData isn't available
      }
    }
    const u = users.find((u) => u.name === finalName.trim() && u.password === finalPassword);
    if (!u) {
      setErr("שם משתמש או סיסמה שגויים");
      return;
    }
    setErr("");
    onLogin(u);
  }

  return (
    <div className="min-h-screen flex items-center justify-center wh-body" style={{ background: C.paper }} dir="rtl">
      <style>{FONTS}</style>
      <div className="w-full max-w-xs">
        <h1 className="wh-display text-2xl font-black mb-1 text-center" style={{ color: C.ink }}>
          ישיבוס
        </h1>
        <p className="text-center text-sm mb-6" style={{ color: C.steel }}>
          כניסה למערכת ניהול המלאי
        </p>
        <form onSubmit={submit} autoComplete="on">
          <ShelfTag accent={C.sage} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="שם משתמש"
              name="username"
              autoComplete="username"
              className="p-3 rounded-2xl border"
              style={{ borderColor: C.kraftDark, background: C.paper }}
              autoFocus
            />
            <input
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              type="password"
              placeholder="סיסמה"
              name="password"
              autoComplete="current-password"
              className="p-3 rounded-2xl border"
              style={{ borderColor: C.kraftDark, background: C.paper }}
            />
            {err && <p style={{ color: C.stamp }} className="text-sm">{err}</p>}
            <button
              type="submit"
              className="p-3 rounded-2xl font-bold wh-display"
              style={{ background: C.brand, color: "#fff", cursor: "pointer" }}
            >
              כניסה
            </button>
          </ShelfTag>
        </form>
        {onFirstRun && (
          <p className="text-xs text-center mt-4" style={{ color: C.steel }}>
            משתמש ברירת מחדל: <b>מנהל</b> / סיסמה <b>1234</b> (ניתן לשנות בהגדרות לאחר הכניסה)
          </p>
        )}
        <p className="text-xs text-center mt-4" style={{ color: C.steel }}>
          <button onClick={onDisconnect} className="underline" style={{ color: C.accent }}>זה לא מסד הנתונים שלי / התחבר למסד אחר</button>
        </p>
      </div>
    </div>
  );
}

/* ---------- Offline / sync status bar ---------- */
function SyncBar({ showToast }) {
  const [online, setOnline] = useState(isOnline());
  const [pending, setPending] = useState(() => getDirtyKeys().length);
  const [syncing, setSyncing] = useState(false);
  const [justSynced, setJustSynced] = useState(false);

  const doFlush = useCallback(async () => {
    if (!isOnline() || getDirtyKeys().length === 0) return;
    setSyncing(true);
    const { flushed, remaining } = await flushPendingWrites();
    setSyncing(false);
    setPending(remaining);
    if (flushed > 0 && remaining === 0) {
      setJustSynced(true);
      if (showToast) showToast("כל השינויים סונכרנו לשרת ✓");
      setTimeout(() => setJustSynced(false), 3000);
    }
  }, [showToast]);

  useEffect(() => {
    function onOnline() {
      setOnline(true);
      doFlush();
    }
    function onOffline() {
      // Don't believe a bare "offline" event – verify against the server first.
      checkOnline().then((ok) => { setOnline(ok); if (ok) doFlush(); });
    }
    async function recheck() {
      const ok = await checkOnline();
      setOnline(ok);
      if (ok) doFlush();
    }
    function onVisible() {
      if (document.visibilityState === "visible") recheck();
    }
    function onSyncChanged(e) {
      setPending(e.detail);
    }

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("kitchen-sync-changed", onSyncChanged);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", recheck);

    // Catch anything left over from a previous session, and re-check periodically in
    // case navigator.onLine lies (stuck after a network switch, VPN, flaky mobile data).
    recheck();
    const interval = setInterval(recheck, 20000);

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("kitchen-sync-changed", onSyncChanged);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", recheck);
      clearInterval(interval);
    };
  }, [doFlush]);

  if (online && pending === 0 && !justSynced) return null;

  let bg = C.mustard;
  let label = "";

  if (!online) {
    bg = C.steel;
    label =
      pending > 0
        ? `📴 אין חיבור - ${pending} שינויים שמורים במכשיר ויסונכרנו אוטומטית`
        : "📴 אין חיבור - אפשר להמשיך לעבוד, הנתונים נשמרים במכשיר";
  } else if (syncing) {
    bg = C.accent;
    label = "🔄 מסנכרן...";
  } else if (pending > 0) {
    bg = C.mustard;
    label = `⏳ ${pending} שינויים ממתינים לסנכרון`;
  } else if (justSynced) {
    bg = C.sage;
    label = "✓ הכל מסונכרן";
  }

  return (
    <button
      onClick={doFlush}
      className="w-full py-1.5 px-3 text-xs font-bold wh-body text-center"
      style={{ background: bg, color: "#fff", border: "none" }}
    >
      {label}
    </button>
  );
}

/* ---------- Splash / welcome screen ---------- */
const SPLASH_CSS = `
@keyframes wh-logo-in {
  0%   { opacity: 0; transform: scale(0.82) translateY(12px); }
  60%  { opacity: 1; transform: scale(1.03) translateY(0); }
  100% { opacity: 1; transform: scale(1) translateY(0); }
}
@keyframes wh-text-in {
  0%   { opacity: 0; transform: translateY(14px); }
  100% { opacity: 1; transform: translateY(0); }
}
@keyframes wh-ring {
  0%   { transform: scale(0.9); opacity: 0.45; }
  100% { transform: scale(1.35); opacity: 0; }
}
@keyframes wh-bar {
  0%   { width: 0%; }
  100% { width: 100%; }
}
@keyframes wh-fade-out {
  0%   { opacity: 1; }
  100% { opacity: 0; visibility: hidden; }
}
.wh-splash        { animation: wh-fade-out 420ms ease-in 1580ms forwards; }
.wh-splash-logo   { animation: wh-logo-in 700ms cubic-bezier(.2,.8,.2,1) both; }
.wh-splash-ring   { animation: wh-ring 1800ms ease-out infinite; }
.wh-splash-title  { animation: wh-text-in 600ms ease-out 280ms both; }
.wh-splash-sub    { animation: wh-text-in 600ms ease-out 440ms both; }
.wh-splash-bar    { animation: wh-bar 1700ms ease-in-out both; }
`;

function SplashScreen() {
  // Matches the Android (TWA) launch screen: same cream background + same icon,
  // so the hand-off from the native splash to the web splash is seamless.
  const NAVY = "#0B1F3F";
  return (
    <div
      className="wh-splash fixed inset-0 z-[100] flex flex-col items-center justify-center wh-body"
      style={{ background: "#F5F1E6" }}
      dir="rtl"
    >
      <style>{FONTS}</style>
      <style>{SPLASH_CSS}</style>

      <div className="relative flex items-center justify-center mb-7">
        <span
          className="wh-splash-ring absolute"
          style={{ width: 176, height: 176, borderRadius: 44, border: "2px solid rgba(11,31,63,0.35)" }}
        />
        <span
          className="wh-splash-ring absolute"
          style={{ width: 176, height: 176, borderRadius: 44, border: "2px solid rgba(11,31,63,0.35)", animationDelay: "600ms" }}
        />
        <img
          className="wh-splash-logo"
          src="/yeshivus-icon-512.png"
          alt="ישיבוס"
          style={{ width: 160, height: 160, objectFit: "contain", filter: "drop-shadow(0 18px 30px rgba(11,31,63,0.28))" }}
        />
      </div>

      <div
        className="wh-splash-title wh-display text-center font-black"
        style={{ color: NAVY, fontSize: 26, letterSpacing: "-0.5px" }}
      >
        ברוכים הבאים
      </div>
      <div
        className="wh-splash-sub wh-display text-center font-bold mt-1.5"
        style={{ color: "#3D5478", fontSize: 19 }}
      >
        {(() => {
          try { return localStorage.getItem("kitchen-welcome-subtitle") || "ניהול חכם לישיבה"; }
          catch (e) { return "ניהול חכם לישיבה"; }
        })()}
      </div>

      <div
        className="mt-9 rounded-full overflow-hidden"
        style={{ width: 132, height: 3, background: "rgba(11,31,63,0.12)" }}
      >
        <div className="wh-splash-bar h-full rounded-full" style={{ background: "linear-gradient(90deg, #3B8FE0, #62CC5A)" }} />
      </div>
    </div>
  );
}

/* Grid editor shaped like the Excel sheet it replaces: one row per dish type,
   one column per day. Tap a cell to pick the dish. */
// Dish-type rows can optionally belong to a specific meal (slot). Rows with no slot
// are legacy/shared and appear in every meal, so old menus keep working unchanged.
/* ---------- One-time dishes + day notes in the weekly menu ----------
   A one-time dish ("סלמון" just this week) is typed straight into a menu cell and is
   NOT added to the dish list. It's stored in the cell as "once:<weekStartIso>:<name>"
   and is shown only for that week, so it disappears on its own the week after. */
const ONCE_DISH_PREFIX = "once:";
function makeOnceDishId(weekIso, name) {
  return `${ONCE_DISH_PREFIX}${weekIso || ""}:${String(name || "").trim()}`;
}
function parseOnceDishId(id) {
  if (typeof id !== "string" || !id.startsWith(ONCE_DISH_PREFIX)) return null;
  const rest = id.slice(ONCE_DISH_PREFIX.length);
  const i = rest.indexOf(":");
  if (i < 0) return null;
  return { week: rest.slice(0, i), name: rest.slice(i + 1) };
}
/** The dish shown in a menu cell: a regular menu item, a one-time dish of this week, or null. */
function resolveMenuCell(id, menuItems, weekIso) {
  if (!id) return null;
  const once = parseOnceDishId(id);
  if (once) {
    if (!once.name || (weekIso && once.week && once.week !== weekIso)) return null;
    return { id, name: once.name, oneTime: true, ingredients: [] };
  }
  return (menuItems || []).find((m) => m.id === id) || null;
}
/** ISO date of the day at index idx (0 = Sunday) of the week starting weekIso. */
function menuDayIso(weekIso, idx) {
  const d = parseIsoLocal(weekIso || weekStartIso());
  d.setDate(d.getDate() + idx);
  return isoLocalDate(d);
}

/* Key of a menu cell, used to attach an order reminder to a one-time dish in it. */
function onceCellKey(weekIso, dayKey, slotKey, dtId) {
  return `${weekIso}|${dayKey}|${slotKey}|${dtId}`;
}

/* Small input for typing a one-time dish into a menu cell, with an optional
   "remind me to buy it" reminder (counted in work days, like regular dishes). */
function OnceDishInput({ current, currentRem, onAdd }) {
  const [val, setVal] = useState("");
  const [open, setOpen] = useState(false);
  const [withRem, setWithRem] = useState(false);
  const [lead, setLead] = useState("1");
  const [time, setTime] = useState("10:00");
  const [what, setWhat] = useState("");
  const [workDays, setWorkDays] = useState(true);
  function start() {
    setVal(current || "");
    setWithRem(!!currentRem);
    setLead(String(currentRem?.leadDays || 1));
    setTime(currentRem?.time || "10:00");
    setWhat(currentRem?.what || "");
    setWorkDays(currentRem ? currentRem.workDays !== false : true);
    setOpen(true);
  }
  async function add() {
    const n = val.trim();
    if (!n) return;
    const rem = withRem
      ? { mode: "lead", leadDays: Math.max(1, Math.min(14, parseInt(lead, 10) || 1)), time: time || "10:00", what: what.trim(), workDays }
      : null;
    await onAdd(n, rem);
    setVal("");
    setOpen(false);
  }
  if (!open) {
    return (
      <button
        type="button"
        onClick={start}
        className="w-full p-2 rounded-2xl text-sm font-bold text-right"
        style={{ background: C.paper, color: C.ink, border: `1.5px dashed ${C.kraftDark}` }}
      >
        ✏️ {current
          ? `מנה חד פעמית: ${current}${currentRem ? ` · 🔔 ${(currentRem.what || "").trim() || current} ${orderReminderWhenLabel(currentRem)} ${currentRem.time || ""}` : ""} (לשינוי)`
          : "מנה חד פעמית (לא נשמרת ברשימת המנות)"}
      </button>
    );
  }
  return (
    <div className="p-2 rounded-2xl flex flex-col gap-2" style={{ background: C.paper, border: `1.5px solid ${C.sage}` }}>
      <input
        autoFocus
        value={val}
        onChange={(e) => setVal(e.target.value)}
        placeholder="שם המנה, למשל: דג סלמון"
        className="w-full p-2 rounded-xl border text-sm"
        style={{ borderColor: C.kraftDark }}
      />
      <label className="flex items-center gap-2 text-sm font-bold" style={{ color: C.ink }}>
        <input type="checkbox" checked={withRem} onChange={(e) => setWithRem(e.target.checked)} />
        🔔 ליצור תזכורת לקנות
      </label>
      {withRem && (
        <div className="flex flex-col gap-2 p-2 rounded-xl" style={{ background: C.kraft }}>
          <input
            value={what}
            onChange={(e) => setWhat(e.target.value)}
            placeholder={`מה לקנות (ריק = ${val.trim() || "שם המנה"})`}
            className="w-full p-2 rounded-xl border text-sm"
            style={{ borderColor: C.kraftDark }}
          />
          <div className="flex gap-2 items-center text-sm flex-wrap" style={{ color: C.ink }}>
            <input type="number" inputMode="numeric" min="1" max="14" value={lead} onChange={(e) => setLead(e.target.value)} className="w-14 p-2 rounded-xl border text-center" style={{ borderColor: C.kraftDark }} />
            <span>ימים לפני, בשעה</span>
            <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className="w-24 p-2 rounded-xl border" style={{ borderColor: C.kraftDark }} />
          </div>
          <label className="flex items-center gap-2 text-xs" style={{ color: C.ink }}>
            <input type="checkbox" checked={workDays} onChange={(e) => setWorkDays(e.target.checked)} />
            לספור ימי עבודה בלבד (ראשון–חמישי)
          </label>
        </div>
      )}
      <div className="flex gap-2">
        <button type="button" onClick={add} className="flex-1 py-2 rounded-xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>{current ? "שמור" : "הוסף"}</button>
        <button type="button" onClick={() => setOpen(false)} className="px-3 rounded-xl font-bold text-sm" style={{ background: C.kraft, color: C.ink }}>ביטול</button>
      </div>
      <p className="text-xs" style={{ color: C.steel }}>המנה תופיע רק בשבוע הזה ולא תתווסף לרשימת המנות בהגדרות.{withRem ? " התזכורת תופיע בהזמנות ← תזכורות ותקפוץ בשעה שקבעת." : ""}</p>
    </div>
  );
}

function dishTypesForSlot(dishTypes, slotKey) {
  return (dishTypes || []).filter((dt) => !dt.slot || dt.slot === slotKey);
}

/* ---------- Merge dish-type rows ----------
   After a recovery the same row can come back as several rows (each old id became
   its own row). Merging moves every dish and every menu cell of the merged rows onto
   ONE row, then removes the extra rows. Nothing is deleted from the dishes. */
function DishTypesMerge({ dishTypes, persistDishTypes, menuItems, persistMenuItems, weeklyMenu, persistWeeklyMenu, showToast }) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState([]);
  const [targetName, setTargetName] = useState("");
  const list = dishTypes || [];
  const slotLabel = (d) => (d.slot ? (MEAL_SLOTS.find(([k]) => k === d.slot) || [])[1] || d.slot : "צהריים וערב");
  const countOf = (id) => (menuItems || []).filter((m) => m.dishType === id).length;
  // Rows with the exact same name and same meal = obvious duplicates.
  const groups = {};
  list.forEach((d) => { const k = (d.name || "").trim() + "|" + (d.slot || ""); (groups[k] = groups[k] || []).push(d); });
  const dupGroups = Object.values(groups).filter((g) => g.length > 1);

  // plans: [{ target, sources, name }] — all applied in ONE pass, so merging several
  // groups at once never overwrites the previous group's changes.
  async function applyMerges(plans) {
    const remap = {}; // sourceId -> targetId
    const targetPatch = {}; // targetId -> { name, slot }
    plans.forEach(({ target, sources, name }) => {
      sources.forEach((d) => { if (d.id !== target.id) remap[d.id] = target.id; });
      const allSlots = new Set([target, ...sources].map((d) => d.slot || ""));
      targetPatch[target.id] = { name: (name || target.name).trim() || target.name, slot: allSlots.size === 1 ? [...allSlots][0] : "" };
    });
    if (Object.keys(remap).length === 0) return;
    const nextItems = (menuItems || []).map((m) => (remap[m.dishType] ? { ...m, dishType: remap[m.dishType] } : m));
    const nextMenu = {};
    Object.entries(weeklyMenu || {}).forEach(([day, slotsObj]) => {
      nextMenu[day] = {};
      Object.entries(slotsObj || {}).forEach(([slot, map]) => {
        const nm = { ...(map || {}) };
        Object.entries(remap).forEach(([sid, tid]) => {
          if (nm[sid] && !nm[tid]) nm[tid] = nm[sid];
          delete nm[sid];
        });
        nextMenu[day][slot] = nm;
      });
    });
    const nextTypes = list
      .filter((d) => !remap[d.id])
      .map((d) => {
        const p = targetPatch[d.id];
        if (!p) return d;
        const { slot: _s, ...rest } = d;
        return { ...rest, name: p.name, ...(p.slot ? { slot: p.slot } : {}) };
      });
    await persistMenuItems(nextItems);
    await persistWeeklyMenu(nextMenu);
    await persistDishTypes(nextTypes);
  }

  async function mergeDuplicates() {
    const plans = dupGroups.map((g) => {
      const target = [...g].sort((a, b) => countOf(b.id) - countOf(a.id))[0];
      return { target, sources: g, name: target.name };
    });
    await applyMerges(plans);
    showToast(`אוחדו ${dupGroups.length} קבוצות של שורות כפולות ✓`);
  }
  async function mergePicked() {
    const rows = list.filter((d) => picked.includes(d.id));
    if (rows.length < 2) return showToast("סמן לפחות 2 שורות למיזוג");
    const target = [...rows].sort((a, b) => countOf(b.id) - countOf(a.id))[0];
    const name = targetName.trim() || target.name;
    if (!window.confirm(`למזג ${rows.length} שורות לשורה אחת בשם "${name}"?\nכל המנות והתאים בתפריט יעברו אליה.`)) return;
    await applyMerges([{ target, sources: rows, name }]);
    setPicked([]); setTargetName(""); setOpen(false);
    showToast("השורות מוזגו ✓");
  }

  if (!persistMenuItems || !persistWeeklyMenu) return null;
  return (
    <div className="mb-4 p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
      {dupGroups.length > 0 && (
        <div className="mb-2">
          <div className="text-sm font-bold mb-1" style={{ color: C.ink }}>
            🔗 יש שורות כפולות: {dupGroups.map((g) => `${g[0].name} ×${g.length}`).join(" · ")}
          </div>
          <button onClick={mergeDuplicates} className="w-full py-2.5 rounded-xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
            אחד שורות כפולות
          </button>
        </div>
      )}
      <button onClick={() => setOpen((o) => !o)} className="text-sm font-bold underline" style={{ color: C.accent, background: "none", border: "none" }}>
        {open ? "סגור מיזוג ידני" : "🔗 מיזוג ידני של שורות בתפריט"}
      </button>
      {open && (
        <div className="mt-2 flex flex-col gap-1.5">
          <p className="text-xs" style={{ color: C.steel }}>סמן את השורות שהן בעצם אותו סוג מנה. כל המנות יעברו לשורה אחת.</p>
          {list.map((d) => (
            <label key={d.id} className="flex items-center gap-2 p-2 rounded-xl text-sm" style={{ background: C.paper, border: `1px solid ${C.kraftDark}`, color: C.ink }}>
              <input type="checkbox" checked={picked.includes(d.id)} onChange={() => setPicked((p) => (p.includes(d.id) ? p.filter((x) => x !== d.id) : [...p, d.id]))} />
              <span className="flex-1"><b>{d.name}</b> <span className="text-xs" style={{ color: C.steel }}>· {slotLabel(d)} · {countOf(d.id)} מנות</span></span>
            </label>
          ))}
          <input value={targetName} onChange={(e) => setTargetName(e.target.value)} placeholder="שם לשורה המאוחדת (לא חובה)" className="p-2 rounded-xl border text-sm" style={{ borderColor: C.kraftDark, background: C.paper, color: C.ink }} />
          <button onClick={mergePicked} className="py-2.5 rounded-xl font-bold text-sm" style={{ background: C.brand, color: "#fff" }}>מזג {picked.length > 1 ? `(${picked.length})` : ""}</button>
        </div>
      )}
    </div>
  );
}

/* ---------- Repair: dish types that went missing ----------
   Dishes (menu items) and menu cells point at a dish-type id. If the dish-type list
   was replaced (e.g. by starter defaults saved while offline), those ids no longer
   exist, so the dishes are still there but hidden. This finds those ids and lets
   you bring the rows back with their original id — everything reappears. */
// Recover a dish type's ORIGINAL name from the saved-menus archive: each saved menu
// keeps the raw weekly menu (dish-type id -> dish id) next to a readable table that
// has the row names. Matching the two gives id -> name.
function guessDishTypeNames(savedMenus, menuItems) {
  const votes = {}; // dtId -> { name: count }
  (savedMenus || []).forEach((snap) => {
    if (!snap || !snap.menu || !Array.isArray(snap.slots)) return;
    snap.slots.forEach((sl) => {
      (sl.rows || []).forEach((row) => {
        (row.cells || []).forEach((cell, dayIdx) => {
          if (!cell || !cell.name) return;
          const dayKey = WEEK_DAYS[dayIdx] && WEEK_DAYS[dayIdx][0];
          const map = (snap.menu[dayKey] || {})[sl.slotKey] || {};
          Object.entries(map).forEach(([dtId, itemId]) => {
            const m = (menuItems || []).find((mi) => mi.id === itemId);
            if (m && m.name === cell.name) {
              const v = (votes[dtId] = votes[dtId] || {});
              v[row.dishType] = (v[row.dishType] || 0) + 1;
            }
          });
        });
      });
    });
  });
  const out = {};
  Object.entries(votes).forEach(([dtId, v]) => {
    const best = Object.entries(v).sort((a, b) => b[1] - a[1])[0];
    if (best) out[dtId] = best[0];
  });
  return out;
}

function LostDishTypesRepair({ dishTypes, persistDishTypes, menuItems, weeklyMenu, showToast, savedMenus, persistMenuItems, persistWeeklyMenu }) {
  const known = new Set((dishTypes || []).map((d) => d.id));
  const guessed = guessDishTypeNames(savedMenus, menuItems);
  const lost = {};
  (menuItems || []).forEach((m) => {
    if (m && m.dishType && !known.has(m.dishType)) {
      const e = (lost[m.dishType] = lost[m.dishType] || { id: m.dishType, dishes: [], slots: new Set() });
      if (e.dishes.length < 5) e.dishes.push(m.name);
    }
  });
  Object.values(weeklyMenu || {}).forEach((day) => {
    Object.entries(day || {}).forEach(([slot, map]) => {
      Object.entries(map || {}).forEach(([dtId, val]) => {
        if (!val || known.has(dtId)) return;
        const e = (lost[dtId] = lost[dtId] || { id: dtId, dishes: [], slots: new Set() });
        e.slots.add(slot);
        const nm = (menuItems || []).find((m) => m.id === val)?.name;
        if (nm && e.dishes.length < 5 && !e.dishes.includes(nm)) e.dishes.push(nm);
      });
    });
  });
  const list = Object.values(lost);
  const [names, setNames] = useState({});
  const [slots, setSlots] = useState({});
  // Rows already restored with a temporary name ("סוג מנה 1") whose real name we can find.
  const renamable = (dishTypes || []).filter((d) => /^סוג מנה \d+$/.test(d.name || "") && guessed[d.id]);
  async function renameFromHistory() {
    await persistDishTypes((dishTypes || []).map((d) => (renamable.some((r) => r.id === d.id) ? { ...d, name: guessed[d.id] } : d)));
    showToast(`הוחזרו ${renamable.length} שמות מקוריים ✓`);
  }
  if (list.length === 0 && renamable.length === 0) return null;
  if (list.length === 0) {
    return (
      <div className="mb-4 p-3 rounded-2xl" style={{ background: "rgba(92,184,92,0.10)", border: `1.5px solid ${C.sage}` }}>
        <div className="text-sm font-bold mb-2" style={{ color: C.ink }}>
          🏷 נמצאו בתפריטים השמורים השמות המקוריים של {renamable.length} שורות: {renamable.map((d) => `${d.name} ← ${guessed[d.id]}`).join(" · ")}
        </div>
        <button onClick={renameFromHistory} className="w-full py-2.5 rounded-xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
          החזר שמות מקוריים
        </button>
      </div>
    );
  }

  // Permanently drop lost rows that aren't needed: their cells are removed from the
  // weekly menu and their dishes stay in the dish library without a row.
  async function discard(ids) {
    const drop = new Set(ids);
    if (!persistMenuItems || !persistWeeklyMenu) return showToast("אפשר למחוק רק ממסך התפריט");
    if (!window.confirm(ids.length > 1 ? `למחוק את כל ${ids.length} השורות החסרות? המנות עצמן יישארו במאגר המנות.` : "למחוק את השורה הזו? המנות עצמן יישארו במאגר המנות.")) return;
    const nextItems = (menuItems || []).map((m) => (m && drop.has(m.dishType) ? { ...m, dishType: "" } : m));
    const nextMenu = {};
    Object.entries(weeklyMenu || {}).forEach(([dk, day]) => {
      nextMenu[dk] = {};
      Object.entries(day || {}).forEach(([sk, map]) => {
        const nm = {};
        Object.entries(map || {}).forEach(([dt, v]) => { if (!drop.has(dt)) nm[dt] = v; });
        nextMenu[dk][sk] = nm;
      });
    });
    await persistMenuItems(nextItems);
    await persistWeeklyMenu(nextMenu);
    showToast(ids.length > 1 ? `נמחקו ${ids.length} שורות ✓` : "השורה נמחקה ✓");
  }

  async function restoreOne(e) {
    const name = (names[e.id] || "").trim() || guessed[e.id] || "";
    if (!name) return showToast("כתוב שם לשורה (למשל: מנה עיקרית / סלט)");
    const auto = e.slots.size === 1 ? [...e.slots][0] : "";
    const slot = slots[e.id] !== undefined ? slots[e.id] : auto;
    await persistDishTypes([...(dishTypes || []), { id: e.id, name, ...(slot ? { slot } : {}) }]);
    showToast(`השורה "${name}" שוחזרה ✓`);
  }

  // Bring back every lost row in one go. Rows without a typed name get a temporary
  // name ("סוג מנה 1"…) that can be renamed later in ניהול ← סוגי מנות.
  async function restoreAll() {
    let i = 0;
    const add = list.map((e) => {
      i++;
      const name = (names[e.id] || "").trim() || guessed[e.id] || `סוג מנה ${i}`;
      const auto = e.slots.size === 1 ? [...e.slots][0] : "";
      const slot = slots[e.id] !== undefined ? slots[e.id] : auto;
      return { id: e.id, name, ...(slot ? { slot } : {}) };
    });
    await persistDishTypes([...(dishTypes || []), ...add]);
    showToast(`שוחזרו ${add.length} שורות ✓`);
  }

  return (
    <div className="mb-4 p-3 rounded-2xl" style={{ background: "rgba(255,90,95,0.08)", border: `1.5px solid ${C.stamp}` }}>
      <div className="font-bold text-sm mb-1" style={{ color: C.stamp }}>🛠 נמצאו {list.length} סוגי מנות שנעלמו מהתפריט</div>
      <button onClick={restoreAll} className="w-full mb-3 py-2.5 rounded-xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
        ♻️ שחזר הכל ({list.length})
      </button>
      {persistMenuItems && (
        <button onClick={() => discard(list.map((e) => e.id))} className="w-full mb-3 py-2 rounded-xl font-bold text-sm" style={{ background: "transparent", color: C.stamp, border: `1.5px solid ${C.stamp}` }}>
          🗑 לא צריך – מחק הכל ({list.length})
        </button>
      )}
      <p className="text-xs mb-3" style={{ color: C.steel }}>
        המנות לא נמחקו – רק השורות שלהן (סוג המנה) חסרות. "שחזר הכל" מחזיר את כולן בבת אחת (שורה בלי שם תקבל שם זמני "סוג מנה 1"… שאפשר לשנות בניהול ← סוגי מנות).
        אפשר גם לכתוב שם לכל שורה לפני השחזור. אחר כך מוחקים שורות ריקות כפולות (✕).
      </p>
      <div className="flex flex-col gap-2">
        {list.map((e) => {
          const auto = e.slots.size === 1 ? [...e.slots][0] : "";
          const slotVal = slots[e.id] !== undefined ? slots[e.id] : auto;
          return (
            <div key={e.id} className="p-2 rounded-xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
              <div className="text-xs mb-1" style={{ color: C.ink }}>
                מנות בשורה הזו: <b>{e.dishes.length ? e.dishes.join(" · ") : "—"}</b>
              </div>
              <div className="flex gap-2 flex-wrap">
                <input
                  value={names[e.id] !== undefined ? names[e.id] : (guessed[e.id] || "")}
                  onChange={(ev) => { const v = ev.target.value; setNames((n) => ({ ...n, [e.id]: v })); }}
                  placeholder="שם השורה"
                  className="flex-1 p-2 rounded-xl border text-sm"
                  style={{ borderColor: C.kraftDark, background: C.paper, color: C.ink, minWidth: 120 }}
                />
                <select
                  value={slotVal}
                  onChange={(ev) => { const v = ev.target.value; setSlots((m) => ({ ...m, [e.id]: v })); }}
                  className="p-2 rounded-xl border text-sm"
                  style={{ borderColor: C.kraftDark, background: C.paper, color: C.ink }}
                >
                  <option value="">צהריים וערב</option>
                  {MEAL_SLOTS.map(([sk, sl]) => <option key={sk} value={sk}>{sl}</option>)}
                </select>
                <button onClick={() => restoreOne(e)} className="px-3 py-2 rounded-xl text-sm font-bold" style={{ background: C.sage, color: "#fff" }}>שחזר</button>
                {persistMenuItems && (
                  <button onClick={() => discard([e.id])} title="מחק – לא צריך" className="px-3 py-2 rounded-xl text-sm font-bold" style={{ background: "transparent", color: C.stamp, border: `1px solid ${C.stamp}` }}>🗑</button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function WeeklyMenuGrid({ weeklyMenu, setWeekSlot, menuItems, dishTypes, persistDishTypes, slotKey, slotLabel, weekStart, onSaveDishReminder, dayNotes, onEditDayNote, onceReminders, onSaveOnceReminder }) {
  const [cell, setCell] = useState(null); // { dayKey, dayLabel, dishTypeId, dishTypeName }
  const [newRowName, setNewRowName] = useState("");
  const [addingRow, setAddingRow] = useState(false);
  const types = dishTypesForSlot(dishTypes, slotKey);
  // Colorful rows: lunch in a cool-blue family, dinner in a warm family,
  // each alternating a strong and a weak shade per row.
  const pal = slotKey === "dinner"
    ? { strong: "#F6D2A6", weak: "#FCEBD4", head: "#DE9542" }   // ערב - warm
    : { strong: "#BBD9F2", weak: "#E6F1FB", head: "#3E8FCB" };  // צהריים - cool blue

  async function addRow() {
    const n = newRowName.trim();
    if (!n || !persistDishTypes) return;
    await persistDishTypes([...(dishTypes || []), { id: genId(), name: n, slot: slotKey }]);
    setNewRowName("");
    setAddingRow(false);
  }
  async function removeRow(dt) {
    if (!persistDishTypes) return;
    const shared = !dt.slot;
    const msg = shared
      ? `השורה "${dt.name}" משותפת לצהריים ולערב. להסיר אותה מכל התפריט?`
      : `להסיר את השורה "${dt.name}" מארוחת ${slotLabel}?`;
    if (typeof window !== "undefined" && !window.confirm(msg)) return;
    await persistDishTypes((dishTypes || []).filter((d) => d.id !== dt.id));
  }


  const nameOf = (dayKey, dtId) => {
    const id = weeklyMenu[dayKey]?.[slotKey]?.[dtId];
    const m = resolveMenuCell(id, menuItems, weekStart);
    return m ? `${m.name}${m.oneTime ? " ✏️" : ""}${dishOrderReminderOf(m) ? " 🔔" : ""}` : "";
  };

  return (
    <div className="mb-4">
      <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>
        ארוחת {slotLabel}
      </div>

      <div className="overflow-x-auto" style={{ WebkitOverflowScrolling: "touch" }}>
        <table style={{ borderCollapse: "collapse", minWidth: "100%" }}>
          <thead>
            <tr>
              <th
                style={{
                  background: pal.head,
                  color: "#fff",
                  padding: "8px 6px",
                  border: `1px solid ${C.kraftDark}`,
                  position: "sticky",
                  right: 0,
                  zIndex: 2,
                  minWidth: 84,
                  fontSize: 12,
                }}
              />
              {WEEK_DAYS.map(([, label], idx) => {
                const note = (dayNotes || {})[menuDayIso(weekStart, idx)] || "";
                return (
                <th
                  key={label}
                  onClick={onEditDayNote ? () => onEditDayNote(idx, label) : undefined}
                  title={onEditDayNote ? "לחץ להוספת הערה ליום (למשל: מסיבת חנוכה)" : undefined}
                  style={{
                    background: pal.head,
                    color: "#fff",
                    padding: "8px 10px",
                    border: `1px solid ${C.kraftDark}`,
                    fontSize: 13,
                    whiteSpace: "nowrap",
                    cursor: onEditDayNote ? "pointer" : "default",
                    verticalAlign: "top",
                  }}
                >
                  {label}
                  <div style={{ fontSize: 10, fontWeight: 400, opacity: 0.9 }}>{weekdayDateLabel(idx, weekStart)}</div>
                  {note ? (
                    <div style={{ marginTop: 4, background: "#FFF3B0", color: "#14213D", borderRadius: 8, padding: "2px 6px", fontSize: 11, fontWeight: 700, whiteSpace: "normal", maxWidth: 120, marginInline: "auto" }}>
                      📌 {note}
                    </div>
                  ) : onEditDayNote ? (
                    <div style={{ fontSize: 10, fontWeight: 400, opacity: 0.75, marginTop: 2 }}>+ הערה</div>
                  ) : null}
                </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {types.map((dt, ri) => {
              const rowBg = ri % 2 === 0 ? pal.strong : pal.weak;
              return (
              <tr key={dt.id}>
                <th
                  style={{
                    background: rowBg,
                    color: "#14213D",
                    padding: "8px 6px",
                    border: `1px solid ${C.kraftDark}`,
                    textAlign: "right",
                    fontSize: 12,
                    fontWeight: 700,
                    position: "sticky",
                    right: 0,
                    zIndex: 1,
                    minWidth: 84,
                  }}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span>{dt.name}</span>
                    {persistDishTypes && (
                      <button
                        onClick={() => removeRow(dt)}
                        title="הסר שורה"
                        style={{ color: C.stamp, fontWeight: 700, fontSize: 13, lineHeight: 1, padding: "0 2px" }}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </th>
                {WEEK_DAYS.map(([dayKey, dayLabel]) => {
                  const val = nameOf(dayKey, dt.id);
                  return (
                    <td
                      key={dayKey}
                      onClick={() => setCell({ dayKey, dayLabel, dishTypeId: dt.id, dishTypeName: dt.name })}
                      style={{
                        border: `1px solid ${C.kraftDark}`,
                        padding: "8px 10px",
                        textAlign: "center",
                        fontSize: 13,
                        cursor: "pointer",
                        background: rowBg,
                        color: val ? "#14213D" : "#5B6B85",
                        fontWeight: val ? 700 : 400,
                        opacity: val ? 1 : 0.7,
                        minWidth: 96,
                      }}
                    >
                      {val || "+"}
                    </td>
                  );
                })}
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {persistDishTypes && (
        <div className="mt-2">
          {types.length === 0 && (
            <p className="text-xs mb-2" style={{ color: C.steel }}>
              אין עדיין שורות לארוחת {slotLabel}. הוסף שורה כדי להתחיל.
            </p>
          )}
          {addingRow ? (
            <div className="flex gap-2">
              <input
                autoFocus
                value={newRowName}
                onChange={(e) => setNewRowName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") addRow(); }}
                placeholder={`שם שורה (למשל: מרק, קינוח)`}
                className="flex-1 p-2 rounded-2xl border text-sm"
                style={{ borderColor: C.kraftDark }}
              />
              <button onClick={addRow} className="px-4 rounded-2xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
                הוסף
              </button>
              <button onClick={() => { setAddingRow(false); setNewRowName(""); }} className="px-3 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink }}>
                ביטול
              </button>
            </div>
          ) : (
            <button
              onClick={() => setAddingRow(true)}
              className="text-sm font-bold px-3 py-2 rounded-2xl"
              style={{ background: C.kraft, color: C.ink, border: `1px dashed ${C.kraftDark}` }}
            >
              ➕ הוסף שורה לארוחת {slotLabel}
            </button>
          )}
        </div>
      )}

      {cell && (
        <div
          className="fixed inset-0 z-50 flex items-end"
          style={{ background: "rgba(35,31,61,0.5)" }}
          onClick={() => setCell(null)}
        >
          <div
            className="w-full wh-body"
            style={{ background: C.paper, borderRadius: "24px 24px 0 0", maxHeight: "70vh", overflowY: "auto", padding: 16 }}
            onClick={(e) => e.stopPropagation()}
            dir="rtl"
          >
            <div className="flex justify-between items-center mb-3">
              <div>
                <div className="wh-display font-bold" style={{ color: C.ink }}>{cell.dishTypeName}</div>
                <div className="text-xs" style={{ color: C.steel }}>{cell.dayLabel} · ארוחת {slotLabel}</div>
              </div>
              <button onClick={() => setCell(null)} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.brand, color: "#fff" }}>
                סגור
              </button>
            </div>

            <button
              onClick={async () => {
                await setWeekSlot(cell.dayKey, slotKey, cell.dishTypeId, "");
                setCell(null);
              }}
              className="w-full p-3 rounded-2xl text-sm font-bold mb-2 text-right"
              style={{ background: C.kraft, color: C.steel, border: `1px solid ${C.kraftDark}` }}
            >
              — רוקן תא —
            </button>

            {(() => {
              const selId = weeklyMenu[cell.dayKey]?.[slotKey]?.[cell.dishTypeId];
              const selItem = selId && menuItems.find((m) => m.id === selId);
              if (!selItem || !onSaveDishReminder) return null;
              return (
                <div className="mb-3">
                  <DishOrderReminderEditor key={selItem.id} item={selItem} onSave={(rem) => onSaveDishReminder(selItem.id, rem)} />
                </div>
              );
            })()}

            {(() => {
              const cur = resolveMenuCell(weeklyMenu[cell.dayKey]?.[slotKey]?.[cell.dishTypeId], menuItems, weekStart);
              return (
                <div className="mb-3">
                  <OnceDishInput
                    current={cur && cur.oneTime ? cur.name : ""}
                    currentRem={cur && cur.oneTime ? (onceReminders || {})[onceCellKey(weekStart, cell.dayKey, slotKey, cell.dishTypeId)] || null : null}
                    onAdd={async (name, rem) => {
                      await setWeekSlot(cell.dayKey, slotKey, cell.dishTypeId, makeOnceDishId(weekStart, name));
                      if (onSaveOnceReminder) await onSaveOnceReminder(onceCellKey(weekStart, cell.dayKey, slotKey, cell.dishTypeId), rem);
                      setCell(null);
                    }}
                  />
                </div>
              );
            })()}

            {menuItems.filter((m) => m.dishType === cell.dishTypeId).length === 0 ? (
              <p className="text-sm text-center py-6" style={{ color: C.steel }}>
                אין מנות מסוג "{cell.dishTypeName}". הוסף בניהול ← תפריט, או הוסף מנה חד פעמית למעלה.
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {menuItems
                  .filter((m) => m.dishType === cell.dishTypeId)
                  .map((m) => {
                    const selected = weeklyMenu[cell.dayKey]?.[slotKey]?.[cell.dishTypeId] === m.id;
                    return (
                      <button
                        key={m.id}
                        onClick={async () => {
                          await setWeekSlot(cell.dayKey, slotKey, cell.dishTypeId, m.id);
                          setCell(null);
                        }}
                        className="p-3 rounded-2xl text-right font-bold"
                        style={{
                          background: selected ? C.sage : C.kraft,
                          color: selected ? "#fff" : C.ink,
                          border: `1.5px solid ${selected ? C.sage : C.kraftDark}`,
                        }}
                      >
                        {selected && "✓ "}{m.name}{dishOrderReminderOf(m) && " 🔔"}
                      </button>
                    );
                  })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------- Unit requests (e.g. the daycare ordering out of our stock) ---------- */

/** ISO date (yyyy-mm-dd) of the Sunday that starts the current week. */
/** YYYY-MM-DD from a Date using the LOCAL calendar day.
    toISOString() would convert local midnight to UTC and slide the date back a day in Israel. */
function isoLocalDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
/** Parse a YYYY-MM-DD string as a LOCAL date (not UTC midnight). */
function parseIsoLocal(iso) {
  const parts = String(iso || "").split("-").map(Number);
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) return new Date(iso);
  return new Date(parts[0], parts[1] - 1, parts[2]);
}
function weekStartIso(d = new Date()) {
  const x = new Date(d);
  x.setDate(x.getDate() - x.getDay());
  x.setHours(0, 0, 0, 0);
  return isoLocalDate(x);
}
/** "16/7 14:30" - compact date+time for created stamps across the app. */
function fmtStamp(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleString("he-IL", {
    day: "numeric",
    month: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function weekLabel(iso) {
  const start = parseIsoLocal(iso);
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  const f = (d) => d.toLocaleDateString("he-IL", { day: "numeric", month: "numeric" });
  return `${f(start)} – ${f(end)}`;
}
const UNIT_STATUS = {
  open: { label: "פתוחה (ניתן להוסיף)", color: "#5B6B85" },
  submitted: { label: "נשלחה - ממתינה לאישור", color: "#FFB347" },
  fulfilled: { label: "נופקה ✓", color: "#5CB85C" },
  rejected: { label: "נדחתה", color: "#FF5A5F" },
};

function UnitRequestTab({
  products,
  settings,
  unitRequests,
  persistUnitRequests,
  unitTemplates,
  persistUnitTemplates,
  currentUser,
  showToast,
  notifyManagers,
}) {
  const [view, setView] = useState("current"); // current | template | history
  const [search, setSearch] = useState("");
  const [catFilter, setCatFilter] = useState("all");
  const [noteDraft, setNoteDraft] = useState("");
  const [customName, setCustomName] = useState("");
  const [missingNotes, setMissingNotes] = useState({}); // reqId -> free-text note for the shortage report

  const thisWeek = weekStartIso();
  const mine = (unitRequests || []).filter((r) => r.unitId === currentUser.id);
  // "current" is only the open DRAFT. Once submitted it moves to pending, so a new
  // draft can be started immediately — the unit can have several pending requests.
  const current = mine.find((r) => r.status === "open");
  const myPendingReqs = mine.filter((r) => r.status === "submitted").sort((a, b) => (b.submittedAt || b.createdAt) - (a.submittedAt || a.createdAt));
  const history = mine.filter((r) => r !== current && r.status !== "submitted" && r.status !== "fulfilled").sort((a, b) => b.createdAt - a.createdAt);
  const template = (unitTemplates || {})[currentUser.id] || [];

  // ===== Fixed list ("רשימה קבועה") editor =====
  // Items: { productId, qty, unit?, name?, custom? }. Edits are local and saved ~0.7s later.
  const [tplEdit, setTplEdit] = useState(template);
  const [tplSearch, setTplSearch] = useState("");
  const [tplCustomName, setTplCustomName] = useState("");
  const tplRef = useRef(template);
  const tplTimer = useRef(null);
  const unitTemplatesRef = useRef(unitTemplates);
  unitTemplatesRef.current = unitTemplates;
  const templateSig = JSON.stringify(template);
  useEffect(() => {
    // Follow outside changes (other device / "שמור כקבועה") only when no local edit is pending.
    if (!tplTimer.current) { tplRef.current = template; setTplEdit(template); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templateSig]);
  function flushTpl() {
    if (tplTimer.current) { clearTimeout(tplTimer.current); tplTimer.current = null; }
    return persistUnitTemplates({ ...(unitTemplatesRef.current || {}), [currentUser.id]: tplRef.current || [] });
  }
  function setTpl(next) {
    tplRef.current = next; setTplEdit(next);
    if (tplTimer.current) clearTimeout(tplTimer.current);
    tplTimer.current = setTimeout(() => { tplTimer.current = null; flushTpl(); }, 700);
  }
  useEffect(() => () => { if (tplTimer.current) flushTpl(); }, // save a pending edit when leaving the screen
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []);
  const tplIsCustom = (t) => !!(t && (t.custom || String(t.productId || "").startsWith("custom-")));
  const tplProduct = (t) => (tplIsCustom(t) ? null : products.find((x) => x.id === t.productId));
  const tplName = (t) => (tplProduct(t)?.name || t.name || "(מוצר שהוסר)");
  const tplUnit = (t) => t.unit || tplProduct(t)?.unit || "";
  function tplAddProduct(p) {
    const cur = tplRef.current || [];
    if (cur.some((t) => t.productId === p.id)) return showToast("המוצר כבר ברשימה");
    setTpl([...cur, { productId: p.id, qty: 1, unit: p.unit || "", name: p.name }]);
    setTplSearch("");
  }
  function tplAddCustom() {
    const name = tplCustomName.trim();
    if (!name) return;
    setTpl([...(tplRef.current || []), { productId: "custom-" + genId(), name, qty: 1, unit: "", custom: true }]);
    setTplCustomName("");
  }
  function tplUpdate(pid, patch) {
    setTpl((tplRef.current || []).map((t) => (t.productId === pid ? { ...t, ...patch } : t)));
  }
  function tplRemove(pid) {
    setTpl((tplRef.current || []).filter((t) => t.productId !== pid));
  }
  function tplMove(pid, dir) {
    const arr = [...(tplRef.current || [])];
    const i = arr.findIndex((t) => t.productId === pid);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= arr.length) return;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    setTpl(arr);
  }
  function tplClear() {
    if (!window.confirm("לרוקן את כל הרשימה הקבועה?")) return;
    setTpl([]);
  }
  // ===== Keep requests in the SAME order as the printed fixed list =====
  // Items on the fixed list come first, in its order (so the request matches the paper
  // the cook filled in); anything else follows in the order it was added.
  function tplIndexOf(item, list) {
    const tpl = list || tplRef.current || [];
    const custom = !!(item && (item.custom || String(item.productId || "").startsWith("custom-")));
    const nm = String(item?.name || "").trim();
    return tpl.findIndex((t) =>
      tplIsCustom(t) ? custom && String(t.name || "").trim() === nm : !custom && t.productId === item.productId
    );
  }
  function sortByListOrder(items, list, seqOf) {
    return (items || [])
      .map((it, idx) => ({ it, idx, rank: tplIndexOf(it, list) }))
      .sort((a, b) => {
        const ra = a.rank < 0 ? Infinity : a.rank;
        const rb = b.rank < 0 ? Infinity : b.rank;
        if (ra !== rb) return ra - rb;
        const sa = seqOf ? seqOf(a.it) : a.idx;
        const sb = seqOf ? seqOf(b.it) : b.idx;
        return sa - sb;
      })
      .map((x) => x.it);
  }
  const escHtml = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // Print the fixed list with EMPTY quantity boxes, to hand to the cook to fill in by hand.
  function printBlankTemplate() {
    const list = tplRef.current || [];
    if (list.length === 0) return showToast("הרשימה הקבועה ריקה");
    const extra = 6; // empty rows for things not on the list
    const rows =
      list.map((t, idx) => { const hint = productPrintHint(tplProduct(t), null); return `<tr><td>${idx + 1}</td><td class="name">${escHtml(tplName(t))}${hint ? `<div class="hint">↳ ${escHtml(hint)}</div>` : ""}</td><td>${escHtml(tplUnit(t))}</td><td></td><td></td></tr>`; }).join("") +
      Array.from({ length: extra }).map(() => `<tr><td></td><td></td><td></td><td></td><td></td></tr>`).join("");
    const html = `
      <!DOCTYPE html><html dir="rtl" lang="he"><head><meta charset="utf-8"><title>רשימה קבועה – בקשה מהמחסן</title>
      <style>
        @page { size: A4 portrait; margin: 12mm; }
        * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
        body { font-family: Arial, sans-serif; color: #111; }
        h1 { text-align: center; font-size: 22px; margin: 0 0 4px; }
        .sub { text-align: center; color: #555; font-size: 13px; margin-bottom: 10px; }
        .meta { display: flex; justify-content: space-between; font-size: 15px; margin: 6px 0 12px; }
        table { width: 100%; border-collapse: collapse; }
        th, td { border: 1px solid #444; padding: 9px 8px; font-size: 15px; height: 20px; }
        thead th { background: #3E8FCB; color: #fff; }
        tbody tr:nth-child(even) td { background: #F2F7FC; }
        td { text-align: center; }
        td.name { text-align: right; font-weight: bold; }
        .hint { font-weight: normal; font-size: 12px; color: #8A4B12; margin-top: 2px; }
        .notes { margin-top: 14px; font-size: 14px; }
        .line { border-bottom: 1px solid #888; height: 26px; }
      </style></head><body>
        <h1>בקשה מהמחסן – רשימה קבועה</h1>
        <div class="sub">${escHtml(currentUser.name || "")}</div>
        <div class="meta"><span>תאריך: ____________</span><span>מילא/ה: ____________</span></div>
        <table>
          <thead><tr><th style="width:34px">#</th><th>מוצר</th><th style="width:70px">יחידה</th><th style="width:90px">כמות</th><th style="width:150px">הערות</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <div class="notes"><b>הערות:</b><div class="line"></div><div class="line"></div></div>
      </body></html>`;
    printHtmlDoc(html, () => showToast("הדפדפן חסם את ההדפסה - נסה שוב, או אשר חלונות קופצים ונסה שוב"));
  }
  async function shareBlankTemplate() {
    const list = tplRef.current || [];
    if (list.length === 0) return showToast("הרשימה הקבועה ריקה");
    const rows = [
      ...list.map((t, idx) => ({ idx: idx + 1, name: tplName(t), qty: tplUnit(t) ? `_______ ${tplUnit(t)}` : "_______", extra: productPrintHint(tplProduct(t), null) })),
      ...Array.from({ length: 5 }).map(() => ({ idx: "", name: "", qty: "" })),
    ];
    let dataUrl;
    try {
      dataUrl = drawRequestImageDataUrl("בקשה מהמחסן – רשימה קבועה", `${currentUser.name || ""} · תאריך: __________`, rows, "");
    } catch (e) {
      console.error("could not draw blank list", e);
      return showToast("שגיאה ביצירת התמונה");
    }
    let file = null;
    try { file = dataUrlToFile(dataUrl, "fixed-list.png"); } catch (e) {}
    if (file && navigator.share) {
      try {
        if (!navigator.canShare || navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: "רשימה קבועה" });
          return;
        }
      } catch (e) {
        if (e && e.name === "AbortError") return;
        console.error("share failed", e);
      }
    }
    downloadDataUrl(dataUrl, "רשימה-קבועה.png");
    showToast("התמונה ירדה - אפשר להדפיס או לשתף אותה מהגלריה");
  }

  // Only products the manager exposed to units.
  const catalog = products.filter((p) => p.unitVisible !== false);
  const categories = Array.from(new Set(catalog.map((p) => p.category || "ללא קטגוריה")));
  const filtered = catalog
    .filter((p) => (search ? (p.name || "").includes(search) : true))
    .filter((p) => (catFilter === "all" ? true : (p.category || "ללא קטגוריה") === catFilter));

  const isSubmitted = current?.status === "submitted";
  const [addingMore, setAddingMore] = useState(false);
  const locked = isSubmitted && !addingMore;
  const [weeklyOpen, setWeeklyOpen] = useState(true); // "ההזמנה השבועית" collapse
  const [openReqId, setOpenReqId] = useState(null);   // which sent request is expanded for receipt-marking

  // Sent requests (waiting for warehouse or already issued), newest first.
  const sentReqs = mine
    .filter((r) => r.status === "submitted" || r.status === "fulfilled")
    .sort((a, b) => (b.submittedAt || b.createdAt) - (a.submittedAt || a.createdAt))
    .slice(0, 12);

  useEffect(() => { setNoteDraft(current?.note || ""); }, [current?.id, current?.status]);

  // ===== Open-draft editing — same model as the orders screen (OrderTab) =====
  // Quantities live in plain productId-keyed maps (reqQtys / reqUnits), plus a small
  // list for free-text items. Each edit is an isolated, synchronous map update keyed
  // by product — so one product can never affect another, the number appears at once,
  // and there are no positional keys to confuse React. Saves are coalesced (~0.7s).
  const isCustomItem = (i) => !!(i && (i.custom || String(i.productId || "").startsWith("custom-")));
  function seedFromItems(items) {
    const nq = {}, nu = {}, cust = [];
    (items || []).forEach((i) => {
      if (!i) return;
      if (isCustomItem(i)) cust.push({ id: i.productId || ("custom-" + genId()), name: i.name, qty: Number(i.qty) || 0, unit: i.unit || "" });
      else { nq[i.productId] = Number(i.qty) || 0; if (i.unit) nu[i.productId] = i.unit; }
    });
    return { nq, nu, cust };
  }

  const [reqQtys, setReqQtys] = useState(() => seedFromItems(current?.items).nq);
  const [reqUnits, setReqUnits] = useState(() => seedFromItems(current?.items).nu);
  const [customList, setCustomList] = useState(() => seedFromItems(current?.items).cust);
  const draftIdRef = useRef(current?.id || null);
  const reqQtysRef = useRef(reqQtys);
  const reqUnitsRef = useRef(reqUnits);
  const customRef = useRef(customList);
  const noteRef = useRef(noteDraft);
  // When each product was first added — the order for items that aren't on the fixed list.
  const addSeqRef = useRef({});
  const addSeqCounter = useRef(0);
  function seedSeq(items) {
    const m = {};
    (items || []).forEach((i, idx) => { if (i && i.productId) m[i.productId] = idx + 1; });
    addSeqRef.current = m;
    addSeqCounter.current = (items || []).length + 1;
  }
  function touchSeq(key) {
    if (!addSeqRef.current[key]) addSeqRef.current[key] = ++addSeqCounter.current + 1000;
  }
  const seqOf = (i) => addSeqRef.current[i.productId] || 1e9;
  if (addSeqCounter.current === 0 && (current?.items || []).length) seedSeq(current.items);
  const saveTimer = useRef(null);
  useEffect(() => { reqQtysRef.current = reqQtys; }, [reqQtys]);
  useEffect(() => { reqUnitsRef.current = reqUnits; }, [reqUnits]);
  useEffect(() => { customRef.current = customList; }, [customList]);
  useEffect(() => { noteRef.current = noteDraft; }, [noteDraft]);

  // Re-seed only when the open draft's IDENTITY changes from the outside (after submit /
  // reuse / first async load) — never on an echo, so an in-flight edit is never clobbered.
  useEffect(() => {
    if ((current?.id || null) !== draftIdRef.current) {
      draftIdRef.current = current?.id || null;
      const { nq, nu, cust } = seedFromItems(current?.items);
      seedSeq(current?.items);
      reqQtysRef.current = nq; reqUnitsRef.current = nu; customRef.current = cust; noteRef.current = current?.note || "";
      setReqQtys(nq); setReqUnits(nu); setCustomList(cust); setNoteDraft(current?.note || "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id]);

  // Build the request's items[] from the current maps (catalog products first, then custom).
  function buildCurrentItems() {
    const prods = catalog
      .map((p) => ({ p, qty: Number(reqQtysRef.current[p.id]) || 0 }))
      .filter(({ qty }) => qty > 0)
      .map(({ p, qty }) => ({ productId: p.id, name: p.name, unit: reqUnitsRef.current[p.id] || p.unit, qty }));
    const cust = (customRef.current || [])
      .filter((c) => Number(c.qty) > 0)
      .map((c) => ({ productId: c.id, name: c.name, unit: c.unit || "", qty: Number(c.qty), custom: true }));
    return sortByListOrder([...prods, ...cust], tplRef.current, seqOf);
  }

  async function flushDraftSave(items, note) {
    await persistUnitRequests((list) => {
      const arr = list || [];
      const existing =
        arr.find((r) => r.id === draftIdRef.current && r.status === "open") ||
        arr.find((r) => r.unitId === currentUser.id && r.status === "open");
      const base = existing || {
        id: genId(),
        unitId: currentUser.id,
        unitName: currentUser.name,
        weekOf: thisWeek,
        status: "open",
        createdAt: Date.now(),
        items: [],
        note: "",
      };
      draftIdRef.current = base.id;
      const updated = { ...base, items, note, status: "open", updatedAt: Date.now() };
      const others = arr.filter((r) => r.id !== updated.id);
      return [...others, updated];
    });
  }

  function scheduleSave() {
    if (locked) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      flushDraftSave(buildCurrentItems(), noteRef.current || "");
    }, 700);
  }

  // Flush any pending save when leaving the screen so nothing is lost.
  useEffect(() => {
    return () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
        flushDraftSave(buildCurrentItems(), noteRef.current || "");
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- Synchronous map setters (read refs so the newest value is always the base) ---
  function applyQty(pid, qty, unit) {
    if (locked) { showToast("הבקשה כבר נשלחה - לא ניתן לשנות"); return; }
    const q = Math.max(0, Number(qty) || 0);
    if (q > 0) touchSeq(pid);
    const nq = { ...reqQtysRef.current, [pid]: q };
    reqQtysRef.current = nq; setReqQtys(nq);
    if (unit !== undefined) {
      const nu = { ...reqUnitsRef.current, [pid]: unit };
      reqUnitsRef.current = nu; setReqUnits(nu);
    }
    scheduleSave();
  }
  function setCustom(nextArr) {
    if (locked) { showToast("הבקשה כבר נשלחה - לא ניתן לשנות"); return; }
    (nextArr || []).forEach((c) => touchSeq(c.id));
    customRef.current = nextArr; setCustomList(nextArr);
    scheduleSave();
  }

  // ---- Editing the open draft (map model, identical in spirit to OrderTab) ----

  async function saveNote(text) {
    if (locked) return;
    setNoteDraft(text);
    noteRef.current = text;
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    await flushDraftSave(buildCurrentItems(), text || "");
  }

  // Catalog quantity/unit: a plain keyed update, exactly like OrderTab's setQtys.
  function setQty(product, qty, unit) {
    applyQty(product.id, qty, unit);
  }

  // Add a free-text product that isn't in the catalog.
  function addCustomItem() {
    if (locked) return showToast("הבקשה כבר נשלחה - לא ניתן לשנות");
    const name = customName.trim();
    if (!name) return;
    setCustom([...(customRef.current || []), { id: "custom-" + genId(), name, qty: 1, unit: "" }]);
    setCustomName("");
  }
  // Quantity for a free-text item that sits on the fixed list (matched by name).
  function setCustomByName(name, qty, unit) {
    const nm = String(name || "").trim();
    if (!nm) return;
    const q = Math.max(0, Number(qty) || 0);
    const cur = customRef.current || [];
    const ex = cur.find((c) => String(c.name || "").trim() === nm);
    if (ex) setCustom(cur.map((c) => (c === ex ? { ...c, qty: q, ...(unit !== undefined ? { unit } : {}) } : c)));
    else if (q > 0) setCustom([...cur, { id: "custom-" + genId(), name: nm, qty: q, unit: unit || "" }]);
  }

  function loadFromTemplate() {
    if (locked) return showToast("הבקשה כבר נשלחה");
    const list = tplRef.current || [];
    if (list.length === 0) return showToast("לא הוגדרה רשימה שבועית קבועה");
    const nq = { ...reqQtysRef.current };
    const nu = { ...reqUnitsRef.current };
    const cust = [...(customRef.current || [])];
    let n = 0;
    list.forEach((t) => {
      const qty = Number(t.qty) > 0 ? Number(t.qty) : 1;
      if (tplIsCustom(t)) {
        const name = String(t.name || "").trim();
        if (!name) return;
        const ex = cust.findIndex((c) => c.name === name);
        if (ex >= 0) cust[ex] = { ...cust[ex], qty, unit: t.unit || cust[ex].unit || "" };
        else cust.push({ id: "custom-" + genId(), name, qty, unit: t.unit || "" });
        n++;
      } else if (catalog.find((x) => x.id === t.productId)) {
        nq[t.productId] = qty;
        if (t.unit) nu[t.productId] = t.unit;
        n++;
      }
    });
    reqQtysRef.current = nq; reqUnitsRef.current = nu; customRef.current = cust;
    setReqQtys(nq); setReqUnits(nu); setCustomList(cust);
    scheduleSave();
    setWeeklyOpen(true);
    showToast(`נטענו ${n} מוצרים מהרשימה הקבועה – אפשר לערוך ולשלוח`);
  }

  async function saveAsTemplate() {
    const items = buildCurrentItems().map((i) => ({
      productId: i.productId, qty: i.qty, unit: i.unit || "", name: i.name, ...(isCustomItem(i) ? { custom: true } : {}),
    }));
    if (items.length === 0) return showToast("אין מוצרים לשמור");
    if ((tplRef.current || []).length > 0 && !window.confirm("להחליף את הרשימה הקבועה הקיימת בבקשה הזו?")) return;
    if (tplTimer.current) { clearTimeout(tplTimer.current); tplTimer.current = null; }
    tplRef.current = items; setTplEdit(items);
    await persistUnitTemplates({ ...(unitTemplatesRef.current || {}), [currentUser.id]: items });
    showToast("נשמר כרשימה שבועית קבועה ✓");
  }

  async function submit() {
    const items = buildCurrentItems();
    if (items.length === 0) return showToast("הבקשה ריקה");
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    const submittedId = draftIdRef.current;
    await persistUnitRequests((list) => {
      const arr = list || [];
      const existing =
        arr.find((r) => r.id === submittedId && r.status === "open") ||
        arr.find((r) => r.unitId === currentUser.id && r.status === "open");
      const base = existing || {
        id: submittedId || genId(),
        unitId: currentUser.id,
        unitName: currentUser.name,
        weekOf: thisWeek,
        createdAt: Date.now(),
      };
      const updated = { ...base, items, note: noteRef.current || "", status: "submitted", submittedAt: Date.now(), updatedAt: Date.now() };
      const others = arr.filter((r) => r.id !== updated.id);
      return [...others, updated];
    });
    if (notifyManagers) {
      await notifyManagers(`🧺 ${currentUser.name} שלח בקשה (${items.length} מוצרים) - ממתינה לאישורך`, { tab: "admin", section: "unitrequests" });
    }
    // Start a fresh empty draft.
    draftIdRef.current = null;
    reqQtysRef.current = {}; reqUnitsRef.current = {}; customRef.current = []; noteRef.current = "";
    setReqQtys({}); setReqUnits({}); setCustomList([]); setNoteDraft("");
    addSeqRef.current = {}; addSeqCounter.current = 0;
    setAddingMore(false);
    showToast("הבקשה נשלחה ✓ אפשר להכין בקשה נוספת");
  }

  async function reopen() {
    if (!current) return;
    const others = (unitRequests || []).filter((r) => r.id !== current.id);
    await persistUnitRequests([...others, { ...current, status: "open" }]);
    showToast("הבקשה נפתחה מחדש לעריכה");
  }

  async function finishAddMore() {
    setAddingMore(false);
    if (notifyManagers) await notifyManagers(`🧺 ${currentUser.name} הוסיף פריטים לבקשה שכבר נשלחה`, { tab: "admin", section: "unitrequests" });
    showToast("הפריטים נוספו לבקשה והמחסן עודכן");
  }

  // Load a previous request's items into this week's draft, so it can be edited and re-sent.
  function reuseRequest(r) {
    const { nq, nu, cust } = seedFromItems(r.items);
    seedSeq(r.items);
    reqQtysRef.current = nq; reqUnitsRef.current = nu; customRef.current = cust;
    setReqQtys(nq); setReqUnits(nu); setCustomList(cust);
    scheduleSave();
    setView("current");
    showToast("הבקשה הועתקה לעריכה — אפשר לשנות ולשלוח מחדש");
  }

  // Row edits in the weekly order, by the item's own identity (productId / custom id),
  // so one row never touches another — the same keyed model as the orders screen.
  function rowSetQty(item, qty) {
    if (isCustomItem(item)) {
      setCustom((customRef.current || []).map((c) => (c.id === item.productId ? { ...c, qty: Math.max(0, Number(qty) || 0) } : c)));
    } else {
      applyQty(item.productId, qty);
    }
  }
  function rowSetUnit(item, unit) {
    if (isCustomItem(item)) {
      setCustom((customRef.current || []).map((c) => (c.id === item.productId ? { ...c, unit } : c)));
    } else {
      applyQty(item.productId, Number(reqQtysRef.current[item.productId]) || 0, unit);
    }
  }
  function rowRemove(item) {
    if (isCustomItem(item)) {
      setCustom((customRef.current || []).filter((c) => c.id !== item.productId));
    } else {
      applyQty(item.productId, 0);
    }
  }

  // Receipt tracking on a sent request: tap an item to toggle "missing".
  // Anything NOT marked counts as arrived.
  async function toggleMissing(reqId, pid) {
    const req = (unitRequests || []).find((r) => r.id === reqId);
    if (!req) return;
    const items = (req.items || []).map((i) => (i.productId === pid ? { ...i, missing: !i.missing } : i));
    const others = (unitRequests || []).filter((r) => r.id !== reqId);
    await persistUnitRequests([...others, { ...req, items }]);
  }
  async function reportMissing(reqId) {
    const req = (unitRequests || []).find((r) => r.id === reqId);
    if (!req) return;
    const missing = (req.items || []).filter((i) => i.missing);
    if (missing.length === 0) return showToast("לא סימנת פריטים כחסרים");
    if (req.shortageRequestId && !window.confirm("כבר נפתחה בקשת השלמה לחוסרים של הבקשה הזו. לפתוח בקשה נוספת?")) return;
    const note = String(missingNotes[reqId] ?? req.missingNote ?? "").trim();
    const origDate = new Date(req.submittedAt || req.createdAt || Date.now()).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit" });

    // Automatically open a NEW request (already sent to the warehouse) with only the
    // items that didn't arrive, so the manager sees it in "בקשות מהמחסן" like any request.
    const now = Date.now();
    const followUp = {
      id: genId(),
      unitId: currentUser.id,
      unitName: currentUser.name,
      weekOf: thisWeek,
      createdAt: now,
      submittedAt: now,
      updatedAt: now,
      status: "submitted",
      fromShortageOf: req.id,
      items: missing.map((i) => {
        const { missing: _m, ...rest } = i;
        return { ...rest };
      }),
      note: `🔁 השלמת חוסרים מבקשה מ-${origDate}` + (note ? ` · ${note}` : ""),
    };
    await persistUnitRequests((list) => {
      const arr = list || [];
      const others = arr.filter((r) => r.id !== reqId);
      const orig = arr.find((r) => r.id === reqId) || req;
      return [...others, { ...orig, missingReportedAt: now, missingNote: note, shortageRequestId: followUp.id }, followUp];
    });

    const text =
      `❗ חוסרים בבקשה של ${currentUser.name} (${missing.length} פריטים):\n` +
      missing.map((i) => `• ${i.name} — ${i.qty} ${i.unit || ""}`).join("\n") +
      (note ? `\n📝 הערות: ${note}` : "") +
      `\n🔁 נפתחה בקשה חדשה להשלמה – ממתינה לאישורך`;
    if (notifyManagers) await notifyManagers(text, { tab: "admin", section: "unitrequests", requestId: followUp.id });
    showToast("נפתחה בקשת השלמה לחוסרים ונשלחה למנהל ✓");
  }

  // Delete a request the unit sent (e.g. sent twice by mistake).
  async function deleteRequest(reqId) {
    if (!window.confirm("למחוק את הבקשה הזו? (למשל אם נשלחה בטעות פעמיים)")) return;
    const others = (unitRequests || []).filter((r) => r.id !== reqId);
    await persistUnitRequests(others);
    if (notifyManagers) await notifyManagers(`🗑️ ${currentUser.name} מחק בקשה שנשלחה`, { tab: "admin", section: "unitrequests" });
    showToast("הבקשה נמחקה");
  }


  // ===== Adding to a request that was already sent — allowed until the manager handles it =====
  const [amendSearch, setAmendSearch] = useState({}); // reqId -> search text
  const [amendTouched, setAmendTouched] = useState({}); // reqId -> true once something changed
  async function amendItems(reqId, mutate) {
    let blocked = false;
    try {
      const fresh = await loadListFresh(KEYS.unitRequests);
      const fr = Array.isArray(fresh) ? fresh.find((r) => r.id === reqId) : null;
      if (fr && fr.status !== "submitted") {
        return showToast("המנהל כבר טיפל בבקשה – אי אפשר לשנות אותה. אפשר להכין בקשה חדשה.");
      }
    } catch (e) {}
    await persistUnitRequests((list) => {
      const arr = list || [];
      const req = arr.find((r) => r.id === reqId);
      if (!req || req.status !== "submitted") { blocked = true; return arr; }
      const items = sortByListOrder(mutate([...(req.items || [])]), tplRef.current);
      return arr.map((r) => (r.id === reqId ? { ...r, items, amendedAt: Date.now(), updatedAt: Date.now() } : r));
    });
    if (blocked) return showToast("המנהל כבר טיפל בבקשה – אי אפשר לשנות אותה. אפשר להכין בקשה חדשה.");
    setAmendTouched((m) => ({ ...m, [reqId]: true }));
  }
  function amendAddProduct(reqId, p) {
    const unit = p.unit || "";
    amendItems(reqId, (items) => {
      const ex = items.find((i) => i.productId === p.id);
      if (ex) return items.map((i) => (i === ex ? { ...i, qty: (Number(i.qty) || 0) + 1 } : i));
      return [...items, { productId: p.id, name: p.name, unit, qty: 1, addedLater: true }];
    });
    setAmendSearch((m) => ({ ...m, [reqId]: "" }));
  }
  function amendAddCustom(reqId, rawName) {
    const name = String(rawName || "").trim();
    if (!name) return;
    amendItems(reqId, (items) => {
      const ex = items.find((i) => isCustomItem(i) && String(i.name || "").trim() === name);
      if (ex) return items.map((i) => (i === ex ? { ...i, qty: (Number(i.qty) || 0) + 1 } : i));
      return [...items, { productId: "custom-" + genId(), name, unit: "", qty: 1, custom: true, addedLater: true }];
    });
    setAmendSearch((m) => ({ ...m, [reqId]: "" }));
  }
  function amendSetQty(reqId, pid, qty) {
    const q = Math.max(0, Number(qty) || 0);
    amendItems(reqId, (items) => items.map((i) => (i.productId === pid ? { ...i, qty: q } : i)));
  }
  function amendSetUnit(reqId, pid, unit) {
    amendItems(reqId, (items) => items.map((i) => (i.productId === pid ? { ...i, unit } : i)));
  }
  function amendRemove(reqId, pid) {
    amendItems(reqId, (items) => items.filter((i) => i.productId !== pid));
  }
  async function amendDone(r) {
    const live = (unitRequests || []).find((x) => x.id === r.id) || r;
    if (notifyManagers) {
      await notifyManagers(
        `🧺 ${currentUser.name} עדכן בקשה שכבר נשלחה (${(live.items || []).length} מוצרים) - ממתינה לאישורך`,
        { tab: "admin", section: "unitrequests", requestId: r.id }
      );
    }
    setAmendTouched((m) => ({ ...m, [r.id]: false }));
    setOpenReqId(null);
    showToast("הבקשה עודכנה והמנהל קיבל הודעה ✓");
  }
  function amendBlock(r) {
    const term = String(amendSearch[r.id] || "").trim();
    const inReq = new Set((r.items || []).map((i) => i.productId));
    const matches = term
      ? catalog.filter((p) => (p.name || "").includes(term)).sort((a, b) => (inReq.has(a.id) ? 1 : 0) - (inReq.has(b.id) ? 1 : 0)).slice(0, 8)
      : [];
    return (
      <div className="mt-2 flex flex-col gap-1">
        <div className="text-xs p-2 rounded-xl" style={{ background: "rgba(255,179,71,0.15)", color: C.ink, border: `1px solid ${C.mustard}` }}>
          הבקשה עוד לא אושרה – אפשר להוסיף מוצרים ולשנות כמויות עד שהמנהל מטפל בה.
        </div>
        {(r.items || []).map((i) => {
          const opts = unitOptions(settings, [i.unit]);
          return (
            <div key={i.productId} className="flex justify-between items-center gap-1 py-1 border-b" style={{ borderColor: C.kraftDark }}>
              <span className="font-bold text-sm flex-1" style={{ color: C.ink }}>
                {i.name}
                {i.addedLater && <span className="text-xs font-normal" style={{ color: C.sage }}> · נוסף</span>}
              </span>
              <div className="flex items-center gap-1">
                <button onClick={() => amendSetQty(r.id, i.productId, Math.max(0, (Number(i.qty) || 0) - 1))} className="w-7 h-7 rounded-lg font-bold" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>−</button>
                <input type="number" inputMode="numeric" value={Number(i.qty) ? i.qty : ""} onChange={(e) => amendSetQty(r.id, i.productId, e.target.value)} className="w-12 text-center p-1 rounded-lg border text-sm" style={{ borderColor: C.kraftDark }} />
                <button onClick={() => amendSetQty(r.id, i.productId, (Number(i.qty) || 0) + 1)} className="w-7 h-7 rounded-lg font-bold" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>+</button>
                <select value={i.unit || "יח׳"} onChange={(e) => amendSetUnit(r.id, i.productId, e.target.value)} className="px-1 h-7 rounded-lg font-bold text-xs" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                  {opts.map((o) => <option key={o} value={o}>{o}</option>)}
                </select>
                <button onClick={() => amendRemove(r.id, i.productId)} className="w-7 h-7 rounded-lg font-bold" style={{ background: C.kraft, color: C.stamp, border: `1px solid ${C.kraftDark}` }}>✕</button>
              </div>
            </div>
          );
        })}
        <div className="text-xs font-bold mt-2" style={{ color: C.ink }}>➕ הוספת מוצר לבקשה</div>
        <input
          value={amendSearch[r.id] || ""}
          onChange={(e) => { const v = e.target.value; setAmendSearch((m) => ({ ...m, [r.id]: v })); }}
          placeholder="חיפוש מוצר..."
          className="w-full p-2 rounded-xl border text-sm"
          style={{ borderColor: C.kraftDark, background: C.paper }}
        />
        {term && (
          <div className="flex flex-col gap-1">
            {matches.map((p) => (
              <button key={p.id} onClick={() => amendAddProduct(r.id, p)} className="text-right text-sm p-2 rounded-xl flex justify-between" style={{ background: C.paper, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                <span>{p.name}</span>
                <span className="text-xs font-bold" style={{ color: C.sage }}>{inReq.has(p.id) ? "+1" : "+ הוסף"}</span>
              </button>
            ))}
            {!catalog.some((p) => (p.name || "").trim() === term) && (
              <button onClick={() => amendAddCustom(r.id, term)} className="text-right text-sm p-2 rounded-xl" style={{ background: C.paper, color: C.accent, border: `1px dashed ${C.kraftDark}` }}>
                + הוסף "{term}" כמוצר שלא ברשימה
              </button>
            )}
          </div>
        )}
        <button
          onClick={() => amendDone(r)}
          className="mt-2 py-2 rounded-xl text-sm font-bold"
          style={{ background: amendTouched[r.id] ? C.sage : C.kraft, color: amendTouched[r.id] ? "#fff" : C.steel, border: `1px solid ${C.kraftDark}` }}
        >
          ✓ סיימתי – עדכן את המנהל
        </button>
      </div>
    );
  }

  // The item list of a sent request with per-item "arrived / missing" toggles.
  function receiptBlock(r) {
    const missingCount = (r.items || []).filter((i) => i.missing).length;
    return (
      <div className="mt-2 flex flex-col gap-1">
        {(r.items || []).map((i) => (
          <button
            key={i.productId}
            onClick={() => toggleMissing(r.id, i.productId)}
            className="flex justify-between items-center text-sm p-2 rounded-xl"
            style={{
              background: i.missing ? "rgba(255,90,95,0.15)" : C.kraft,
              border: `1px solid ${i.missing ? C.stamp : C.kraftDark}`,
            }}
          >
            <span style={{ color: C.ink, textDecoration: i.missing ? "line-through" : "none" }}>{i.name}</span>
            <span className="font-bold text-xs whitespace-nowrap" style={{ color: i.missing ? C.stamp : C.sage }}>
              {i.qty} {i.unit || ""} · {i.missing ? "✗ חסר" : "✓ הגיע"}
            </span>
          </button>
        ))}
        <textarea
          value={missingNotes[r.id] ?? r.missingNote ?? ""}
          onChange={(e) => { const v = e.target.value; setMissingNotes((m) => ({ ...m, [r.id]: v })); }}
          placeholder="הערות למנהל (לא חובה)..."
          rows={2}
          className="mt-1 w-full p-2 rounded-xl text-sm wh-body"
          style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}`, resize: "vertical" }}
        />
        <button
          onClick={() => reportMissing(r.id)}
          className="mt-1 py-2 rounded-xl text-xs font-bold"
          style={{ background: missingCount > 0 ? C.stamp : C.kraft, color: missingCount > 0 ? "#fff" : C.steel, border: `1px solid ${C.kraftDark}` }}
        >
          📨 דווח חוסרים ופתח בקשת השלמה {missingCount > 0 ? `(${missingCount})` : ""}
        </button>
        {r.missingReportedAt && (
          <div className="text-xs text-center" style={{ color: C.steel }}>
            {r.shortageRequestId ? "🔁 נפתחה בקשת השלמה · " : ""}דווח למנהל · {new Date(r.missingReportedAt).toLocaleString("he-IL", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
          </div>
        )}
      </div>
    );
  }

  function printRequest(req) {
    const r = req || current;
    const printItems = (r && r.status === "fulfilled" && Array.isArray(r.issuedItems) && r.issuedItems.length) ? r.issuedItems : (r ? r.items : []);
    if (!r || (printItems || []).length === 0) return showToast("אין מה להדפיס");
    const rows = (printItems || [])
      .map((i, idx) => {
        const hint = productPrintHint(products.find((p) => p.id === i.productId), i.qty);
        return `<tr style="background:${idx % 2 ? "#EAF3FB" : "#fff"}"><td>${idx + 1}</td><td class="name">${escapeHtml(i.name)}${hint ? `<div class="hint">↳ ${escapeHtml(hint)}</div>` : ""}</td><td class="qty">${escapeHtml(`${i.qty} ${i.unit || ""}`)}</td></tr>`;
      })
      .join("");
    const noteText = (req ? r.managerNote || r.note : (noteDraft || r.note)) || "";
    const heading = r.status === "fulfilled" ? "בקשה שאושרה מהמחסן" : "בקשה מהמחסן";
    const html = `
      <!DOCTYPE html><html dir="rtl" lang="he"><head><meta charset="utf-8"><title>${heading}</title>
      <style>
        @page { size: A4 portrait; margin: 14mm; }
        * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
        body { font-family: Arial, sans-serif; color: #111; }
        h1 { text-align: center; font-size: 22px; margin: 0 0 4px; }
        .sub { text-align: center; color: #555; font-size: 13px; margin-bottom: 16px; }
        table { width: 100%; border-collapse: collapse; }
        th, td { border: 1px solid #444; padding: 8px 10px; font-size: 15px; }
        thead th { background: #3E8FCB; color: #fff; }
        td { text-align: center; }
        td.name { text-align: right; font-weight: bold; }
        .hint { font-weight: normal; font-size: 12.5px; color: #8A4B12; margin-top: 3px; }
        .note { margin-top: 16px; padding: 10px; border: 1px dashed #888; border-radius: 8px; font-size: 14px; }
      </style></head><body>
        <h1>${heading}</h1>
        <div class="sub">${escapeHtml(r.unitName || currentUser.name || "")} · ${new Date(r.fulfilledAt || r.submittedAt || r.updatedAt || r.createdAt || Date.now()).toLocaleDateString("he-IL")}</div>
        <table>
          <thead><tr><th style="width:36px">#</th><th>מוצר</th><th style="width:110px">כמות</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        ${noteText ? `<div class="note"><b>הערה:</b> ${escapeHtml(noteText)}</div>` : ""}
      </body></html>`;
    printHtmlDoc(html, () => showToast("הדפדפן חסם את ההדפסה - נסה שוב, או אשר חלונות קופצים ונסה שוב"));
  }

  // Phone-friendly: render the request as an image and open the Android share sheet
  // (which includes Print / Save), since in-PWA printing on the phone is unreliable.
  async function shareRequestImage(req) {
    const r = req || current;
    const printItems = (r && r.status === "fulfilled" && Array.isArray(r.issuedItems) && r.issuedItems.length) ? r.issuedItems : (r ? r.items : []);
    if (!r || (printItems || []).length === 0) return showToast("אין מה להדפיס");
    const heading = r.status === "fulfilled" ? "בקשה שאושרה מהמחסן" : "בקשה מהמחסן";
    const sub = `${r.unitName || currentUser.name || ""} · ${new Date(r.fulfilledAt || r.submittedAt || r.updatedAt || r.createdAt || Date.now()).toLocaleDateString("he-IL")}`;
    const noteText = (req ? r.managerNote || r.note : (noteDraft || r.note)) || "";
    const rows = (printItems || []).map((i, idx) => ({ idx: idx + 1, name: i.name, qty: `${i.qty} ${i.unit || ""}`, extra: productPrintHint(products.find((p) => p.id === i.productId), i.qty) }));

    let dataUrl;
    try {
      dataUrl = drawRequestImageDataUrl(heading, sub, rows, noteText);
    } catch (e) {
      console.error("could not draw request image", e);
      return showToast("שגיאה ביצירת התמונה");
    }

    let file = null;
    try { file = dataUrlToFile(dataUrl, "request.png"); } catch (e) {}

    if (file && navigator.share) {
      try {
        if (!navigator.canShare || navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: heading });
          return;
        }
      } catch (e) {
        if (e && e.name === "AbortError") return;
        console.error("share failed", e);
      }
    }
    // No share support (or it failed): download the image so it can be printed from the gallery.
    downloadDataUrl(dataUrl, "בקשה.png");
    showToast("התמונה ירדה - אפשר להדפיס או לשתף אותה מהגלריה");
  }

  // The weekly-order rows, derived from state every render (catalog order, then custom).
  const draftItems = [
    ...catalog
      .map((p) => ({ p, qty: Number(reqQtys[p.id]) || 0 }))
      .filter(({ qty }) => qty > 0)
      .map(({ p, qty }) => ({ productId: p.id, name: p.name, unit: reqUnits[p.id] || p.unit, qty })),
    ...(customList || [])
      .filter((c) => Number(c.qty) > 0)
      .map((c) => ({ productId: c.id, name: c.name, unit: c.unit || "", qty: Number(c.qty), custom: true })),
  ];
  const draftItemsSorted = sortByListOrder(draftItems, tplEdit, seqOf);
  const qtyOf = (id) => Number(reqQtys[id]) || 0;
  const unitOf = (p) => reqUnits[p.id] || p.unit;
  const totalItems = draftItems.length;
  const customItems = draftItems.filter((i) => i.custom);

  // Entry list: with no search/filter, show the fixed list first — same order and the same
  // line numbers as the printed blank sheet — then every other product.
  const tplNumOf = {};
  tplEdit.forEach((t, idx) => { if (!tplIsCustom(t)) tplNumOf[t.productId] = idx + 1; });
  const followPaper = tplEdit.length > 0 && !search.trim() && catFilter === "all";
  const entryRows = followPaper
    ? [
        ...tplEdit
          .map((t, idx) => {
            if (tplIsCustom(t)) return { kind: "c", t, num: idx + 1 };
            const p = catalog.find((x) => x.id === t.productId);
            return p ? { kind: "p", p, num: idx + 1 } : null;
          })
          .filter(Boolean),
        ...filtered.filter((p) => !tplNumOf[p.id]).map((p) => ({ kind: "p", p, num: null, rest: true })),
      ]
    : filtered.map((p) => ({ kind: "p", p, num: tplNumOf[p.id] || null }));
  const firstRestIdx = entryRows.findIndex((r) => r.rest);
  const numBadge = (n) =>
    n ? (
      <span className="text-xs font-bold px-1.5 rounded-md ml-1" style={{ background: C.accent, color: "#fff", minWidth: 22, display: "inline-block", textAlign: "center" }}>{n}</span>
    ) : null;

  return (
    <div>
      <div className="flex gap-2 mb-4">
        {[["current", "הבקשה השבועית"], ["template", "רשימה קבועה"], ["history", "היסטוריה"]].map(([id, label]) => (
          <button
            key={id}
            onClick={() => setView(id)}
            className="flex-1 py-2 rounded-2xl text-sm font-bold"
            style={{ background: view === id ? C.brand : C.kraft, color: view === id ? "#fff" : C.ink }}
          >
            {label}
          </button>
        ))}
      </div>

      {view === "current" && (
        <>
          {/* ===== 2) The accumulating weekly order ===== */}
          {totalItems > 0 && (
            <ShelfTag accent={C.sage} style={{ marginBottom: 16 }}>
              <button onClick={() => setWeeklyOpen((o) => !o)} className="w-full flex justify-between items-center">
                <span className="wh-display font-bold text-sm" style={{ color: C.ink }}>📋 ההזמנה השבועית ({totalItems})</span>
                <span style={{ color: C.steel }}>{weeklyOpen ? "▲" : "▼"}</span>
              </button>

              {weeklyOpen && (
                <>
                  {tplEdit.length > 0 && (
                    <button onClick={loadFromTemplate} className="w-full mt-2 py-2 rounded-2xl text-xs font-bold" style={{ background: C.accent, color: "#fff" }}>
                      טען רשימה שבועית קבועה
                    </button>
                  )}

                  <div className="flex flex-col gap-1 mt-2">
                    {draftItemsSorted.map((i) => {
                      const isBox = i.unit === "ארגז";
                      const opts = unitOptions(settings, [i.unit]);
                      return (
                        <div key={i.productId} className="flex justify-between items-center gap-1 py-1 border-b" style={{ borderColor: C.kraft }}>
                          <span className="font-bold text-sm flex-1" style={{ color: C.ink }}>{i.name}</span>
                          <div className="flex items-center gap-1">
                            <button onClick={() => rowSetQty(i, Math.max(0, (Number(i.qty) || 0) - 1))} className="w-7 h-7 rounded-lg font-bold" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>−</button>
                            <input type="number" inputMode="numeric" value={i.qty === 0 ? "" : i.qty} onChange={(e) => rowSetQty(i, e.target.value)} className="w-12 text-center p-1 rounded-lg border text-sm" style={{ borderColor: C.kraftDark }} />
                            <button onClick={() => rowSetQty(i, (Number(i.qty) || 0) + 1)} className="w-7 h-7 rounded-lg font-bold" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>+</button>
                            <select value={i.unit || "יח׳"} onChange={(e) => rowSetUnit(i, e.target.value)} className="px-1 h-7 rounded-lg font-bold text-xs" style={{ background: isBox ? C.mustard : C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                              {opts.map((o) => <option key={o} value={o}>{o}</option>)}
                            </select>
                            <button onClick={() => rowRemove(i)} className="w-7 h-7 rounded-lg font-bold" style={{ background: C.kraft, color: C.stamp, border: `1px solid ${C.kraftDark}` }}>✕</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <textarea
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                    onBlur={() => saveNote(noteDraft)}
                    placeholder="הערה למחסן (לא חובה)..."
                    className="w-full mt-3 p-2 rounded-2xl border text-sm"
                    style={{ borderColor: C.kraftDark, minHeight: 52, resize: "vertical", background: C.kraft }}
                  />

                  <div className="flex gap-2 mt-3">
                    <button onClick={submit} className="flex-1 py-2.5 rounded-2xl font-bold" style={{ background: C.sage, color: "#fff" }}>
                      📤 שלח למחסן
                    </button>
                    <button onClick={saveAsTemplate} className="px-3 py-2.5 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                      שמור כקבועה
                    </button>
                  </div>

                  <div className="flex gap-2 mt-2">
                    <button onClick={() => printRequest()} className="flex-1 py-2 rounded-2xl font-bold text-xs" style={{ background: C.accent, color: "#fff" }}>
                      🖨️ הדפס (מחשב)
                    </button>
                    <button onClick={() => shareRequestImage()} className="flex-1 py-2 rounded-2xl font-bold text-xs" style={{ background: C.sage, color: "#fff" }}>
                      📱 שתף / הדפס (טלפון)
                    </button>
                  </div>
                </>
              )}
            </ShelfTag>
          )}

          {totalItems === 0 && tplEdit.length > 0 && (
            <button onClick={loadFromTemplate} className="w-full mb-4 py-3 rounded-2xl font-bold text-sm" style={{ background: C.accent, color: "#fff" }}>
              📥 טען את הרשימה הקבועה ({tplEdit.length}) לעריכה
            </button>
          )}

          {/* ===== 3) Sent requests: receipt tracking + delete ===== */}
          {sentReqs.length > 0 && (
            <ShelfTag accent={C.mustard} style={{ marginBottom: 16 }}>
              <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>📦 בקשות שנשלחו למחסן</div>
              <div className="flex flex-col gap-2">
                {sentReqs.map((r) => {
                  const st = UNIT_STATUS[r.status] || UNIT_STATUS.submitted;
                  const isOpen = openReqId === r.id;
                  return (
                    <div key={r.id} className="p-2 rounded-xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
                      <div className="flex justify-between items-center gap-2">
                        <button onClick={() => setOpenReqId(isOpen ? null : r.id)} className="text-right flex-1">
                          <div className="text-sm font-bold" style={{ color: C.ink }}>
                            {(r.items || []).length} מוצרים · {new Date(r.submittedAt || r.createdAt).toLocaleString("he-IL", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                          </div>
                          <div className="text-xs font-bold" style={{ color: st.color }}>{st.label} · {isOpen ? "▲ סגור" : r.status === "submitted" ? "▼ הוסף / ערוך מוצרים" : "▼ סמן חסרים"}</div>
                        </button>
                        <div className="flex gap-1">
                          <button onClick={() => printRequest(r)} className="px-2 py-1 rounded-lg text-xs font-bold" style={{ background: C.accent, color: "#fff" }} title="הדפסה ממחשב">🖨️</button>
                          <button onClick={() => shareRequestImage(r)} className="px-2 py-1 rounded-lg text-xs font-bold" style={{ background: C.sage, color: "#fff" }} title="שיתוף / הדפסה מהטלפון">📱</button>
                          <button onClick={() => deleteRequest(r.id)} className="px-2 py-1 rounded-lg text-xs font-bold" style={{ background: C.stamp, color: "#fff" }} title="מחק בקשה">🗑️</button>
                        </div>
                      </div>
                      {isOpen && (r.status === "submitted" ? amendBlock(r) : receiptBlock(r))}
                    </div>
                  );
                })}
              </div>
              <p className="text-xs mt-2" style={{ color: C.steel }}>בקשה שממתינה לאישור – פתח אותה כדי להוסיף מוצרים. בקשה שנופקה – פתח כדי לסמן מה חסר ולדווח.</p>
            </ShelfTag>
          )}

          {/* ===== 1) Add products (top) ===== */}
          <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>➕ הוספת מוצרים</div>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="חיפוש מוצר..."
            className="w-full p-3 rounded-2xl border mb-3"
            style={{ borderColor: C.kraftDark, background: C.kraft }}
          />
          <div className="flex gap-2 mb-3">
            <input
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") addCustomItem(); }}
              placeholder="מוצר שלא ברשימה..."
              className="flex-1 p-3 rounded-2xl border"
              style={{ borderColor: C.kraftDark, background: C.kraft }}
            />
            <button onClick={addCustomItem} className="px-4 rounded-2xl font-bold" style={{ background: C.sage, color: "#fff" }}>
              הוסף
            </button>
          </div>

          <div className="flex gap-2 overflow-x-auto pb-2 mb-3">
            <button
              onClick={() => setCatFilter("all")}
              className="px-3 py-1.5 rounded-full text-sm font-bold whitespace-nowrap"
              style={{ background: catFilter === "all" ? C.brand : C.kraft, color: catFilter === "all" ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
            >
              הכל
            </button>
            {categories.map((c) => {
              const col = categoryColor(c);
              const active = catFilter === c;
              return (
                <button
                  key={c}
                  onClick={() => setCatFilter(c)}
                  className="px-3 py-1.5 rounded-full text-sm font-bold whitespace-nowrap"
                  style={{ background: active ? col : C.kraft, color: active ? "#fff" : col, border: `1.5px solid ${col}` }}
                >
                  {c}
                </button>
              );
            })}
          </div>

          {catalog.length === 0 && (
            <ShelfTag accent={C.steel}>
              <p className="text-sm text-center" style={{ color: C.steel }}>
                המנהל עדיין לא פתח מוצרים להזמנה. פנה אליו.
              </p>
            </ShelfTag>
          )}

          {followPaper && (
            <div className="text-xs font-bold mb-2 p-2 rounded-xl" style={{ background: "rgba(62,143,203,0.12)", color: C.ink, border: `1px solid ${C.accent}` }}>
              📄 לפי סדר הרשימה המודפסת — המספרים זהים לדף
            </div>
          )}
          <div className="flex flex-col gap-2 mb-4">
            {entryRows.map((row, ri) => {
              const sep = followPaper && ri === firstRestIdx ? (
                <div key="sep-rest" className="text-xs font-bold mt-2" style={{ color: C.steel }}>מוצרים נוספים (לא ברשימה הקבועה)</div>
              ) : null;
              if (row.kind === "c") {
                const nm = String(row.t.name || "").trim();
                const ex = (customList || []).find((c) => String(c.name || "").trim() === nm);
                const q = Number(ex?.qty) || 0;
                const u = ex?.unit || row.t.unit || "יח׳";
                return (
                  <ShelfTag key={"tc-" + row.t.productId} accent={q > 0 ? C.sage : C.kraftDark}>
                    <div className="flex justify-between items-center">
                      <div>
                        <div className="font-bold text-sm" style={{ color: C.ink }}>{numBadge(row.num)}{nm}</div>
                        <div className="text-xs" style={{ color: C.steel }}>מוצר שלא במלאי</div>
                      </div>
                      <div className="flex items-center gap-1">
                        <button onClick={() => setCustomByName(nm, Math.max(0, q - 1))} disabled={q === 0} className="w-8 h-8 rounded-xl font-bold" style={{ background: C.paper, border: `1px solid ${C.kraftDark}`, opacity: q === 0 ? 0.4 : 1 }}>−</button>
                        <input type="number" value={q === 0 ? "" : q} onChange={(e) => setCustomByName(nm, e.target.value, u)} placeholder="0" className="w-14 text-center p-1.5 rounded-xl border" style={{ borderColor: C.kraftDark }} />
                        <button onClick={() => setCustomByName(nm, q + 1, u)} className="w-8 h-8 rounded-xl font-bold" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>+</button>
                        <select value={u} onChange={(e) => setCustomByName(nm, q > 0 ? q : 1, e.target.value)} className="px-1 h-8 rounded-xl font-bold text-xs" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                          {unitOptions(settings, [u]).map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                        </select>
                      </div>
                    </div>
                  </ShelfTag>
                );
              }
              const p = row.p;
              const q = qtyOf(p.id);
              const u = unitOf(p);
              const isBox = u === "ארגז";
              const step = 1; // whole-unit steps for every unit (incl. ארגז)
              return (
                <React.Fragment key={p.id}>
                {sep}
                <ShelfTag accent={q > 0 ? C.sage : C.kraftDark}>
                  <div className="flex justify-between items-center">
                    <div className="flex gap-2 items-center">
                      {p.imageData && (
                        <img src={p.imageData} alt="" className="rounded-xl" style={{ width: 44, height: 44, objectFit: "cover" }} />
                      )}
                      <div>
                        <div className="font-bold text-sm" style={{ color: C.ink }}>{numBadge(row.num)}{p.name}</div>
                        <div className="text-xs" style={{ color: C.steel }}>{p.category || "ללא קטגוריה"}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => setQty(p, Math.max(0, q - step), u)}
                        disabled={q === 0}
                        className="w-8 h-8 rounded-xl font-bold"
                        style={{ background: C.paper, border: `1px solid ${C.kraftDark}`, opacity: q === 0 ? 0.4 : 1 }}
                      >
                        −
                      </button>
                      <input
                        type="number"
                        step={step}
                        value={q === 0 ? "" : q}
                        onChange={(e) => setQty(p, e.target.value, u)}
                        placeholder="0"
                        className="w-14 text-center p-1.5 rounded-xl border"
                        style={{ borderColor: C.kraftDark }}
                      />
                      <button
                        onClick={() => setQty(p, q + step, u)}
                        className="w-8 h-8 rounded-xl font-bold"
                        style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}
                      >
                        +
                      </button>
                      <select
                        value={u}
                        onChange={(e) => {
                          const nu = e.target.value;
                          // keep the current qty; if none yet, start at 1 (never a half unit)
                          setQty(p, q > 0 ? q : 1, nu);
                        }}
                        title="בחר יחידה: יח׳ / קרטון / ארגז"
                        className="px-1 h-8 rounded-xl font-bold text-xs"
                        style={{ background: isBox ? C.mustard : C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
                      >
                        {unitOptions(settings, [p.unit]).map((opt) => (
                          <option key={opt} value={opt}>{opt}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                </ShelfTag>
                </React.Fragment>
              );
            })}
          </div>
        </>
      )}

      {view === "template" && (
        <ShelfTag accent={C.accent}>
          <div className="wh-display font-bold text-sm mb-1" style={{ color: C.ink }}>📌 הרשימה הקבועה</div>
          <p className="text-xs mb-3" style={{ color: C.steel }}>
            הדברים שמזמינים כל שבוע. עורכים כאן (נשמר אוטומטית), ובכל שבוע לוחצים "טען לבקשה השבועית" – משנים מה שצריך ושולחים.
            אפשר גם להדפיס את הרשימה עם משבצות ריקות כדי שהמבשלת תמלא כמויות ביד.
          </p>

          <div className="flex flex-col gap-2 mb-3">
            <button onClick={() => { loadFromTemplate(); setView("current"); }} disabled={tplEdit.length === 0} className="w-full py-2.5 rounded-2xl font-bold text-sm" style={{ background: C.brand, color: "#fff", opacity: tplEdit.length === 0 ? 0.5 : 1 }}>
              📥 טען לבקשה השבועית לעריכה
            </button>
            <div className="flex gap-2">
              <button onClick={printBlankTemplate} disabled={tplEdit.length === 0} className="flex-1 py-2 rounded-2xl font-bold text-xs" style={{ background: C.accent, color: "#fff", opacity: tplEdit.length === 0 ? 0.5 : 1 }}>
                🖨️ הדפס רשימה ריקה (מחשב)
              </button>
              <button onClick={shareBlankTemplate} disabled={tplEdit.length === 0} className="flex-1 py-2 rounded-2xl font-bold text-xs" style={{ background: C.sage, color: "#fff", opacity: tplEdit.length === 0 ? 0.5 : 1 }}>
                📱 רשימה ריקה (טלפון)
              </button>
            </div>
          </div>

          {tplEdit.length === 0 ? (
            <p className="text-sm text-center py-4" style={{ color: C.steel }}>הרשימה ריקה – הוסיפו מוצרים למטה, או בנו בקשה ולחצו "שמור כקבועה"</p>
          ) : (
            <div className="flex flex-col gap-1 mb-3">
              {tplEdit.map((t, idx) => {
                const u = tplUnit(t);
                const missing = !tplIsCustom(t) && !tplProduct(t);
                return (
                  <div key={t.productId} className="flex items-center gap-1 py-1 border-b" style={{ borderColor: C.kraft }}>
                    <div className="flex flex-col">
                      <button onClick={() => tplMove(t.productId, -1)} disabled={idx === 0} className="text-xs leading-none px-1" style={{ color: C.steel, opacity: idx === 0 ? 0.3 : 1 }}>▲</button>
                      <button onClick={() => tplMove(t.productId, 1)} disabled={idx === tplEdit.length - 1} className="text-xs leading-none px-1" style={{ color: C.steel, opacity: idx === tplEdit.length - 1 ? 0.3 : 1 }}>▼</button>
                    </div>
                    <span className="font-bold text-sm flex-1" style={{ color: missing ? C.steel : C.ink }}>{tplName(t)}</span>
                    <button onClick={() => tplUpdate(t.productId, { qty: Math.max(0, (Number(t.qty) || 0) - 1) })} className="w-7 h-7 rounded-lg font-bold" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>−</button>
                    <input type="number" inputMode="numeric" value={Number(t.qty) ? t.qty : ""} onChange={(e) => tplUpdate(t.productId, { qty: Math.max(0, Number(e.target.value) || 0) })} placeholder="0" className="w-12 text-center p-1 rounded-lg border text-sm" style={{ borderColor: C.kraftDark }} />
                    <button onClick={() => tplUpdate(t.productId, { qty: (Number(t.qty) || 0) + 1 })} className="w-7 h-7 rounded-lg font-bold" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>+</button>
                    <select value={u || "יח׳"} onChange={(e) => tplUpdate(t.productId, { unit: e.target.value })} className="px-1 h-7 rounded-lg font-bold text-xs" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                      {unitOptions(settings, [u]).map((o) => <option key={o} value={o}>{o}</option>)}
                    </select>
                    <button onClick={() => tplRemove(t.productId)} className="w-7 h-7 rounded-lg font-bold" style={{ background: C.kraft, color: C.stamp, border: `1px solid ${C.kraftDark}` }}>✕</button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="text-xs font-bold mb-1" style={{ color: C.ink }}>➕ הוספה לרשימה</div>
          <input
            value={tplSearch}
            onChange={(e) => setTplSearch(e.target.value)}
            placeholder="חיפוש מוצר מהמחסן..."
            className="w-full p-2.5 rounded-2xl border mb-1 text-sm"
            style={{ borderColor: C.kraftDark, background: C.kraft }}
          />
          {tplSearch.trim() && (
            <div className="flex flex-col gap-1 mb-2">
              {catalog
                .filter((p) => (p.name || "").includes(tplSearch.trim()) && !tplEdit.some((t) => t.productId === p.id))
                .slice(0, 8)
                .map((p) => (
                  <button key={p.id} onClick={() => tplAddProduct(p)} className="text-right p-2 rounded-xl text-sm" style={{ background: C.paper, border: `1px solid ${C.kraftDark}`, color: C.ink }}>
                    + {p.name} <span className="text-xs" style={{ color: C.steel }}>· {p.category || "ללא קטגוריה"}</span>
                  </button>
                ))}
              {catalog.filter((p) => (p.name || "").includes(tplSearch.trim()) && !tplEdit.some((t) => t.productId === p.id)).length === 0 && (
                <div className="text-xs text-center py-1" style={{ color: C.steel }}>לא נמצא מוצר – אפשר להוסיף אותו כמוצר חופשי למטה</div>
              )}
            </div>
          )}
          <div className="flex gap-2 mt-1">
            <input
              value={tplCustomName}
              onChange={(e) => setTplCustomName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") tplAddCustom(); }}
              placeholder="מוצר שלא ברשימת המחסן..."
              className="flex-1 p-2.5 rounded-2xl border text-sm"
              style={{ borderColor: C.kraftDark, background: C.kraft }}
            />
            <button onClick={tplAddCustom} className="px-4 rounded-2xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>הוסף</button>
          </div>
          {tplEdit.length > 0 && (
            <button onClick={tplClear} className="w-full mt-3 py-2 rounded-2xl text-xs font-bold" style={{ background: "transparent", color: C.stamp, border: `1px solid ${C.stamp}` }}>
              🗑 רוקן רשימה
            </button>
          )}
        </ShelfTag>
      )}

      {view === "history" && (
        <div className="flex flex-col gap-2">
          {history.length === 0 && (
            <p className="text-sm text-center py-8" style={{ color: C.steel }}>אין בקשות קודמות</p>
          )}
          {history.map((r) => {
            const st = UNIT_STATUS[r.status] || UNIT_STATUS.open;
            return (
              <ShelfTag key={r.id} accent={st.color}>
                <div className="flex justify-between items-center">
                  <div>
                    <div className="font-bold text-sm" style={{ color: C.ink }}>שבוע {weekLabel(r.weekOf)}</div>
                    <div className="text-xs" style={{ color: C.steel }}>{(r.items || []).length} מוצרים</div>
                  </div>
                  <span className="text-xs font-bold px-2 py-1 rounded-full" style={{ background: st.color, color: "#fff" }}>
                    {st.label}
                  </span>
                </div>
                {r.managerNote && (
                  <div className="text-xs mt-2 p-2 rounded-xl" style={{ background: C.paper, color: C.steel }}>
                    הערת המחסן: {r.managerNote}
                  </div>
                )}
                <div className="flex gap-2 mt-2">
                  <button onClick={() => reuseRequest(r)} className="flex-1 py-1.5 rounded-xl text-xs font-bold" style={{ background: C.brand, color: "#fff" }}>
                    📋 פתח וערוך מחדש
                  </button>
                  <button onClick={() => printRequest(r)} className="flex-1 py-1.5 rounded-xl text-xs font-bold" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                    🖨️ מחשב
                  </button>
                  <button onClick={() => shareRequestImage(r)} className="flex-1 py-1.5 rounded-xl text-xs font-bold" style={{ background: C.sage, color: "#fff" }}>
                    📱 טלפון
                  </button>
                  <button onClick={() => deleteRequest(r.id)} className="px-3 py-1.5 rounded-xl text-xs font-bold" style={{ background: C.stamp, color: "#fff" }} title="מחק בקשה">
                    🗑️
                  </button>
                </div>
              </ShelfTag>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ---------- Main App ---------- */
/* Catches render crashes so the app shows a recovery screen instead of going white.
   Also lets the user jump back to a safe tab without reinstalling. */
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    console.error("App crashed:", error, info);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen flex items-center justify-center p-6" style={{ background: "#F3F6FB", fontFamily: "Arial,sans-serif" }} dir="rtl">
          <div className="w-full max-w-xs text-center">
            <div className="text-5xl mb-4">😕</div>
            <h1 style={{ color: "#14213D", fontWeight: 900, fontSize: 20, marginBottom: 8 }}>משהו השתבש</h1>
            <p style={{ color: "#5B6B85", fontSize: 14, marginBottom: 20 }}>
              אירעה תקלה זמנית. הנתונים שלך שמורים. נסה לטעון מחדש.
            </p>
            <button
              onClick={() => { window.location.hash = ""; window.location.reload(); }}
              className="w-full p-3 rounded-2xl font-bold"
              style={{ background: "#14213D", color: "#fff", border: "none", marginBottom: 8 }}
            >
              טען מחדש
            </button>
            <button
              onClick={() => {
                try { localStorage.setItem("kitchen-force-tab", "tasks"); } catch (e) {}
                window.location.hash = "";
                window.location.reload();
              }}
              className="w-full p-3 rounded-2xl font-bold"
              style={{ background: C.kraft, color: "#14213D", border: "1px solid #DCE4F0" }}
            >
              פתח במסך המשימות
            </button>
            <p style={{ color: "#8894a8", fontSize: 11, marginTop: 16, direction: "ltr", wordBreak: "break-all" }}>
              {String(this.state.error?.message || this.state.error).slice(0, 120)}
            </p>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

/* ---------- Kiosk scan station ---------- */
let _kioskAudioCtx = null;
function playBeep(kind) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!_kioskAudioCtx) _kioskAudioCtx = new Ctx();
    const ctx = _kioskAudioCtx;
    if (ctx.state === "suspended") ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    const now = ctx.currentTime;
    if (kind === "error") { osc.type = "square"; osc.frequency.value = 200; }
    else { osc.type = "sine"; osc.frequency.value = 880; }
    const dur = kind === "error" ? 0.4 : 0.15;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.5, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.start(now);
    osc.stop(now + dur);
  } catch (e) { /* ignore */ }
}

function KioskScanner({ products, persistProducts, logStockChange, currentUser, onExit, onSwitchMode }) {
  const productsRef = useRef(products);
  const [last, setLast] = useState(null); // { ok, name, qty, code }
  const [count, setCount] = useState(0);

  useEffect(() => { productsRef.current = products; }, [products]);

  function handleScan(raw) {
    const code = String(raw).trim();
    if (!code) return;
    const product = productsRef.current.find((p) => p.barcode === code);
    if (!product) {
      playBeep("error");
      setLast({ ok: false, code });
      return;
    }
    const newQty = Math.max((product.quantity || 0) - 1, 0);
    const next = productsRef.current.map((p) =>
      p.id === product.id ? { ...p, quantity: newQty } : p
    );
    productsRef.current = next; // update immediately so rapid scans stay correct
    persistProducts(next);
    if (logStockChange) logStockChange(product.id, -1, currentUser?.name || "תחנת סריקה");
    playBeep("ok");
    setLast({ ok: true, name: product.name, qty: newQty, code });
    setCount((c) => c + 1);
  }

  // Capture scans globally (hardware scanner types like a keyboard, ends with Enter).
  const handleScanRef = useRef(handleScan);
  handleScanRef.current = handleScan;
  useEffect(() => {
    let buffer = "";
    let lastTime = 0;
    function onKey(e) {
      const now = Date.now();
      if (now - lastTime > 100) buffer = "";
      lastTime = now;
      if (e.key === "Enter") {
        if (buffer) { handleScanRef.current(buffer); buffer = ""; }
        return;
      }
      if (e.key && e.key.length === 1) buffer += e.key;
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Keep the screen awake while the station is running.
  useEffect(() => {
    let lock = null;
    async function acquire() {
      try { if (navigator.wakeLock) lock = await navigator.wakeLock.request("screen"); } catch (e) {}
    }
    acquire();
    const onVis = () => { if (document.visibilityState === "visible") acquire(); };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      try { lock && lock.release(); } catch (e) {}
    };
  }, []);

  const bg = last ? (last.ok ? "#1f6b3a" : "#7a1f1f") : "#1f2a24";

  return (
    <div
      dir="rtl"
      style={{
        position: "fixed", inset: 0, zIndex: 60, background: bg,
        transition: "background 0.15s", display: "flex", flexDirection: "column",
        alignItems: "center", justifyContent: "center", color: "#fff",
        fontFamily: "'Heebo', sans-serif", padding: 24, textAlign: "center",
      }}
    >
      <button
        onClick={() => onExit()}
        style={{ position: "absolute", top: 16, left: 16, background: "rgba(255,255,255,0.15)", color: "#fff", border: "none", borderRadius: 16, padding: "8px 16px", fontSize: 14 }}
      >
        יציאה
      </button>
      {onSwitchMode && (
        <button
          onClick={onSwitchMode}
          style={{ position: "absolute", top: 56, left: 16, background: "rgba(255,255,255,0.12)", color: "#fff", border: "none", borderRadius: 16, padding: "6px 14px", fontSize: 13 }}
        >
          📷 מצב מצלמה
        </button>
      )}
      <div style={{ position: "absolute", top: 20, right: 20, fontSize: 15, opacity: 0.7 }}>
        נסרקו: {count}
      </div>

      {!last && (
        <div>
          <div style={{ fontSize: 80, marginBottom: 12 }}>📦</div>
          <div style={{ fontSize: 30, fontWeight: 700 }}>מוכן לסריקה</div>
          <div style={{ fontSize: 17, opacity: 0.75, marginTop: 8 }}>העבר מוצר מול הסורק</div>
        </div>
      )}

      {last && last.ok && (
        <div>
          <div style={{ fontSize: 70, marginBottom: 4 }}>✅</div>
          <div style={{ fontSize: 36, fontWeight: 900, lineHeight: 1.2 }}>{last.name}</div>
          <div style={{ fontSize: 20, marginTop: 14, opacity: 0.9 }}>נשאר במלאי</div>
          <div style={{ fontSize: 96, fontWeight: 900, lineHeight: 1, fontFamily: "'Rubik', sans-serif" }}>{last.qty}</div>
        </div>
      )}

      {last && !last.ok && (
        <div>
          <div style={{ fontSize: 70, marginBottom: 4 }}>❌</div>
          <div style={{ fontSize: 32, fontWeight: 900 }}>ברקוד לא מזוהה</div>
          <div style={{ fontSize: 18, marginTop: 12, opacity: 0.85, direction: "ltr" }}>{last.code}</div>
        </div>
      )}
    </div>
  );
}

function KioskCameraScanner({ products, persistProducts, logStockChange, currentUser, onExit, onSwitchMode }) {
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(null);
  const productsRef = useRef(products);
  const lastCodeRef = useRef({ code: null, ts: 0 });
  const [last, setLast] = useState(null);
  const [count, setCount] = useState(0);
  const [flash, setFlash] = useState(null); // "ok" | "err"
  const [err, setErr] = useState("");

  useEffect(() => { productsRef.current = products; }, [products]);

  function processCode(raw) {
    const code = String(raw).trim();
    if (!code) return;
    const now = Date.now();
    if (lastCodeRef.current.code === code && now - lastCodeRef.current.ts < 2500) return;
    lastCodeRef.current = { code, ts: now };

    const product = productsRef.current.find((p) => p.barcode === code);
    if (!product) {
      playBeep("error");
      setLast({ ok: false, code });
      setFlash("err"); setTimeout(() => setFlash(null), 300);
      return;
    }
    const newQty = Math.max((product.quantity || 0) - 1, 0);
    const next = productsRef.current.map((p) => (p.id === product.id ? { ...p, quantity: newQty } : p));
    productsRef.current = next;
    persistProducts(next);
    if (logStockChange) logStockChange(product.id, -1, currentUser?.name || "תחנת מצלמה");
    playBeep("ok");
    setLast({ ok: true, name: product.name, qty: newQty, code });
    setCount((c) => c + 1);
    setFlash("ok"); setTimeout(() => setFlash(null), 300);
  }

  const processRef = useRef(processCode);
  processRef.current = processCode;

  useEffect(() => {
    let cancelled = false;
    function stop() {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (streamRef.current) { streamRef.current.getTracks().forEach((t) => t.stop()); streamRef.current = null; }
    }
    async function start() {
      if (!("BarcodeDetector" in window)) {
        setErr("הדפדפן במכשיר הזה לא תומך בסריקת מצלמה רציפה. השתמש במצב סורק חומרה.");
        return;
      }
      let formats;
      try {
        const supported = await window.BarcodeDetector.getSupportedFormats();
        const wanted = ["ean_13", "ean_8", "upc_a", "upc_e", "code_128", "code_39", "qr_code"];
        formats = wanted.filter((f) => supported.includes(f));
        if (!formats.length) throw new Error("no formats");
      } catch (e) { setErr("סריקת מצלמה לא נתמכת במכשיר הזה."); return; }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;
        if (videoRef.current) { videoRef.current.srcObject = stream; await videoRef.current.play(); }
        const detector = new window.BarcodeDetector({ formats });
        const loop = async () => {
          if (cancelled || !videoRef.current) return;
          try {
            const codes = await detector.detect(videoRef.current);
            if (codes && codes.length) processRef.current(codes[0].rawValue);
          } catch (e) { /* ignore per-frame errors */ }
          rafRef.current = requestAnimationFrame(loop);
        };
        loop();
      } catch (e) {
        setErr("לא ניתן להפעיל את המצלמה. בדוק הרשאות מצלמה בדפדפן.");
      }
    }
    start();
    return () => { cancelled = true; stop(); };
  }, []);

  useEffect(() => {
    let lock = null;
    async function acquire() { try { if (navigator.wakeLock) lock = await navigator.wakeLock.request("screen"); } catch (e) {} }
    acquire();
    const onVis = () => { if (document.visibilityState === "visible") acquire(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { document.removeEventListener("visibilitychange", onVis); try { lock && lock.release(); } catch (e) {} };
  }, []);

  return (
    <div dir="rtl" style={{ position: "fixed", inset: 0, zIndex: 60, background: "#000", overflow: "hidden" }}>
      <video
        ref={videoRef}
        muted
        playsInline
        autoPlay
        style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover" }}
      />

      {flash && (
        <div style={{ position: "absolute", inset: 0, background: flash === "ok" ? "rgba(31,107,58,0.45)" : "rgba(122,31,31,0.45)" }} />
      )}

      {!err && (
        <div style={{ position: "absolute", top: "50%", left: "50%", transform: "translate(-50%,-50%)", width: "70%", maxWidth: 360, height: 160, border: "3px solid rgba(255,255,255,0.85)", borderRadius: 16 }} />
      )}

      <button
        onClick={() => onExit()}
        style={{ position: "absolute", top: 16, left: 16, background: "rgba(0,0,0,0.5)", color: "#fff", border: "none", borderRadius: 16, padding: "8px 16px", fontSize: 14 }}
      >
        יציאה
      </button>
      {onSwitchMode && (
        <button
          onClick={onSwitchMode}
          style={{ position: "absolute", top: 56, left: 16, background: "rgba(0,0,0,0.5)", color: "#fff", border: "none", borderRadius: 16, padding: "6px 14px", fontSize: 13 }}
        >
          🔌 מצב סורק חומרה
        </button>
      )}
      <div style={{ position: "absolute", top: 20, right: 20, color: "#fff", fontSize: 15, background: "rgba(0,0,0,0.4)", padding: "4px 10px", borderRadius: 12 }}>
        נסרקו: {count}
      </div>

      <div
        style={{
          position: "absolute", bottom: 0, left: 0, right: 0, padding: 24, textAlign: "center",
          background: "linear-gradient(transparent, rgba(0,0,0,0.78))", color: "#fff", fontFamily: "'Heebo', sans-serif",
        }}
      >
        {err ? (
          <div style={{ fontSize: 18, fontWeight: 700, color: "#ffd7d7" }}>{err}</div>
        ) : !last ? (
          <div style={{ fontSize: 22, fontWeight: 700 }}>הצג מוצר מול המצלמה</div>
        ) : last.ok ? (
          <div>
            <div style={{ fontSize: 30, fontWeight: 900 }}>{last.name}</div>
            <div style={{ fontSize: 18, marginTop: 4 }}>
              נשאר במלאי: <span style={{ fontSize: 30, fontWeight: 900, fontFamily: "'Rubik', sans-serif" }}>{last.qty}</span>
            </div>
          </div>
        ) : (
          <div style={{ fontSize: 24, fontWeight: 900, color: "#ffd7d7" }}>❌ ברקוד לא מזוהה</div>
        )}
      </div>
    </div>
  );
}

function InternalChat({ currentUser, users, isManager, notifyManagers, notifyUser, openSignal, onUnread }) {
  const [messages, setMessages] = useState([]);
  const [reads, setReads] = useState({});
  const [open, setOpen] = useState(false);
  const [activeThread, setActiveThread] = useState(null); // manager: selected worker id
  const [picking, setPicking] = useState(false);
  const [text, setText] = useState("");
  const bodyRef = useRef(null);
  const myId = currentUser?.id;

  async function reload() {
    try {
      const m = await loadKey(KEYS.messages, []);
      const r = await loadKey(KEYS.chatReads, {});
      setMessages(Array.isArray(m) ? m : []);
      setReads(r && typeof r === "object" ? r : {});
    } catch (e) { /* ignore */ }
  }

  useEffect(() => {
    reload();
    const t = setInterval(reload, 4000);
    return () => clearInterval(t);
  }, []);

  const lastRead = reads[myId] || 0;
  const unread = messages.filter((msg) =>
    isManager
      ? msg.fromRole !== "manager" && msg.ts > lastRead
      : msg.threadId === myId && msg.fromRole === "manager" && msg.ts > lastRead
  ).length;

  async function markRead() {
    const next = { ...reads, [myId]: Date.now() };
    setReads(next);
    try { await saveKey(KEYS.chatReads, next); } catch (e) {}
  }

  function openChat() {
    setOpen(true);
    if (!isManager) { setActiveThread(myId); markRead(); }
    else { setActiveThread(null); }
  }

  useEffect(() => {
    if (open && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [open, messages, activeThread]);

  // Report unread count up so the header can show the badge on its chat button.
  useEffect(() => {
    if (onUnread) onUnread(unread);
  }, [unread, onUnread]);

  // Open the chat when the header's chat button is tapped.
  useEffect(() => {
    if (openSignal) openChat();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openSignal]);

  async function send() {
    const t = text.trim();
    if (!t) return;
    const threadId = isManager ? activeThread : myId;
    if (!threadId) return;
    const msg = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      threadId,
      fromId: myId,
      fromName: currentUser?.name || "",
      fromRole: isManager ? "manager" : "worker",
      text: t,
      ts: Date.now(),
    };
    setText("");
    try {
      const latest = await loadKey(KEYS.messages, []);
      const arr = Array.isArray(latest) ? latest : [];
      const nextArr = [...arr, msg].slice(-1500); // the whole list is re-saved on every send, so keep it bounded
      await saveKey(KEYS.messages, nextArr);
      setMessages(nextArr);
    } catch (e) {}
    try {
      if (isManager) { if (notifyUser) notifyUser(threadId, "הודעה חדשה מההנהלה", null); }
      else if (notifyManagers) notifyManagers(`הודעה חדשה מ${currentUser?.name || "עובד"}`, null);
    } catch (e) {}
    markRead();
  }

  const userName = (id) => (users.find((u) => u.id === id) || {}).name || "עובד";
  const fmtTime = (ts) => { try { return new Date(ts).toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" }); } catch (e) { return ""; } };

  const threads = (() => {
    const map = {};
    for (const m of messages) if (!map[m.threadId] || m.ts > map[m.threadId].ts) map[m.threadId] = m;
    return Object.keys(map).map((tid) => ({ threadId: tid, last: map[tid] })).sort((a, b) => b.last.ts - a.last.ts);
  })();

  const threadMessages = messages
    .filter((m) => m.threadId === (isManager ? activeThread : myId))
    .sort((a, b) => a.ts - b.ts);

  const inThread = !isManager || activeThread;

  return (
    <>
      {open && (
        <div dir="rtl" style={{ position: "fixed", inset: 0, zIndex: 70, background: C.paper, display: "flex", flexDirection: "column", fontFamily: "'Heebo', sans-serif" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, padding: 14, background: C.brand, color: "#fff" }}>
            {isManager && activeThread && (
              <button onClick={() => setActiveThread(null)} style={{ background: "transparent", border: "none", color: "#fff", fontSize: 20, cursor: "pointer" }}>›</button>
            )}
            <div style={{ fontWeight: 800, fontSize: 17, flex: 1 }}>
              {isManager ? (activeThread ? `שיחה עם ${userName(activeThread)}` : "פניות עובדים") : "צ'אט עם ההנהלה"}
            </div>
            <button onClick={() => setOpen(false)} style={{ background: "transparent", border: "none", color: "#fff", fontSize: 22, cursor: "pointer" }}>✕</button>
          </div>

          {isManager && !activeThread ? (
            <div style={{ flex: 1, overflowY: "auto", padding: 8 }}>
              <button
                onClick={() => setPicking((v) => !v)}
                style={{ width: "100%", background: C.brand, color: "#fff", border: "none", borderRadius: 14, padding: 12, marginBottom: 10, fontWeight: 700, cursor: "pointer" }}
              >
                ✏️ הודעה חדשה לעובד
              </button>
              {picking && (
                <div style={{ marginBottom: 10 }}>
                  {users.filter((u) => u.id !== myId).length === 0 && (
                    <div style={{ textAlign: "center", color: C.steel, padding: 8 }}>אין עובדים אחרים</div>
                  )}
                  {users.filter((u) => u.id !== myId).map((u) => (
                    <button
                      key={u.id}
                      onClick={() => { setActiveThread(u.id); setPicking(false); markRead(); }}
                      style={{ width: "100%", textAlign: "right", background: C.kraft, border: `1px solid ${C.kraftDark}`, borderRadius: 12, padding: 10, marginBottom: 6, cursor: "pointer", fontWeight: 700, color: C.ink }}
                    >
                      {u.name}{u.role === "manager" ? " (מנהל)" : ""}
                    </button>
                  ))}
                </div>
              )}
              {threads.length === 0 && !picking && (
                <div style={{ textAlign: "center", color: C.steel, marginTop: 40 }}>אין פניות עדיין</div>
              )}
              {threads.map(({ threadId, last }) => {
                const isUnread = last.fromRole !== "manager" && last.ts > lastRead;
                return (
                  <button
                    key={threadId}
                    onClick={() => { setActiveThread(threadId); markRead(); }}
                    style={{ width: "100%", textAlign: "right", background: C.kraft, border: `1px solid ${C.kraftDark}`, borderRadius: 14, padding: 12, marginBottom: 8, cursor: "pointer" }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontWeight: 800, color: C.ink }}>{userName(threadId)}</span>
                      <span style={{ fontSize: 12, color: C.steel }}>{fmtTime(last.ts)}</span>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 4 }}>
                      <span style={{ fontSize: 13, color: C.steel, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "80%" }}>
                        {last.fromRole === "manager" ? "אתה: " : ""}{last.text}
                      </span>
                      {isUnread && <span style={{ width: 10, height: 10, borderRadius: "50%", background: "#dc2626" }} />}
                    </div>
                  </button>
                );
              })}
            </div>
          ) : (
            <div ref={bodyRef} style={{ flex: 1, overflowY: "auto", padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
              {threadMessages.length === 0 && (
                <div style={{ textAlign: "center", color: C.steel, marginTop: 40 }}>
                  {isManager ? "אין הודעות בשיחה" : "כתוב הודעה כדי לפנות להנהלה"}
                </div>
              )}
              {threadMessages.map((m) => {
                const mine = m.fromId === myId;
                return (
                  <div key={m.id} style={{ alignSelf: mine ? "flex-start" : "flex-end", maxWidth: "78%", background: mine ? C.brand : C.kraft, color: mine ? "#fff" : C.ink, border: mine ? "none" : `1px solid ${C.kraftDark}`, borderRadius: 14, padding: "8px 12px" }}>
                    {!mine && <div style={{ fontSize: 11, fontWeight: 700, opacity: 0.7, marginBottom: 2 }}>{m.fromRole === "manager" ? "ההנהלה" : m.fromName}</div>}
                    <div style={{ fontSize: 15, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{m.text}</div>
                    <div style={{ fontSize: 10, opacity: 0.6, marginTop: 3, textAlign: "left" }}>{fmtTime(m.ts)}</div>
                  </div>
                );
              })}
            </div>
          )}

          {inThread && (
            <div style={{ display: "flex", gap: 8, padding: 10, borderTop: `1px solid ${C.kraftDark}`, background: C.kraft }}>
              <input
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); send(); } }}
                placeholder="הקלד הודעה..."
                style={{ flex: 1, padding: "10px 14px", borderRadius: 20, border: `1px solid ${C.kraftDark}`, fontSize: 15 }}
              />
              <button onClick={send} style={{ background: C.brand, color: "#fff", border: "none", borderRadius: 20, padding: "0 20px", fontWeight: 700, cursor: "pointer" }}>שלח</button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

function NotifItem({ n, onOpen, onDelete, onSnooze }) {
  const [dx, setDx] = useState(0);
  const startX = useRef(null);
  const moved = useRef(false);
  const THRESHOLD = 80;

  function onTouchStart(e) { startX.current = e.touches[0].clientX; moved.current = false; }
  function onTouchMove(e) {
    if (startX.current == null) return;
    const d = e.touches[0].clientX - startX.current;
    if (Math.abs(d) > 6) moved.current = true;
    setDx(d);
  }
  function onTouchEnd() {
    if (dx < -THRESHOLD) onDelete(n);
    else if (dx > THRESHOLD) onSnooze(n);
    setDx(0);
    startX.current = null;
  }
  function handleClick() { if (!moved.current) onOpen(n); }

  return (
    <div style={{ position: "relative", overflow: "hidden", borderRadius: 12 }}>
      <div
        style={{
          position: "absolute", inset: 0, display: "flex", alignItems: "center",
          justifyContent: dx < 0 ? "flex-start" : "flex-end", padding: "0 16px",
          background: dx < 0 ? "#dc2626" : "#2563eb", color: "#fff", fontWeight: 700, fontSize: 14,
        }}
      >
        {dx < 0 ? "🗑 מחק" : "⏰ הזכר אחר כך"}
      </div>
      <button
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onClick={handleClick}
        className="p-2 rounded-xl text-sm text-right flex items-center gap-2 w-full"
        style={{
          position: "relative",
          transform: `translateX(${dx}px)`,
          transition: startX.current == null ? "transform 0.2s" : "none",
          background: n.read ? C.paper : "rgba(124,92,252,0.15)",
          color: C.ink,
          border: `1px solid ${n.read ? C.kraftDark : "#D8CEFF"}`,
        }}
      >
        <span className="flex-1">{n.message}</span>
        {n.link && <span style={{ color: C.accent, fontWeight: 700 }}>‹</span>}
      </button>
    </div>
  );
}

function KioskReport({ tasks, persistTasks, taskCategories, locations, notifyManagers, onExit }) {
  const [name, setName] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [locQuery, setLocQuery] = useState("");
  const [locationId, setLocationId] = useState("");
  const [showSug, setShowSug] = useState(false);
  const [desc, setDesc] = useState("");
  const [urgent, setUrgent] = useState(false);
  const [sent, setSent] = useState(false);

  useEffect(() => {
    let lock = null;
    async function acquire() { try { if (navigator.wakeLock) lock = await navigator.wakeLock.request("screen"); } catch (e) {} }
    acquire();
    const onVis = () => { if (document.visibilityState === "visible") acquire(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { document.removeEventListener("visibilitychange", onVis); try { lock && lock.release(); } catch (e) {} };
  }, []);

  const cat = (taskCategories || []).find((c) => c.id === categoryId);

  async function submit() {
    if (!desc.trim()) return;
    const title = cat ? `${cat.name}${locQuery.trim() ? " · " + locQuery.trim() : ""}` : desc.trim().slice(0, 40);
    const created = {
      id: genId(),
      title,
      description: desc.trim(),
      assignedToId: "",
      priority: urgent ? "urgent" : "normal",
      location: locQuery.trim(),
      locationId: locationId || "",
      categoryId: categoryId || "",
      status: "open",
      createdAt: Date.now(),
      createdBy: name.trim() || "בחור",
      comments: [],
    };
    let baseTasks = tasks;
    try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) baseTasks = latest; } catch (e) {}
    await persistTasks([created, ...baseTasks]);
    if (notifyManagers) notifyManagers(`🛠️ דיווח חדש מ${created.createdBy}: ${title}`, { tab: "tasks" });
    setSent(true);
    setName(""); setCategoryId(""); setLocQuery(""); setLocationId(""); setShowSug(false); setDesc(""); setUrgent(false);
    setTimeout(() => setSent(false), 2600);
  }

  const locSuggestions = (locations || [])
    .filter((l) => locQuery.trim() && ((l.name || "").includes(locQuery.trim()) || (l.group || "").includes(locQuery.trim())) && l.name !== locQuery.trim())
    .slice(0, 8);

  const field = { padding: "12px 14px", borderRadius: 14, border: `1px solid ${C.kraftDark}`, width: "100%", fontSize: 16, background: C.kraft };

  return (
    <div dir="rtl" style={{ position: "fixed", inset: 0, zIndex: 60, background: C.paper, overflowY: "auto", fontFamily: "'Heebo', sans-serif" }}>
      <div style={{ background: C.brand, color: "#fff", padding: 16, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ fontWeight: 800, fontSize: 18 }}>🛠️ דיווח תקלה / בקשה</div>
        <button onClick={() => onExit()} style={{ background: "rgba(255,255,255,0.15)", color: "#fff", border: "none", borderRadius: 14, padding: "6px 14px", fontSize: 13 }}>יציאה</button>
      </div>

      {sent ? (
        <div style={{ padding: 40, textAlign: "center" }}>
          <div style={{ fontSize: 72 }}>✅</div>
          <div style={{ fontSize: 26, fontWeight: 900, color: C.ink, marginTop: 8 }}>הדיווח נשלח!</div>
          <div style={{ fontSize: 16, color: C.steel, marginTop: 6 }}>תודה, ההנהלה קיבלה את הפנייה.</div>
        </div>
      ) : (
        <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12, maxWidth: 520, margin: "0 auto" }}>
          <div>
            <label style={{ fontSize: 13, fontWeight: 700, color: C.steel, display: "block", marginBottom: 4 }}>השם שלך</label>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="שם הבחור" style={field} />
          </div>

          {(taskCategories || []).length > 0 && (
            <div>
              <label style={{ fontSize: 13, fontWeight: 700, color: C.steel, display: "block", marginBottom: 4 }}>סוג התקלה</label>
              <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} style={field}>
                <option value="">— בחר (לא חובה) —</option>
                {taskCategories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
          )}

          <div style={{ position: "relative" }}>
            <label style={{ fontSize: 13, fontWeight: 700, color: C.steel, display: "block", marginBottom: 4 }}>מיקום / חדר</label>
            <input
              value={locQuery}
              onChange={(e) => { setLocQuery(e.target.value); setLocationId(""); setShowSug(true); }}
              onFocus={() => setShowSug(true)}
              placeholder="התחל להקליד מקום..."
              style={field}
            />
            {showSug && locSuggestions.length > 0 && (
              <div style={{ position: "absolute", top: "100%", right: 0, left: 0, zIndex: 5, background: C.kraft, border: `1px solid ${C.kraftDark}`, borderRadius: 14, marginTop: 4, overflow: "hidden", boxShadow: "0 6px 18px rgba(35,31,61,0.15)" }}>
                {locSuggestions.map((l) => (
                  <button
                    key={l.id}
                    onClick={() => { setLocQuery(l.name); setLocationId(l.id); setShowSug(false); }}
                    style={{ display: "block", width: "100%", textAlign: "right", padding: "10px 14px", border: "none", borderBottom: `1px solid ${C.kraft}`, background: C.kraft, cursor: "pointer", fontSize: 15, color: C.ink }}
                  >
                    📍 {l.name}{l.group ? <span style={{ color: C.steel, fontSize: 13 }}>{" · " + l.group}</span> : null}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div>
            <label style={{ fontSize: 13, fontWeight: 700, color: C.steel, display: "block", marginBottom: 4 }}>פירוט / הערות</label>
            <textarea value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="תאר את התקלה או הבקשה..." style={{ ...field, minHeight: 110, resize: "vertical" }} />
          </div>

          <button
            onClick={() => setUrgent((v) => !v)}
            style={{ ...field, textAlign: "right", fontWeight: 700, color: urgent ? "#fff" : C.ink, background: urgent ? C.stamp : C.kraft, cursor: "pointer" }}
          >
            {urgent ? "🔴 סומן כדחוף" : "סמן כדחוף (אופציונלי)"}
          </button>

          <button
            onClick={submit}
            disabled={!desc.trim()}
            style={{ padding: 16, borderRadius: 16, border: "none", background: desc.trim() ? C.sage : C.kraftDark, color: "#fff", fontSize: 18, fontWeight: 800, cursor: "pointer", opacity: desc.trim() ? 1 : 0.6, marginTop: 4 }}
          >
            שלח דיווח
          </button>
        </div>
      )}
    </div>
  );
}

function AccessibilityWidget() {
  const KEY = "kitchen-a11y";
  const DEFAULTS = { fontScale: 1, darkMode: "auto", contrast: false, grayscale: false, invert: false, readable: false, spacing: false, nomotion: false, focus: false };
  const [open, setOpen] = useState(false);
  const [s, setS] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || "{}");
      // migrate the old boolean `dark` to the new tri-state
      if (saved.darkMode === undefined && saved.dark !== undefined) saved.darkMode = saved.dark ? "on" : "auto";
      delete saved.dark;
      return { ...DEFAULTS, ...saved };
    } catch (e) { return { ...DEFAULTS }; }
  });

  // Follow the phone's system dark setting when darkMode is "auto".
  const [sysDark, setSysDark] = useState(() => {
    try { return window.matchMedia("(prefers-color-scheme: dark)").matches; } catch (e) { return false; }
  });
  useEffect(() => {
    let mq;
    try { mq = window.matchMedia("(prefers-color-scheme: dark)"); } catch (e) { return; }
    const handler = (e) => setSysDark(e.matches);
    if (mq.addEventListener) mq.addEventListener("change", handler);
    else if (mq.addListener) mq.addListener(handler);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener("change", handler);
      else if (mq.removeListener) mq.removeListener(handler);
    };
  }, []);
  const effectiveDark = s.darkMode === "on" ? true : s.darkMode === "off" ? false : sysDark;

  // One-time class-based rules (no filters/transforms here, so they never affect layout positioning).
  useEffect(() => {
    if (document.getElementById("acc-style")) return;
    const st = document.createElement("style");
    st.id = "acc-style";
    st.textContent =
      'html.acc-readable, html.acc-readable * { font-family: Arial, "Segoe UI", "Heebo", sans-serif !important; }' +
      "html.acc-spacing * { line-height: 1.9 !important; letter-spacing: .3px !important; }" +
      "html.acc-nomotion * { animation: none !important; transition: none !important; scroll-behavior: auto !important; }" +
      "html.acc-focus a:focus, html.acc-focus button:focus, html.acc-focus input:focus, html.acc-focus select:focus, html.acc-focus textarea:focus { outline: 3px solid #1a56db !important; outline-offset: 2px !important; }";
    document.head.appendChild(st);
  }, []);

  // Apply the current settings to the document (and persist them).
  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {}
    const html = document.documentElement;
    try { html.style.zoom = s.fontScale && s.fontScale !== 1 ? String(s.fontScale) : ""; } catch (e) {}
    const f = [];
    if (s.contrast) f.push("contrast(1.35)");
    if (s.grayscale) f.push("grayscale(1)");
    if (s.invert) f.push("invert(1) hue-rotate(180deg)");
    html.style.filter = f.join(" ");
    html.classList.toggle("dark-mode", !!effectiveDark);
    html.classList.toggle("acc-readable", !!s.readable);
    html.classList.toggle("acc-spacing", !!s.spacing);
    html.classList.toggle("acc-nomotion", !!s.nomotion);
    html.classList.toggle("acc-focus", !!s.focus);
  }, [s, effectiveDark]);

  const setKey = (k, v) => setS((cur) => ({ ...cur, [k]: v }));
  const toggle = (k) => setS((cur) => ({ ...cur, [k]: !cur[k] }));
  const reset = () => setS({ ...DEFAULTS });

  const Row = ({ label, k }) => (
    <button
      onClick={() => toggle(k)}
      style={{
        display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%",
        padding: "11px 12px", borderRadius: 12, marginBottom: 8, cursor: "pointer",
        border: `1.5px solid ${s[k] ? C.accent : C.kraftDark}`, background: s[k] ? "rgba(74,159,224,0.15)" : C.kraft,
        color: C.ink, fontWeight: 700, fontSize: 14,
      }}
    >
      <span>{label}</span>
      <span style={{ color: C.accent, fontWeight: 800 }}>{s[k] ? "✓" : ""}</span>
    </button>
  );

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        aria-label="הגדרות נגישות"
        title="נגישות"
        style={{
          position: "fixed", bottom: 20, left: 0, zIndex: 3000,
          width: 28, height: 32, borderRadius: "0 11px 11px 0", border: "1px solid #fff", borderLeft: "none",
          background: C.accent, color: "#fff", fontSize: 15, cursor: "pointer", paddingRight: 2,
          boxShadow: "0 2px 8px rgba(0,0,0,0.25)", display: "flex", alignItems: "center", justifyContent: "center",
          opacity: 0.7,
        }}
      >
        ♿
      </button>

      {open && (
        <div
          onClick={() => setOpen(false)}
          style={{ position: "fixed", inset: 0, zIndex: 3001, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "flex-end", justifyContent: "center" }}
        >
          <div
            dir="rtl"
            onClick={(e) => e.stopPropagation()}
            style={{ background: C.kraft, width: "100%", maxWidth: 480, maxHeight: "85vh", overflowY: "auto", borderRadius: "20px 20px 0 0", padding: 16, fontFamily: "'Heebo', sans-serif" }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <div style={{ fontWeight: 800, fontSize: 18, color: C.ink }}>♿ הגדרות נגישות</div>
              <button onClick={() => setOpen(false)} style={{ background: C.brand, color: "#fff", border: "none", borderRadius: 999, padding: "5px 14px", fontWeight: 700, cursor: "pointer" }}>סגור</button>
            </div>

            <div style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: C.steel, marginBottom: 6 }}>
                מצב תצוגה {s.darkMode === "auto" ? `(אוטומטי — כרגע ${sysDark ? "חשוך" : "בהיר"})` : ""}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                {[["auto", "📱 אוטומטי"], ["off", "☀️ בהיר"], ["on", "🌙 חשוך"]].map(([val, label]) => (
                  <button
                    key={val}
                    onClick={() => setKey("darkMode", val)}
                    style={{
                      flex: 1, padding: "11px 4px", borderRadius: 12, cursor: "pointer", fontWeight: 800, fontSize: 14,
                      border: `2px solid ${s.darkMode === val ? C.accent : C.kraftDark}`,
                      background: s.darkMode === val ? "rgba(74,159,224,0.15)" : C.kraft, color: C.ink,
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: C.steel, marginBottom: 6 }}>גודל טקסט</div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <button
                  onClick={() => setKey("fontScale", Math.max(0.8, Math.round(((s.fontScale || 1) - 0.1) * 10) / 10))}
                  style={{ flex: 1, padding: 10, borderRadius: 12, border: `1px solid ${C.kraftDark}`, background: C.kraft, fontWeight: 800, fontSize: 18, cursor: "pointer" }}
                >א−</button>
                <div style={{ minWidth: 54, textAlign: "center", fontWeight: 800, color: C.ink }}>{Math.round((s.fontScale || 1) * 100)}%</div>
                <button
                  onClick={() => setKey("fontScale", Math.min(1.6, Math.round(((s.fontScale || 1) + 0.1) * 10) / 10))}
                  style={{ flex: 1, padding: 10, borderRadius: 12, border: `1px solid ${C.kraftDark}`, background: C.kraft, fontWeight: 800, fontSize: 18, cursor: "pointer" }}
                >א+</button>
              </div>
            </div>

            <Row label="ניגודיות גבוהה" k="contrast" />
            <Row label="גווני אפור" k="grayscale" />
            <Row label="היפוך צבעים" k="invert" />
            <Row label="פונט קריא" k="readable" />
            <Row label="ריווח שורות מוגדל" k="spacing" />
            <Row label="עצירת אנימציות" k="nomotion" />
            <Row label="הדגשת מיקוד מקלדת" k="focus" />

            <button
              onClick={reset}
              style={{ width: "100%", padding: 12, borderRadius: 12, border: "none", background: C.stamp, color: "#fff", fontWeight: 800, fontSize: 15, cursor: "pointer", marginTop: 6 }}
            >
              איפוס הגדרות נגישות
            </button>

            <p style={{ fontSize: 11, color: C.steel, marginTop: 12, lineHeight: 1.6 }}>
              המערכת שואפת לעמוד בתקנות שוויון זכויות לאנשים עם מוגבלות (התאמות נגישות לשירות) ובתקן הישראלי ת"י 5568 ברמה AA. נתקלת בבעיית נגישות? נשמח לדעת כדי לתקן.
            </p>
          </div>
        </div>
      )}
    </>
  );
}

export default function AppWithBoundary() {
  return (
    <>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
      <AccessibilityWidget />
    </>
  );
}

function App() {
  const [splashDone, setSplashDone] = useState(false);
  const [authChecked, setAuthChecked] = useState(false);
  const [passwordRecovery, setPasswordRecovery] = useState(() =>
    typeof window !== "undefined" && window.location.hash.includes("type=recovery")
  );
  const [authProfile, setAuthProfile] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [users, setUsers] = useState([]);
  const [products, setProducts] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [deletedTaskIds, setDeletedTaskIds] = useState([]);
  const deletedRef = useRef([]);
  useEffect(() => { deletedRef.current = deletedTaskIds; }, [deletedTaskIds]);
  const [settings, setSettings] = useState({ supplierPhone: "" });
  useEffect(() => { if (typeof window !== "undefined") window.__waApp = settings?.whatsappApp || "wa"; }, [settings?.whatsappApp]);
  // Mirror the welcome subtitle to localStorage so the splash (which shows before data
  // loads) can display the institution's own text instantly.
  useEffect(() => {
    try {
      if (settings?.welcomeSubtitle) localStorage.setItem("kitchen-welcome-subtitle", settings.welcomeSubtitle);
    } catch (e) {}
  }, [settings?.welcomeSubtitle]);
  const [notifications, setNotifications] = useState([]);
  // Always-current copy of the notifications list. Several notifications sent in a row (e.g. a few
  // follow-ups due at once) used to each start from the same stale list, so only the last one survived.
  const notificationsRef = useRef([]);
  useEffect(() => { notificationsRef.current = notifications; }, [notifications]);
  const [menuItems, setMenuItems] = useState([]);
  const [weeklyMenu, setWeeklyMenu] = useState({});
  const [savedMenus, setSavedMenus] = useState([]);
  const [reminders, setReminders] = useState([]);
  const [stockLog, setStockLog] = useState([]);
  const [orderHistory, setOrderHistory] = useState([]);
  const [locations, setLocations] = useState([]);
  const [dishTypes, setDishTypes] = useState([]);
  const [taskCategories, setTaskCategories] = useState([]);
  const [orderRequests, setOrderRequests] = useState([]);
  const [unitRequests, setUnitRequests] = useState([]);
  const [dormSignal, setDormSignal] = useState(0); // bumps when dorm data changes on another device
  const unitRequestsRef = useRef([]); // always holds the latest list, so rapid edits chain correctly
  useEffect(() => { unitRequestsRef.current = unitRequests; }, [unitRequests]);
  const [unitTemplates, setUnitTemplates] = useState({});
  const [personalPurchases, setPersonalPurchases] = useState([]);
  const [currentUser, setCurrentUser] = useState(null);
  // null = still checking, true = approved current terms, false = must approve before entering.
  const [termsOk, setTermsOk] = useState(null);
  const [tab, setTab] = useState(() => {
    // If the previous session crashed and the user chose "open tasks", respect that once.
    try {
      const forced = localStorage.getItem("kitchen-force-tab");
      if (forced) {
        localStorage.removeItem("kitchen-force-tab");
        return forced;
      }
    } catch (e) {}
    return "dashboard";
  });
  // Set when the app was opened via a deep-link (push notification / shortcut), so the
  // per-worker landing redirect below doesn't override where the notification sent them.
  const deepLinkRef = useRef(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scanResult, setScanResult] = useState(null); // { code, product|null }
  const [toast, setToast] = useState("");
  const [showNotifications, setShowNotifications] = useState(false);
  const [snoozeTarget, setSnoozeTarget] = useState(null);
  const [snoozeTime, setSnoozeTime] = useState("");
  const [adminSection, setAdminSection] = useState(null); // set when a notification points at an admin screen
  const [focusUnitReqId, setFocusUnitReqId] = useState(null); // warehouse request to highlight when opened from a notification
  const [focusTaskId, setFocusTaskId] = useState(null);   // task to auto-open after tapping a notification
  const [newTaskSignal, setNewTaskSignal] = useState(0);  // bump to open the "new task" form (header button / home-screen shortcut)
  const [sharedFiles, setSharedFiles] = useState(null);   // images shared into the app from the phone's share menu
  const [chatOpenSignal, setChatOpenSignal] = useState(0); // bump to open the internal chat from the header
  const [chatUnread, setChatUnread] = useState(0);         // unread chat count, shown on the header chat button
  const [repairShopping, setRepairShopping] = useState([]); // shopping list for repairs (חסר מוצר מתוך משימה)
  const [showShopping, setShowShopping] = useState(false);
  // One-time "what's new" popup about reporting a missing product (shown once per user per device).
  const WHATSNEW_KEY = "whatsnew-missing-item-v1";
  const [whatsNewSeen, setWhatsNewSeen] = useState(() => {
    try { return !!localStorage.getItem(WHATSNEW_KEY); } catch (e) { return true; }
  });
  const [missingHint, setMissingHint] = useState(0); // >0 → task cards pulse the 🛒 חסר מוצר button
  function closeWhatsNew(goToTasks) {
    try { localStorage.setItem(WHATSNEW_KEY, String(Date.now())); } catch (e) {}
    setWhatsNewSeen(true);
    if (goToTasks) {
      setTab("tasks");
      setMissingHint(Date.now());
      setTimeout(() => setMissingHint(0), 12000);
    }
  }

  // When a push notification is tapped, the app opens with the target in the URL.
  // Read it once on startup, navigate to the right screen, then clean the URL.
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const t = params.get("tab");
      const s = params.get("section");
      const tk = params.get("taskId");
      const rq = params.get("requestId");
      const action = params.get("action");
      const om = params.get("orderMode");
      if (om) setOrderModeSignal({ mode: om, n: Date.now() });
      if (t || s || tk || rq || action) {
        deepLinkRef.current = true;
        if (s) setAdminSection(s);
        if (rq) setFocusUnitReqId(rq);
        if (tk) setFocusTaskId(tk);
        if (action === "new-task") {
          // Opened from the home-screen "add task" shortcut - jump to tasks and open the form.
          setTab("tasks");
          setNewTaskSignal((n) => n + 1);
        } else if (action === "share-task") {
          // Opened from the phone's share menu (gallery -> share -> ישיבוס).
          // The service worker parked the shared images in a cache; pick them up and open a new task.
          setTab("tasks");
          readSharedFiles().then((shared) => {
            if (shared && shared.files.length) setSharedFiles(shared);
            setNewTaskSignal((n) => n + 1);
          });
        } else if (t === "shopping") {
          setShowShopping(true);
        } else if (t) {
          setTab(t);
        }
        window.history.replaceState({}, "", window.location.pathname);
      }
    } catch (e) { /* ignore */ }
  }, []);

  // Make the phone/browser Back button move between tabs instead of leaving the app.
  const tabRef = useRef(tab);
  useEffect(() => { tabRef.current = tab; }, [tab]);
  const skipTabPushRef = useRef(false);
  const firstTabRef = useRef(true);
  useEffect(() => {
    try { window.history.replaceState({ appTab: tabRef.current }, ""); } catch (e) {}
    const onPop = (e) => {
      const t = (e.state && e.state.appTab) || "dashboard";
      skipTabPushRef.current = true;
      setTab(t);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    if (firstTabRef.current) { firstTabRef.current = false; return; }
    if (skipTabPushRef.current) { skipTabPushRef.current = false; return; }
    try { window.history.pushState({ appTab: tab }, ""); } catch (e) {}
  }, [tab]);
  const [showMenu, setShowMenu] = useState(false);
  // Swipe gestures for the side drawer (it sits on the right):
  // swipe right→left (starting on the right half of the screen) opens it,
  // swipe left→right closes it. Only active on the main screen, and ignored when the
  // touch starts inside a text field or a horizontally-scrollable area.
  const showMenuRef = useRef(false);
  useEffect(() => { showMenuRef.current = showMenu; }, [showMenu]);
  useEffect(() => {
    let sx = 0, sy = 0, st = 0, active = false;
    const EDGE_GUARD = 24; // leave the very edge to Android's system back gesture
    function scrollsX(el) {
      for (let n = el; n && n !== document.body; n = n.parentElement) {
        if (n.matches && n.matches("input, textarea, select, [contenteditable='true'], canvas")) return true;
        const cs = window.getComputedStyle(n);
        if ((cs.overflowX === "auto" || cs.overflowX === "scroll") && n.scrollWidth > n.clientWidth + 2) return true;
      }
      return false;
    }
    function onStart(e) {
      active = false;
      if (!e.touches || e.touches.length !== 1) return;
      if (!document.querySelector("[data-app-main]")) return;
      const t = e.touches[0];
      const w = window.innerWidth;
      if (!showMenuRef.current && (t.clientX < w * 0.5 || t.clientX > w - EDGE_GUARD)) return;
      if (scrollsX(e.target)) return;
      sx = t.clientX; sy = t.clientY; st = Date.now(); active = true;
    }
    function onEnd(e) {
      if (!active) return;
      active = false;
      const t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      const dx = t.clientX - sx, dy = t.clientY - sy;
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5 || Date.now() - st > 800) return;
      if (dx < 0 && !showMenuRef.current) setShowMenu(true);
      else if (dx > 0 && showMenuRef.current) setShowMenu(false);
    }
    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchend", onEnd, { passive: true });
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchend", onEnd);
    };
  }, []);
  const [showPrivacy, setShowPrivacy] = useState(false);
  const [kioskOn, setKioskOn] = useState(false);
  const [pinAsk, setPinAsk] = useState(null); // { onOk } while the kiosk-exit PIN dialog is open
  // Run `action` only after the kiosk exit code (if one is set in settings).
  function requireKioskPin(action, confirmText) {
    const pin = settings && settings.kioskPin ? String(settings.kioskPin) : "";
    if (pin) { setPinAsk({ onOk: action }); return; }
    if (confirmText && !window.confirm(confirmText)) return;
    action();
  }
  const pinModal = pinAsk ? (
    <KioskPinModal
      pin={settings && settings.kioskPin}
      onSuccess={() => { const a = pinAsk.onOk; setPinAsk(null); a(); }}
      onCancel={() => setPinAsk(null)}
    />
  ) : null;
  const wakeLockRef = useRef(null);

  async function acquireWakeLock() {
    try {
      if ("wakeLock" in navigator) wakeLockRef.current = await navigator.wakeLock.request("screen");
    } catch (e) { /* not supported / denied */ }
  }
  async function toggleKiosk() {
    if (!kioskOn) {
      try { await (document.documentElement.requestFullscreen && document.documentElement.requestFullscreen()); } catch (e) {}
      await acquireWakeLock();
      setKioskOn(true);
    } else {
      try { if (document.fullscreenElement && document.exitFullscreen) await document.exitFullscreen(); } catch (e) {}
      try { if (wakeLockRef.current) { await wakeLockRef.current.release(); wakeLockRef.current = null; } } catch (e) {}
      setKioskOn(false);
    }
  }
  // Re-acquire the wake lock after the screen was off / app was backgrounded.
  useEffect(() => {
    function onVis() {
      if (kioskOn && document.visibilityState === "visible" && !wakeLockRef.current) acquireWakeLock();
    }
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [kioskOn]);
  const [locked, setLocked] = useState(() => isBiometricEnabled());
  const [biometricPrompt, setBiometricPrompt] = useState(false);
  const [notifBanner, setNotifBanner] = useState(false);
  const seenNotifIdsRef = useRef(null);

  useEffect(() => {
    const t = setTimeout(() => setSplashDone(true), 2100);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const session = await window.auth.getSession();
        if (session) {
          try {
            const profile = await window.auth.getMyProfile();
            if (profile) {
              setAuthProfile(profile);
              try {
                localStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(profile));
              } catch (e) {}
            }
          } catch (e) {
            // Offline (or the server is unreachable): the Supabase session itself is
            // stored locally and still valid, so fall back to the last known profile
            // instead of bouncing a logged-in user back to the login screen.
            console.error("getMyProfile failed, falling back to cached profile", e);
            const cached = cachedProfile();
            if (cached) setAuthProfile(cached);
          }
        }
      } catch (e) {
        console.error(e);
        const cached = cachedProfile();
        if (cached) setAuthProfile(cached);
      }
      setAuthChecked(true);
    })();
  }, []);

  useEffect(() => {
    if (authProfile) {
      // Lock all storage reads/writes to this org BEFORE the data-load effect runs.
      setActiveOrg(authProfile.org_id);
      setCurrentUser({
        id: authProfile.id,
        name: authProfile.display_name || authProfile.email || "משתמש",
        email: authProfile.email,
        phone: authProfile.phone || "",
        role: authProfile.role,
        orgId: authProfile.org_id,
        permissions: { ...DEFAULT_PERMISSIONS, ...(authProfile.permissions || {}) },
      });
    } else {
      setActiveOrg(null);
      setCurrentUser(null);
    }
  }, [authProfile]);

  useEffect(() => {
    if (!currentUser) return;
    if (isManager(currentUser)) return;
    const perms = { ...DEFAULT_PERMISSIONS, ...(currentUser.permissions || {}) };

    // Initial landing: a worker with access to a single area opens straight on it
    // (e.g. only warehouse requests -> the requests screen), instead of the generic
    // home. Only applies when they're on the default home and weren't deep-linked
    // here by a notification/shortcut.
    if (!deepLinkRef.current && tab === "dashboard") {
      const landing = computeLandingTab(currentUser);
      if (landing !== "dashboard") {
        setTab(landing);
        return;
      }
    }

    // Safety: if they're sitting on a tab they no longer have access to, move them off it.
    if (tab === "tasks" && perms.tasks === false) {
      if (perms.inventory !== false) setTab("inventory");
      else if (perms.order !== false) setTab("order");
      else if (perms.unitRequest === true) setTab("unitrequest");
      else setTab("dashboard");
    } else if (tab === "inventory" && perms.inventory === false) {
      if (perms.order !== false) setTab("order");
      else if (perms.tasks !== false) setTab("tasks");
      else if (perms.unitRequest === true) setTab("unitrequest");
      else setTab("dashboard");
    } else if (tab === "order" && perms.order === false) {
      if (perms.tasks !== false) setTab("tasks");
      else if (perms.inventory !== false) setTab("inventory");
      else if (perms.unitRequest === true) setTab("unitrequest");
      else setTab("dashboard");
    }
  }, [currentUser]);

  // A worker set to "no home dashboard" must never land on it - including via the
  // Back button or a stale history entry. Bounce them to their first area.
  useEffect(() => {
    if (!currentUser) return;
    if (hidesDashboard(currentUser) && tab === "dashboard") {
      setTab(computeLandingTab(currentUser));
    }
  }, [tab, currentUser]);

  useEffect(() => {
    if (!currentUser) return;
    setLoaded(false);
    seenNotifIdsRef.current = null;
    (async () => {
      loadKey(KEYS.repairShopping, []).then((rs) => setRepairShopping(Array.isArray(rs) ? rs : [])).catch(() => {});
      const [orgProfiles, p, t, s, n, m, w, r, sl, oh, loc, dt, tc, orq, ur, ut, pp, del] = await Promise.all([
        (async () => {
          try {
            const list = await window.auth.getOrgProfiles();
            if (list) await cacheSet("__org_profiles__", list);
            return list;
          } catch (e) {
            console.error("getOrgProfiles failed, using cache", e);
            return (await cacheGet("__org_profiles__")) || [];
          }
        })(),
        loadKey(KEYS.products, []),
        loadKey(KEYS.tasks, []),
        loadKey(KEYS.settings, { supplierPhone: "" }),
        loadKey(KEYS.notifications, []),
        loadKey(KEYS.menuItems, []),
        loadKey(KEYS.weeklyMenu, {}),
        loadKey(KEYS.reminders, []),
        loadKey(KEYS.stockLog, []),
        loadKey(KEYS.orderHistory, []),
        loadKey(KEYS.locations, null),
        loadKey(KEYS.dishTypes, null),
        loadKey(KEYS.taskCategories, null),
        loadKey(KEYS.orderRequests, []),
        loadKey(KEYS.unitRequests, []),
        loadKey(KEYS.unitTemplates, {}),
        loadKey(KEYS.personalPurchases, []),
        loadKey("task-deletes", []),
      ]);
      const finalLocations = loc || [];
      // Create starter defaults ONLY when the server confirms there's really nothing
      // stored. If the app is offline / the load failed (e.g. a fresh install with an
      // empty cache), saving defaults would later overwrite the real list on the server
      // — that's how the real dish types were replaced and all dishes "disappeared".
      async function serverConfirmsEmpty(baseKey) {
        if (!isOnline()) return false;
        try { const res = await window.storage.get(nsKey(baseKey), true); return !res; } catch (e) { return false; }
      }
      let finalDishTypes = dt;
      if (finalDishTypes === null) {
        finalDishTypes = [
          { id: genId(), name: "מנה עיקרית" },
          { id: genId(), name: "תוספת" },
          { id: genId(), name: "ירקנית" },
        ];
        if (await serverConfirmsEmpty(KEYS.dishTypes)) await saveKey(KEYS.dishTypes, finalDishTypes);
      }
      let finalTaskCategories = tc;
      if (finalTaskCategories === null) {
        finalTaskCategories = [
          { id: genId(), name: "חשמל", icon: "⚡" },
          { id: genId(), name: "אינסטלציה", icon: "🔧" },
          { id: genId(), name: "נגרות", icon: "🪚" },
          { id: genId(), name: "מיזוג", icon: "❄️" },
          { id: genId(), name: "ניקיון", icon: "🧹" },
          { id: genId(), name: "מטבח", icon: "🍳" },
          { id: genId(), name: "כללי", icon: "📋" },
        ];
        if (await serverConfirmsEmpty(KEYS.taskCategories)) await saveKey(KEYS.taskCategories, finalTaskCategories);
      }

      const finalUsers = (orgProfiles || []).map((prof) => ({
        id: prof.id,
        name: prof.display_name || "משתמש",
        phone: prof.phone || "",
        loginEmail: prof.email || "",
        contactEmail: prof.contact_email || "",
        role: prof.role,
        permissions: { ...DEFAULT_PERMISSIONS, ...(prof.permissions || {}) },
      }));

      // Check recurring reminders: if a reminder's scheduled weekday has passed
      // since it last fired, spawn a task + notification for it now.
      let finalTasks = t || [];
      let finalNotifications = n || [];
      let finalReminders = r || [];
      let remindersChanged = false;
      const finalProducts = p || [];

      function mostRecentDateForWeekday(weekday) {
        const now = new Date();
        const diff = (now.getDay() - weekday + 7) % 7;
        const d = new Date(now);
        d.setDate(now.getDate() - diff);
        return isoLocalDate(d);
      }

      finalReminders = finalReminders.map((rem) => {
        if (!rem.active) return rem;
        let triggerDate;
        if (rem.scheduleType === "date") {
          if (!rem.date) return rem;
          const todayIso = isoLocalDate(new Date());
          if (todayIso < rem.date) return rem; // not due yet
          triggerDate = rem.date;
        } else {
          triggerDate = mostRecentDateForWeekday(rem.dayOfWeek);
        }
        if (rem.lastTriggeredDate === triggerDate) return rem;
        const product = finalProducts.find((pp) => pp.id === rem.productId);
        const subject = product ? product.name : rem.categoryId ? `קטגוריה ${rem.categoryId}` : "";
        const title = subject ? `תזכורת הזמנה: ${subject}` : `תזכורת: ${rem.title}`;
        finalTasks = [
          ...finalTasks,
          {
            id: genId(),
            title,
            description: rem.title,
            assignedToId: rem.assignedToId,
            priority: "normal",
            location: "",
            status: "open",
            createdAt: Date.now(),
            createdBy: "תזכורת אוטומטית",
          },
        ];
        finalNotifications = [
          ...finalNotifications,
          { id: genId(), userId: rem.assignedToId, message: title, read: false, createdAt: Date.now() },
        ];
        remindersChanged = true;
        const updated = { ...rem, lastTriggeredDate: triggerDate };
        if (rem.scheduleType === "date") updated.active = false; // one-time: don't fire again
        return updated;
      });

      if (remindersChanged) {
        await saveKey(KEYS.tasks, finalTasks);
        await saveKey(KEYS.notifications, finalNotifications);
        await saveKey(KEYS.reminders, finalReminders);
      }

      const delIds = del || [];
      deletedRef.current = delIds;
      setDeletedTaskIds(delIds);
      setUsers(finalUsers);
      setProducts(finalProducts);
      setTasks(finalTasks.filter((x) => !delIds.includes(x.id)));
      setSettings(s || { supplierPhone: "" });
      setNotifications(finalNotifications);
      setMenuItems(m || []);
      setWeeklyMenu(w || {});
      setReminders(finalReminders);
      setStockLog(sl || []);
      setOrderHistory(oh || []);
      setLocations(finalLocations || []);
      setDishTypes(finalDishTypes || []);
      setTaskCategories(finalTaskCategories || []);
      if (typeof window !== "undefined") window.__taskCats = finalTaskCategories || [];
      setOrderRequests(orq || []);
      setUnitRequests(ur || []);
      setUnitTemplates(ut || {});
      setPersonalPurchases(pp || []);
      setLoaded(true);
    })();
  }, [currentUser?.id]);

  // Safety net: record anything a sync removed, so it can be seen and restored from ניהול.
  async function logRecovery(items, kindLabel) {
    try {
      const log = (await loadKey("recovery-log", [])) || [];
      const add = (items || []).map((it) => ({ id: genId(), kind: kindLabel, at: Date.now(), title: it.title || it.name || "פריט", data: it }));
      const nextLog = [...add, ...log].slice(0, 100);
      await saveKey("recovery-log", nextLog);
    } catch (e) { /* best effort */ }
  }

  useEffect(() => {
    if (!currentUser) return;
    let unsubscribe = () => {};
    const reloadMap = {
      [KEYS.products]: async () => setProducts((await loadKey(KEYS.products, [])) || []),
      [KEYS.tasks]: async () => {
        const server = (await loadKey(KEYS.tasks, [])) || [];
        const del = new Set(deletedRef.current || []);
        // UNION merge: an incoming sync can add or update tasks, but can NEVER drop one.
        // A task we have locally that the server copy is missing is kept (it was either just
        // created, or clobbered by a stale write elsewhere) — this self-heals the vanishing.
        // Real deletions are handled only through the separate deleted-list below.
        setTasks((local) => {
          const byId = new Map();
          server.forEach((t) => byId.set(t.id, t));
          (local || []).forEach((lt) => {
            const st = byId.get(lt.id);
            if (!st) { byId.set(lt.id, lt); return; }
            if ((lt.statusAt || 0) > (st.statusAt || 0)) {
              byId.set(lt.id, { ...st, status: lt.status, completedAt: lt.completedAt, statusAt: lt.statusAt });
            }
          });
          return [...byId.values()].filter((t) => !del.has(t.id));
        });
      },
      "task-deletes": async () => {
        const d = (await loadKey("task-deletes", [])) || [];
        deletedRef.current = d;
        setDeletedTaskIds(d);
        setTasks((local) => (local || []).filter((t) => !d.includes(t.id)));
      },
      [KEYS.settings]: async () => setSettings((await loadKey(KEYS.settings, { supplierPhone: "" })) || { supplierPhone: "" }),
      [KEYS.notifications]: async () => setNotifications((await loadKey(KEYS.notifications, [])) || []),
      [KEYS.menuItems]: async () => setMenuItems((await loadKey(KEYS.menuItems, [])) || []),
      [KEYS.weeklyMenu]: async () => setWeeklyMenu((await loadKey(KEYS.weeklyMenu, {})) || {}),
      [KEYS.savedMenus]: async () => setSavedMenus((await loadKey(KEYS.savedMenus, [])) || []),
      [KEYS.mapRooms]: async () => {
        const server = (await loadKey(KEYS.mapRooms, [])) || [];
        let dels = []; try { dels = (await loadKey("map-deletes", [])) || []; } catch (e) {}
        const delSet = new Set(dels);
        setMapRooms((local) => {
          const byId = new Map();
          server.forEach((r) => { if (r && r.id) byId.set(r.id, r); });
          (local || []).forEach((lr) => { if (lr && lr.id && !byId.has(lr.id)) byId.set(lr.id, lr); });
          return [...byId.values()].filter((r) => !delSet.has(r.id));
        });
      },
      "map-deletes": async () => {
        let dels = []; try { dels = (await loadKey("map-deletes", [])) || []; } catch (e) {}
        const delSet = new Set(dels);
        setMapRooms((local) => (local || []).filter((r) => !delSet.has(r.id)));
      },
      [KEYS.reminders]: async () => setReminders((await loadKey(KEYS.reminders, [])) || []),
      [KEYS.stockLog]: async () => setStockLog((await loadKey(KEYS.stockLog, [])) || []),
      [KEYS.orderHistory]: async () => setOrderHistory((await loadKey(KEYS.orderHistory, [])) || []),
      [KEYS.locations]: async () => {
        const server = (await loadKey(KEYS.locations, [])) || [];
        let dels = []; try { dels = (await loadKey("loc-deletes", [])) || []; } catch (e) {}
        const delSet = new Set(dels);
        setLocations((local) => {
          const byId = new Map();
          server.forEach((l) => { if (l && l.id) byId.set(l.id, l); });
          (local || []).forEach((ll) => { if (ll && ll.id && !byId.has(ll.id)) byId.set(ll.id, ll); });
          return [...byId.values()].filter((l) => !delSet.has(l.id));
        });
      },
      "loc-deletes": async () => {
        let dels = []; try { dels = (await loadKey("loc-deletes", [])) || []; } catch (e) {}
        const delSet = new Set(dels);
        setLocations((local) => (local || []).filter((l) => !delSet.has(l.id)));
      },
      [KEYS.dishTypes]: async () => setDishTypes((await loadKey(KEYS.dishTypes, [])) || []),
      [KEYS.taskCategories]: async () => setTaskCategories((await loadKey(KEYS.taskCategories, [])) || []),
      [KEYS.orderRequests]: async () => setOrderRequests((await loadKey(KEYS.orderRequests, [])) || []),
      [KEYS.unitRequests]: async () => {
        // Merge by request id instead of overwriting, so a realtime reload (even the
        // echo of your own save, or another device) never clobbers in-progress edits.
        // Server wins for a request ONLY if its version is strictly newer than the
        // local one; otherwise the local (just-edited) version is kept.
        const server = (await loadKey(KEYS.unitRequests, [])) || [];
        const ts = (r) => Number(r && (r.updatedAt || r.fulfilledAt || r.submittedAt || r.createdAt)) || 0;
        const local = unitRequestsRef.current || [];
        const byId = new Map();
        local.forEach((r) => { if (r && r.id) byId.set(r.id, r); });
        server.forEach((r) => {
          if (!r || !r.id) return;
          const cur = byId.get(r.id);
          if (!cur || ts(r) > ts(cur)) byId.set(r.id, r);
        });
        const merged = [...byId.values()];
        unitRequestsRef.current = merged; // keep the live ref authoritative for the next edit
        setUnitRequests(merged);
      },
      [KEYS.unitTemplates]: async () => setUnitTemplates((await loadKey(KEYS.unitTemplates, {})) || {}),
      [KEYS.personalPurchases]: async () => setPersonalPurchases((await loadKey(KEYS.personalPurchases, [])) || []),
      [KEYS.repairShopping]: async () => setRepairShopping((await loadKey(KEYS.repairShopping, [])) || []),
      [DORM_KEYS.rooms]: async () => setDormSignal((n) => n + 1),
      [DORM_KEYS.students]: async () => setDormSignal((n) => n + 1),
      [DORM_KEYS.deletes]: async () => setDormSignal((n) => n + 1),
    };
    window.auth.subscribeToOrgChanges((payload) => {
      const rawKey = payload.new?.key || payload.old?.key;
      if (!rawKey) return;
      const org = getActiveOrg();
      let baseKey;
      if (!org) {
        baseKey = rawKey;
      } else if (rawKey.startsWith(org + ORG_SEP)) {
        baseKey = rawKey.slice((org + ORG_SEP).length);
      } else {
        // A change belonging to a different org (or a legacy un-namespaced row).
        return;
      }
      const reloader = reloadMap[baseKey];
      if (reloader) reloader();
    })
      .then((fn) => {
        unsubscribe = fn;
      })
      .catch((e) => {
        // No network: realtime just isn't available. The app keeps working from
        // the local cache and will re-subscribe on the next load.
        console.error("realtime subscribe failed", e);
      });
    // also refresh the team member list occasionally isn't covered by kv_store changes
    // (profiles table changes aren't part of this subscription), so no action needed there.
    return () => unsubscribe();
  }, [currentUser?.id]);

  useEffect(() => {
    if (!loaded || !currentUser || locked) return;
    if (isBiometricEnabled() || hasPromptedBiometric()) return;
    isBiometricSupported().then((supported) => {
      if (supported) setBiometricPrompt(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, currentUser?.id]);

  /* Fire an OS notification for any notification that newly appears for me.
     The first pass only seeds the baseline, so existing/old items stay quiet.
     If Web Push is active on this device, the service worker already shows these
     as OS notifications - so we only fire a LOCAL one as a fallback when push is
     off here, otherwise every alert would show up twice. */
  useEffect(() => {
    if (!loaded || !currentUser) return;
    const mine = notifications.filter((n) => n.userId === currentUser.id);

    if (seenNotifIdsRef.current === null) {
      seenNotifIdsRef.current = new Set(mine.map((n) => n.id));
      return;
    }

    const fresh = mine.filter((n) => !seenNotifIdsRef.current.has(n.id));
    fresh.forEach((n) => seenNotifIdsRef.current.add(n.id));
    if (fresh.length === 0) return;

    (async () => {
      let pushOn = false;
      try { pushOn = window.auth?.isPushRegistered ? await window.auth.isPushRegistered() : false; } catch (e) {}
      if (pushOn) return; // the service worker's push notification already covers these

      fresh.forEach((n) => {
        if (n.read) return;
        const link = n.link || {};
        const org = getActiveOrg();
        const extra = link.taskId
          ? {
              url: "/?tab=tasks&taskId=" + encodeURIComponent(link.taskId) + (org ? "&org=" + encodeURIComponent(org) : ""),
              actions: [{ action: "done", title: "✓ בוצע" }],
            }
          : undefined;
        showOsNotification("משימה חדשה 📋", n.message, n.id, extra);
      });
    })();
  }, [notifications, loaded, currentUser?.id]);

  /* Offer to turn on notifications once, after the biometric prompt is out of the way. */
  useEffect(() => {
    if (!loaded || !currentUser || locked || biometricPrompt) return;
    if (!notificationsSupported()) return;
    if (notificationPermission() !== "default") return;
    if (hasPromptedNotifications()) return;
    setNotifBanner(true);
  }, [loaded, currentUser?.id, locked, biometricPrompt]);

  /* Push endpoints can silently expire (browser update, long inactivity). Re-registering
     on every load is cheap - it upserts on the same endpoint - and keeps delivery alive. */
  useEffect(() => {
    if (!loaded || !currentUser || locked) return;
    if (!notificationsSupported() || notificationPermission() !== "granted") return;
    (async () => {
      try {
        if (window.auth?.registerPush) await window.auth.registerPush();
      } catch (e) {
        console.error("push re-registration failed", e);
      }
    })();
  }, [loaded, currentUser?.id, locked]);

  /* Terms approval: every user approves the current TERMS_VERSION once. A fresh signup
     already ticked the box, so that approval is recorded silently on first entry. */
  useEffect(() => {
    if (!loaded || !currentUser?.id) return;
    let cancelled = false;
    (async () => {
      const uid = currentUser.id;
      try { if (localStorage.getItem(termsLocalKey(uid)) === TERMS_VERSION) { setTermsOk(true); return; } } catch (e) {}
      let all = {};
      try { all = (await loadKey("terms-acceptances", {})) || {}; } catch (e) {}
      if (cancelled) return;
      if (all[uid]?.version === TERMS_VERSION) {
        try { localStorage.setItem(termsLocalKey(uid), TERMS_VERSION); } catch (e) {}
        setTermsOk(true);
        return;
      }
      let pending = null;
      try { pending = JSON.parse(localStorage.getItem(TERMS_PENDING_KEY) || "null"); } catch (e) {}
      if (pending?.version === TERMS_VERSION) {
        await recordTermsAcceptance(pending.at);
        try { localStorage.removeItem(TERMS_PENDING_KEY); } catch (e) {}
        return;
      }
      setTermsOk(false);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, currentUser?.id]);
  async function recordTermsAcceptance(at) {
    const uid = currentUser?.id;
    if (!uid) return;
    let all = {};
    try { all = (await loadKey("terms-acceptances", {})) || {}; } catch (e) {}
    const next = { ...all, [uid]: { version: TERMS_VERSION, at: at || Date.now(), name: currentUser?.name || "" } };
    try { await saveKey("terms-acceptances", next); } catch (e) {}
    try { localStorage.setItem(termsLocalKey(uid), TERMS_VERSION); } catch (e) {}
    setTermsOk(true);
  }

  const followUpRunRef = useRef(false);
  /* Follow-up reminders. Whichever device is open when one comes due fires it, and
     stamps followUpFiredAt so it never fires twice. Checked on load and every 5 min. */
  useEffect(() => {
    if (!loaded || !currentUser) return;

    const isDue = (t, now) => t.followUpAt && !t.followUpFiredAt && t.followUpAt <= now && t.status !== "done";
    async function freshList() {
      try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) return latest; } catch (e) {}
      return tasksLatestRef.current || tasks;
    }
    async function checkFollowUps() {
      // One run at a time on this device.
      if (followUpRunRef.current) return;
      followUpRunRef.current = true;
      try { await runFollowUps(); } finally { followUpRunRef.current = false; }
    }
    async function runFollowUps() {
      // Read the freshest list from the server first, so a stale list is never re-saved.
      let base = await freshList();
      if (!base.some((t) => isDue(t, Date.now()))) return;

      // Several devices (phones, office PC, kiosk) are open at once and all wake up on
      // the same minute. Each one waits a random moment, re-reads, stamps its own claim
      // id, then re-reads again: only the device whose claim survived sends — so every
      // reminder is sent exactly once.
      await new Promise((r) => setTimeout(r, 500 + Math.random() * 6000));
      base = await freshList();
      const now = Date.now();
      const claimable = base.filter((t) => isDue(t, now));
      if (claimable.length === 0) return;
      const claim = `${currentUser.id}-${Math.random().toString(36).slice(2, 10)}`;
      const ids = new Set(claimable.map((t) => t.id));
      await persistTasks(base.map((t) => (ids.has(t.id) ? { ...t, followUpFiredAt: now, followUpFiredBy: claim } : t)));
      await new Promise((r) => setTimeout(r, 2500));
      const after = await freshList();
      const due = after.filter((t) => ids.has(t.id) && t.followUpFiredBy === claim);
      if (due.length === 0) return;

      for (const t of due) {
        const orderRem = isOrderReminder(t);
        const msg = orderRem ? `🔔 תזכורת הזמנה: ${t.title.replace(/^🛒 /, "")}` : `⏰ תזכורת: ${t.title}`;
        const link = orderRem ? { tab: "order", orderMode: "reminders" } : { tab: "tasks", taskId: t.id };
        // Deliver to the assignee, or the creator if nobody is assigned. Uses the
        // low-level delivery so a reminder you set for yourself still reaches you.
        // Order reminders also go to every manager (auto ones are created by whoever synced the menu).
        const recipients = new Set([t.assignedToId || t.createdById].filter(Boolean));
        if (orderRem) (users || []).filter((u) => isManager(u)).forEach((u) => recipients.add(u.id));
        for (const uid of recipients) {
          await deliverNotification(uid, msg, link);
        }
      }
    }

    checkFollowUps();
    const interval = setInterval(checkFollowUps, 5 * 60 * 1000);
    // Also wake up exactly when the next reminder is due, so it fires on the minute
    // instead of up to 5 minutes late.
    const nowMs = Date.now();
    const nextDue = (tasks || [])
      .filter((t) => t.followUpAt && !t.followUpFiredAt && t.status !== "done" && t.followUpAt > nowMs)
      .reduce((min, t) => Math.min(min, t.followUpAt), Infinity);
    let exactTimer = null;
    if (nextDue !== Infinity && nextDue - nowMs < 6 * 60 * 60 * 1000) {
      exactTimer = setTimeout(() => { checkFollowUps(); setReminderTick((n) => n + 1); }, nextDue - nowMs + 1000);
    }
    return () => { clearInterval(interval); if (exactTimer) clearTimeout(exactTimer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, currentUser?.id, tasks]);

  // ---- Order reminders: separate from tasks + pop up on screen at their time ----
  const [reminderTick, setReminderTick] = useState(0); // bumps when a reminder comes due
  const [orderModeSignal, setOrderModeSignal] = useState(null); // { mode, n } → OrderTab opens that mode
  const [hiddenOrderPops, setHiddenOrderPops] = useState(() => {
    try { return JSON.parse(localStorage.getItem("order-rem-hidden") || "{}") || {}; } catch (e) { return {}; }
  });
  function hideOrderPop(id) {
    const next = { ...hiddenOrderPops, [id]: Date.now() };
    // keep the list small: forget entries older than 14 days
    Object.keys(next).forEach((k) => { if (Date.now() - next[k] > 14 * 864e5) delete next[k]; });
    setHiddenOrderPops(next);
    try { localStorage.setItem("order-rem-hidden", JSON.stringify(next)); } catch (e) {}
  }
  useEffect(() => {
    // Re-check once a minute so a popup appears on time even with no other activity.
    const t = setInterval(() => setReminderTick((n) => n + 1), 60 * 1000);
    return () => clearInterval(t);
  }, []);
  const tasksLatestRef = useRef(tasks);
  tasksLatestRef.current = tasks;
  const viewTasks = (tasks || []).filter((t) => !isOrderReminder(t));
  // Screens that only see regular tasks save through this, so the hidden order
  // reminders are never dropped from the shared list.
  async function persistViewTasks(next) {
    const ids = new Set((next || []).map((t) => t.id));
    const keep = (tasksLatestRef.current || []).filter((t) => isOrderReminder(t) && !ids.has(t.id));
    await persistTasks([...(next || []), ...keep]);
  }
  const dueOrderPops = (() => {
    void reminderTick;
    if (!currentUser) return [];
    const now = Date.now();
    return (tasks || []).filter((t) =>
      isOrderReminder(t) && t.status !== "done" && t.followUpAt && t.followUpAt <= now &&
      now - t.followUpAt < 3 * 864e5 && !hiddenOrderPops[`${t.id}|${t.followUpAt}`] &&
      (isManager(currentUser) || t.createdById === currentUser.id || t.assignedToId === currentUser.id)
    ).sort((a, b) => a.followUpAt - b.followUpAt);
  })();
  async function orderPopDone(t) {
    let base = tasksLatestRef.current || [];
    try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) base = latest; } catch (e) {}
    await persistTasks(base.map((x) => (x.id === t.id ? { ...x, status: "done", completedAt: Date.now() } : x)));
    showToast("סומן כהוזמן ✓");
  }
  async function orderPopSnooze(t, ms) {
    let base = tasksLatestRef.current || [];
    try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) base = latest; } catch (e) {}
    const at = Date.now() + ms;
    await persistTasks(base.map((x) => (x.id === t.id ? { ...x, followUpAt: at, followUpFiredAt: null } : x)));
    showToast(`התזכורת תקפוץ שוב ב-${new Date(at).toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" })}`);
  }
  const orderPopup = dueOrderPops.length > 0 ? (() => {
    const t = dueOrderPops[0];
    return (
      <div className="fixed inset-0 flex items-center justify-center p-4" style={{ background: "rgba(35,31,61,0.55)", zIndex: 9000 }} dir="rtl">
        <div className="w-full wh-body" style={{ maxWidth: 420, background: C.paper, borderRadius: 24, padding: 18, boxShadow: "0 12px 40px rgba(0,0,0,0.3)" }}>
          <div className="text-xs font-bold mb-1" style={{ color: C.accent }}>
            🔔 תזכורת הזמנה{dueOrderPops.length > 1 ? ` · עוד ${dueOrderPops.length - 1}` : ""}
          </div>
          <div className="wh-display font-black text-lg mb-1" style={{ color: C.ink }}>{t.title.replace(/^🛒 /, "")}</div>
          <div className="text-xs mb-4" style={{ color: C.steel }}>
            נקבע ל-{new Date(t.followUpAt).toLocaleString("he-IL", { weekday: "long", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" })}
          </div>
          <div className="flex flex-col gap-2">
            <button onClick={() => orderPopDone(t)} className="w-full py-3 rounded-2xl font-bold" style={{ background: C.sage, color: "#fff" }}>✓ הוזמן</button>
            <div className="flex gap-2">
              <button onClick={() => orderPopSnooze(t, 60 * 60 * 1000)} className="flex-1 py-2 rounded-2xl text-sm font-bold" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>⏰ עוד שעה</button>
              <button onClick={() => orderPopSnooze(t, 3 * 60 * 60 * 1000)} className="flex-1 py-2 rounded-2xl text-sm font-bold" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>⏰ עוד 3 שעות</button>
            </div>
            <div className="flex gap-2">
              <button onClick={() => { hideOrderPop(`${t.id}|${t.followUpAt}`); setOrderModeSignal({ mode: "reminders", n: Date.now() }); setTab("order"); }} className="flex-1 py-2 rounded-2xl text-sm font-bold" style={{ background: C.brand, color: "#fff" }}>📋 לתזכורות ההזמנה</button>
              <button onClick={() => hideOrderPop(`${t.id}|${t.followUpAt}`)} className="px-4 py-2 rounded-2xl text-sm font-bold" style={{ background: C.kraft, color: C.steel }}>סגור</button>
            </div>
          </div>
        </div>
      </div>
    );
  })() : null;

  // Reading = marking as read: while the bell panel is open, clear the unread
  // flag for this user's notifications after a moment, so the badge count clears.
  useEffect(() => {
    if (!showNotifications) return;
    const hasUnread = notifications.some((n) => n.userId === currentUser?.id && !n.read);
    if (!hasUnread) return;
    const t = setTimeout(() => {
      persistNotifications((notificationsRef.current || []).map((n) => (n.userId === currentUser?.id ? { ...n, read: true } : n)));
    }, 800);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showNotifications]);

  /* Tapping a notification takes you to whatever it's about, marks it read,
     and closes the panel. Older notifications have no link - they just get marked read. */
  async function openNotification(n) {
    const next = (notificationsRef.current || []).map((x) => (x.id === n.id ? { ...x, read: true } : x));
    await persistNotifications(next);
    setShowNotifications(false);

    if (!n.link) return;
    const { tab: target, section, taskId, requestId, orderMode } = n.link;

    if (orderMode) setOrderModeSignal({ mode: orderMode, n: Date.now() });
    if (target === "shopping") { setShowShopping(true); return; }
    if (section) setAdminSection(section);
    if (requestId) setFocusUnitReqId(requestId);
    if (taskId) setFocusTaskId(taskId);
    if (target) setTab(target);
  }

  async function deleteNotification(n) {
    await persistNotifications((notificationsRef.current || []).filter((x) => x.id !== n.id));
  }
  function tomorrowAt(h, m) {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(h, m, 0, 0);
    return d.getTime();
  }
  function timeToTs(hhmm) {
    const [h, m] = hhmm.split(":").map(Number);
    const d = new Date();
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  async function snoozeNotification(n, untilTs) {
    await persistNotifications((notificationsRef.current || []).map((x) => (x.id === n.id ? { ...x, snoozedUntil: untilTs, read: false } : x)));
    setSnoozeTarget(null);
    setSnoozeTime("");
  }

  function showToast(msg) {
    setToast(msg);
    setTimeout(() => setToast(""), 2200);
  }

  async function persistProducts(next) {
    setProducts(next);
    await saveKey(KEYS.products, next);
  }

  // Self-heal duplicate/empty product ids. When two products share an id (a data
  // error from importing/duplicating), quantity tracking keys collide: editing one
  // product changes another, and inputs lose focus (needing a double tap). Reassign
  // fresh ids to the duplicates once, so each product is addressed independently.
  const idHealRef = useRef(false);
  useEffect(() => {
    if (!loaded || idHealRef.current) return;
    if (!Array.isArray(products) || products.length === 0) return;
    const seen = new Set();
    let changed = false;
    const fixed = products.map((p) => {
      if (!p || !p.id || seen.has(p.id)) {
        changed = true;
        const nid = genId();
        seen.add(nid);
        return { ...p, id: nid };
      }
      seen.add(p.id);
      return p;
    });
    if (changed) {
      idHealRef.current = true;
      persistProducts(fixed);
    }
  }, [loaded, products]);
  async function updateUserProfile(id, fields) {
    await window.auth.updateProfile(id, fields);
    setUsers((cur) =>
      cur.map((u) =>
        u.id === id
          ? {
              ...u,
              ...fields,
              name: fields.display_name ?? u.name,
              contactEmail: fields.contact_email ?? u.contactEmail,
            }
          : u
      )
    );
  }
  async function deleteUserProfile(id) {
    await window.auth.deleteProfile(id);
    setUsers((cur) => cur.filter((u) => u.id !== id));
  }
  // The only way to truly remove a task: record it in the shared deleted-list (so the union
  // merge won't resurrect it) AND drop it from the task list. Reads latest of both first.
  async function deleteTasksById(ids) {
    const idArr = Array.isArray(ids) ? ids : [ids];
    let dels = [];
    try { dels = (await loadKey("task-deletes", [])) || []; } catch (e) {}
    const nextDels = Array.from(new Set([...dels, ...idArr])).slice(-1000);
    await saveKey("task-deletes", nextDels);
    deletedRef.current = nextDels;
    setDeletedTaskIds(nextDels);
    let base = tasks;
    try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) base = latest; } catch (e) {}
    await persistTasks(base.filter((t) => !idArr.includes(t.id)));
  }

  async function persistTasks(next) {
    const numbered = numberTasks(next);
    setTasks(numbered);
    await saveKey(KEYS.tasks, numbered);
  }

  // Auto-delete the photo of a task 5 days after it was closed. Runs once per app load,
  // for managers only (so two devices don't race on the shared task list). The file is
  // removed from Storage first; the task keeps its text, only the photo link is cleared.
  const imgCleanupRef = useRef(false);
  useEffect(() => {
    if (!loaded || imgCleanupRef.current || !isManager(currentUser)) return;
    if (!Array.isArray(tasks) || tasks.length === 0) return;
    const DAY5 = 5 * 24 * 60 * 60 * 1000;
    const isExpired = (t) => t && t.status === "done" && t.imageData && t.completedAt && Date.now() - t.completedAt > DAY5;
    if (!tasks.some(isExpired)) return;
    imgCleanupRef.current = true;
    (async () => {
      try {
        let base = tasks;
        try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) base = latest; } catch (e) {}
        const expired = base.filter(isExpired);
        if (!expired.length) return;
        const expiredIds = new Set(expired.map((t) => t.id));
        // Never delete a file that an open task or a location still uses.
        const stillUsed = new Set();
        base.filter((t) => t && !expiredIds.has(t.id)).forEach((t) => { if (t.imageData) stillUsed.add(t.imageData); (t.moreImages || []).forEach((u) => stillUsed.add(u)); });
        (locations || []).forEach((l) => { if (l && l.imageData) stillUsed.add(l.imageData); });
        const cleared = new Set();
        for (const t of expired) {
          // Main photo + any extra photos; the task is cleared only once all of them are gone.
          const urls = [t.imageData, ...(t.moreImages || [])].filter(Boolean).map(String);
          let allOk = true;
          for (const url of urls) {
            try {
              if (url.startsWith("data:") || stillUsed.has(url)) continue;
              if (!(window.storage && window.storage.deleteImage && (await window.storage.deleteImage(url)))) allOk = false;
            } catch (e) { allOk = false; console.error("task image delete failed", e); }
          }
          if (allOk) cleared.add(t.id);
        }
        if (!cleared.size) return;
        await persistTasks(base.map((t) => (cleared.has(t.id) ? { ...t, imageData: null, moreImages: [], imageDeletedAt: Date.now() } : t)));
      } catch (e) { console.error("task image cleanup failed", e); }
    })();
  }, [loaded, tasks, currentUser]);
  async function persistSettings(next) {
    setSettings(next);
    await saveKey(KEYS.settings, next);
  }
  async function persistNotifications(next) {
    // Keep the shared list small: unread and snoozed ones always stay; read ones are dropped
    // after 14 days; and never more than 600 in total (the whole list is re-saved on every change).
    const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    next = (next || []).filter((n) => n && (!n.read || n.snoozedUntil || now - (n.createdAt || now) < KEEP_MS)).slice(-600);
    notificationsRef.current = next;
    setNotifications(next);
    await saveKey(KEYS.notifications, next);
  }
  async function persistMenuItems(next) {
    setMenuItems(next);
    await saveKey(KEYS.menuItems, next);
  }
  async function persistWeeklyMenu(next) {
    setWeeklyMenu(next);
    await saveKey(KEYS.weeklyMenu, next);
  }
  async function persistSavedMenus(next) {
    setSavedMenus(next);
    await saveKey(KEYS.savedMenus, next);
  }
  const [mapRooms, setMapRooms] = useState([]);
  async function persistMapRooms(next) {
    setMapRooms(next);
    // Union with the freshest server copy so this write can't drop rooms another device
    // added. Items this device explicitly deleted are tracked in a tombstone list.
    let merged = next;
    try {
      const fresh = await loadListFresh(KEYS.mapRooms);
      let dels = [];
      try { dels = (await loadKey("map-deletes", [])) || []; } catch (e) {}
      const delSet = new Set(dels);
      if (Array.isArray(fresh)) {
        const nextIds = new Set(next.map((r) => r.id));
        const extra = fresh.filter((r) => r.id && !nextIds.has(r.id) && !delSet.has(r.id));
        merged = [...next, ...extra];
      }
      merged = merged.filter((r) => !delSet.has(r.id));
    } catch (e) {}
    setMapRooms(merged);
    await saveKey(KEYS.mapRooms, merged);
  }
  async function deleteMapRoomById(id) {
    let dels = [];
    try { dels = (await loadKey("map-deletes", [])) || []; } catch (e) {}
    const nextDels = Array.from(new Set([...dels, id])).slice(-2000);
    await saveKey("map-deletes", nextDels);
    const fresh = (await loadListFresh(KEYS.mapRooms)) || mapRooms || [];
    const merged = fresh.filter((r) => r.id !== id);
    setMapRooms(merged);
    await saveKey(KEYS.mapRooms, merged);
  }
  useEffect(() => {
    if (!currentUser) return;
    loadKey(KEYS.mapRooms, []).then((v) => setMapRooms(Array.isArray(v) ? v : [])).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser?.id]);

  // Keep the Institution Map in sync with the Places list (ניהול ← מקומות): every place
  // automatically becomes a room in the map, and a place removed is removed from the map.
  // Only rooms auto-created from a place (fromLocation) are touched — manually-added rooms stay.
  useEffect(() => {
    if (!loaded || !currentUser || !isManager(currentUser)) return;
    if (!Array.isArray(locations) || !Array.isArray(mapRooms)) return;
    const locByKey = new Map(locations.filter((l) => l && l.name).map((l) => [`${l.group || "כללי"}|${l.name}`, l]));
    const roomByKey = new Map();
    (mapRooms || []).forEach((r) => roomByKey.set(`${r.building || "כללי"}|${r.label}`, r));

    // ADD ONLY: a new place becomes a room in the map. Deleting a place does NOT remove
    // its room (so rooms with open tasks/status aren't lost) — remove rooms manually.
    const toAdd = [];
    locByKey.forEach((l, key) => {
      if (!roomByKey.has(key)) toAdd.push({ id: genId(), building: l.group || "כללי", label: l.name, fromLocation: true });
    });
    if (toAdd.length === 0) return;
    (async () => {
      const base = (await loadListFresh(KEYS.mapRooms)) || mapRooms || [];
      const have = new Set(base.map((r) => `${r.building || "כללי"}|${r.label}`));
      const stillToAdd = toAdd.filter((r) => !have.has(`${r.building || "כללי"}|${r.label}`));
      if (stillToAdd.length > 0) await persistMapRooms([...base, ...stillToAdd]);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, currentUser?.id, locations, mapRooms]);

  // ---- Full backup / restore ----
  const [backupOpen, setBackupOpen] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  async function exportBackup() {
    setBackupBusy(true);
    try {
      const data = {};
      for (const k of Object.values(KEYS)) {
        try {
          const v = await loadKey(k, null);
          if (v !== null && v !== undefined) data[k] = v;
        } catch (e) {}
      }
      const payload = { app: "kitchen", version: 1, exportedAt: new Date().toISOString(), data };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
      a.href = url;
      a.download = `גיבוי-משק-חכם-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      showToast("הגיבוי הורד למכשיר");
    } catch (e) {
      showToast("שגיאה ביצירת הגיבוי");
    }
    setBackupBusy(false);
  }
  async function importBackup(file, mode) {
    if (!file) return;
    setBackupBusy(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const data = parsed && parsed.data ? parsed.data : parsed;
      const keys = Object.keys(data || {});
      if (keys.length === 0) { showToast("קובץ הגיבוי ריק או לא תקין"); setBackupBusy(false); return; }
      if (mode === "merge") {
        if (!window.confirm("להשלים מהגיבוי רק את מה שחסר?\n\nשום דבר קיים לא יימחק ולא ישתנה – יתווספו רק פריטים שלא קיימים עכשיו.")) { setBackupBusy(false); return; }
        const { total } = await mergeRestoreData(data);
        if (total === 0) { showToast("לא נמצא מה להשלים – הכול כבר קיים"); setBackupBusy(false); return; }
        showToast(`הושלמו ${total} פריטים מהגיבוי - טוען מחדש...`);
        setTimeout(() => window.location.reload(), 1200);
        return;
      }
      if (!window.confirm(`לשחזר ${keys.length} סוגי נתונים מהגיבוי?\n\nזה ידרוס את הנתונים הנוכחיים במערכת בנתונים מהקובץ. מומלץ להוריד גיבוי עדכני קודם.`)) { setBackupBusy(false); return; }
      for (const k of keys) {
        try { await saveKey(k, data[k]); } catch (e) {}
      }
      showToast("השחזור הושלם - טוען מחדש...");
      setTimeout(() => window.location.reload(), 1200);
    } catch (e) {
      showToast("קובץ הגיבוי לא תקין");
      setBackupBusy(false);
    }
  }
  useEffect(() => {
    if (!currentUser) return;
    loadKey(KEYS.savedMenus, []).then((v) => setSavedMenus(Array.isArray(v) ? v : [])).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser?.id]);
  async function persistReminders(next) {
    setReminders(next);
    await saveKey(KEYS.reminders, next);
  }
  async function persistStockLog(next) {
    setStockLog(next);
    await saveKey(KEYS.stockLog, next);
  }
  async function persistOrderHistory(next) {
    setOrderHistory(next);
    await saveKey(KEYS.orderHistory, next);
  }
  async function recordOrder(entry) {
    // Keep the last 300 orders - plenty of history without bloating storage.
    const next = [{ id: genId(), createdAt: Date.now(), ...entry }, ...orderHistory].slice(0, 300);
    await persistOrderHistory(next);
    showToast("✓ נשמר בהיסטוריית הזמנות");
  }
  async function deleteOrderHistoryEntry(id) {
    await persistOrderHistory(orderHistory.filter((o) => o.id !== id));
    showToast("ההזמנה נמחקה מההיסטוריה");
  }
  async function logStockChange(productId, delta, userName) {
    if (!delta) return;
    const next = [...stockLog, { id: genId(), productId, delta, userName, timestamp: Date.now() }];
    await persistStockLog(next);
  }
  async function persistLocations(next) {
    setLocations(next);
    let merged = next;
    try {
      const fresh = await loadListFresh(KEYS.locations);
      let dels = [];
      try { dels = (await loadKey("loc-deletes", [])) || []; } catch (e) {}
      const delSet = new Set(dels);
      if (Array.isArray(fresh)) {
        const nextIds = new Set(next.map((l) => l.id));
        const extra = fresh.filter((l) => l.id && !nextIds.has(l.id) && !delSet.has(l.id));
        merged = [...next, ...extra];
      }
      merged = merged.filter((l) => !delSet.has(l.id));
    } catch (e) {}
    setLocations(merged);
    await saveKey(KEYS.locations, merged);
  }
  async function deleteLocationById(id) {
    let dels = [];
    try { dels = (await loadKey("loc-deletes", [])) || []; } catch (e) {}
    const nextDels = Array.from(new Set([...dels, id])).slice(-2000);
    await saveKey("loc-deletes", nextDels);
    const fresh = (await loadListFresh(KEYS.locations)) || locations || [];
    const merged = fresh.filter((l) => l.id !== id);
    setLocations(merged);
    await saveKey(KEYS.locations, merged);
  }
  async function persistDishTypes(next) {
    setDishTypes(next);
    await saveKey(KEYS.dishTypes, next);
  }
  async function persistTaskCategories(next) {
    setTaskCategories(next);
    await saveKey(KEYS.taskCategories, next);
  }

  async function persistUnitRequests(next) {
    // Supports a functional updater: next(latestList) => newList. Using the live ref
    // (not a possibly-stale closure) means rapid successive edits each build on the
    // freshest list, so changing one item never drops another.
    const resolved = typeof next === "function" ? next(unitRequestsRef.current || []) : next;
    unitRequestsRef.current = resolved;
    setUnitRequests(resolved);
    await saveKey(KEYS.unitRequests, resolved);
  }
  async function persistUnitTemplates(next) {
    setUnitTemplates(next);
    await saveKey(KEYS.unitTemplates, next);
  }
  /* Repair shopping list: change it through a function applied to the FRESHEST server
     copy, so two workers reporting at the same time never overwrite each other. */
  async function updateRepairShopping(fn) {
    let base = repairShopping;
    try { const latest = await loadKeyFresh(KEYS.repairShopping, null); if (Array.isArray(latest)) base = latest; } catch (e) {}
    const next = fn(base || []).slice(0, 500);
    setRepairShopping(next);
    await saveKey(KEYS.repairShopping, next);
  }
  async function addRepairShoppingItem(item) {
    const entry = {
      id: genId(),
      name: String(item.name || "").trim(),
      qty: String(item.qty || "").trim(),
      note: String(item.note || "").trim(),
      taskId: item.taskId || "",
      taskTitle: item.taskTitle || "",
      taskNum: item.taskNum || null,
      location: item.location || "",
      byId: currentUser?.id || "",
      byName: currentUser?.name || "",
      createdAt: Date.now(),
      status: "open",
    };
    if (!entry.name) return null;
    await updateRepairShopping((list) => [entry, ...list]);
    const where = entry.taskTitle ? ` (משימה: ${entry.taskTitle})` : "";
    await notifyManagers(`🛒 ${entry.byName || "עובד"} דיווח שצריך לקנות: ${entry.name}${entry.qty ? ` ×${entry.qty}` : ""}${where}`, { tab: "shopping" });
    return entry;
  }

  async function persistPersonalPurchases(next) {
    setPersonalPurchases(next);
    await saveKey(KEYS.personalPurchases, next);
  }
  async function persistOrderRequests(next) {
    setOrderRequests(next);
    await saveKey(KEYS.orderRequests, next);
  }
  /** Notify every manager in the org (used when a supervisor submits an order request). */
  /* Two layers on purpose:
     1. The in-app notification (kv_store + realtime) - the source of truth.
     2. A real Web Push - the only thing that reaches a phone whose app is CLOSED.
     Push is best-effort: if the Edge Function is down or we're offline, the in-app
     notification still lands, and the OS notification fires next time the app opens. */
  async function pushTo(userIds, title, body, link) {
    try {
      if (!window.auth?.sendPush) return;
      const ids = userIds.filter(Boolean);
      if (ids.length === 0) return;
      let url = "/";
      if (link) {
        const p = new URLSearchParams();
        if (link.tab) p.set("tab", link.tab);
        if (link.section) p.set("section", link.section);
        if (link.orderMode) p.set("orderMode", link.orderMode);
        if (link.requestId) p.set("requestId", link.requestId);
        if (link.taskId) {
          p.set("taskId", link.taskId);
          const org = getActiveOrg();
          if (org) p.set("org", org);
        }
        const qs = p.toString();
        if (qs) url = "/?" + qs;
      }
      await window.auth.sendPush({ userIds: ids, title, body, url });
    } catch (e) {
      console.error("push send failed (in-app notification still delivered)", e);
    }
  }

  // Add notifications without losing others: start from the freshest server copy (another device may
  // have added or changed some), keep anything of ours that hasn't reached the server yet, then append.
  // Calls are queued one after another: most callers don't await, so two at once would otherwise both
  // start from the same list and the second would overwrite the first.
  const notifQueueRef = useRef(Promise.resolve());
  function appendNotifications(items) {
    const run = notifQueueRef.current.then(async () => {
      let base = notificationsRef.current || [];
      try {
        const fresh = await loadKey(KEYS.notifications, []);
        if (Array.isArray(fresh)) {
          const freshIds = new Set(fresh.map((n) => n && n.id));
          const justNow = Date.now() - 60000;
          base = [...fresh, ...base.filter((n) => n && !freshIds.has(n.id) && (n.createdAt || 0) > justNow)];
        }
      } catch (e) {}
      await persistNotifications([...base, ...items]);
    });
    notifQueueRef.current = run.catch(() => {});
    return run;
  }

  async function notifyManagers(message, link) {
    const managers = users.filter((u) => u.role === "manager" && u.id !== currentUser?.id);
    if (managers.length === 0) return;
    await appendNotifications(
      managers.map((u) => ({ id: genId(), userId: u.id, message, link, read: false, createdAt: Date.now() }))
    );
    pushTo(managers.map((u) => u.id), "ישיבוס", message, link);
  }
  /* `link` tells the notification bell where to jump when tapped, e.g.
     { tab: "tasks", taskId } or { tab: "admin", section: "unitrequests" }. */
  // Low-level delivery: records the in-app notification and sends the push. Used by
  // scheduled reminders, which must reach everyone — including the person who set them.
  async function deliverNotification(userId, message, link) {
    if (!userId) return;
    await appendNotifications([{ id: genId(), userId, message, link, read: false, createdAt: Date.now() }]);
    pushTo([userId], "ישיבוס", message, link);
  }
  async function notifyUser(userId, message, link) {
    // Never notify the person performing the action — no self-pop on your own task.
    if (!userId || userId === currentUser?.id) return;
    await deliverNotification(userId, message, link);
  }

  const lowStock = products.filter((p) => Number(p.quantity) <= Number(p.threshold));
  const myOpenTasks = currentUser
    ? tasks.filter((t) => t.assignedToId === currentUser.id && t.status !== "done")
    : [];
  const myNotifications = currentUser
    ? notifications.filter((n) => n.userId === currentUser.id && (!n.snoozedUntil || n.snoozedUntil <= Date.now())).sort((a, b) => b.createdAt - a.createdAt)
    : [];
  const unreadCount = myNotifications.filter((n) => !n.read).length;
  const pendingRequestCount = (orderRequests || []).filter((r) => r.status === "pending").length;

  if (!splashDone) {
    return <SplashScreen />;
  }

  if (passwordRecovery) {
    return <SetNewPasswordScreen onDone={() => setPasswordRecovery(false)} />;
  }

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: C.paper }}>
        <p className="wh-body" style={{ color: C.steel }}>טוען...</p>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <AuthGate
        onAuthed={async () => {
          const profile = await window.auth.getMyProfile();
          if (profile) setAuthProfile(profile);
        }}
      />
    );
  }

  if (!loaded) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: C.paper }}>
        <p className="wh-body" style={{ color: C.steel }}>טוען...</p>
      </div>
    );
  }

  if (locked) {
    return (
      <LockScreen
        onUnlock={() => setLocked(false)}
        onUseLogout={async () => {
          disableBiometric();
          await window.auth.signOut();
          setAuthProfile(null);
          setLocked(false);
        }}
      />
    );
  }

  if (termsOk === false) {
    return (
      <TermsAcceptScreen
        onAccept={() => recordTermsAcceptance()}
        onLogout={async () => {
          await window.auth.signOut();
          setAuthProfile(null);
          setTermsOk(null);
        }}
      />
    );
  }

  const kioskParam =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("kiosk")
      : null;
  if (kioskParam === "1" || kioskParam === "camera" || kioskParam === "report") {
    const goToKiosk = (val) => {
      const u = new URL(window.location.href);
      u.searchParams.set("kiosk", val);
      window.location.href = u.toString();
    };
    const exitKioskNow = () => { window.location.href = window.location.pathname; };
    const exitKiosk = () => requireKioskPin(exitKioskNow, kioskParam === "report" ? "לצאת ממסך הדיווח?" : "לצאת ממצב תחנת סריקה?");
    const kioskProps = {
      products,
      persistProducts,
      logStockChange,
      currentUser,
      onExit: exitKiosk,
    };
    if (kioskParam === "report") {
      return <><KioskReport tasks={viewTasks} persistTasks={persistViewTasks} taskCategories={taskCategories} locations={locations} notifyManagers={notifyManagers} onExit={exitKiosk} />{pinModal}<ImageLightbox /></>;
    }
    if (kioskParam === "camera") {
      return <><KioskCameraScanner {...kioskProps} onSwitchMode={() => goToKiosk("1")} />{pinModal}</>;
    }
    return <><KioskScanner {...kioskProps} onSwitchMode={() => goToKiosk("camera")} />{pinModal}</>;
  }

  async function handleScanDetected(code) {
    const product = products.find((p) => p.barcode === code);
    if (product) {
      const newQty = Math.max((product.quantity || 0) - 1, 0);
      const next = products.map((p) =>
        p.id === product.id ? { ...p, quantity: newQty } : p
      );
      await persistProducts(next);
      await logStockChange(product.id, -1, currentUser?.name || "סריקה");
      setScanResult({ code, product: { ...product, quantity: newQty } });
    } else {
      setScanResult({ code, product: null });
    }
    setScannerOpen(false);
  }

  return (
    <div data-app-main="1" className="min-h-screen flex flex-col wh-body" style={{ background: C.paper, position: "relative" }} dir="rtl">
      <style>{FONTS}</style>
      <style>{`@keyframes whatsnewPulse{0%,100%{transform:scale(1)}50%{transform:scale(1.08)}} .whatsnew-pulse{animation:whatsnewPulse 1.2s ease-in-out infinite;display:inline-block}`}</style>
      {pinModal}
      <ImageLightbox />
      {orderPopup}
      {loaded && currentUser && !whatsNewSeen && !orderPopup && (
        <div className="fixed inset-0 flex items-center justify-center p-4" style={{ background: "rgba(35,31,61,0.6)", zIndex: 8900 }} dir="rtl">
          <div className="w-full wh-body" style={{ maxWidth: 420, background: C.paper, borderRadius: 24, padding: 20, boxShadow: "0 12px 40px rgba(0,0,0,0.3)", maxHeight: "90vh", overflowY: "auto" }}>
            <div className="text-xs font-bold mb-1" style={{ color: C.accent }}>✨ חדש באפליקציה</div>
            <div className="wh-display font-black text-xl mb-2" style={{ color: C.ink }}>🛒 דיווח על מוצר חסר</div>
            <p className="text-sm mb-3" style={{ color: C.ink }}>
              באמצע תיקון וחסר משהו? מעכשיו מדווחים ישר מהמשימה — וזה מגיע מיד לרשימת הקניות של האחראי.
            </p>

            <div className="text-xs font-bold mb-1" style={{ color: C.steel }}>איפה מדווחים:</div>
            <div className="p-3 rounded-2xl mb-3" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
              <div className="font-bold text-sm mb-2" style={{ color: C.ink }}>🚰 ברז דולף — חדר 12</div>
              <div className="flex gap-2 flex-wrap">
                <span className="px-3 py-1 rounded-2xl text-xs font-bold" style={{ background: C.sage, color: "#fff", opacity: 0.5 }}>סמן כסגור</span>
                <span className="px-3 py-1 rounded-2xl text-xs font-bold" style={{ background: C.brand, color: "#fff", opacity: 0.5 }}>👤 העבר לעובד</span>
                <span className="px-3 py-1 rounded-2xl text-xs font-bold whatsnew-pulse" style={{ background: C.mustard, color: C.ink, outline: `3px solid ${C.stamp}`, outlineOffset: 2 }}>🛒 חסר מוצר</span>
              </div>
            </div>

            <ol className="text-sm mb-4 flex flex-col gap-1" style={{ color: C.ink, paddingInlineStart: 18, listStyle: "decimal" }}>
              <li>נכנסים ל<b>משימות</b>.</li>
              <li>בכרטיס המשימה לוחצים <b>🛒 חסר מוצר</b>.</li>
              <li>כותבים מה חסר, כמות ופירוט — ולוחצים <b>שלח</b>.</li>
            </ol>
            <p className="text-xs mb-4" style={{ color: C.steel }}>
              את כל הרשימה רואים בכפתור 🛒 שלמעלה, ליד ההתראות. אפשר גם להוסיף משם מוצר בלי משימה.
            </p>

            <div className="flex flex-col gap-2">
              <button onClick={() => closeWhatsNew(true)} className="w-full py-3 rounded-2xl font-bold" style={{ background: C.brand, color: "#fff" }}>📋 תראה לי במשימות</button>
              <button onClick={() => closeWhatsNew(false)} className="w-full py-2 rounded-2xl text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>הבנתי</button>
            </div>
          </div>
        </div>
      )}
      <div
        style={{
          position: "fixed",
          inset: 0,
          backgroundImage: "url(/yeshivus-icon-512.png)",
          backgroundRepeat: "no-repeat",
          backgroundPosition: "center",
          backgroundSize: "60vw",
          opacity: 0.05,
          pointerEvents: "none",
          zIndex: 0,
        }}
      />
      <div style={{ position: "relative", zIndex: 1 }} className="flex flex-col min-h-screen">

      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3" style={{ background: `linear-gradient(135deg, ${C.accent}, ${C.accent2})`, borderRadius: "0 0 24px 24px" }}>
        <div className="flex items-center gap-3">
          <button
            onClick={() => setShowMenu(true)}
            className="text-xl px-2 py-1 rounded-full"
            style={{ background: "rgba(255,255,255,0.25)", color: "#fff" }}
            aria-label="תפריט"
          >
            ☰
          </button>
          <div>
            <div className="wh-display font-black text-lg yb-title" style={{ color: C.paper }}><span className="yb-w">ישי</span><span className="yb-b">ב</span><span className="yb-g">וס</span></div>
            <div className="text-xs" style={{ color: C.kraft }}>
              {currentUser.name} · {roleLabel(currentUser.role)}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowShopping(true)}
            className="relative text-lg px-2 py-1 rounded-full"
            style={{ background: "rgba(255,255,255,0.25)" }}
            aria-label="רשימת קניות לתיקונים"
            title="רשימת קניות"
          >
            🛒
            {repairShopping.filter((x) => x.status !== "bought").length > 0 && (
              <span style={{ position: "absolute", top: -4, right: -4, background: "#dc2626", color: "#fff", borderRadius: 12, minWidth: 18, height: 18, fontSize: 11, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", padding: "0 4px" }}>
                {repairShopping.filter((x) => x.status !== "bought").length}
              </span>
            )}
          </button>
          <button
            onClick={() => setChatOpenSignal((n) => n + 1)}
            className="relative text-lg px-2 py-1 rounded-full"
            style={{ background: "rgba(255,255,255,0.25)" }}
            aria-label="צ'אט עם ההנהלה"
            title="צ'אט"
          >
            💬
            {chatUnread > 0 && (
              <span style={{ position: "absolute", top: -4, right: -4, background: "#dc2626", color: "#fff", borderRadius: 12, minWidth: 18, height: 18, fontSize: 11, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", padding: "0 4px" }}>
                {chatUnread}
              </span>
            )}
          </button>
          <button
            onClick={() => { setTab("tasks"); setNewTaskSignal((n) => n + 1); }}
            className="text-lg px-2 py-1 rounded-full"
            style={{ background: "rgba(255,255,255,0.25)", color: "#fff" }}
            aria-label="הוסף משימה"
            title="משימה חדשה"
          >
            ➕
          </button>
          <button
            onClick={() => setShowNotifications((v) => !v)}
            className="relative text-lg px-2 py-1 rounded-full"
            style={{ background: "rgba(255,255,255,0.25)" }}
          >
            🔔
            {unreadCount > 0 && (
              <span
                className="absolute -top-1 -left-1 rounded-full text-[10px] px-1.5 py-0.5 font-bold"
                style={{ background: C.stamp, color: "#fff", minWidth: 16 }}
              >
                {unreadCount}
              </span>
            )}
          </button>
        </div>
      </div>

      <SyncBar showToast={showToast} />

      {showShopping && (
        <RepairShoppingScreen
          list={repairShopping}
          update={updateRepairShopping}
          addItem={addRepairShoppingItem}
          products={products}
          currentUser={currentUser}
          isManager={isManager(currentUser)}
          showToast={showToast}
          onClose={() => setShowShopping(false)}
          onOpenTask={(taskId) => { setShowShopping(false); setFocusTaskId(taskId); setTab("tasks"); }}
        />
      )}

      {showNotifications && (
        <div
          className="fixed top-16 left-4 right-4 z-40 rounded-2xl p-3 wh-body"
          style={{ background: C.kraft, boxShadow: "0 8px 24px rgba(35,31,61,0.2)", maxHeight: "60vh", overflowY: "auto" }}
        >
          <div className="flex justify-between items-center mb-2">
            <span className="wh-display font-bold" style={{ color: C.ink }}>התראות</span>
            <button
              onClick={async () => {
                const next = (notificationsRef.current || []).map((n) => (n.userId === currentUser.id ? { ...n, read: true } : n));
                await persistNotifications(next);
              }}
              className="text-xs font-bold"
              style={{ color: C.accent }}
            >
              סמן הכל כנקרא
            </button>
          </div>
          {myNotifications.length === 0 ? (
            <p className="text-sm text-center py-4" style={{ color: C.steel }}>אין התראות</p>
          ) : (
            <div className="flex flex-col gap-2">
              {myNotifications.map((n) => (
                <NotifItem key={n.id} n={n} onOpen={openNotification} onDelete={deleteNotification} onSnooze={setSnoozeTarget} />
              ))}
            </div>
          )}
        </div>
      )}

      {snoozeTarget && (
        <>
          <div className="fixed inset-0 z-50" style={{ background: "rgba(35,31,61,0.4)" }} onClick={() => { setSnoozeTarget(null); setSnoozeTime(""); }} />
          <div className="fixed left-4 right-4 z-50 rounded-2xl p-4 wh-body" style={{ top: "28%", background: C.kraft, boxShadow: "0 8px 24px rgba(35,31,61,0.25)" }} dir="rtl">
            <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>⏰ הזכר לי אחר כך</div>
            <div className="text-xs mb-3" style={{ color: C.steel }}>{snoozeTarget.message}</div>
            <div className="flex flex-col gap-2">
              <button onClick={() => snoozeNotification(snoozeTarget, Date.now() + 3600000)} className="py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink }}>בעוד שעה</button>
              <button onClick={() => snoozeNotification(snoozeTarget, Date.now() + 3 * 3600000)} className="py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink }}>בעוד 3 שעות</button>
              <button onClick={() => snoozeNotification(snoozeTarget, tomorrowAt(8, 0))} className="py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink }}>מחר בבוקר (08:00)</button>
              <div className="flex gap-2 items-center mt-1">
                <input type="time" value={snoozeTime} onChange={(e) => setSnoozeTime(e.target.value)} className="p-2 rounded-2xl border flex-1" style={{ borderColor: C.kraftDark, direction: "ltr" }} />
                <button onClick={() => { if (snoozeTime) snoozeNotification(snoozeTarget, timeToTs(snoozeTime)); }} className="px-4 py-2 rounded-2xl font-bold text-sm whitespace-nowrap" style={{ background: C.brand, color: "#fff" }}>בשעה שבחרת</button>
              </div>
            </div>
            <button onClick={() => { setSnoozeTarget(null); setSnoozeTime(""); }} className="w-full mt-3 py-2 rounded-2xl font-bold text-sm" style={{ background: "transparent", color: C.steel }}>ביטול</button>
          </div>
        </>
      )}

      {/* Toast */}
      {toast && (
        <div
          className="fixed top-3 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-2xl wh-body text-sm font-medium"
          style={{ background: C.brand, color: "#fff" }}
        >
          {toast}
        </div>
      )}

      {/* Content */}
      <div className="flex-1 overflow-y-auto px-4 py-4">
        {notifBanner && (
          <ShelfTag accent={C.mustard} style={{ marginBottom: 16 }}>
            <div className="flex items-start gap-3">
              <div className="text-2xl">🔔</div>
              <div className="flex-1">
                <div className="wh-display font-bold text-sm mb-1" style={{ color: C.ink }}>
                  להפעיל התראות?
                </div>
                <p className="text-xs mb-3" style={{ color: C.steel }}>
                  תקבל התראה בטלפון ברגע שמוקצית לך משימה חדשה - גם כשהאפליקציה סגורה לגמרי.
                </p>
                <div className="flex gap-2">
                  <button
                    onClick={async () => {
                      const result = await enablePushOnThisDevice();
                      setNotifBanner(false);
                      if (result === "granted") {
                        showToast("התראות הופעלו");
                        showOsNotification("ההתראות פעילות ✓", "לבדיקת השעון: לחץ על ✓ בוצע מהשעון", "test", { actions: [{ action: "done-test", title: "✓ בוצע (בדיקה)" }] });
                      } else {
                        showToast("ההתראות לא הופעלו");
                      }
                    }}
                    className="px-4 py-2 rounded-2xl font-bold text-sm"
                    style={{ background: C.brand, color: "#fff" }}
                  >
                    הפעל
                  </button>
                  <button
                    onClick={() => { markPromptedNotifications(); setNotifBanner(false); }}
                    className="px-4 py-2 rounded-2xl text-sm"
                    style={{ color: C.steel }}
                  >
                    לא עכשיו
                  </button>
                </div>
              </div>
            </div>
          </ShelfTag>
        )}
        {tab === "dashboard" && (
          <Dashboard
            tasks={viewTasks}
            products={products}
            orderHistory={orderHistory}
            users={users}
            currentUser={currentUser}
            unitRequests={unitRequests}
            onGoTo={(t, section) => { if (section) setAdminSection(section); setTab(t); }}
          />
        )}
        {tab === "inventory" && (
          <InventoryTab
            products={products}
            persistProducts={persistProducts}
            openScanner={() => setScannerOpen(true)}
            scanResult={scanResult}
            clearScanResult={() => setScanResult(null)}
            currentUser={currentUser}
            showToast={showToast}
            isManager={isManager(currentUser)}
            logStockChange={logStockChange}
          />
        )}
        {tab === "order" && (
          <OrderTab
            lowStock={lowStock}
            products={products}
            persistProducts={persistProducts}
            settings={settings}
            tasks={tasks}
            persistTasks={persistTasks}
            deleteTasksById={deleteTasksById}
            persistSettings={persistSettings}
            isManager={isManager(currentUser)}
            menuItems={menuItems}
            persistMenuItems={persistMenuItems}
            weeklyMenu={weeklyMenu}
            persistWeeklyMenu={persistWeeklyMenu}
            showToast={showToast}
            dishTypes={dishTypes}
            persistDishTypes={persistDishTypes}
            currentUser={currentUser}
            orderRequests={orderRequests}
            persistOrderRequests={persistOrderRequests}
            notifyManagers={notifyManagers}
            recordOrder={recordOrder}
            orderHistory={orderHistory}
            deleteOrderHistoryEntry={deleteOrderHistoryEntry}
            savedMenus={savedMenus}
            persistSavedMenus={persistSavedMenus}
            orderModeSignal={orderModeSignal}
          />
        )}
        {tab === "tasks" && (
          <TasksTab
            tasks={viewTasks}
            persistTasks={persistViewTasks}
            deleteTasksById={deleteTasksById}
            users={users}
            currentUser={currentUser}
            showToast={showToast}
            notifyUser={notifyUser}
            locations={locations}
            taskCategories={taskCategories}
            focusTaskId={focusTaskId}
            onFocusConsumed={() => setFocusTaskId(null)}
            newTaskSignal={newTaskSignal}
            sharedFiles={sharedFiles}
            onSharedConsumed={() => setSharedFiles(null)}
            onReportMissing={addRepairShoppingItem}
            products={products}
            missingHint={missingHint}
          />
        )}
        {tab === "map" && (
          <MapTab
            mapRooms={mapRooms}
            persistMapRooms={persistMapRooms}
            deleteMapRoomById={deleteMapRoomById}
            tasks={viewTasks}
            persistTasks={persistViewTasks}
            currentUser={currentUser}
            showToast={showToast}
            notifyManagers={notifyManagers}
            notifyUser={notifyUser}
            onOpenTask={(taskId) => { setFocusTaskId(taskId); setTab("tasks"); }}
            users={users}
            taskCategories={taskCategories}
            locations={locations}
          />
        )}
        {tab === "dorms" && canManageDorms(currentUser) && (
          <DormRoomsTab
            C={C}
            currentUser={currentUser}
            showToast={showToast}
            loadKey={loadKey}
            saveKey={saveKey}
            loadListFresh={loadListFresh}
            reloadSignal={dormSignal}
          />
        )}
        {tab === "unitrequest" && canRequestFromStock(currentUser) && (
          <UnitRequestTab
            products={products}
            settings={settings}
            unitRequests={unitRequests}
            persistUnitRequests={persistUnitRequests}
            unitTemplates={unitTemplates}
            persistUnitTemplates={persistUnitTemplates}
            currentUser={currentUser}
            showToast={showToast}
            notifyManagers={notifyManagers}
          />
        )}
        {tab === "admin" && hasAnyAdminSection(currentUser) && (
          <AdminTab
            users={users}
            updateUserProfile={updateUserProfile}
            deleteUserProfile={deleteUserProfile}
            currentUser={currentUser}
            products={products}
            persistProducts={persistProducts}
            settings={settings}
            persistSettings={persistSettings}
            showToast={showToast}
            menuItems={menuItems}
            persistMenuItems={persistMenuItems}
            weeklyMenu={weeklyMenu}
            persistWeeklyMenu={persistWeeklyMenu}
            reminders={reminders}
            persistReminders={persistReminders}
            stockLog={stockLog}
            locations={locations}
            persistLocations={persistLocations}
            deleteLocationById={deleteLocationById}
            dishTypes={dishTypes}
            persistDishTypes={persistDishTypes}
            taskCategories={taskCategories}
            persistTaskCategories={persistTaskCategories}
            orderRequests={orderRequests}
            persistOrderRequests={persistOrderRequests}
            notifyUser={notifyUser}
            unitRequests={unitRequests}
            persistUnitRequests={persistUnitRequests}
            logStockChange={logStockChange}
            tasks={viewTasks}
            persistTasks={persistViewTasks}
            orderHistory={orderHistory}
            personalPurchases={personalPurchases}
            persistPersonalPurchases={persistPersonalPurchases}
            initialSection={adminSection}
            onSectionConsumed={() => setAdminSection(null)}
            focusRequestId={focusUnitReqId}
            onFocusRequestConsumed={() => setFocusUnitReqId(null)}
          />
        )}
      </div>

      {/* Side drawer menu */}
      {showMenu && (
        <>
          <div
            className="fixed inset-0 z-40"
            style={{ background: "rgba(35,31,61,0.4)" }}
            onClick={() => setShowMenu(false)}
          />
          <div
            className="fixed top-0 right-0 bottom-0 z-50 flex flex-col wh-body"
            style={{ width: "78%", maxWidth: 300, background: C.paper, boxShadow: "-8px 0 24px rgba(35,31,61,0.25)", borderRadius: "24px 0 0 24px", overflowY: "auto", WebkitOverflowScrolling: "touch", overscrollBehavior: "contain", paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
          >
            <div className="p-4" style={{ background: `linear-gradient(135deg, ${C.accent}, ${C.accent2})`, borderRadius: "24px 0 0 0" }}>
              <div className="wh-display font-black text-lg" style={{ color: "#fff" }}>ישיבוס</div>
              <div className="text-xs" style={{ color: "#fff" }}>{currentUser.name} · {roleLabel(currentUser.role)}</div>
            </div>
            <div className="flex flex-col p-3 gap-2 flex-1">
              {!hidesDashboard(currentUser) && (
                <DrawerItem label="🏠 בית" active={tab === "dashboard"} onClick={() => { setTab("dashboard"); setShowMenu(false); }} />
              )}
              {(isManager(currentUser) || currentUser.permissions?.inventory !== false) && (
                <DrawerItem label="מלאי" active={tab === "inventory"} onClick={() => { setTab("inventory"); setShowMenu(false); }} />
              )}
              {(isManager(currentUser) || currentUser.permissions?.order !== false) && (
                <DrawerItem
                  label="הזמנה"
                  active={tab === "order"}
                  onClick={() => { setTab("order"); setShowMenu(false); }}
                  badge={lowStock.length > 0 ? lowStock.length : null}
                  badgeColor={C.stamp}
                />
              )}
              {(isManager(currentUser) || currentUser.permissions?.tasks !== false) && (
                <DrawerItem
                  label="משימות ותיקונים"
                  active={tab === "tasks"}
                  onClick={() => { setTab("tasks"); setShowMenu(false); }}
                  badge={myOpenTasks.length > 0 ? myOpenTasks.length : null}
                  badgeColor={C.mustard}
                />
              )}
              {(isManager(currentUser) || currentUser.permissions?.tasks !== false) && (
                <DrawerItem
                  label="🗺️ מפת המוסד"
                  active={tab === "map"}
                  onClick={() => { setTab("map"); setShowMenu(false); }}
                />
              )}
              {canManageDorms(currentUser) && (
                <DrawerItem
                  label="🛏️ ניהול חדרים"
                  active={tab === "dorms"}
                  onClick={() => { setTab("dorms"); setShowMenu(false); }}
                />
              )}
              {canRequestFromStock(currentUser) && (
                <DrawerItem
                  label="בקשה מהמחסן"
                  active={tab === "unitrequest"}
                  onClick={() => { setTab("unitrequest"); setShowMenu(false); }}
                />
              )}
              {hasAnyAdminSection(currentUser) && (
                <DrawerItem
                  label="ניהול"
                  active={tab === "admin"}
                  onClick={() => { setTab("admin"); setShowMenu(false); }}
                  badge={isManager(currentUser) && pendingRequestCount > 0 ? pendingRequestCount : null}
                  badgeColor={C.stamp}
                />
              )}
            </div>
            {isManager(currentUser) && (
              <div className="mx-3 mb-2 p-3 rounded-2xl" style={{ background: C.paper }}>
                <div className="text-xs font-bold mb-1" style={{ color: C.steel }}>לחיבור עובד חדש למסד הזה:</div>
                <div className="text-xs" style={{ color: C.steel }}>
                  שתף איתו את מזהה הארגון (זמין למנהל במסך ניהול ← עובדים) - הוא יזין אותו ב"הצטרף לארגון קיים" בהרשמה הראשונה שלו.
                </div>
              </div>
            )}
            <NotificationsToggle showToast={showToast} />
            <BiometricToggle currentUser={currentUser} showToast={showToast} />
            <button
              onClick={() => { setShowMenu(false); if (kioskOn) requireKioskPin(() => toggleKiosk()); else toggleKiosk(); }}
              className="mx-3 mb-2 py-2 rounded-2xl font-bold text-sm"
              style={{ background: kioskOn ? C.brand : C.kraft, color: kioskOn ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
            >
              🖥️ {kioskOn ? "צא ממסך מלא" : "מסך מלא (קיוסק)"}
            </button>
            {isManager(currentUser) && (
              <button
                onClick={() => { setBackupOpen(true); setShowMenu(false); }}
                className="mx-3 mb-2 py-2 rounded-2xl font-bold text-sm"
                style={{ background: C.sage, color: "#fff" }}
              >
                💾 גיבוי ושחזור
              </button>
            )}
            <button
              onClick={async () => { await window.auth.signOut(); setAuthProfile(null); setShowMenu(false); }}
              className="m-3 py-2 rounded-2xl font-bold text-sm"
              style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
            >
              יציאה
            </button>
            <p className="text-center text-xs pb-1">
              <button onClick={() => { setShowPrivacy(true); setShowMenu(false); }} className="underline" style={{ color: C.steel, background: "none", border: "none", cursor: "pointer" }}>
                מדיניות פרטיות
              </button>
            </p>
            <p className="text-center text-xs" style={{ color: C.steel }}>
              © כל הזכויות שמורות לנפתלי קמפה · ת.ז. 313****31
            </p>
            <p className="text-center text-xs pb-3">
              <a
                href={`https://wa.me/972585120140?text=${encodeURIComponent("שלום, רציתי לפתח/להוסיף:")}`}
                target="_blank"
                rel="noopener noreferrer"
                className="underline"
                style={{ color: C.accent }}
              >
                המלצות/פניות לפיתוח: 0585120140
              </a>
            </p>
          </div>
        </>
      )}

      {scannerOpen && (
        <BarcodeScanner onDetected={handleScanDetected} onClose={() => setScannerOpen(false)} />
      )}

      {showPrivacy && (
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center" style={{ background: "rgba(35,31,61,0.55)" }} onClick={() => setShowPrivacy(false)}>
          <div dir="rtl" onClick={(e) => e.stopPropagation()} style={{ background: C.paper, width: "100%", maxWidth: 560, maxHeight: "90vh", overflowY: "auto", borderRadius: "20px 20px 0 0", padding: 18, margin: "0 auto" }}>
            <div className="flex justify-between items-center mb-3">
              <div className="wh-display font-black text-lg" style={{ color: C.ink }}>מדיניות פרטיות</div>
              <button onClick={() => setShowPrivacy(false)} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>סגור</button>
            </div>
            <div className="text-sm leading-relaxed" style={{ color: C.ink }}>
              <p className="mb-3" style={{ color: C.steel }}>עודכן לאחרונה: {new Date().toLocaleDateString("he-IL")}</p>

              <p className="mb-3">אפליקציית "ישיבוס" ("האפליקציה") נועדה לניהול פנימי של מלאי, משימות, תפריטים והזמנות במוסד. מסמך זה מסביר איזה מידע נאסף, כיצד נשמר ובמה נעשה בו שימוש.</p>

              <div className="font-bold mt-3 mb-1">איזה מידע נאסף</div>
              <p className="mb-3">מידע תפעולי שאתה מזין: מוצרים ומלאי, משימות ותמונות שמצורפות אליהן, תפריטים, בקשות והזמנות, מקומות/חדרים, והערות. בנוסף נשמרים פרטי חשבון בסיסיים (שם משתמש ושיוך לארגון) לצורך התחברות והרשאות.</p>

              <div className="font-bold mt-3 mb-1">היכן נשמר המידע</div>
              <p className="mb-3">המידע נשמר בשרתי הענן של ספק התשתית (Supabase) המשמש את האפליקציה, וכן במטמון מקומי במכשיר שלך כדי לאפשר עבודה גם בחיבור אינטרנט לא יציב. הגישה למידע מוגבלת למשתמשים המשויכים לאותו ארגון.</p>

              <div className="font-bold mt-3 mb-1">התראות (Push)</div>
              <p className="mb-3">אם תאשר קבלת התראות, יישמר מזהה מנוי טכני לצורך שליחת התראות למכשיר. אפשר לבטל זאת בכל עת דרך הגדרות המכשיר או האפליקציה.</p>

              <div className="font-bold mt-3 mb-1">סריקת חשבוניות</div>
              <p className="mb-3">אם תשתמש בתכונת סריקת החשבונית, תמונת החשבונית נשלחת לשירות עיבוד חיצוני (Anthropic) לצורך זיהוי הטקסט בלבד, ואינה נשמרת אצל אותו שירות מעבר לעיבוד הבקשה.</p>

              <div className="font-bold mt-3 mb-1">שימוש במידע</div>
              <p className="mb-3">המידע משמש אך ורק להפעלת האפליקציה עבורך ועבור הארגון שלך. איננו מוכרים מידע, ואין באפליקציה פרסומות.</p>

              <div className="font-bold mt-3 mb-1">שמירה וגיבוי</div>
              <p className="mb-3">המידע נשמר כל עוד החשבון/הארגון פעיל. מנהל יכול לייצא גיבוי ולשחזר מידע דרך מסך הגיבוי באפליקציה.</p>

              <div className="font-bold mt-3 mb-1">מחיקה ופניות</div>
              <p className="mb-3">לבקשת מחיקת מידע או לכל שאלה בנושא פרטיות, ניתן לפנות לאחראי האפליקציה בטלפון 0585120140.</p>

              <p className="text-xs mt-4" style={{ color: C.steel }}>מסמך זה הוא תמצית לנוחות המשתמשים ואינו מהווה ייעוץ משפטי.</p>
            </div>
          </div>
        </div>
      )}

      {biometricPrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(35,31,61,0.5)" }}>
          <div className="w-full max-w-xs p-5 rounded-2xl wh-body text-center" style={{ background: C.paper }}>
            <div className="text-4xl mb-3">👆</div>
            <div className="wh-display font-bold mb-2" style={{ color: C.ink }}>כניסה מהירה?</div>
            <p className="text-sm mb-4" style={{ color: C.steel }}>
              רוצה להפעיל כניסה עם טביעת אצבע / זיהוי פנים במכשיר הזה, כדי לא להקליד סיסמה בכל פעם?
            </p>
            <div className="flex flex-col gap-2">
              <button
                onClick={async () => {
                  try {
                    await registerBiometric(currentUser.name);
                    showToast("נעילת טביעת אצבע הופעלה");
                  } catch (e) {
                    showToast("לא ניתן היה להפעיל טביעת אצבע במכשיר הזה");
                  }
                  markPromptedBiometric();
                  setBiometricPrompt(false);
                }}
                className="p-3 rounded-2xl font-bold wh-display"
                style={{ background: C.brand, color: "#fff" }}
              >
                כן, הפעל
              </button>
              <button
                onClick={() => { markPromptedBiometric(); setBiometricPrompt(false); }}
                className="p-2 rounded-2xl text-sm"
                style={{ color: C.steel }}
              >
                אולי מאוחר יותר
              </button>
            </div>
          </div>
        </div>
      )}

      <InternalChat currentUser={currentUser} users={users} isManager={isManager(currentUser)} notifyManagers={notifyManagers} notifyUser={notifyUser} openSignal={chatOpenSignal} onUnread={setChatUnread} />

      {backupOpen && (
        <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.55)" }} onClick={() => !backupBusy && setBackupOpen(false)}>
          <div dir="rtl" onClick={(e) => e.stopPropagation()} style={{ background: C.paper, width: "100%", maxWidth: 520, borderRadius: "20px 20px 0 0", padding: 16, margin: "0 auto" }}>
            <div className="flex justify-between items-center mb-3">
              <div className="wh-display font-black text-lg" style={{ color: C.ink }}>💾 גיבוי ושחזור</div>
              <button onClick={() => !backupBusy && setBackupOpen(false)} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>סגור</button>
            </div>

            <p className="text-sm mb-3" style={{ color: C.steel }}>
              הורד קובץ גיבוי של כל נתוני המערכת (מוצרים, תפריטים, משימות, מקומות, מפה, הזמנות ועוד) ושמור אותו במקום בטוח. אם משהו נמחק - אפשר לשחזר ממנו.
            </p>

            <button
              onClick={exportBackup}
              disabled={backupBusy}
              className="w-full py-3 rounded-2xl font-bold mb-2"
              style={{ background: C.brand, color: "#fff", opacity: backupBusy ? 0.6 : 1 }}
            >
              {backupBusy ? "עובד…" : "⬇️ הורד גיבוי עכשיו"}
            </button>

            <label
              className="block w-full text-center py-3 rounded-2xl font-bold cursor-pointer mb-2"
              style={{ background: C.sage, color: "#fff" }}
            >
              🧩 השלם מגיבוי (לא מוחק כלום)
              <input type="file" accept=".json,application/json" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; importBackup(f, "merge"); }} style={{ display: "none" }} disabled={backupBusy} />
            </label>
            <label
              className="block w-full text-center py-3 rounded-2xl font-bold cursor-pointer"
              style={{ background: C.kraft, color: C.stamp, border: `1.5px dashed ${C.stamp}` }}
            >
              ⬆️ שחזור מלא (דורס הכול)
              <input type="file" accept=".json,application/json" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; importBackup(f); }} style={{ display: "none" }} disabled={backupBusy} />
            </label>

            <p className="text-xs mt-3 p-2 rounded-xl" style={{ background: "rgba(232,168,77,0.15)", color: C.ink }}>
              🧩 "השלם" מוסיף רק פריטים שחסרים עכשיו ולא נוגע בקיים (פריט שמחקת בכוונה אחרי הגיבוי – יחזור). ⚠️ "שחזור מלא" דורס את כל הנתונים הנוכחיים. תמיד הורד גיבוי עדכני לפני שחזור.
            </p>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}

function TabButton({ label, active, onClick, badge, badgeColor }) {
  return (
    <button
      onClick={onClick}
      className="relative flex-1 py-3 wh-display text-sm font-bold"
      style={{ color: active ? "#fff" : "#9AA69E", borderTop: active ? `2px solid #fff` : "2px solid transparent" }}
    >
      {label}
      {badge && (
        <span
          className="absolute top-1 left-1/2 translate-x-3 rounded-full text-[10px] px-1.5 py-0.5 font-bold"
          style={{ background: badgeColor, color: "#fff", minWidth: 16 }}
        >
          {badge}
        </span>
      )}
    </button>
  );
}

function DrawerItem({ label, active, onClick, badge, badgeColor }) {
  return (
    <button
      onClick={onClick}
      className="relative flex items-center justify-between px-4 py-3 rounded-2xl wh-display text-sm font-bold text-right"
      style={{
        background: active ? C.ink : "transparent",
        color: active ? "#fff" : C.ink,
      }}
    >
      <span>{label}</span>
      {badge && (
        <span
          className="rounded-full text-[10px] px-1.5 py-0.5 font-bold"
          style={{ background: badgeColor, color: "#fff", minWidth: 16 }}
        >
          {badge}
        </span>
      )}
    </button>
  );
}

/* ---------- Dashboard (home screen) ---------- */
function DonutChart({ segments, total, size = 150 }) {
  const stroke = 26;
  const r = (size - stroke) / 2;
  const cx = size / 2;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      <circle cx={cx} cy={cx} r={r} fill="none" stroke={C.kraft} strokeWidth={stroke} />
      {total > 0 &&
        segments.map((seg, i) => {
          if (seg.value === 0) return null;
          const len = (seg.value / total) * circ;
          const el = (
            <circle
              key={i}
              cx={cx}
              cy={cx}
              r={r}
              fill="none"
              stroke={seg.color}
              strokeWidth={stroke}
              strokeDasharray={`${len} ${circ - len}`}
              strokeDashoffset={-offset}
              transform={`rotate(-90 ${cx} ${cx})`}
            />
          );
          offset += len;
          return el;
        })}
      <text x={cx} y={cx - 4} textAnchor="middle" className="wh-display" style={{ fontSize: 30, fontWeight: 900, fill: C.ink }}>
        {total}
      </text>
      <text x={cx} y={cx + 16} textAnchor="middle" style={{ fontSize: 11, fill: C.steel }}>
        סה"כ משימות
      </text>
    </svg>
  );
}

function Dashboard({ tasks, products, orderHistory, users, currentUser, unitRequests, onGoTo }) {
  const now = Date.now();

  // Guard every input - the dashboard can render during the first load pass,
  // before some arrays exist, and a single undefined here white-screens the app.
  const allTasks = Array.isArray(tasks) ? tasks : [];
  const allProducts = Array.isArray(products) ? products : [];
  const allOrders = Array.isArray(orderHistory) ? orderHistory : [];
  const allUnitReqs = Array.isArray(unitRequests) ? unitRequests : [];

  const open = allTasks.filter((t) => t.status !== "done");
  const inProgress = allTasks.filter((t) => t.status === "in_progress");
  const newTasks = allTasks.filter((t) => t.status !== "done" && t.status !== "in_progress");
  const done = allTasks.filter((t) => t.status === "done");
  const urgent = open.filter((t) => t.priority === "urgent");
  const overdueFollowups = allTasks.filter((t) => t.followUpAt && t.followUpAt < now && t.status !== "done");
  const lowStock = allProducts.filter((p) => Number(p.quantity) <= Number(p.threshold));
  const pendingUnit = allUnitReqs.filter((r) => r.status === "submitted");

  // week's orders
  const weekAgo = now - 7 * 86400000;
  const weekOrders = allOrders.filter((o) => o.createdAt >= weekAgo);
  const weekSpend = weekOrders.reduce((sum, o) => sum + Number(o.total || 0), 0);

  const statusSegments = [
    { label: "חדש", value: newTasks.length, color: C.accent },
    { label: "בביצוע", value: inProgress.length, color: C.mustard },
    { label: "הושלם", value: done.length, color: C.sage },
  ];

  // by category
  const byCat = {};
  open.forEach((t) => {
    const key = t.categoryId || "none";
    byCat[key] = (byCat[key] || 0) + 1;
  });

  const greeting = (() => {
    const h = new Date().getHours();
    if (h < 12) return "בוקר טוב";
    if (h < 17) return "צהריים טובים";
    if (h < 21) return "ערב טוב";
    return "לילה טוב";
  })();

  return (
    <div>
      <div className="mb-4">
        <div className="wh-display font-black text-xl" style={{ color: C.ink }}>
          {greeting}, {currentUser.name} 👋
        </div>
        <div className="text-sm" style={{ color: C.steel }}>
          {new Date().toLocaleDateString("he-IL", { weekday: "long", day: "numeric", month: "long" })}
        </div>
      </div>

      {/* Alert row */}
      {(urgent.length > 0 || overdueFollowups.length > 0 || pendingUnit.length > 0) && (
        <div className="flex flex-col gap-2 mb-4">
          {urgent.length > 0 && (
            <button onClick={() => onGoTo("tasks")} className="w-full p-3 rounded-2xl text-right flex items-center gap-3" style={{ background: "rgba(255,90,95,0.15)", border: `1px solid ${C.stamp}` }}>
              <span className="text-xl">⚠️</span>
              <span className="text-sm font-bold" style={{ color: C.stamp }}>{urgent.length} משימות דחופות פתוחות</span>
            </button>
          )}
          {overdueFollowups.length > 0 && (
            <button onClick={() => onGoTo("tasks")} className="w-full p-3 rounded-2xl text-right flex items-center gap-3" style={{ background: "rgba(232,168,77,0.15)", border: `1px solid ${C.mustard}` }}>
              <span className="text-xl">⏰</span>
              <span className="text-sm font-bold" style={{ color: C.ink }}>{overdueFollowups.length} תזכורות המשך באיחור</span>
            </button>
          )}
          {pendingUnit.length > 0 && currentUser.role === "manager" && (
            <button onClick={() => onGoTo("admin", "unitrequests")} className="w-full p-3 rounded-2xl text-right flex items-center gap-3" style={{ background: "rgba(124,92,252,0.15)", border: `1px solid ${C.accent}` }}>
              <span className="text-xl">🧺</span>
              <span className="text-sm font-bold" style={{ color: C.ink }}>{pendingUnit.length} בקשות מהמחסן ממתינות</span>
            </button>
          )}
        </div>
      )}

      {/* Metric cards */}
      <div className="grid grid-cols-2 gap-3 mb-4">
        <button onClick={() => onGoTo("tasks")} className="text-right">
          <DashCard icon="📋" label="משימות פתוחות" value={open.length} color={C.mustard} />
        </button>
        <button onClick={() => onGoTo("tasks")} className="text-right">
          <DashCard icon="✅" label="הושלמו" value={done.length} color={C.sage} />
        </button>
        <button onClick={() => onGoTo("order")} className="text-right">
          <DashCard icon="🛒" label="מוצרים בחוסר" value={lowStock.length} color={lowStock.length > 0 ? C.stamp : C.sage} />
        </button>
        <button onClick={() => onGoTo("order")} className="text-right">
          <DashCard icon="📦" label="הזמנות השבוע" value={weekOrders.length} sub={`₪${weekSpend.toFixed(0)}`} color={C.accent} />
        </button>
      </div>

      {/* Status donut */}
      <ShelfTag accent={C.ink} style={{ marginBottom: 16 }}>
        <div className="wh-display font-bold text-sm mb-3" style={{ color: C.ink }}>סטטוס משימות</div>
        <div className="flex items-center gap-4">
          <DonutChart segments={statusSegments} total={allTasks.length} />
          <div className="flex-1 flex flex-col gap-2">
            {statusSegments.map((s) => {
              const pct = allTasks.length ? Math.round((s.value / allTasks.length) * 100) : 0;
              return (
                <div key={s.label} className="flex items-center gap-2">
                  <span style={{ width: 12, height: 12, borderRadius: 6, background: s.color, display: "inline-block" }} />
                  <span className="text-sm flex-1" style={{ color: C.ink }}>{s.label}</span>
                  <span className="text-sm font-bold" style={{ color: C.ink }}>{s.value}</span>
                  <span className="text-xs" style={{ color: C.steel }}>({pct}%)</span>
                </div>
              );
            })}
          </div>
        </div>
      </ShelfTag>

      {/* By category */}
      {Object.keys(byCat).length > 0 && (
        <ShelfTag accent={C.accent}>
          <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>משימות פתוחות לפי קטגוריה</div>
          <div className="flex flex-col gap-1.5">
            {Object.entries(byCat).sort((a, b) => b[1] - a[1]).map(([catId, count]) => {
              const cat = catId === "none" ? null : (window.__taskCats || []).find((c) => c.id === catId);
              const name = cat ? `${cat.icon || "📋"} ${cat.name}` : "ללא קטגוריה";
              const col = cat ? categoryColor(cat.name) : C.steel;
              const max = Math.max(...Object.values(byCat));
              return (
                <div key={catId}>
                  <div className="flex justify-between text-sm mb-0.5">
                    <span style={{ color: C.ink }}>{name}</span>
                    <span className="font-bold" style={{ color: C.ink }}>{count}</span>
                  </div>
                  <div className="rounded-full overflow-hidden" style={{ background: C.kraft, height: 6 }}>
                    <div style={{ background: col, height: "100%", width: `${(count / max) * 100}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </ShelfTag>
      )}
    </div>
  );
}

function DashCard({ icon, label, value, sub, color }) {
  return (
    <div className="rounded-2xl p-3" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, borderTop: `4px solid ${color}`, boxShadow: "0 2px 8px rgba(20,33,61,0.05)" }}>
      <div className="flex items-center justify-between mb-1">
        <span className="text-xs" style={{ color: C.steel }}>{label}</span>
        <span className="text-lg">{icon}</span>
      </div>
      <div className="wh-display font-black" style={{ color, fontSize: 30 }}>{value}</div>
      {sub && <div className="text-xs" style={{ color: C.steel }}>{sub}</div>}
    </div>
  );
}

/* ---------- Inventory Tab ---------- */
function InventoryTab({ products, persistProducts, openScanner, scanResult, clearScanResult, currentUser, showToast, isManager, logStockChange }) {
  const [search, setSearch] = useState("");
  const [showSummary, setShowSummary] = useState(false);
  const [viewMode, setViewMode] = useState("category"); // "category" | "name"
  const [activeCategory, setActiveCategory] = useState("all"); // "all" | specific category name
  const [hwMode, setHwMode] = useState(false);
  const [hwValue, setHwValue] = useState("");
  const [hwLog, setHwLog] = useState([]);
  const hwInputRef = useRef(null);
  const filtered = products.filter((p) => (p.name || "").includes(search) || (p.barcode || "").includes(search));
  const filteredByCategory =
    activeCategory === "all" ? filtered : filtered.filter((p) => (p.category || "ללא קטגוריה") === activeCategory);

  const allCategories = Array.from(
    new Set(products.map((p) => p.category || "ללא קטגוריה"))
  );

  async function adjustQty(product, delta) {
    const next = products.map((p) =>
      p.id === product.id ? { ...p, quantity: Math.max(0, Number(p.quantity) + delta) } : p
    );
    await persistProducts(next);
    if (logStockChange) logStockChange(product.id, delta, currentUser.name);
    showToast(`${product.name}: ${delta > 0 ? "+" : ""}${delta} (${currentUser.name})`);
  }

  async function setQty(product, newQty) {
    const next = products.map((p) => (p.id === product.id ? { ...p, quantity: newQty } : p));
    await persistProducts(next);
    const delta = Number(newQty) - Number(product.quantity);
    if (logStockChange) logStockChange(product.id, delta, currentUser.name);
    showToast(`${product.name}: עודכן ל-${newQty} (${currentUser.name})`);
  }

  function handleHardwareScan(rawCode) {
    const code = String(rawCode).trim();
    if (!code) return;
    const product = products.find((p) => p.barcode === code);
    if (!product) {
      showToast(`❌ ברקוד לא מזוהה: ${code}`);
      setHwLog((l) => [{ text: `❌ לא נמצא: ${code}`, ts: Date.now() }, ...l].slice(0, 8));
      return;
    }
    adjustQty(product, -1);
    setHwLog((l) => [{ text: `✅ ${product.name} → ${Math.max(0, Number(product.quantity) - 1)}`, ts: Date.now() }, ...l].slice(0, 8));
  }

  const summaryByCategory = Object.entries(
    products.reduce((acc, p) => {
      const cat = p.category || "ללא קטגוריה";
      if (!acc[cat]) acc[cat] = { count: 0, value: 0, low: 0 };
      acc[cat].count += 1;
      acc[cat].value += Number(p.price) * Number(p.quantity);
      if (Number(p.quantity) <= Number(p.threshold)) acc[cat].low += 1;
      return acc;
    }, {})
  );
  const totalValue = products.reduce((sum, p) => sum + Number(p.price) * Number(p.quantity), 0);
  const totalLow = products.filter((p) => Number(p.quantity) <= Number(p.threshold)).length;

  return (
    <div>
      <button
        onClick={() => setShowSummary((v) => !v)}
        className="w-full py-2 mb-4 rounded-2xl font-bold text-sm wh-display"
        style={{ background: C.brand, color: "#fff" }}
      >
        {showSummary ? "▲ הסתר סיכום מלאי" : "📊 הצג סיכום מלאי"}
      </button>

      {showSummary && (
        <ShelfTag accent={C.steel} style={{ marginBottom: 16 }}>
          <div className="flex justify-between mb-3 pb-2" style={{ borderBottom: `1px solid ${C.kraftDark}` }}>
            <div className="text-center flex-1">
              <div className="wh-display font-black text-xl" style={{ color: C.ink }}>{products.length}</div>
              <div className="text-xs" style={{ color: C.steel }}>מוצרים</div>
            </div>
            <div className="text-center flex-1">
              <div className="wh-display font-black text-xl" style={{ color: C.ink }}>₪{totalValue.toFixed(0)}</div>
              <div className="text-xs" style={{ color: C.steel }}>ערך מלאי כולל</div>
            </div>
            <div className="text-center flex-1">
              <div className="wh-display font-black text-xl" style={{ color: totalLow > 0 ? C.stamp : C.sage }}>{totalLow}</div>
              <div className="text-xs" style={{ color: C.steel }}>מתחת לסף</div>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            {summaryByCategory.map(([cat, s]) => (
              <div key={cat} className="flex justify-between items-center text-sm">
                <span style={{ color: C.ink }} className="font-bold">{cat}</span>
                <span style={{ color: C.steel }}>
                  {s.count} מוצרים · ₪{s.value.toFixed(0)}
                  {s.low > 0 && <span style={{ color: C.stamp }}> · {s.low} בחוסר</span>}
                </span>
              </div>
            ))}
          </div>
        </ShelfTag>
      )}

      <div className="flex gap-2 mb-4">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="חיפוש מוצר..."
          className="flex-1 p-3 rounded-2xl border"
          style={{ borderColor: C.kraftDark, background: C.kraft }}
        />
        <button
          onClick={openScanner}
          className="px-4 rounded-2xl wh-display font-bold"
          style={{ background: C.brand, color: "#fff" }}
        >
          📷 סרוק
        </button>
        <button
          onClick={() => setHwMode((v) => !v)}
          className="px-4 rounded-2xl wh-display font-bold"
          style={{ background: hwMode ? C.stamp : C.steel, color: "#fff" }}
        >
          🔌 סורק חומרה
        </button>
      </div>

      {hwMode && (
        <ShelfTag accent={C.stamp} style={{ marginBottom: 16 }}>
          <div className="text-xs mb-2 font-bold" style={{ color: C.steel }}>
            חבר את הסורק (USB/בלוטות'), לחץ בתוך התיבה, וסרוק. כל סריקה מורידה 1 מהמלאי.
          </div>
          <input
            ref={hwInputRef}
            value={hwValue}
            onChange={(e) => setHwValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleHardwareScan(hwValue);
                setHwValue("");
                if (hwInputRef.current) hwInputRef.current.focus();
              }
            }}
            placeholder="ממתין לסריקה..."
            className="w-full p-3 rounded-2xl border wh-display"
            style={{ borderColor: C.stamp, background: C.kraft, direction: "ltr", fontSize: 18 }}
            autoFocus
          />
          {hwLog.length > 0 && (
            <div className="mt-3 flex flex-col gap-1">
              {hwLog.map((entry) => (
                <div key={entry.ts} className="text-sm" style={{ color: C.ink }}>{entry.text}</div>
              ))}
            </div>
          )}
        </ShelfTag>
      )}

      {scanResult && (
        <ScanResultCard
          scanResult={scanResult}
          products={products}
          onAdjust={adjustQty}
          onClose={clearScanResult}
          isManager={isManager}
        />
      )}

      {activeCategory === "all" && (
        <div className="flex gap-2 mb-3">
          <button
            onClick={() => setViewMode("category")}
            className="flex-1 py-2 rounded-2xl text-sm font-bold"
            style={{ background: viewMode === "category" ? C.brand : C.kraft, color: viewMode === "category" ? "#fff" : C.ink }}
          >
            לפי קטגוריה
          </button>
          <button
            onClick={() => setViewMode("name")}
            className="flex-1 py-2 rounded-2xl text-sm font-bold"
            style={{ background: viewMode === "name" ? C.brand : C.kraft, color: viewMode === "name" ? "#fff" : C.ink }}
          >
            לפי שם (רשימה)
          </button>
        </div>
      )}

      <div className="flex gap-2 overflow-x-auto pb-2 mb-3" style={{ scrollbarWidth: "thin" }}>
        <button
          onClick={() => setActiveCategory("all")}
          className="px-4 py-2 rounded-full text-sm font-bold whitespace-nowrap"
          style={{ background: activeCategory === "all" ? C.brand : C.kraft, color: activeCategory === "all" ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
        >
          הכל
        </button>
        {allCategories.map((cat) => {
          const col = categoryColor(cat);
          const active = activeCategory === cat;
          return (
            <button
              key={cat}
              onClick={() => setActiveCategory(cat)}
              className="px-4 py-2 rounded-full text-sm font-bold whitespace-nowrap"
              style={{
                background: active ? col : C.kraft,
                color: active ? "#fff" : col,
                border: `1.5px solid ${col}`,
              }}
            >
              {cat}
            </button>
          );
        })}
      </div>

      <div className="flex flex-col gap-4">
        {filteredByCategory.length === 0 && (
          <p className="text-sm text-center py-8" style={{ color: C.steel }}>
            אין מוצרים להצגה. {isManager ? "הוסף מוצרים במסך ניהול." : ""}
          </p>
        )}
        {viewMode === "name" || activeCategory !== "all" ? (
          <div className="flex flex-col gap-3">
            {[...filteredByCategory].sort((a, b) => (a.name || "").localeCompare(b.name || "", "he")).map((p) => (
              <ProductCard key={p.id} p={p} onSetQty={setQty} />
            ))}
          </div>
        ) : (
          Object.entries(
            filteredByCategory.reduce((acc, p) => {
              const cat = p.category || "ללא קטגוריה";
              (acc[cat] = acc[cat] || []).push(p);
              return acc;
            }, {})
          ).map(([cat, items]) => (
            <div key={cat}>
              <div className="wh-display font-bold text-sm mb-2" style={{ color: C.steel }}>{cat} ({items.length})</div>
              <div className="flex flex-col gap-3">
                {items.map((p) => (
                  <ProductCard key={p.id} p={p} onSetQty={setQty} />
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function ProductCard({ p, onSetQty }) {
  const low = Number(p.quantity) <= Number(p.threshold);
  const [value, setValue] = useState(p.quantity);

  useEffect(() => { setValue(p.quantity); }, [p.quantity]);

  const changed = Number(value) !== Number(p.quantity);

  return (
    <ShelfTag accent={low ? C.stamp : C.sage}>
      <div className="flex justify-between items-start">
        <div className="flex gap-2">
          {p.imageData && (
            <img src={p.imageData} alt="" className="rounded-xl flex-shrink-0" style={{ width: 56, height: 56, objectFit: "cover" }} />
          )}
          <div>
            <div className="wh-display font-bold" style={{ color: C.ink }}>{p.name}</div>
            <div className="text-xs" style={{ color: C.steel, direction: "ltr", textAlign: "right" }}>
              ברקוד: {p.barcode || "—"}
            </div>
            <div className="text-xs mt-1" style={{ color: C.steel }}>
              ₪{Number(p.price).toFixed(2)} ליחידה · סף מינ׳ {p.threshold} {p.unit}
              {p.unitsPerCarton > 0 && ` · ${p.unitsPerCarton} ביחידה בקרטון`}
            </div>
          </div>
        </div>
        <div className="text-left">
          <div className="wh-display font-black text-2xl" style={{ color: low ? C.stamp : C.ink }}>
            {p.quantity}
          </div>
          <div className="text-xs" style={{ color: C.steel }}>{p.unit}</div>
        </div>
      </div>
      <div className="flex gap-2 mt-3 items-center">
        <label className="text-xs font-bold" style={{ color: C.steel }}>כמות סופית:</label>
        <input
          type="number"
          value={value === 0 ? "" : value}
          onChange={(e) => setValue(e.target.value === "" ? 0 : Number(e.target.value))}
          className="w-20 text-center p-2 rounded-2xl border"
          style={{ borderColor: C.kraftDark }}
        />
        <button
          onClick={() => onSetQty(p, Math.max(0, Number(value)))}
          disabled={!changed}
          className="flex-1 py-2 rounded-2xl font-bold"
          style={{
            background: changed ? C.sage : C.kraft,
            color: changed ? "#fff" : C.steel,
            cursor: changed ? "pointer" : "default",
          }}
        >
          עדכן
        </button>
      </div>
    </ShelfTag>
  );
}

function ScanResultCard({ scanResult, onAdjust, onClose, isManager }) {
  const [qty, setQty] = useState(1);
  const { code, product } = scanResult;

  if (!product) {
    return (
      <ShelfTag accent={C.stamp} style={{ marginBottom: 16 }}>
        <div className="wh-display font-bold" style={{ color: C.stamp }}>מוצר לא נמצא</div>
        <div className="text-xs my-1" style={{ color: C.steel, direction: "ltr", textAlign: "right" }}>
          ברקוד שנסרק: {code}
        </div>
        {isManager && (
          <p className="text-xs mb-2" style={{ color: C.steel }}>
            אפשר להוסיף מוצר חדש עם הברקוד הזה במסך ניהול.
          </p>
        )}
        <button onClick={onClose} className="w-full py-2 rounded-2xl font-bold" style={{ background: C.brand, color: "#fff" }}>
          סגור
        </button>
      </ShelfTag>
    );
  }

  return (
    <ShelfTag accent={C.sage} style={{ marginBottom: 16 }}>
      <div className="wh-display font-bold" style={{ color: C.ink }}>{product.name}</div>
      <div className="text-xs mb-2" style={{ color: C.steel }}>מלאי נוכחי: {product.quantity} {product.unit}</div>
      <div className="flex items-center gap-2 mb-3">
        <button onClick={() => setQty((q) => Math.max(1, q - 1))} className="px-3 py-1 rounded-2xl" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>−</button>
        <input
          type="number"
          value={qty}
          onChange={(e) => setQty(Math.max(1, Number(e.target.value)))}
          className="w-16 text-center p-1 rounded-2xl border"
          style={{ borderColor: C.kraftDark }}
        />
        <button onClick={() => setQty((q) => q + 1)} className="px-3 py-1 rounded-2xl" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>+</button>
      </div>
      <div className="flex gap-2">
        <button
          onClick={() => { onAdjust(product, -qty); onClose(); }}
          className="flex-1 py-2 rounded-2xl font-bold"
          style={{ background: C.stamp, color: "#fff" }}
        >
          הורד מלאי
        </button>
        <button
          onClick={() => { onAdjust(product, qty); onClose(); }}
          className="flex-1 py-2 rounded-2xl font-bold"
          style={{ background: C.sage, color: "#fff" }}
        >
          הוסף למלאי
        </button>
      </div>
      <button onClick={onClose} className="w-full mt-2 py-1 text-xs" style={{ color: C.steel }}>ביטול</button>
    </ShelfTag>
  );
}

/* ---------- Order Tab ---------- */
function useHebrewHolidays() {
  const [holidays, setHolidays] = useState([]);
  const [loadingHolidays, setLoadingHolidays] = useState(true);

  useEffect(() => {
    const start = new Date();
    const end = new Date();
    end.setDate(end.getDate() + 90);
    const fmt = (d) => isoLocalDate(d);
    const url = `https://www.hebcal.com/hebcal?v=1&cfg=json&maj=on&min=on&mod=on&start=${fmt(start)}&end=${fmt(end)}&lg=he`;
    fetch(url)
      .then((r) => r.json())
      .then((data) => {
        const items = (data.items || [])
          .filter((it) => it.category === "holiday")
          .map((it) => ({ date: it.date, title: it.hebrew || it.title }));
        setHolidays(items);
      })
      .catch(() => setHolidays([]))
      .finally(() => setLoadingHolidays(false));
  }, []);

  return { holidays, loadingHolidays };
}

/** Weekly Torah portions from Hebcal, keyed by the Shabbat they're read on. */
function useParshiot() {
  const [parshiot, setParshiot] = useState([]);

  useEffect(() => {
    const start = new Date();
    start.setDate(start.getDate() - 7);
    const end = new Date();
    end.setDate(end.getDate() + 120);
    const fmt = (d) => isoLocalDate(d);
    // s=on adds the weekly parasha to the results.
    const url = `https://www.hebcal.com/hebcal?v=1&cfg=json&s=on&start=${fmt(start)}&end=${fmt(end)}&lg=he`;

    fetch(url)
      .then((r) => r.json())
      .then((data) => {
        const items = (data.items || [])
          .filter((it) => it.category === "parashat")
          .map((it) => ({ date: it.date.slice(0, 10), title: it.hebrew || it.title }));
        setParshiot(items);
      })
      .catch(() => setParshiot([]));
  }, []);

  return parshiot;
}

/** The Saturday that closes the week starting on the given Sunday. */
function shabbatOfWeek(weekStartIsoStr) {
  const d = parseIsoLocal(weekStartIsoStr);
  d.setDate(d.getDate() + 6);
  return isoLocalDate(d);
}

/** ISO Sunday of next week. */
function nextWeekStartIso() {
  const d = parseIsoLocal(weekStartIso());
  d.setDate(d.getDate() + 7);
  return isoLocalDate(d);
}

function HebrewCalendarWidget() {
  const { holidays, loadingHolidays } = useHebrewHolidays();
  const [open, setOpen] = useState(false);

  function formatHebrewDate(iso) {
    try {
      return new Date(iso).toLocaleDateString("he-IL", { weekday: "short", day: "numeric", month: "short" });
    } catch (e) {
      return iso;
    }
  }

  return (
    <div className="mb-4">
      <button
        onClick={() => setOpen((v) => !v)}
        className="w-full py-2 rounded-2xl font-bold text-sm"
        style={{ background: C.accent2, color: "#fff" }}
      >
        📅 חגים ואירועים קרובים בלוח העברי {open ? "▲" : "▼"}
      </button>
      {open && (
        <ShelfTag accent={C.accent2} style={{ marginTop: 8 }}>
          {loadingHolidays ? (
            <p className="text-sm text-center" style={{ color: C.steel }}>טוען...</p>
          ) : holidays.length === 0 ? (
            <p className="text-sm text-center" style={{ color: C.steel }}>לא נמצאו אירועים קרובים</p>
          ) : (
            <div className="flex flex-col gap-2">
              {holidays.map((h, i) => (
                <div key={i} className="flex justify-between text-sm">
                  <span className="font-bold" style={{ color: C.ink }}>{h.title}</span>
                  <span style={{ color: C.steel }}>{formatHebrewDate(h.date)}</span>
                </div>
              ))}
            </div>
          )}
        </ShelfTag>
      )}
    </div>
  );
}

/* Consumption tracking: a product with a weekly-usage rate "burns down" its last
   received amount over time, so the app can flag a reorder without any stock count.
   coverageQty = units covered as of coverageAt; it depletes by weeklyUsage per week. */
function usageStatus(p, now) {
  const t = now || Date.now();
  const rate = Number(p && p.weeklyUsage) || 0;
  if (rate <= 0) return { tracked: false };
  const qty = Number(p.coverageQty) || 0;
  const at = p.coverageAt || 0;
  if (!at || qty <= 0) {
    return { tracked: true, started: !!at, remainingUnits: 0, remainingWeeks: 0, needsReorder: true };
  }
  const weeksElapsed = (t - at) / (7 * 24 * 3600 * 1000);
  const remainingUnits = Math.max(0, qty - rate * weeksElapsed);
  const remainingWeeks = remainingUnits / rate;
  return {
    tracked: true,
    started: true,
    remainingUnits,
    remainingWeeks,
    needsReorder: remainingWeeks <= 1, // less than ~a week of cover left
  };
}

function OrderTab({ lowStock, products, persistProducts, settings, persistSettings, isManager, tasks, persistTasks, deleteTasksById, menuItems, persistMenuItems, weeklyMenu, persistWeeklyMenu, showToast, dishTypes, persistDishTypes, currentUser, orderRequests, persistOrderRequests, notifyManagers, recordOrder, orderHistory, deleteOrderHistoryEntry, savedMenus, persistSavedMenus, orderModeSignal }) {
  const mayApprove = canSendOrders(currentUser);
  const myPending = (orderRequests || []).filter((r) => r.createdById === currentUser?.id && r.status === "pending");
  const suppliers = settings.suppliers || [];
  const [selectedSupplierId, setSelectedSupplierId] = useState(suppliers[0]?.id || "");
  const [manualPhone, setManualPhone] = useState(settings.supplierPhone || "");
  const [manualEmail, setManualEmail] = useState(settings.supplierEmail || "");
  const [channel, setChannel] = useState("whatsapp"); // "whatsapp" | "sms" | "email"
  const [orderMode, setOrderMode] = useState(() => (orderModeSignal && Date.now() - orderModeSignal.n < 10000 ? orderModeSignal.mode : "stock")); // "stock" | "menu" | "week" | "history" | "reminders"
  useEffect(() => { if (orderModeSignal && orderModeSignal.mode) setOrderMode(orderModeSignal.mode); }, [orderModeSignal]);
  const [qtys, setQtys] = useState({}); // start empty - no quantity is pre-filled; the user types what they want
  const [orderUnits, setOrderUnits] = useState({}); // productId -> chosen unit (יח׳/קרטון/ארגז) for this order, overrides the product's unit
  const [selectedMenuIds, setSelectedMenuIds] = useState([]);
  const [portions, setPortions] = useState(1);
  const [weekPortions, setWeekPortions] = useState(1);
  const [menuQtys, setMenuQtys] = useState({});
  const [weekQtys, setWeekQtys] = useState({});
  const [pickedIds, setPickedIds] = useState([]);        // which computed needs go on the order
  const [orderExtras, setOrderExtras] = useState({});    // productId -> qty, for items NOT in the menu
  const [extrasOpen, setExtrasOpen] = useState(false);
  const [extraSearch, setExtraSearch] = useState("");
  const [pendingOrder, setPendingOrder] = useState(null); // review sheet before anything is sent
  const [orderSearch, setOrderSearch] = useState("");
  const [orderSupplierFilter, setOrderSupplierFilter] = useState("all");
  const [supplierOverrides, setSupplierOverrides] = useState({}); // productId -> supplierId chosen at order time (overrides the product's default)
  const [adHocItems, setAdHocItems] = useState([]); // free-text products not in the catalog: { id, name, qty, supplierId }
  const [adHocName, setAdHocName] = useState("");
  const [showOrderSummary, setShowOrderSummary] = useState(false); // "סיכום לפי ספק" collapse in the menu order modes
  const [showUsage, setShowUsage] = useState(false);               // consumption-tracking panel (hidden by default)
  const [receiveFor, setReceiveFor] = useState(null);              // product id we're entering a received amount for
  const [receiveQty, setReceiveQty] = useState("");
  const [showToBuy, setShowToBuy] = useState(false);               // "to buy" notes panel (per supplier)
  const [toBuyName, setToBuyName] = useState("");
  const [toBuyQty, setToBuyQty] = useState("");
  const [toBuyUnit, setToBuyUnit] = useState("");
  const [toBuySupplier, setToBuySupplier] = useState("__unassigned__");
  const [toDraftSid, setToDraftSid] = useState(null); // supplier group whose "add to draft" picker is open
  const [toBuyProductId, setToBuyProductId] = useState(null); // inventory product picked from the suggestions
  const [orderNote, setOrderNote] = useState("שלום, הזמנה לשבוע:");
  // Suppliers already sent this round — their send button is hidden until the selection changes.
  const [sentSuppliers, setSentSuppliers] = useState([]);
  // Menu-time reminders: "order product X on day Y" — created as tasks so the existing
  // reminder engine fires them at the set time.
  const [remOpen, setRemOpen] = useState(false);
  const [showOnlyMarked, setShowOnlyMarked] = useState(false); // filter lists to show only marked items
  const [remProduct, setRemProduct] = useState("");
  const [remDate, setRemDate] = useState("");
  const [remTime, setRemTime] = useState("08:00");
  const [remNote, setRemNote] = useState("");
  const orderReminders = (tasks || [])
    .filter((t) => t.kind === "order-reminder" && t.status !== "done")
    .sort((a, b) => (a.followUpAt || 0) - (b.followUpAt || 0));
  async function createOrderReminder() {
    if (!remDate) { showToast("בחר יום לתזכורת"); return; }
    const name = remProduct.trim();
    const when = combineDateTime(remDate, remTime);
    const label = name ? `🛒 להזמין: ${name}` : "🛒 תזכורת הזמנה";
    const task = {
      id: genId(),
      kind: "order-reminder",
      title: `${label}${remNote.trim() ? ` — ${remNote.trim()}` : ""}`,
      description: "",
      location: "",
      assignedToId: "",
      priority: "normal",
      categoryId: "",
      followUpAt: when,
      status: "open",
      comments: [],
      createdAt: Date.now(),
      createdBy: currentUser?.name || "",
      createdById: currentUser?.id || "",
    };
    let baseTasks = tasks;
    try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) baseTasks = latest; } catch (e) {}
    await persistTasks([task, ...(baseTasks || [])]);
    setRemProduct(""); setRemNote(""); setRemDate("");
    showToast("התזכורת נוספה ✓");
  }
  async function deleteOrderReminder(id) {
    await deleteTasksById(id);
  }
  // Auto reminders from dishes marked "להזמין X ימים לפני" — kept in step with the menu.
  const remSyncBusy = useRef(false);
  async function syncMenuOrderReminders(showResult) {
    if (remSyncBusy.current) return;
    remSyncBusy.current = true;
    try {
      const wk = targetWeekStart;
      const desired = computeMenuOrderReminders(weeklyMenu, menuItems, wk, (settings && settings.onceDishReminders) || {});
      const desiredMap = new Map(desired.map((d) => [d.autoKey, d]));
      const now = Date.now();
      let base = tasks || [];
      try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) base = latest; } catch (e) {}
      const existingKeys = new Set(base.filter((t) => t.autoKey).map((t) => t.autoKey));
      let updated = 0;
      const removeIds = [];
      const kept = base.map((t) => {
        if (t.kind !== "order-reminder" || !t.autoKey || t.followUpFiredAt || t.status === "done") return t;
        const d = desiredMap.get(t.autoKey);
        if (!d) {
          if (t.autoWeek === wk) removeIds.push(t.id);
          return t;
        }
        if (d.followUpAt > now && (t.followUpAt !== d.followUpAt || t.title !== d.title)) {
          updated++;
          return { ...t, followUpAt: d.followUpAt, title: d.title };
        }
        return t;
      });
      const added = desired
        .filter((d) => !existingKeys.has(d.autoKey) && d.followUpAt > now)
        .map((d) => ({
          id: genId(),
          kind: "order-reminder",
          autoKey: d.autoKey,
          autoWeek: wk,
          title: d.title,
          description: "נוצר אוטומטית מהתפריט השבועי",
          location: "",
          assignedToId: "",
          priority: "normal",
          categoryId: "",
          followUpAt: d.followUpAt,
          status: "open",
          comments: [],
          createdAt: Date.now(),
          createdBy: currentUser?.name || "",
          createdById: currentUser?.id || "",
        }));
      if (added.length || updated) await persistTasks([...added, ...kept]);
      if (removeIds.length) await deleteTasksById(removeIds);
      if (showResult) {
        const n = added.length + updated + removeIds.length;
        showToast(n ? `תזכורות הזמנה עודכנו (${added.length} חדשות${removeIds.length ? `, ${removeIds.length} הוסרו` : ""}) ✓` : "התזכורות כבר מעודכנות ✓");
      }
    } catch (e) {
      if (showResult) showToast("עדכון התזכורות נכשל");
    } finally {
      remSyncBusy.current = false;
    }
  }
  // Auto-run when the menu or a dish's reminder setting changes (not on mere opening,
  // so viewing a different week doesn't create reminders by itself).
  const menuRemSig = JSON.stringify([
    weeklyMenu || {},
    (menuItems || []).filter((m) => dishOrderReminderOf(m)).map((m) => [m.id, m.name, m.orderReminder]),
    (settings && settings.onceDishReminders) || {},
  ]);
  const menuRemSigRef = useRef(null);
  useEffect(() => {
    if (menuRemSigRef.current === null) { menuRemSigRef.current = menuRemSig; return; }
    if (menuRemSigRef.current === menuRemSig) return;
    menuRemSigRef.current = menuRemSig;
    const t = setTimeout(() => { syncMenuOrderReminders(false); }, 1500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuRemSig]);
  async function saveDishReminder(itemId, rem) {
    await persistMenuItems((menuItems || []).map((m) => {
      if (m.id !== itemId) return m;
      const { orderReminder, ...rest } = m;
      return rem ? { ...rest, orderReminder: rem } : rest;
    }));
    showToast(rem ? "תזכורת ההזמנה נשמרה למנה ✓" : "תזכורת ההזמנה הוסרה");
  }
  async function dismissOrderReminder(t) {
    // Auto reminders are closed rather than deleted, so the menu sync won't recreate them.
    if (t.autoKey) {
      let base = tasks || [];
      try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) base = latest; } catch (e) {}
      await persistTasks(base.map((x) => (x.id === t.id ? { ...x, status: "done" } : x)));
    } else {
      await deleteOrderReminder(t.id);
    }
  }
  const [selectedForOrder, setSelectedForOrder] = useState([]);
  // Reset the "already sent" suppliers whenever the selection or mode changes.
  useEffect(() => { setSentSuppliers([]); }, [pickedIds, selectedForOrder, orderMode]);
  const [openPicker, setOpenPicker] = useState(null);
  const [weekView, setWeekView] = useState("grid"); // "grid" (like the Excel sheet) | "days"
  const [menuWeek, setMenuWeek] = useState("next"); // which week the printed menu is for
  const [parshaOverride, setParshaOverride] = useState("");
  const [savedMenusOpen, setSavedMenusOpen] = useState(false);

  // Keep the in-progress order (quantities, picks, extras, ad-hoc items) so it survives
  // switching tabs or reloading. Stored per-organization on this device.
  // Placed AFTER all the order state declarations so its dependencies are initialized.
  const orderDraftKey = `kitchen-order-draft::${getActiveOrg() || "_"}`;
  const orderHydratedRef = useRef(false);
  const [askOrderReset, setAskOrderReset] = useState(false);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(orderDraftKey);
      if (raw) {
        const d = JSON.parse(raw);
        if (d.qtys) setQtys(d.qtys);
        if (d.orderExtras) setOrderExtras(d.orderExtras);
        if (d.supplierOverrides) setSupplierOverrides(d.supplierOverrides);
        if (Array.isArray(d.pickedIds)) setPickedIds(d.pickedIds);
        if (Array.isArray(d.selectedForOrder)) setSelectedForOrder(d.selectedForOrder);
        if (Array.isArray(d.adHocItems)) setAdHocItems(d.adHocItems);
        if (d.menuQtys) setMenuQtys(d.menuQtys);
        if (d.weekQtys) setWeekQtys(d.weekQtys);
        // נשארה הזמנה מהפעם הקודמת? בכניסה הראשונה להזמנות באותה פתיחה של האפליקציה – שואלים אם לאפס
        const filled = (o) => o && Object.values(o).some((v) => (typeof v === "object" && v ? Object.keys(v).length > 0 : Number(v) > 0 || v === true));
        const hasContent = filled(d.qtys) || filled(d.menuQtys) || filled(d.weekQtys) || filled(d.orderExtras)
          || (d.pickedIds || []).length > 0 || (d.selectedForOrder || []).length > 0 || (d.adHocItems || []).length > 0;
        if (hasContent && !window.__orderResetAsked) setAskOrderReset(true);
      }
    } catch (e) {}
    window.__orderResetAsked = true;
    orderHydratedRef.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!orderHydratedRef.current) return;
    try {
      localStorage.setItem(orderDraftKey, JSON.stringify({ qtys, orderExtras, supplierOverrides, pickedIds, selectedForOrder, adHocItems, menuQtys, weekQtys }));
    } catch (e) {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qtys, orderExtras, supplierOverrides, pickedIds, selectedForOrder, adHocItems, menuQtys, weekQtys]);
  function clearOrderDraft() {
    setQtys({}); setOrderExtras({}); setSupplierOverrides({}); setPickedIds([]); setSelectedForOrder([]); setAdHocItems([]); setMenuQtys({}); setWeekQtys({});
    try { localStorage.removeItem(orderDraftKey); } catch (e) {}
    showToast("טיוטת ההזמנה נוקתה");
  }

  const [drafts, setDrafts] = useState([]);
  const [editingDraftId, setEditingDraftId] = useState(null); // which saved draft the review sheet is editing (null = brand-new order)
  const [sheetAddSearch, setSheetAddSearch] = useState(""); // add-a-product box inside the review sheet
  function addProductToPending(product) {
    setPendingOrder((po) => {
      if (!po) return po;
      if (po.items.some((it) => it.product.id === product.id)) {
        return { ...po, items: po.items.map((it) => (it.product.id === product.id ? { ...it, qty: (Number(it.qty) || 0) + 1 } : it)) };
      }
      return { ...po, items: [...po.items, { product, qty: 1 }] };
    });
    setSheetAddSearch("");
  }
  useEffect(() => {
    loadKey(KEYS.orderDrafts, []).then((d) => setDrafts(Array.isArray(d) ? d : [])).catch(() => {});
  }, []);
  async function persistDrafts(next) { setDrafts(next); await saveKey(KEYS.orderDrafts, next); }
  // Whenever an order for a specific supplier is opened (any mode, or a draft), automatically
  // add that supplier's items from the "to buy" list that aren't in it yet.
  useEffect(() => {
    if (!pendingOrder) return;
    const sid = pendingOrder.supplierId;
    if (!sid || sid === "__unassigned__" || pendingOrder.toBuyCheckedFor === sid) return;
    const list = settings && Array.isArray(settings.toBuy) ? settings.toBuy : [];
    const already = new Set(pendingOrder.toBuyIds || []);
    const names = new Set((pendingOrder.items || []).map(({ product }) => String(product?.name || "").trim()));
    const ids = new Set((pendingOrder.items || []).map(({ product }) => product?.id));
    const extra = list.filter((n) => (n.supplierId || "__unassigned__") === sid && !already.has(n.id)
      && !(n.productId && ids.has(n.productId)) && !names.has(String(n.name).trim()));
    setPendingOrder((po) => {
      if (!po || po.supplierId !== sid) return po;
      if (extra.length === 0) return { ...po, toBuyCheckedFor: sid };
      return {
        ...po,
        items: [...po.items, ...extra.map(toBuyLine)],
        toBuyIds: [...(po.toBuyIds || []), ...extra.map((n) => n.id)],
        toBuyAuto: (po.toBuyAuto || 0) + extra.length,
        toBuyCheckedFor: sid,
      };
    });
  }, [pendingOrder?.supplierId, pendingOrder?.toBuyCheckedFor, !!pendingOrder]);
  function saveDraftFromPending() {
    if (!pendingOrder) return;
    const items = pendingOrder.items
      .filter(({ qty }) => Number(qty) > 0)
      .map(({ product, qty }) => ({ productId: product.id, name: product.name, unit: product.unit, price: Number(product.price || 0), qty }));
    if (items.length === 0) { showToast("אין מוצרים לשמירה - הכמות של כולם אפס"); return; }
    if (editingDraftId) {
      // Editing an existing draft: update it in place instead of creating a duplicate.
      persistDrafts(
        drafts.map((d) =>
          d.id === editingDraftId
            ? { ...d, supplierId: pendingOrder.supplierId, title: pendingOrder.title || "הזמנה", items, updatedAt: Date.now() }
            : d
        )
      );
      showToast("הטיוטה עודכנה");
    } else {
      const draft = {
        id: genId(),
        createdAt: Date.now(),
        by: currentUser?.name || "",
        supplierId: pendingOrder.supplierId,
        title: pendingOrder.title || "הזמנה",
        items,
      };
      persistDrafts([draft, ...drafts]);
      showToast("ההזמנה נשמרה כטיוטה");
    }
    consumeToBuy(pendingOrder);
    setPendingOrder(null);
    setEditingDraftId(null);
  }
  function loadDraft(draft) {
    const items = draft.items.map((it) => ({
      product: (() => {
        const real = products.find((p) => p.id === it.productId);
        return real ? { ...real, unit: it.unit || real.unit } : { id: it.productId, name: it.name, unit: it.unit, price: it.price };
      })(),
      qty: it.qty,
    }));
    setEditingDraftId(draft.id);
    setPendingOrder({ items, supplierId: draft.supplierId, title: draft.title || "הזמנה", isRequest: !mayApprove, sourceLabel: draft.title || "הזמנה" });
  }
  function deleteDraft(id) { persistDrafts(drafts.filter((d) => d.id !== id)); }

  // ---------- ייבוא הזמנה: הדבקת "שם מוצר + כמות" או קובץ אקסל/CSV ----------
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importFile, setImportFile] = useState(null); // { fileName, headers, data, nameCol, qtyCol }
  const [importSupplier, setImportSupplier] = useState("__auto__");
  const [importBusy, setImportBusy] = useState(false);
  const [importSkip, setImportSkip] = useState([]); // indexes of preview rows the user removed
  const [sheetPasteOpen, setSheetPasteOpen] = useState(false);
  const [sheetPasteText, setSheetPasteText] = useState("");
  const [importUnit, setImportUnit] = useState(""); // "" = לפי כותרת עמודת הכמות
  const [importUnitAll, setImportUnitAll] = useState(false); // גם למוצרים שקיימים במלאי
  const [sheetPasteUnit, setSheetPasteUnit] = useState("יח׳");
  const importFileRef = useRef(null);
  const unitList = unitOptions(settings);
  /** יחידה לפי כותרת עמודת הכמות: "כמות ארגזים" -> ארגז */
  function guessImportUnit(f) {
    const h = f ? String(f.headers[f.qtyCol] || "") : "";
    if (/ארגז/.test(h)) return "ארגז";
    if (/קרטון/.test(h)) return "קרטון";
    if (/בקבוק/.test(h)) return "בקבוק";
    if (/מארז/.test(h)) return "מארז";
    if (/ק"ג|קילו/.test(h)) return 'ק"ג';
    return "יח׳";
  }
  function updatePendingUnit(productId, unit) {
    setPendingOrder((po) => (po ? { ...po, items: po.items.map((it) => (it.product.id === productId ? { ...it, product: { ...it.product, unit } } : it)) } : po));
  }

  const normImportName = (s) => String(s == null ? "" : s).replace(/["'׳״`]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  const importNum = (v) => {
    if (typeof v === "number") return v;
    const t = String(v == null ? "" : v).trim().replace(",", ".");
    return /^\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
  };

  /** טקסט מודבק -> שורות {name, qty}. כל שורה: "שם מוצר 3", "3 שם מוצר", "שם מוצר, 3" או עמודות מאקסל (טאב). */
  function parseImportText(text) {
    const rows = [];
    String(text || "").split(/\r?\n/).forEach((raw) => {
      const line = raw.replace(/^\s*[-•*·]+\s*/, "").trim();
      if (!line) return;
      const parts = line.split(/\t|;|,(?!\d)/).map((x) => x.trim()).filter(Boolean);
      let name = "", qty = NaN;
      if (parts.length >= 2) {
        const texts = parts.filter((p) => isNaN(importNum(p)));
        const nums = parts.filter((p) => !isNaN(importNum(p)));
        name = texts.join(" ");
        qty = nums.length ? importNum(nums[0]) : NaN;
      } else {
        const tail = line.match(/^(.*?\S)\s*[-–:x×*]?\s*(\d+(?:[.,]\d+)?)$/);
        const head = line.match(/^(\d+(?:[.,]\d+)?)\s*[-–:x×*]?\s*(.+)$/);
        if (tail && isNaN(importNum(tail[1]))) { name = tail[1]; qty = importNum(tail[2]); }
        else if (head) { name = head[2]; qty = importNum(head[1]); }
        else name = line;
      }
      name = name.replace(/[-–:x×*]\s*$/, "").trim();
      if (!name) return;
      rows.push({ name, qty: isNaN(qty) ? 1 : qty });
    });
    return rows;
  }

  /** קורא קובץ ומנחש איזו עמודה היא שם המוצר ואיזו הכמות (אפשר לשנות אחר כך) */
  async function handleImportFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportBusy(true);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array" });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" });
      const isText = (v) => String(v).trim() !== "" && isNaN(importNum(v));
      // שורת הכותרות: השורה הראשונה עם לפחות שני תאים מלאים
      let hIdx = grid.findIndex((r) => (r || []).filter((v) => String(v).trim() !== "").length >= 2);
      if (hIdx < 0) hIdx = 0;
      const width = Math.max(...grid.map((r) => (r || []).length), 1);
      let headers = Array.from({ length: width }, (_, i) => String((grid[hIdx] || [])[i] ?? "").trim());
      let data = grid.slice(hIdx + 1);
      // אם שורת ה"כותרות" היא בעצם נתונים (שם + מספר) – אין כותרות
      const hasNumHeader = headers.some((h) => h && !isNaN(importNum(h)));
      if (hasNumHeader) { data = grid.slice(hIdx); headers = headers.map(() => ""); }
      headers = headers.map((h, i) => h || `עמודה ${i + 1}`);
      const colIsText = (i) => data.filter((r) => isText((r || [])[i])).length;
      const colIsNum = (i) => data.filter((r) => !isNaN(importNum((r || [])[i])) && String((r || [])[i]).trim() !== "").length;
      let nameCol = headers.findIndex((h) => /מוצר|שם|פריט|תיאור/.test(h));
      if (nameCol < 0) nameCol = headers.map((_, i) => i).sort((a, b) => colIsText(b) - colIsText(a))[0];
      let qtyCol = headers.findIndex((h, i) => i !== nameCol && /כמות|כמ'|יח'|qty/i.test(h));
      if (qtyCol < 0) qtyCol = headers.findIndex((_, i) => i !== nameCol && colIsNum(i) > 0);
      setImportFile({ fileName: file.name, headers, data, nameCol, qtyCol });
      setImportText("");
      setImportSkip([]);
    } catch (err) {
      console.error(err);
      showToast("שגיאה בקריאת הקובץ. ודא שזה קובץ Excel או CSV תקין");
    } finally {
      setImportBusy(false);
      if (importFileRef.current) importFileRef.current.value = "";
    }
  }

  function importRowsFromFile(f) {
    if (!f) return [];
    return f.data
      .map((r) => ({ name: String((r || [])[f.nameCol] ?? "").replace(/\s+/g, " ").trim(), qty: importNum((r || [])[f.qtyCol]) }))
      .filter((r) => r.name && isNaN(importNum(r.name)) && !isNaN(r.qty) && r.qty > 0);
  }

  /** מוצא את המוצר במלאי: קודם שם זהה, ואחר כך התאמה חלקית אם יש רק מועמד אחד */
  function matchImportProduct(name) {
    const n = normImportName(name);
    if (!n) return null;
    const names = (p) => [normImportName(p.name), normImportName(p.orderName)].filter(Boolean);
    const exact = products.find((p) => names(p).includes(n));
    if (exact) return exact;
    if (n.length < 3) return null;
    const partial = products.filter((p) => names(p).some((pn) => pn.length >= 3 && (pn.includes(n) || n.includes(pn))));
    return partial.length === 1 ? partial[0] : null;
  }

  /** שורות -> שורות הזמנה. מוצר שלא נמצא במלאי נכנס כשורה חופשית (כמו ב"לקנות") */
  function importRowsToItems(rows, existing = [], unit = "יח׳", unitAll = false) {
    const items = existing.map((it) => ({ ...it }));
    rows.forEach((r) => {
      const qty = Number(r.qty) || 0;
      if (qty <= 0) return;
      const real = matchImportProduct(r.name);
      const idx = real
        ? items.findIndex((it) => it.product.id === real.id)
        : items.findIndex((it) => normImportName(it.product.name) === normImportName(r.name));
      if (idx >= 0) { items[idx] = { ...items[idx], qty: (Number(items[idx].qty) || 0) + qty }; return; }
      items.push({
        product: real
          ? (unitAll ? { ...real, unit } : real)
          : { id: "imp-" + genId(), name: r.name, unit, price: 0, quantity: 0, supplierId: null },
        qty,
      });
    });
    return items;
  }

  function resetImport() {
    setImportOpen(false); setImportText(""); setImportFile(null); setImportSupplier("__auto__"); setImportSkip([]); setImportUnit(""); setImportUnitAll(false);
  }

  function openImportedOrder(rows) {
    if (rows.length === 0) { showToast("לא נמצאו שורות עם שם מוצר וכמות"); return; }
    const items = importRowsToItems(rows, [], importUnit || guessImportUnit(importFile), importUnitAll);
    let sid = importSupplier;
    if (sid === "__auto__") {
      const sids = new Set(items.filter((it) => !String(it.product.id).startsWith("imp-")).map((it) => it.product.supplierId || "__unassigned__"));
      sid = sids.size === 1 ? [...sids][0] : "__unassigned__";
    }
    const supName = sid === "__unassigned__" ? "" : (suppliers.find((s) => s.id === sid)?.name || "");
    setSelectedSupplierId(sid !== "__unassigned__" && suppliers.some((s) => s.id === sid) ? sid : "__manual__");
    setEditingDraftId(null);
    setPendingOrder({ items, title: supName ? `הזמנה — ${supName}` : "הזמנה מיובאת", supplierId: sid, isRequest: !mayApprove, sourceLabel: "ייבוא" });
    resetImport();
  }

  /** הדבקת רשימה לתוך הזמנה/טיוטה שכבר פתוחה */
  function addPastedToPending() {
    const rows = parseImportText(sheetPasteText);
    if (rows.length === 0) { showToast("הדבק שורות של שם מוצר וכמות"); return; }
    setPendingOrder((po) => (po ? { ...po, items: importRowsToItems(rows, po.items, sheetPasteUnit) } : po));
    setSheetPasteText(""); setSheetPasteOpen(false);
    showToast(`נוספו ${rows.length} שורות להזמנה`);
  }

  function importPanel() {
    const allRows = importFile ? importRowsFromFile(importFile) : parseImportText(importText);
    const rows = allRows.filter((_, i) => !importSkip.includes(i));
    const matchedCount = rows.filter((r) => matchImportProduct(r.name)).length;
    if (!importOpen) {
      return (
        <button
          onClick={() => setImportOpen(true)}
          className="w-full py-2 mb-4 rounded-2xl text-sm font-bold"
          style={{ background: C.kraft, color: C.ink, border: `1.5px dashed ${C.kraftDark}` }}
        >
          📥 ייבוא הזמנה — הדבקת מוצרים וכמויות או קובץ אקסל
        </button>
      );
    }
    const selStyle = { borderColor: C.kraftDark, background: C.kraft };
    return (
      <ShelfTag accent={C.brand} style={{ marginBottom: 16 }}>
        <div className="flex items-center mb-2">
          <span className="flex-1 font-bold" style={{ color: C.ink }}>📥 ייבוא הזמנה</span>
          <button onClick={resetImport} className="text-sm px-2" style={{ color: C.steel }}>✕ סגור</button>
        </div>

        {!importFile && (
          <>
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>
              הדבק כאן שם מוצר וכמות — שורה לכל מוצר (אפשר גם להעתיק שתי עמודות ישר מאקסל)
            </label>
            <textarea
              value={importText}
              onChange={(e) => { setImportText(e.target.value); setImportSkip([]); }}
              rows={5}
              placeholder={"ספרינג מנגו 2\nשוופס אפרסק 3\nקולה RC, 60"}
              className="w-full p-2 rounded-2xl border text-sm mb-2"
              style={selStyle}
            />
          </>
        )}

        <div className="flex items-center gap-2 mb-2">
          <input ref={importFileRef} type="file" accept=".xlsx,.xls,.csv" onChange={handleImportFile} style={{ display: "none" }} />
          <button
            onClick={() => importFileRef.current?.click()}
            className="flex-1 py-2 rounded-2xl text-sm font-bold"
            style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
          >
            {importBusy ? "קורא..." : importFile ? `📄 ${importFile.fileName} (החלף)` : "📄 או בחר קובץ Excel / CSV"}
          </button>
          {importFile && (
            <button onClick={() => { setImportFile(null); setImportSkip([]); }} className="px-3 py-2 rounded-2xl text-sm" style={{ background: C.kraft, color: C.stamp }}>
              הסר קובץ
            </button>
          )}
        </div>

        {importFile && (
          <div className="flex gap-2 mb-2">
            <label className="flex-1 text-xs" style={{ color: C.steel }}>
              עמודת שם מוצר
              <select value={importFile.nameCol} onChange={(e) => { setImportFile({ ...importFile, nameCol: Number(e.target.value) }); setImportSkip([]); }}
                className="w-full p-2 rounded-2xl border text-sm" style={selStyle}>
                {importFile.headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
              </select>
            </label>
            <label className="flex-1 text-xs" style={{ color: C.steel }}>
              עמודת כמות
              <select value={importFile.qtyCol} onChange={(e) => { setImportFile({ ...importFile, qtyCol: Number(e.target.value) }); setImportSkip([]); }}
                className="w-full p-2 rounded-2xl border text-sm" style={selStyle}>
                {importFile.headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
              </select>
            </label>
          </div>
        )}

        <div className="flex items-end gap-2 mb-2">
          <label className="flex-1 text-xs" style={{ color: C.steel }}>
            יחידה למוצרים חדשים
            <select value={importUnit || guessImportUnit(importFile)} onChange={(e) => setImportUnit(e.target.value)}
              className="w-full p-2 rounded-2xl border text-sm" style={selStyle}>
              {unitOptions(settings, [guessImportUnit(importFile)]).map((u) => <option key={u} value={u}>{u}</option>)}
            </select>
          </label>
          <label className="flex-1 text-xs flex items-center gap-1 pb-2" style={{ color: C.ink }}>
            <input type="checkbox" checked={importUnitAll} onChange={(e) => setImportUnitAll(e.target.checked)} />
            גם למוצרים שקיימים במלאי
          </label>
        </div>

        <label className="text-xs block mb-2" style={{ color: C.steel }}>
          ספק
          <select value={importSupplier} onChange={(e) => setImportSupplier(e.target.value)} className="w-full p-2 rounded-2xl border text-sm" style={selStyle}>
            <option value="__auto__">אוטומטי — לפי הספק של המוצרים</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            <option value="__unassigned__">ספק כללי (אבחר בהמשך)</option>
          </select>
        </label>

        {allRows.length > 0 && (
          <>
            <div className="text-xs font-bold mb-1" style={{ color: C.steel }}>
              {rows.length} שורות · {matchedCount} נמצאו במלאי ✓ · {rows.length - matchedCount} חדשים ➕
            </div>
            <div className="rounded-2xl mb-2" style={{ border: `1px solid ${C.kraftDark}`, maxHeight: 240, overflowY: "auto" }}>
              {allRows.map((r, i) => {
                if (importSkip.includes(i)) return null;
                const m = matchImportProduct(r.name);
                return (
                  <div key={i} className="flex items-center gap-2 px-2 py-1 text-sm" style={{ borderTop: i ? `1px solid ${C.kraftDark}` : "none", background: C.kraft }}>
                    <span style={{ width: 18, color: m ? C.sage : C.accent }}>{m ? "✓" : "➕"}</span>
                    <span className="flex-1" style={{ color: C.ink }}>
                      {r.name}
                      {m && normImportName(m.name) !== normImportName(r.name) && (
                        <span className="text-xs" style={{ color: C.steel }}> ← {m.name}</span>
                      )}
                    </span>
                    <span className="font-bold" style={{ color: C.ink }}>
                      {r.qty} <span className="text-xs font-normal" style={{ color: C.steel }}>{m && !importUnitAll ? m.unit : (importUnit || guessImportUnit(importFile))}</span>
                    </span>
                    <button onClick={() => setImportSkip([...importSkip, i])} title="הסר שורה" style={{ color: C.stamp, padding: "0 4px" }}>✕</button>
                  </div>
                );
              })}
            </div>
            <p className="text-xs mb-2" style={{ color: C.steel }}>
              ✓ = מוצר שקיים במלאי. ➕ = שורה חופשית שתישלח לספק בשם שהוקלד (לא נוסף למלאי).
            </p>
          </>
        )}

        <button
          onClick={() => openImportedOrder(rows)}
          disabled={rows.length === 0}
          className="w-full py-2 rounded-2xl text-sm font-bold"
          style={{ background: rows.length ? C.brand : C.kraftDark, color: "#fff" }}
        >
          פתח הזמנה לבדיקה ({rows.length})
        </button>
      </ShelfTag>
    );
  }
  // Close the review sheet without saving, and forget which draft we were editing.
  function closePendingSheet() { setPendingOrder(null); setEditingDraftId(null); }
  // Edit a line inside the review sheet (used for both new orders and loaded drafts).
  function updatePendingQty(productId, nextQty) {
    setPendingOrder((po) => {
      if (!po) return po;
      const q = Math.max(0, Math.round(Number(nextQty) || 0));
      return { ...po, items: po.items.map((it) => (it.product.id === productId ? { ...it, qty: q } : it)) };
    });
  }
  function removePendingItem(productId) {
    setPendingOrder((po) => {
      if (!po) return po;
      return { ...po, items: po.items.filter((it) => it.product.id !== productId) };
    });
  }
  // Reorder a line in the review sheet before sending, so the message to the supplier
  // comes out in the order the user wants.
  function movePendingItem(index, dir) {
    setPendingOrder((po) => {
      if (!po) return po;
      const items = [...po.items];
      const j = index + dir;
      if (j < 0 || j >= items.length) return po;
      const tmp = items[index];
      items[index] = items[j];
      items[j] = tmp;
      return { ...po, items };
    });
  }
  const parshiot = useParshiot();

  // The menu you plan is normally for the coming week, so that's the default.
  const targetWeekStart = menuWeek === "next" ? nextWeekStartIso() : weekStartIso();
  const targetShabbat = shabbatOfWeek(targetWeekStart);
  const autoParsha = parshiot.find((p) => p.date === targetShabbat)?.title || "";
  const parshaTitle = parshaOverride.trim() || autoParsha;
  const { holidays } = useHebrewHolidays();

  function dateForWeekdayIndex(idx) {
    const d = parseIsoLocal(targetWeekStart);
    d.setDate(d.getDate() + idx);
    return d;
  }
  function holidayForDate(d) {
    const iso = isoLocalDate(d);
    return holidays.find((h) => h.date.slice(0, 10) === iso);
  }

  useEffect(() => {
    // Keep only quantities the user actually typed for items still low on stock.
    // Don't auto-fill any suggested amount - boxes stay empty until the user enters a number.
    setQtys((prev) => {
      const next = {};
      lowStock.forEach((p) => { if (prev[p.id] != null) next[p.id] = prev[p.id]; });
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lowStock.length]);

  // Deliberately no auto-selection: the user decides what actually goes on the order.
  // (Previously every low-stock item was pre-ticked, which made it easy to send things
  // nobody meant to order.) The "סמן הכל" button is there when you do want them all.

  function toggleMenuItem(id) {
    setSelectedMenuIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  }

  // Free-text notes per calendar date in the menu ("מסיבת חנוכה"), kept in settings.
  const menuDayNotes = (settings && settings.menuDayNotes) || {};
  const [dayNoteEdit, setDayNoteEdit] = useState(null); // { iso, label, text }
  function openDayNoteEditor(idx, label) {
    const iso = menuDayIso(targetWeekStart, idx);
    setDayNoteEdit({ iso, label, text: menuDayNotes[iso] || "" });
  }
  async function saveDayNote(iso, text) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 30);
    const cutoffIso = isoLocalDate(cutoff);
    const next = {};
    Object.entries(menuDayNotes).forEach(([k, v]) => { if (k >= cutoffIso && v) next[k] = v; });
    const t = String(text || "").trim();
    if (t) next[iso] = t; else delete next[iso];
    await persistSettings({ ...settings, menuDayNotes: next });
    showToast(t ? "ההערה נשמרה ✓" : "ההערה הוסרה");
  }
  // Order reminders attached to one-time dishes, keyed by menu cell (see onceCellKey).
  const onceDishReminders = (settings && settings.onceDishReminders) || {};
  async function saveOnceDishReminder(cellKey, rem) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 14);
    const cutoffIso = isoLocalDate(cutoff);
    const next = {};
    Object.entries(onceDishReminders).forEach(([k, v]) => { if (k.split("|")[0] >= cutoffIso && v) next[k] = v; });
    if (rem) next[cellKey] = rem; else delete next[cellKey];
    if (!rem && !onceDishReminders[cellKey]) return;
    await persistSettings({ ...settings, onceDishReminders: next });
    if (rem) showToast("נוספה תזכורת לקנות ✓");
  }
  function dayNoteFor(idx) {
    return menuDayNotes[menuDayIso(targetWeekStart, idx)] || "";
  }

  async function setWeekSlot(day, slot, dishType, menuItemId) {
    const daySlots = weeklyMenu[day] || {};
    const slotTypes = daySlots[slot] || {};
    const next = {
      ...weeklyMenu,
      [day]: { ...daySlots, [slot]: { ...slotTypes, [dishType]: menuItemId || null } },
    };
    await persistWeeklyMenu(next);

    // Auto-check: is this exact dish already planned in another meal on the same day?
    // (e.g. the same side dish in both lunch and dinner). Warns without blocking.
    if (menuItemId) {
      const otherSlot = MEAL_SLOTS.find(([sk]) => {
        if (sk === slot) return false;
        const sel = next[day]?.[sk] || {};
        return Object.values(sel).includes(menuItemId);
      });
      if (otherSlot) {
        const nm = resolveMenuCell(menuItemId, menuItems, targetWeekStart)?.name || "המנה";
        showToast(`⚠️ "${nm}" כבר מתוכננת היום ב${otherSlot[1]}`);
      }
    }
  }

  // Compute what's needed for the selected menu items (x portions) minus current stock
  const menuNeeds = (() => {
    const needed = {}; // productId -> total qty needed
    menuItems
      .filter((m) => selectedMenuIds.includes(m.id))
      .forEach((m) => {
        (m.ingredients || []).forEach((ing) => {
          needed[ing.productId] = (needed[ing.productId] || 0) + ing.qty * Number(portions || 1);
        });
      });
    return Object.entries(needed)
      .map(([productId, totalNeeded]) => {
        const product = products.find((p) => p.id === productId);
        if (!product) return null;
        const deficit = Math.max(0, totalNeeded - Number(product.quantity));
        return { product, totalNeeded, deficit };
      })
      .filter(Boolean);
  })();

  // Compute needs for the entire week's plan (every filled slot/dish-type, once each, times weekPortions)
  const weekNeeds = (() => {
    const needed = {};
    const chosenDishNames = [];
    const problems = {}; // dishes on the menu that bring no products to the order
    const sources = {}; // productId -> [{ day, slot, dish }] — where in the menu it comes from
    WEEK_DAYS.forEach(([dayKey, dayLabel]) => {
      MEAL_SLOTS.forEach(([slotKey, slotLabel]) => {
        // Count ONLY the cells that are actually shown in the menu grid (the rows of
        // this meal). Old values stored under rows that were removed or moved to the
        // other meal stay hidden in the data — counting them brought back dishes from
        // previous weeks that no longer appear in the menu.
        const slotMap = weeklyMenu[dayKey]?.[slotKey] || {};
        dishTypesForSlot(dishTypes, slotKey).map((dt) => slotMap[dt.id]).forEach((menuItemId) => {
          if (!menuItemId) return;
          const m = menuItems.find((mi) => mi.id === menuItemId);
          if (!m) return;
          chosenDishNames.push(m.name);
          const ings = (m.ingredients || []).filter((ing) => ing && ing.productId);
          const missing = ings.filter((ing) => !products.some((p) => p.id === ing.productId));
          if (ings.length === 0) problems[m.id] = { dish: m, reason: "none" };
          else if (missing.length === ings.length) problems[m.id] = { dish: m, reason: "deleted" };
          ings.forEach((ing) => {
            needed[ing.productId] = (needed[ing.productId] || 0) + (Number(ing.qty) || 0) * Number(weekPortions || 1);
            (sources[ing.productId] = sources[ing.productId] || []).push({ day: dayLabel.replace(/^יום /, ""), slot: slotLabel, dish: m.name });
          });
        });
      });
    });
    const rows = Object.entries(needed)
      .map(([productId, totalNeeded]) => {
        const product = products.find((p) => p.id === productId);
        if (!product) return null;
        const deficit = Math.max(0, totalNeeded - Number(product.quantity));
        return { product, totalNeeded, deficit, sources: sources[productId] || [] };
      })
      .filter(Boolean);
    return { rows, chosenDishNames, problems: Object.values(problems) };
  })();

  // Quick-fix from the order screen: link a product to a dish that has none.
  const [fixPick, setFixPick] = useState({}); // dishId -> { productId, qty }
  async function addIngredientToDish(dish) {
    const f = fixPick[dish.id] || {};
    if (!f.productId) return showToast("בחר מוצר");
    if (!persistMenuItems) return showToast("אפשר להוסיף רכיבים בניהול ← תפריט");
    const qty = Number(f.qty) > 0 ? Number(f.qty) : 1;
    const next = (menuItems || []).map((m) =>
      m.id === dish.id
        ? { ...m, ingredients: [...(m.ingredients || []).filter((i) => i && i.productId && products.some((p) => p.id === i.productId)), { ingId: genId(), label: "", productId: f.productId, qty }] }
        : m
    );
    await persistMenuItems(next);
    setFixPick((x) => ({ ...x, [dish.id]: {} }));
    showToast(`המוצר נוסף ל"${dish.name}" ✓`);
  }

  // How much was ordered LAST time for each product, from order history (newest first).
  // Matched by productId when available, otherwise by name (older history had no id).
  const lastOrderedQty = (() => {
    const map = {};
    const byName = {};
    (orderHistory || []).forEach((o) => {
      (o && o.items || []).forEach((it) => {
        const q = Number(it.qty) || 0;
        if (q <= 0) return;
        if (it.productId != null && map[it.productId] == null) map[it.productId] = q;
        if (it.name && byName[it.name] == null) byName[it.name] = q;
      });
    });
    return { byId: map, byName };
  })();
  function lastQtyFor(product) {
    if (!product) return undefined;
    if (lastOrderedQty.byId[product.id] != null) return lastOrderedQty.byId[product.id];
    if (lastOrderedQty.byName[product.name] != null) return lastOrderedQty.byName[product.name];
    return undefined;
  }

  // Default the quantity to what the user typed, else last week's order, else the deficit.
  function getQty(store, product, deficit) {
    if (store[product.id] != null) return store[product.id];
    const last = lastQtyFor(product);
    return last != null ? last : deficit;
  }

  function togglePicked(id) {
    setPickedIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  }

  /* The order = the needs you actually ticked + anything you added manually.
     Nothing is ticked by default: a product only ships if you chose it. */
  function buildOrderRows(needs, qtyStore) {
    const rows = needs
      .filter((n) => pickedIds.includes(n.product.id))
      .map((n) => ({ product: n.product, qty: getQty(qtyStore, n.product, n.deficit) }));

    Object.entries(orderExtras).forEach(([pid, qty]) => {
      if (rows.some((r) => r.product.id === pid)) return; // already covered by the menu
      const product = products.find((p) => p.id === pid);
      if (product && Number(qty) > 0) rows.push({ product, qty: Number(qty) });
    });

    // Free-text products that aren't in the catalog at all.
    adHocItems.forEach((it) => {
      if (Number(it.qty) > 0) {
        rows.push({
          product: {
            id: it.id,
            name: it.name,
            unit: "",
            price: 0,
            quantity: 0,
            supplierId: it.supplierId && it.supplierId !== "__unassigned__" ? it.supplierId : null,
          },
          qty: Number(it.qty),
        });
      }
    });

    return rows.filter((r) => Number(r.qty) > 0);
  }

  function groupRowsBySupplier(rows) {
    const groups = {};
    rows.forEach((r) => {
      // A supplier chosen at order time wins over the product's default supplier.
      const key = supplierOverrides[r.product.id] || r.product.supplierId || "__unassigned__";
      (groups[key] = groups[key] || []).push(r);
    });
    return groups;
  }

  // A read-only review of the whole order, grouped by supplier, showing exactly the
  // text that will go out to each one - so nothing gets missed before sending.
  function orderSummaryPanel(rows) {
    const list = (rows || []).filter((r) => Number(r.qty) > 0);
    if (list.length === 0) return null;
    const groups = groupRowsBySupplier(list);
    const lineFor = (r) =>
      `- ${r.qty} ${r.product.unit || ""} ${(r.product.orderName && r.product.orderName.trim()) || r.product.name}`
        .replace(/\s+/g, " ")
        .trim();
    return (
      <ShelfTag accent={C.accent} style={{ marginBottom: 12 }}>
        <button onClick={() => setShowOrderSummary((s) => !s)} className="w-full flex justify-between items-center">
          <span className="wh-display font-bold text-sm" style={{ color: C.ink }}>📋 סיכום ההזמנה לפי ספק ({list.length} מוצרים)</span>
          <span style={{ color: C.steel }}>{showOrderSummary ? "▲" : "▼"}</span>
        </button>
        {showOrderSummary && (
          <div className="mt-2 flex flex-col gap-3">
            {Object.entries(groups).map(([sid, items]) => {
              const supplierName = sid === "__unassigned__" ? "ספק כללי (לא משויך)" : suppliers.find((s) => s.id === sid)?.name || "ספק";
              const alreadySent = sentSuppliers.includes(sid);
              const body = orderNote.trim() ? `${orderNote.trim()}\n\n${items.map(lineFor).join("\n")}` : items.map(lineFor).join("\n");
              return (
                <div key={sid} className="p-2 rounded-xl" style={{ background: "#fff", border: `1px solid ${alreadySent ? C.sage : C.kraftDark}` }}>
                  <div className="flex justify-between items-center mb-1">
                    <span className="font-bold text-sm" style={{ color: C.ink }}>🏷️ {supplierName}</span>
                    <span className="text-xs font-bold" style={{ color: alreadySent ? C.sage : C.steel }}>{alreadySent ? "✓ נשלח" : `${items.length} מוצרים`}</span>
                  </div>
                  <div className="text-sm p-2 rounded-lg" style={{ color: C.ink, whiteSpace: "pre-wrap", direction: "rtl", background: C.kraft }}>
                    {body}
                  </div>
                </div>
              );
            })}
            <div className="text-xs" style={{ color: C.steel }}>זה בדיוק מה שיישלח לכל ספק. ודא שלא פספסת, ואז שלח לכל ספק בכפתורים למטה.</div>
          </div>
        )}
      </ShelfTag>
    );
  }


  // Record how much of a product just arrived. Extends its remaining coverage and
  // restarts the burn-down clock from now. No stock count needed.
  async function receiveStock(product, arrived) {
    if (!persistProducts) return;
    const add = Number(arrived) || 0;
    if (add <= 0) return showToast("כתוב כמה הגיע");
    const prev = usageStatus(product);
    const base = prev.tracked ? Math.max(0, prev.remainingUnits || 0) : 0;
    const next = products.map((p) =>
      p.id === product.id ? { ...p, coverageQty: base + add, coverageAt: Date.now() } : p
    );
    await persistProducts(next);
    setReceiveFor(null);
    setReceiveQty("");
    showToast(`נרשם: הגיעו ${add} ${product.unit || ""} ${product.name} ✓`);
  }

  // The hidden consumption-tracking panel for the Orders screen.
  function usagePanel() {
    const tracked = (products || [])
      .map((p) => ({ p, s: usageStatus(p) }))
      .filter((x) => x.s.tracked);
    // Reorder-needed first, then by least cover remaining.
    tracked.sort((a, b) => (a.s.remainingWeeks || 0) - (b.s.remainingWeeks || 0));
    const needCount = tracked.filter((x) => x.s.needsReorder).length;
    return (
      <ShelfTag accent={needCount > 0 ? C.stamp : C.steel} style={{ marginBottom: 12 }}>
        <button onClick={() => setShowUsage((s) => !s)} className="w-full flex justify-between items-center">
          <span className="wh-display font-bold text-sm" style={{ color: C.ink }}>
            ⏰ מעקב צריכה {needCount > 0 ? `· ${needCount} להזמין` : ""}
          </span>
          <span style={{ color: C.steel }}>{showUsage ? "▲" : "▼"}</span>
        </button>
        {showUsage && tracked.length === 0 && (
          <div className="mt-2 text-sm p-2 rounded-xl" style={{ color: C.steel, background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
            עדיין לא הוגדרו מוצרים למעקב. כדי להתחיל: <b>ניהול ← מוצרים ← ערוך מוצר</b> ומלא <b>"צריכה שבועית"</b> (למשל 33 לבשר). אחרי זה המוצר יופיע כאן אוטומטית ותוכל לרשום "קיבלתי".
          </div>
        )}
        {showUsage && tracked.length > 0 && (
          <div className="mt-2 flex flex-col gap-2">
            {tracked.map(({ p, s }) => {
              const weeks = s.started ? s.remainingWeeks : 0;
              const weeksTxt = !s.started
                ? "טרם נרשמה קבלה"
                : weeks <= 0
                ? "נגמר - להזמין!"
                : `נשאר ~${weeks.toFixed(1)} שבועות (${Math.round(s.remainingUnits)} ${p.unit || ""})`;
              const isOpen = receiveFor === p.id;
              return (
                <div key={p.id} className="p-2 rounded-xl" style={{ background: C.kraft, border: `1px solid ${s.needsReorder ? C.stamp : C.kraftDark}` }}>
                  <div className="flex justify-between items-center gap-2">
                    <div className="flex-1">
                      <div className="font-bold text-sm" style={{ color: C.ink }}>
                        {s.needsReorder ? "🔴 " : "🟢 "}{p.name}
                      </div>
                      <div className="text-xs" style={{ color: s.needsReorder ? C.stamp : C.steel }}>
                        {weeksTxt} · {p.weeklyUsage} {p.unit || ""}/שבוע
                      </div>
                    </div>
                    <button onClick={() => { setReceiveFor(isOpen ? null : p.id); setReceiveQty(""); }} className="px-3 py-1.5 rounded-xl text-xs font-bold" style={{ background: C.sage, color: "#fff" }}>
                      📥 קיבלתי
                    </button>
                  </div>
                  {isOpen && (
                    <div className="flex gap-2 mt-2">
                      <input
                        type="number"
                        autoFocus
                        value={receiveQty}
                        onChange={(e) => setReceiveQty(e.target.value)}
                        placeholder={`כמה ${p.unit || "יח׳"} הגיעו?`}
                        className="flex-1 p-2 rounded-xl border text-sm"
                        style={{ borderColor: C.kraftDark }}
                      />
                      <button onClick={() => receiveStock(p, receiveQty)} className="px-4 rounded-xl font-bold text-sm" style={{ background: C.brand, color: "#fff" }}>
                        שמור
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
            <p className="text-xs" style={{ color: C.steel }}>כל פעם שמגיע משלוח - לחץ "קיבלתי" ורשום כמה. האפליקציה סופרת לבד לפי הצריכה השבועית ומתריעה כשנגמר.</p>
          </div>
        )}
      </ShelfTag>
    );
  }

  // "To buy" notes: jot down what you need to order from each supplier; opening an
  // order for that supplier loads the notes straight into the order summary.
  const toBuyList = settings && Array.isArray(settings.toBuy) ? settings.toBuy : [];
  async function addToBuy() {
    const name = toBuyName.trim();
    if (!name) return showToast("כתוב שם מוצר");
    const picked = toBuyProductId ? products.find((p) => p.id === toBuyProductId && p.name === name) : null;
    const item = { id: genId(), name, qty: Number(toBuyQty) || 1, unit: toBuyUnit || "", supplierId: toBuySupplier || "__unassigned__", ...(picked ? { productId: picked.id } : {}) };
    await persistSettings({ ...settings, toBuy: [...toBuyList, item] });
    setToBuyName(""); setToBuyQty(""); setToBuyProductId(null);
    showToast("נוסף לרשימת הקנייה ✓");
  }
  async function removeToBuy(id) {
    await persistSettings({ ...settings, toBuy: toBuyList.filter((x) => x.id !== id) });
  }
  async function clearToBuySupplier(supplierId) {
    await persistSettings({ ...settings, toBuy: toBuyList.filter((x) => (x.supplierId || "__unassigned__") !== supplierId) });
  }
  // A "to buy" note as an order line: linked to the real inventory product when it was
  // picked from the suggestions, otherwise a free-text line.
  function toBuyLine(n) {
    const real = n.productId ? products.find((p) => p.id === n.productId) : null;
    const sid = n.supplierId || "__unassigned__";
    return {
      product: real
        ? { ...real, unit: n.unit || real.unit }
        : { id: n.id, name: n.name, unit: n.unit || "", price: 0, quantity: 0, supplierId: sid === "__unassigned__" ? null : sid },
      qty: Number(n.qty) || 1,
    };
  }
  // After an order/request/draft that included "to buy" notes goes out, drop them from the list.
  async function consumeToBuy(po) {
    const ids = po && Array.isArray(po.toBuyIds) ? po.toBuyIds : [];
    if (ids.length === 0) return;
    const set = new Set(ids);
    const list = settings && Array.isArray(settings.toBuy) ? settings.toBuy : [];
    await persistSettings({ ...settings, toBuy: list.filter((x) => !set.has(x.id)) });
  }
  function openOrderFromToBuy(supplierId) {
    const notes = toBuyList.filter((x) => (x.supplierId || "__unassigned__") === supplierId);
    if (notes.length === 0) return;
    const items = notes.map(toBuyLine);
    const supName = supplierId === "__unassigned__" ? "ספק כללי" : (suppliers.find((s) => s.id === supplierId)?.name || "ספק");
    setSelectedSupplierId(supplierId !== "__unassigned__" && suppliers.some((s) => s.id === supplierId) ? supplierId : "__manual__");
    setPendingOrder({ items, title: `הזמנה — ${supName}`, supplierId, isRequest: !mayApprove, sourceLabel: "רשימת לקנות", toBuyIds: notes.map((n) => n.id), toBuyCheckedFor: supplierId });
  }

  // Move a supplier's "to buy" items into an existing saved draft order.
  // Items already in the draft (same name) get their quantity added; the moved
  // items are removed from the "to buy" list so they aren't ordered twice.
  async function addToBuyToDraft(supplierId, draftId) {
    const notes = toBuyList.filter((x) => (x.supplierId || "__unassigned__") === supplierId);
    const draft = drafts.find((d) => d.id === draftId);
    if (!draft || notes.length === 0) return;
    const items = [...(draft.items || [])];
    notes.forEach((n) => {
      const qty = Number(n.qty) || 1;
      const idx = items.findIndex((it) => String(it.name || "").trim() === n.name.trim());
      if (idx >= 0) items[idx] = { ...items[idx], qty: (Number(items[idx].qty) || 0) + qty };
      else items.push({ productId: n.id, name: n.name, unit: n.unit || "", price: 0, qty });
    });
    await persistDrafts(drafts.map((d) => (d.id === draftId ? { ...d, items, updatedAt: Date.now() } : d)));
    const movedIds = new Set(notes.map((n) => n.id));
    await persistSettings({ ...settings, toBuy: toBuyList.filter((x) => !movedIds.has(x.id)) });
    setToDraftSid(null);
    showToast(`${notes.length} מוצרים נוספו לטיוטה ✓`);
  }

  function toBuyPanel() {
    const groups = {};
    toBuyList.forEach((it) => { const k = it.supplierId || "__unassigned__"; (groups[k] = groups[k] || []).push(it); });
    const total = toBuyList.length;
    return (
      <ShelfTag accent={C.mustard} style={{ marginBottom: 12 }}>
        <button onClick={() => setShowToBuy((s) => !s)} className="w-full flex justify-between items-center">
          <span className="wh-display font-bold text-sm" style={{ color: C.ink }}>🛒 לקנות (לפי ספק) {total > 0 ? `· ${total}` : ""}</span>
          <span style={{ color: C.steel }}>{showToBuy ? "▲" : "▼"}</span>
        </button>
        {showToBuy && (
          <div className="mt-2">
            <div className="flex flex-col gap-2 mb-3">
              <input value={toBuyName} onChange={(e) => { setToBuyName(e.target.value); setToBuyProductId(null); }} onKeyDown={(e) => { if (e.key === "Enter") addToBuy(); }} placeholder="מה צריך לקנות... (מחפש במלאי)" className="p-2 rounded-2xl border text-sm" style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }} />
              {(() => {
                const q = toBuyName.trim();
                if (q.length < 2 || toBuyProductId) return null;
                const matches = products.filter((p) => p.name && (p.name || "").includes(q)).slice(0, 6);
                if (matches.length === 0) return null;
                return (
                  <div className="flex flex-col rounded-2xl overflow-hidden" style={{ border: `1px solid ${C.kraftDark}`, background: C.kraft }}>
                    {matches.map((p) => {
                      const sup = p.supplierId ? suppliers.find((x) => x.id === p.supplierId) : null;
                      return (
                        <button
                          key={p.id}
                          onClick={() => {
                            setToBuyName(p.name);
                            setToBuyProductId(p.id);
                            if (p.unit) setToBuyUnit(p.unit);
                            setToBuySupplier(p.supplierId && suppliers.some((x) => x.id === p.supplierId) ? p.supplierId : "__unassigned__");
                          }}
                          className="text-right px-3 py-2 text-sm flex justify-between"
                          style={{ borderBottom: `1px solid ${C.kraftDark}`, color: C.ink, background: "transparent" }}
                        >
                          <span>📦 {p.name}</span>
                          <span className="text-xs" style={{ color: C.steel }}>{sup ? sup.name : "ספק כללי"} · במלאי {Number(p.quantity) || 0}</span>
                        </button>
                      );
                    })}
                  </div>
                );
              })()}
              <div className="flex gap-2">
                <input type="number" value={toBuyQty} onChange={(e) => setToBuyQty(e.target.value)} placeholder="כמות" className="w-20 p-2 rounded-2xl border text-sm text-center" style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }} />
                <select value={toBuyUnit} onChange={(e) => setToBuyUnit(e.target.value)} className="p-2 rounded-2xl border text-sm" style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }}>
                  <option value="">יחידה</option>
                  {unitOptions(settings).map((u) => <option key={u} value={u}>{u}</option>)}
                </select>
                <select value={toBuySupplier} onChange={(e) => setToBuySupplier(e.target.value)} className="flex-1 p-2 rounded-2xl border text-sm" style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }}>
                  <option value="__unassigned__">ספק כללי</option>
                  {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
              <button onClick={addToBuy} className="py-2 rounded-2xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>➕ הוסף לרשימה</button>
            </div>
            {total === 0 ? (
              <p className="text-xs text-center" style={{ color: C.steel }}>הרשימה ריקה. רשום מה שצריך לקנות ולאיזה ספק — וכשתפתח הזמנה לספק, זה יקפוץ מוכן.</p>
            ) : (
              Object.entries(groups).map(([sid, items]) => {
                const supName = sid === "__unassigned__" ? "ספק כללי" : (suppliers.find((s) => s.id === sid)?.name || "ספק");
                return (
                  <div key={sid} className="mb-2 p-2 rounded-xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
                    <div className="flex justify-between items-center mb-1">
                      <span className="font-bold text-sm" style={{ color: C.ink }}>🏷️ {supName} ({items.length})</span>
                      <div className="flex gap-1">
                        <button onClick={() => openOrderFromToBuy(sid)} className="px-3 py-1 rounded-lg text-xs font-bold" style={{ background: C.brand, color: "#fff" }}>📤 פתח הזמנה</button>
                        <button
                          onClick={() => { if (drafts.length === 0) return showToast("אין טיוטות שמורות"); setToDraftSid(toDraftSid === sid ? null : sid); }}
                          className="px-3 py-1 rounded-lg text-xs font-bold"
                          style={{ background: toDraftSid === sid ? C.accent : C.kraft, color: toDraftSid === sid ? "#fff" : C.accent, border: `1px solid ${C.accent}` }}
                        >
                          ➕ לטיוטה
                        </button>
                        <button onClick={() => clearToBuySupplier(sid)} className="px-2 py-1 rounded-lg text-xs font-bold" style={{ background: C.kraft, color: C.stamp, border: `1px solid ${C.kraftDark}` }} title="נקה את כל הרשימה לספק">🗑️</button>
                      </div>
                    </div>
                    {toDraftSid === sid && (
                      <div className="mb-2 p-2 rounded-xl" style={{ background: C.paper, border: `1px dashed ${C.accent}` }}>
                        <div className="text-xs font-bold mb-1" style={{ color: C.steel }}>לאיזו טיוטה להוסיף?</div>
                        <div className="flex flex-col gap-1">
                          {drafts.map((d) => {
                            const dSup = d.supplierId && d.supplierId !== "__unassigned__" ? (suppliers.find((x) => x.id === d.supplierId)?.name || "") : "";
                            return (
                              <button
                                key={d.id}
                                onClick={() => addToBuyToDraft(sid, d.id)}
                                className="text-right p-2 rounded-lg text-sm"
                                style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, color: C.ink }}
                              >
                                <b>{d.title || "הזמנה"}</b>{dSup ? ` · ${dSup}` : ""} · {(d.items || []).length} מוצרים · {new Date(d.updatedAt || d.createdAt).toLocaleDateString("he-IL")}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    {items.map((it) => (
                      <div key={it.id} className="flex justify-between items-center text-sm py-0.5">
                        <span style={{ color: C.ink }}>• {it.productId ? "📦 " : ""}{it.name}{it.qty ? ` · ${it.qty} ${it.unit || ""}` : ""}</span>
                        <button onClick={() => removeToBuy(it.id)} style={{ color: C.stamp, fontWeight: 900 }}>✕</button>
                      </div>
                    ))}
                  </div>
                );
              })
            )}
          </div>
        )}
      </ShelfTag>
    );
  }

  function buildStockMessage() {
    const lines = products
      .filter((p) => selectedForOrder.includes(p.id))
      .map((p) => ({ p, qty: qtys[p.id] ?? 1 }))
      .filter(({ qty }) => Number(qty) > 0)
      .map(({ p, qty }) => `- ${qty} ${orderUnits[p.id] || p.unit} ${p.name}`);
    return lines.join("\n");
  }

  const ORDER_SUBJECT = `הזמנת מלאי — ${todayStr()}`;

  function resolvedPhone() {
    if (selectedSupplierId === "__manual__") return manualPhone;
    const s = suppliers.find((s) => s.id === selectedSupplierId);
    return s?.phone || manualPhone;
  }

  function resolvedEmail() {
    if (selectedSupplierId === "__manual__") return manualEmail;
    const s = suppliers.find((s) => s.id === selectedSupplierId);
    return s?.email || manualEmail;
  }

  async function sendOrder() {
    if (selectedForOrder.length === 0) {
      if (showToast) showToast("סמן קודם לפחות מוצר אחד לשליחה");
      return;
    }
    const items = products
      .filter((p) => selectedForOrder.includes(p.id))
      .map((p) => ({ product: { ...p, unit: orderUnits[p.id] || p.unit }, qty: qtys[p.id] ?? 1 }))
      .filter(({ qty }) => Number(qty) > 0);

    if (items.length === 0) {
      showToast("אין מוצרים עם כמות גדולה מאפס");
      return;
    }
    // Same rule as the menu modes: only a manager sends straight to the supplier.
    // Anyone else raises a request for approval. (This used to bypass approval.)
    setPendingOrder({
      items,
      title: "הזמנה",
      supplierId: selectedSupplierId === "__manual__" ? "__unassigned__" : selectedSupplierId,
      isRequest: !mayApprove,
      sourceLabel: "הזמנה",
    });
  }

  // Group a set of rows (product + qty) by the product's assigned supplier.
  // Rows for products with no assigned supplier fall under "__unassigned__".


  /** Non-managers can't push an order to a supplier - they file it for approval instead. */
  async function submitOrderRequest(items, supplierId, sourceLabel) {
    const rows = items
      .map(({ product, qty }) => ({
        productId: product.id,
        name: product.name,
        unit: product.unit,
        qty: Number(qty),
        supplierId: product.supplierId || supplierId || "",
      }))
      .filter((r) => r.qty > 0);

    if (rows.length === 0) {
      showToast("אין מוצרים עם כמות לשליחה");
      return;
    }

    const request = {
      id: genId(),
      createdAt: Date.now(),
      createdById: currentUser.id,
      createdByName: currentUser.name,
      status: "pending",
      source: sourceLabel,
      suggestedSupplierId: supplierId && supplierId !== "__unassigned__" ? supplierId : "",
      items: rows,
    };

    await persistOrderRequests([...(orderRequests || []), request]);
    if (notifyManagers) {
      await notifyManagers(`📦 ${currentUser.name} שלח בקשת הזמנה (${rows.length} מוצרים) - ממתינה לאישורך`, { tab: "admin", section: "orderrequests" });
    }
    showToast("הבקשה נשלחה למנהל לאישור ✓");
  }

  /* Shared by "לפי מנות בודדות" and "לפי תפריט שבועי": manually added products
     that the menu calculation knows nothing about (ketchup, napkins, a one-off). */
  function ExtrasPanel() {
    const extraRows = Object.entries(orderExtras)
      .map(([pid, qty]) => ({ product: products.find((p) => p.id === pid), qty }))
      .filter((r) => r.product);

    const pickable = products
      .filter((p) => !orderExtras[p.id])
      .filter((p) => !extraSearch || (p.name || "").includes(extraSearch));

    return (
      <div className="mb-4">
        <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>
          ➕ תוספות להזמנה (מחוץ לתפריט)
        </div>

        {extraRows.length > 0 && (
          <div className="flex flex-col gap-2 mb-2">
            {extraRows.map(({ product, qty }) => (
              <ShelfTag key={product.id} accent={C.mustard}>
                <div className="flex justify-between items-center text-sm">
                  <div>
                    <div className="font-bold" style={{ color: C.ink }}>{product.name}</div>
                    <div className="text-xs" style={{ color: C.steel }}>
                      יש במלאי {product.quantity} {product.unit}
                    </div>
                    <select
                      value={supplierOverrides[product.id] || product.supplierId || "__unassigned__"}
                      onChange={(e) => setSupplierOverrides((o) => ({ ...o, [product.id]: e.target.value }))}
                      onClick={(e) => e.stopPropagation()}
                      className="text-xs mt-1 p-1 rounded-lg border"
                      style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink, maxWidth: 170 }}
                    >
                      <option value="__unassigned__">ספק כללי</option>
                      {suppliers.map((s) => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      value={Number(qty) === 0 ? "" : qty}
                      onChange={(e) =>
                        setOrderExtras((cur) => ({ ...cur, [product.id]: Math.max(0, Number(e.target.value) || 0) }))
                      }
                      className="w-16 text-center p-2 rounded-2xl border"
                      style={{ borderColor: C.kraftDark }}
                    />
                    <button
                      onClick={() =>
                        setOrderExtras((cur) => {
                          const next = { ...cur };
                          delete next[product.id];
                          return next;
                        })
                      }
                      className="px-2 py-1 rounded-xl text-xs font-bold"
                      style={{ background: C.stamp, color: "#fff" }}
                    >
                      ✕
                    </button>
                  </div>
                </div>
              </ShelfTag>
            ))}
          </div>
        )}

        {/* Ad-hoc products - free text, not in the catalog */}
        {adHocItems.length > 0 && (
          <div className="flex flex-col gap-2 mb-2">
            {adHocItems.map((it) => (
              <ShelfTag key={it.id} accent={C.sage}>
                <div className="flex justify-between items-center text-sm">
                  <div>
                    <div className="font-bold" style={{ color: C.ink }}>{it.name}</div>
                    <div className="text-xs" style={{ color: C.steel }}>מוצר חדש (לא במלאי)</div>
                    <select
                      value={it.supplierId || "__unassigned__"}
                      onChange={(e) => setAdHocItems((cur) => cur.map((x) => (x.id === it.id ? { ...x, supplierId: e.target.value } : x)))}
                      className="text-xs mt-1 p-1 rounded-lg border"
                      style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink, maxWidth: 170 }}
                    >
                      <option value="__unassigned__">ספק כללי</option>
                      {suppliers.map((s) => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      value={Number(it.qty) === 0 ? "" : it.qty}
                      onChange={(e) => setAdHocItems((cur) => cur.map((x) => (x.id === it.id ? { ...x, qty: Math.max(0, Number(e.target.value) || 0) } : x)))}
                      className="w-16 text-center p-2 rounded-2xl border"
                      style={{ borderColor: C.kraftDark }}
                    />
                    <button
                      onClick={() => setAdHocItems((cur) => cur.filter((x) => x.id !== it.id))}
                      className="px-2 py-1 rounded-xl text-xs font-bold"
                      style={{ background: C.stamp, color: "#fff" }}
                    >
                      ✕
                    </button>
                  </div>
                </div>
              </ShelfTag>
            ))}
          </div>
        )}

        {/* Add a brand-new product by name */}
        <div className="flex gap-2 mb-2">
          <input
            value={adHocName}
            onChange={(e) => setAdHocName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && adHocName.trim()) {
                setAdHocItems((cur) => [...cur, { id: genId(), name: adHocName.trim(), qty: 1, supplierId: "__unassigned__" }]);
                setAdHocName("");
              }
            }}
            placeholder="שם מוצר חדש שלא קיים במלאי"
            className="flex-1 p-2 rounded-2xl border text-sm"
            style={{ borderColor: C.kraftDark }}
          />
          <button
            onClick={() => {
              if (!adHocName.trim()) return;
              setAdHocItems((cur) => [...cur, { id: genId(), name: adHocName.trim(), qty: 1, supplierId: "__unassigned__" }]);
              setAdHocName("");
            }}
            className="px-4 rounded-2xl font-bold text-sm"
            style={{ background: C.sage, color: "#fff" }}
          >
            הוסף
          </button>
        </div>

        <button
          onClick={() => setExtrasOpen(true)}
          className="w-full py-2 rounded-2xl font-bold text-sm"
          style={{ background: C.kraft, color: C.mustard, border: `1.5px dashed ${C.mustard}` }}
        >
          ➕ הוסף מוצר קיים שלא בתפריט
        </button>

        <button
          onClick={clearOrderDraft}
          className="w-full py-1 mt-2 text-xs font-bold"
          style={{ background: "transparent", color: C.steel }}
        >
          🗑️ נקה את כל ההזמנה
        </button>

        {extrasOpen && (
          <div
            className="fixed inset-0 z-50 flex items-end"
            style={{ background: "rgba(35,31,61,0.5)" }}
            onClick={() => setExtrasOpen(false)}
          >
            <div
              className="w-full wh-body"
              style={{ background: C.paper, borderRadius: "24px 24px 0 0", maxHeight: "80vh", overflowY: "auto", padding: 16 }}
              onClick={(e) => e.stopPropagation()}
              dir="rtl"
            >
              <div className="flex justify-between items-center mb-3">
                <div className="wh-display font-bold" style={{ color: C.ink }}>הוסף מוצר להזמנה</div>
                <button onClick={() => setExtrasOpen(false)} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.brand, color: "#fff" }}>
                  סיימתי
                </button>
              </div>

              <input
                value={extraSearch}
                onChange={(e) => setExtraSearch(e.target.value)}
                placeholder="חיפוש מוצר..."
                className="w-full p-3 rounded-2xl border mb-3"
                style={{ borderColor: C.kraftDark, background: C.kraft }}
                autoFocus
              />

              {pickable.length === 0 ? (
                <p className="text-sm text-center py-6" style={{ color: C.steel }}>אין מוצרים תואמים</p>
              ) : (
                <div className="flex flex-col gap-2">
                  {pickable.map((p) => {
                    // Suggest topping back up to twice the threshold, like the stock screen does.
                    const suggested = Math.max(1, Number(p.threshold) * 2 - Number(p.quantity));
                    return (
                      <button
                        key={p.id}
                        onClick={() => {
                          setOrderExtras((cur) => ({ ...cur, [p.id]: suggested }));
                          setExtraSearch("");
                        }}
                        className="flex justify-between items-center p-3 rounded-2xl text-right"
                        style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}
                      >
                        <div>
                          <div className="font-bold text-sm" style={{ color: C.ink }}>{p.name}</div>
                          <div className="text-xs" style={{ color: C.steel }}>
                            {p.category || "ללא קטגוריה"} · יש {p.quantity} {p.unit}
                          </div>
                        </div>
                        <span className="text-lg font-bold" style={{ color: C.sage }}>+</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  /* Every send path funnels through here first. Shows exactly what's going out,
     to whom, on which channel, with the real message text - then sends. */
  function OrderSummarySheet() {
    if (!pendingOrder) return null;
    const { items, supplierId, title, isRequest } = pendingOrder;

    const supplierName =
      supplierId && supplierId !== "__unassigned__"
        ? suppliers.find((s) => s.id === supplierId)?.name || "ספק"
        : "ספק כללי";

    let dest = "";
    if (supplierId && supplierId !== "__unassigned__") {
      const sup = suppliers.find((s) => s.id === supplierId);
      dest = channel === "email" ? sup?.email || "" : sup?.phone || "";
    } else {
      dest = channel === "email" ? resolvedEmail() : resolvedPhone();
    }

    const liveItems = items.filter(({ qty }) => Number(qty) > 0);
    const total = liveItems.reduce((sum, { product, qty }) => sum + Number(product.price || 0) * Number(qty), 0);
    const itemLines = liveItems.map(({ product, qty }) => `- ${qty} ${product.unit} ${(product.orderName && product.orderName.trim()) || product.name}`).join("\n");
    const noteText = !isRequest && orderNote.trim() ? orderNote.trim() : "";
    const messageText = [noteText, itemLines].filter(Boolean).join("\n\n");
    const isEmpty = liveItems.length === 0;
    const missingDest = !isRequest && !dest;

    return (
      <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.55)" }} onClick={closePendingSheet}>
        <div
          className="w-full wh-body"
          style={{ background: C.paper, borderRadius: "24px 24px 0 0", maxHeight: "88vh", overflowY: "auto", padding: 16 }}
          onClick={(e) => e.stopPropagation()}
          dir="rtl"
        >
          <div className="flex justify-between items-start mb-3">
            <div>
              <div className="wh-display font-black text-lg" style={{ color: C.ink }}>
                {editingDraftId ? "עריכת טיוטה" : isRequest ? "סיכום בקשת הזמנה" : "סיכום הזמנה"}
              </div>
              <div className="text-xs" style={{ color: C.steel }}>{title}</div>
            </div>
            <button onClick={closePendingSheet} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>
              ביטול
            </button>
          </div>

          {pendingOrder.toBuyAuto > 0 && (
            <div className="mb-3 p-2 rounded-2xl text-xs flex justify-between items-center gap-2" style={{ background: "rgba(255,179,71,0.15)", border: `1px solid ${C.mustard}`, color: C.ink }}>
              <span>🛒 צורפו אוטומטית {pendingOrder.toBuyAuto} פריטים מרשימת "לקנות" לספק הזה</span>
              <button
                onClick={() => setPendingOrder((po) => {
                  if (!po) return po;
                  const auto = new Set((po.toBuyIds || []).slice(-po.toBuyAuto));
                  const list = settings && Array.isArray(settings.toBuy) ? settings.toBuy : [];
                  const autoNotes = list.filter((n) => auto.has(n.id));
                  const drop = new Set(autoNotes.map((n) => (n.productId && products.some((p) => p.id === n.productId)) ? n.productId : n.id));
                  return { ...po, items: po.items.filter(({ product }) => !drop.has(product.id)), toBuyIds: (po.toBuyIds || []).filter((id) => !auto.has(id)), toBuyAuto: 0 };
                })}
                className="px-2 py-1 rounded-lg font-bold whitespace-nowrap"
                style={{ background: C.kraft, color: C.stamp, border: `1px solid ${C.kraftDark}` }}
              >
                הסר
              </button>
            </div>
          )}

          {/* Where it's going */}
          <ShelfTag accent={missingDest ? C.stamp : C.accent} style={{ marginBottom: 12 }}>
            <div className="flex justify-between text-sm">
              <span style={{ color: C.steel }}>ספק:</span>
              <b style={{ color: C.ink }}>{supplierName}</b>
            </div>
            {!isRequest && (
              <>
                <div className="flex justify-between text-sm mt-1">
                  <span style={{ color: C.steel }}>יעד:</span>
                  <b style={{ color: missingDest ? C.stamp : C.ink, direction: "ltr" }}>
                    {dest || "לא הוגדר!"}
                  </b>
                </div>
              </>
            )}
            {isRequest && (
              <p className="text-xs mt-2" style={{ color: C.steel }}>
                הבקשה תישלח למנהל לאישור. היא לא יוצאת לספק עדיין.
              </p>
            )}
          </ShelfTag>

          {missingDest && (
            <ShelfTag accent={C.stamp} style={{ marginBottom: 12 }}>
              <p className="text-sm font-bold" style={{ color: C.stamp }}>
                אין {channel === "email" ? "מייל" : "טלפון"} ל{supplierName}
              </p>
              <p className="text-xs" style={{ color: C.steel }}>
                הוסף בניהול ← הגדרות ← ספקים, או החלף ערוץ.
              </p>
            </ShelfTag>
          )}

          {/* Line by line - editable: change quantity or remove a product before sending/saving */}
          <div className="rounded-2xl overflow-hidden mb-3" style={{ border: `1px solid ${C.kraftDark}` }}>
            <div className="flex items-center text-xs font-bold px-3 py-2" style={{ background: C.brand, color: "#fff" }}>
              <span className="flex-1">מוצר</span>
              <span style={{ width: 118, textAlign: "center" }}>כמות</span>
              <span style={{ width: 56, textAlign: "left" }}>מחיר</span>
              <span style={{ width: 28 }} />
            </div>
            {items.map(({ product, qty }, i) => (
              <div
                key={product.id}
                className="flex items-center px-2 py-2 text-sm"
                style={{ background: i % 2 ? "rgba(0,0,0,0.03)" : C.kraft, borderTop: `1px solid ${C.kraftDark}`, opacity: Number(qty) > 0 ? 1 : 0.45 }}
              >
                <div className="flex flex-col" style={{ marginLeft: 2 }}>
                  <button
                    onClick={() => movePendingItem(i, -1)}
                    disabled={i === 0}
                    title="העלה"
                    style={{ fontSize: 11, lineHeight: 1, color: i === 0 ? C.kraftDark : C.ink, opacity: i === 0 ? 0.4 : 1, padding: "1px 3px" }}
                  >
                    ▲
                  </button>
                  <button
                    onClick={() => movePendingItem(i, 1)}
                    disabled={i === items.length - 1}
                    title="הורד"
                    style={{ fontSize: 11, lineHeight: 1, color: i === items.length - 1 ? C.kraftDark : C.ink, opacity: i === items.length - 1 ? 0.4 : 1, padding: "1px 3px" }}
                  >
                    ▼
                  </button>
                </div>
                <div className="flex-1 px-1" style={{ minWidth: 0 }}>
                  <div className="font-bold" style={{ color: C.ink }}>{product.name}</div>
                  <select
                    value={product.unit || ""}
                    onChange={(e) => updatePendingUnit(product.id, e.target.value)}
                    title="יחידה"
                    className="text-xs rounded-lg"
                    style={{ border: `1px solid ${C.kraftDark}`, background: C.kraft, color: C.steel, padding: "0 2px", marginTop: 2 }}
                  >
                    {!product.unit && <option value="">יחידה...</option>}
                    {unitOptions(settings, [product.unit]).map((u) => <option key={u} value={u}>{u}</option>)}
                  </select>
                </div>
                <div className="flex items-center gap-1" style={{ width: 118, justifyContent: "center" }}>
                  <button
                    onClick={() => updatePendingQty(product.id, Number(qty) - 1)}
                    className="rounded-full font-bold flex items-center justify-center"
                    style={{ width: 26, height: 26, background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}`, flexShrink: 0 }}
                  >
                    −
                  </button>
                  <input
                    type="number"
                    inputMode="numeric"
                    value={Number(qty) === 0 ? "" : qty}
                    onChange={(e) => updatePendingQty(product.id, e.target.value)}
                    className="rounded-xl text-center font-bold"
                    style={{ width: 40, height: 28, border: `1px solid ${C.kraftDark}`, color: C.ink, background: C.kraft }}
                  />
                  <button
                    onClick={() => updatePendingQty(product.id, Number(qty) + 1)}
                    className="rounded-full font-bold flex items-center justify-center"
                    style={{ width: 26, height: 26, background: C.brand, color: "#fff", flexShrink: 0 }}
                  >
                    +
                  </button>
                </div>
                <span style={{ width: 56, textAlign: "left", color: C.steel, fontSize: 12 }}>
                  ₪{(Number(product.price || 0) * Number(qty)).toFixed(0)}
                </span>
                <button
                  onClick={() => removePendingItem(product.id)}
                  title="הסר מההזמנה"
                  className="rounded-full flex items-center justify-center"
                  style={{ width: 24, height: 24, background: C.kraft, color: C.stamp, border: `1px solid ${C.kraftDark}`, flexShrink: 0 }}
                >
                  ✕
                </button>
              </div>
            ))}
            {isEmpty && (
              <div className="px-3 py-3 text-xs text-center" style={{ color: C.stamp, borderTop: `1px solid ${C.kraftDark}` }}>
                ההזמנה ריקה - הוסף מוצר או העלה כמות
              </div>
            )}
            <div className="flex px-3 py-2 text-sm font-bold" style={{ background: "rgba(124,92,252,0.15)", borderTop: `2px solid ${C.ink}` }}>
              <span className="flex-1" style={{ color: C.ink }}>סה"כ {liveItems.length} מוצרים</span>
              <span style={{ color: C.ink }}>₪{total.toFixed(0)}</span>
            </div>
          </div>

          {/* Add a product to this order/draft right here */}
          <div className="mb-3" style={{ position: "relative" }}>
            <input
              value={sheetAddSearch}
              onChange={(e) => setSheetAddSearch(e.target.value)}
              placeholder="➕ הוסף מוצר להזמנה..."
              className="w-full p-2 rounded-2xl border text-sm"
              style={{ borderColor: C.mustard, background: C.kraft }}
            />
            {(() => {
              const term = sheetAddSearch.trim();
              if (!term) return null;
              const inOrder = new Set(items.map((it) => it.product.id));
              const matches = products.filter((p) => (p.name || "").trim().startsWith(term) && !inOrder.has(p.id)).slice(0, 6);
              if (matches.length === 0) return null;
              return (
                <div style={{ position: "absolute", top: "100%", right: 0, left: 0, zIndex: 30, background: C.kraft, border: `1px solid ${C.kraftDark}`, borderRadius: 12, marginTop: 4, maxHeight: 200, overflowY: "auto", boxShadow: "0 6px 16px rgba(0,0,0,0.15)" }}>
                  {matches.map((p) => (
                    <button key={p.id} onClick={() => addProductToPending(p)} className="w-full text-right px-3 py-2 text-sm" style={{ color: C.ink, borderBottom: `1px solid ${C.kraft}`, background: C.kraft }}>
                      {p.name}
                    </button>
                  ))}
                </div>
              );
            })()}
          </div>

          {/* Paste a list of "product + qty" lines into this order */}
          <div className="mb-3">
            {!sheetPasteOpen ? (
              <button onClick={() => setSheetPasteOpen(true)} className="text-xs font-bold" style={{ color: C.accent }}>
                📋 הדבק רשימת מוצרים וכמויות
              </button>
            ) : (
              <div>
                <textarea
                  value={sheetPasteText}
                  onChange={(e) => setSheetPasteText(e.target.value)}
                  rows={4}
                  placeholder={"שם מוצר וכמות - שורה לכל מוצר\nספרינג מנגו 2\nשוופס אפרסק 3"}
                  className="w-full p-2 rounded-2xl border text-sm mb-1"
                  style={{ borderColor: C.kraftDark, background: C.kraft }}
                />
                <div className="flex gap-2">
                  <select value={sheetPasteUnit} onChange={(e) => setSheetPasteUnit(e.target.value)} title="יחידה למוצרים חדשים"
                    className="p-2 rounded-2xl border text-sm" style={{ borderColor: C.kraftDark, background: C.kraft }}>
                    {unitList.map((u) => <option key={u} value={u}>{u}</option>)}
                  </select>
                  <button onClick={addPastedToPending} className="flex-1 py-2 rounded-2xl text-sm font-bold" style={{ background: C.brand, color: "#fff" }}>הוסף להזמנה</button>
                  <button onClick={() => { setSheetPasteOpen(false); setSheetPasteText(""); }} className="px-3 py-2 rounded-2xl text-sm" style={{ background: C.kraft, color: C.ink }}>ביטול</button>
                </div>
              </div>
            )}
          </div>

          {!isRequest && (
            <div className="mb-3">
              <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>פתיח ההודעה (נשלח בראש ההזמנה)</label>
              <textarea
                value={orderNote}
                onChange={(e) => setOrderNote(e.target.value)}
                rows={2}
                placeholder="למשל: שלום, הזמנה לשבוע:"
                className="w-full p-2 rounded-2xl border text-sm"
                style={{ borderColor: C.kraftDark, background: C.kraft }}
              />
            </div>
          )}

          {!isEmpty && (
            <details className="mb-3" open>
              <summary className="text-xs font-bold cursor-pointer" style={{ color: C.accent }}>
                👁️ תצוגה מקדימה — {isRequest ? "כך תיראה ההזמנה" : "ההודעה שתישלח"}
              </summary>
              <pre
                className="text-xs mt-2 p-3 rounded-2xl"
                style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, color: C.ink, whiteSpace: "pre-wrap", fontFamily: "inherit" }}
              >
                {messageText}
              </pre>
            </details>
          )}

          {isRequest ? (
            <button
              onClick={() => {
                const p = pendingOrder;
                const sendItems = p.items.filter(({ qty }) => Number(qty) > 0);
                setPendingOrder(null);
                setEditingDraftId(null);
                submitOrderRequest(sendItems, p.supplierId, p.sourceLabel);
                consumeToBuy(p);
              }}
              disabled={isEmpty}
              className="w-full py-3 rounded-2xl wh-display font-bold"
              style={{ background: isEmpty ? C.kraftDark : C.accent, color: "#fff", opacity: isEmpty ? 0.6 : 1 }}
            >
              📤 שלח בקשה לאישור
            </button>
          ) : (
            <>
              {/* Choose where it goes, right above the send icons. */}
              <div className="mb-3 p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
                <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>איש קשר / יעד</label>
                <select
                  value={supplierId === "__unassigned__" ? "__manual__" : supplierId}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === "__manual__") {
                      setSelectedSupplierId("__manual__");
                      setPendingOrder((po) => (po ? { ...po, supplierId: "__unassigned__" } : po));
                    } else {
                      setSelectedSupplierId(v);
                      setPendingOrder((po) => (po ? { ...po, supplierId: v } : po));
                    }
                  }}
                  className="p-2 rounded-2xl border w-full"
                  style={{ borderColor: C.kraftDark, background: C.kraft }}
                >
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                  <option value="__manual__">יעד אחר (הזנה ידנית)</option>
                </select>
                {(supplierId === "__unassigned__" || suppliers.length === 0) && (
                  <div className="flex flex-col gap-2 mt-2">
                    <input
                      value={manualPhone}
                      onChange={(e) => setManualPhone(e.target.value)}
                      placeholder="טלפון ליעד (וואטסאפ/SMS): 972501234567"
                      className="p-2 rounded-2xl border w-full"
                      style={{ borderColor: C.kraftDark, direction: "ltr" }}
                    />
                    <input
                      value={manualEmail}
                      onChange={(e) => setManualEmail(e.target.value)}
                      type="email"
                      placeholder="מייל ליעד (אופציונלי)"
                      className="p-2 rounded-2xl border w-full"
                      style={{ borderColor: C.kraftDark, direction: "ltr" }}
                    />
                  </div>
                )}
              </div>

              <div className="text-xs font-bold text-center mb-2" style={{ color: C.steel }}>
                שלח ל{supplierName} דרך:
              </div>
              <div className="flex gap-4 justify-center flex-wrap mb-1">
                {(() => {
                  const iconBtn = (bg, emoji, label, onClick, dark) => (
                    <button
                      onClick={onClick}
                      disabled={isEmpty}
                      title={label}
                      style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, opacity: isEmpty ? 0.5 : 1, background: "transparent", border: "none", cursor: "pointer" }}
                    >
                      <span style={{ width: 50, height: 50, borderRadius: "50%", background: bg, color: dark ? C.brand : C.kraft, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 24, boxShadow: "0 2px 8px rgba(0,0,0,0.22)" }}>{emoji}</span>
                      <span style={{ fontSize: 11, color: C.steel, fontWeight: 700 }}>{label}</span>
                    </button>
                  );
                  const sendVia = (ch) => () => {
                    const p = pendingOrder;
                    const sendItems = p.items.filter(({ qty }) => Number(qty) > 0);
                    setPendingOrder(null);
                    setEditingDraftId(null);
                    doSendGroupOrder(sendItems, p.title, p.supplierId, ch);
                    consumeToBuy(p);
                  };
                  const waGroup = async () => {
                    try { await navigator.clipboard.writeText(messageText); showToast("ההזמנה הועתקה - הדבק בקבוצה"); } catch (e) {}
                    logOrderToHistory(liveItems, title, supplierId, "whatsapp");
                    if (supplierId) setSentSuppliers((cur) => (cur.includes(supplierId) ? cur : [...cur, supplierId]));
                    window.open(settings.whatsappGroupLink.trim(), "_blank");
                    consumeToBuy(pendingOrder);
                    closePendingSheet();
                  };
                  return (
                    <>
                      {iconBtn("#25D366", "💬", "וואטסאפ", sendVia("whatsapp"))}
                      {(settings?.whatsappGroupLink || "").trim() ? iconBtn("#128C7E", "👥", "קבוצה", waGroup) : null}
                      {iconBtn(C.mustard, "✉️", "SMS", sendVia("sms"), true)}
                      {iconBtn(C.steel, "📧", "מייל", sendVia("email"))}
                    </>
                  );
                })()}
              </div>
            </>
          )}

          <button
            onClick={saveDraftFromPending}
            className="w-full py-2 mt-3 rounded-2xl wh-display font-bold text-sm"
            style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
          >
            💾 שמור כטיוטה
          </button>
        </div>
      </div>
    );
  }

  /* Opens the review sheet. Nothing leaves the app until the user confirms there. */
  function sendGroupOrder(items, title, supplierId) {
    if (!items || items.length === 0) {
      showToast("לא נבחרו מוצרים להזמנה");
      return;
    }
    setPendingOrder({ items, title, supplierId, isRequest: false });
  }

  // Record a sent order into the history. Used by every send path (channel + WhatsApp).
  // Duplicate a past order into the review sheet: edit, add products, and send again.
  function reorderFromHistory(o) {
    const items = (o.items || [])
      .map((it) => {
        const product = products.find((p) => p.name === it.name)
          || { id: "hist-" + genId(), name: it.name, unit: it.unit || "", price: Number(it.price) || 0, quantity: 0 };
        return { product, qty: Number(it.qty) || 1 };
      })
      .filter((r) => Number(r.qty) > 0);
    if (items.length === 0) { showToast("אין פריטים לשכפול"); return; }
    const supplierId = o.supplierId || "__unassigned__";
    setSelectedSupplierId(supplierId !== "__unassigned__" && suppliers.some((s) => s.id === supplierId) ? supplierId : "__manual__");
    setEditingDraftId(null);
    setPendingOrder({ items, title: o.supplierName || "הזמנה", supplierId, isRequest: !mayApprove, sourceLabel: "שכפול מהיסטוריה" });
  }

  function logOrderToHistory(items, title, supplierId, channelUsed) {
    if (!recordOrder) return;
    const supName = supplierId && supplierId !== "__unassigned__"
      ? suppliers.find((s) => s.id === supplierId)?.name || "ספק"
      : "ספק כללי";
    recordOrder({
      kind: "order",
      title: title || "הזמנה",
      channel: channelUsed || channel,
      supplierId: supplierId || null,
      supplierName: supName,
      by: currentUser?.name || "",
      items: items.map(({ product, qty }) => ({ productId: product.id, name: product.name, unit: product.unit, qty, price: Number(product.price || 0) })),
      total: items.reduce((sum, { product, qty }) => sum + Number(product.price || 0) * Number(qty), 0),
    });
  }

  function doSendGroupOrder(items, title, supplierId, channelOverride) {
    const ch = channelOverride || channel;
    const lines = items.map(({ product, qty }) => `- ${qty} ${product.unit} ${(product.orderName && product.orderName.trim()) || product.name}`);
    const body = orderNote.trim() ? `${orderNote.trim()}\n\n${lines.join("\n")}` : lines.join("\n");
    let phone = "";
    let email = "";
    if (supplierId && supplierId !== "__unassigned__") {
      const s = suppliers.find((s) => s.id === supplierId);
      phone = s?.phone || "";
      email = s?.email || "";
    } else {
      phone = resolvedPhone();
      email = resolvedEmail();
    }
    const res = sendViaChannel(ch, {
      phone,
      email,
      text: body,
      subject: title ? `${title} — ${todayStr()}` : ORDER_SUBJECT,
    });
    if (!res.ok) {
      if (showToast) showToast(res.error);
      return;
    }
    if (supplierId) setSentSuppliers((cur) => (cur.includes(supplierId) ? cur : [...cur, supplierId]));
    logOrderToHistory(items, title, supplierId, ch);
  }

  /* WhatsApp can't render the print table, so the menu goes out as plain text
     with *bold* day headers. Days with nothing scheduled are skipped. */
  function weeklyMenuText() {
    const title = parshaTitle ? `תפריט ${parshaTitle}` : "תפריט שבועי";
    const lines = [`*${title}*`, weekLabel(targetWeekStart), ""];
    let hasAny = false;

    WEEK_DAYS.forEach(([dayKey, dayLabel], idx) => {
      const d = parseIsoLocal(targetWeekStart);
      d.setDate(d.getDate() + idx);
      const dateStr = d.toLocaleDateString("he-IL", { day: "numeric", month: "numeric" });

      const dayLines = [];
      MEAL_SLOTS.forEach(([slotKey, slotLabel]) => {
        const slotLines = dishTypesForSlot(dishTypes, slotKey)
          .map((dt) => {
            const id = weeklyMenu[dayKey]?.[slotKey]?.[dt.id];
            const m = resolveMenuCell(id, menuItems, targetWeekStart);
            return m ? `   ${dt.name}: ${m.name}` : null;
          })
          .filter(Boolean);
        if (slotLines.length) {
          dayLines.push(`ארוחת ${slotLabel}:`);
          dayLines.push(...slotLines);
        }
      });

      const note = dayNoteFor(idx);
      if (dayLines.length || note) {
        hasAny = true;
        lines.push(`*${dayLabel} · ${dateStr}*`);
        if (note) lines.push(`📌 ${note}`);
        lines.push(...dayLines);
        lines.push("");
      }
    });

    return hasAny ? lines.join("\n").trim() : "";
  }

  function sendWeeklyMenuWhatsApp() {
    const text = weeklyMenuText();
    if (!text) return showToast("לא שובצו מנות לשבוע הזה");
    openWhatsapp("", text);
  }

  async function sendWeeklyMenuToGroup() {
    const text = weeklyMenuText();
    if (!text) return showToast("לא שובצו מנות לשבוע הזה");
    try {
      await navigator.clipboard.writeText(text);
      showToast("התפריט הועתק - פותח את הקבוצה, החזק בתיבת ההודעה והדבק");
    } catch (e) {
      showToast("פותח את הקבוצה - העתק את התפריט ידנית");
    }
    window.open(settings.whatsappGroupLink.trim(), "_blank");
  }

  function buildWeeklyMenuImage() {
    return renderWeeklyMenuPng({
      title: parshaTitle ? `תפריט ${parshaTitle}` : "תפריט שבועי",
      subtitle: weekLabel(targetWeekStart),
      days: WEEK_DAYS,
      types: dishTypes || [],
      slots: MEAL_SLOTS,
      weeklyMenu,
      menuItems,
      weekStart: targetWeekStart,
      dayNotes: WEEK_DAYS.map((_, i) => dayNoteFor(i)),
    });
  }

  /* Shares the menu as a picture. navigator.share must run inside the user
     gesture, so the image is built synchronously before any await. */
  async function sendWeeklyMenuImage() {
    let dataUrl = "";
    try {
      dataUrl = buildWeeklyMenuImage();
    } catch (e) {
      console.error("could not draw the menu image", e);
      return showToast("שגיאה ביצירת התמונה - נסה 'שלח תפריט בוואטסאפ' כטקסט");
    }
    if (!dataUrl) return showToast("לא שובצו מנות לשבוע הזה");

    const caption = `${parshaTitle ? `תפריט ${parshaTitle}` : "תפריט שבועי"} · ${weekLabel(targetWeekStart)}`;
    let file = null;
    try {
      file = dataUrlToFile(dataUrl, "weekly-menu.png");
    } catch (e) {
      console.error("could not build file from the drawn image", e);
    }

    // canShare often reports false inside an installed PWA even when sharing works,
    // so try richest-first and only use it to skip payloads it explicitly rejects.
    if (file && navigator.share) {
      const attempts = [
        { files: [file], text: caption, title: caption },
        { files: [file], text: caption },
        { files: [file] },
      ];
      for (const payload of attempts) {
        if (navigator.canShare && !navigator.canShare(payload)) continue;
        try {
          await navigator.share(payload);
          return;
        } catch (e) {
          if (e && e.name === "AbortError") return; // user closed the share sheet
          console.error("share attempt failed", payload, e);
        }
      }
    }

    // No share support: download the picture and open WhatsApp for manual attaching.
    if (!navigator.share) showToast("הדפדפן לא תומך בשיתוף - התמונה תרד לצירוף ידני");
    downloadDataUrl(dataUrl, "weekly-menu.png");
    openWhatsapp("", caption);
    showToast("התמונה ירדה - צרף אותה בוואטסאפ ידנית");
  }

  /* Print layout mirrors the Excel sheet this replaced:
     rows = dish types (מנה עיקרית / תוספת / ירקנית), columns = days.
     One table per meal slot. */
  function printWeeklyMenu() {
    const days = WEEK_DAYS;

    function tableFor(slotKey, slotLabel) {
      const types = dishTypesForSlot(dishTypes, slotKey);
      const pal = slotKey === "dinner"
        ? { strong: "#F6D2A6", weak: "#FCEBD4", head: "#DE9542" }   // ערב - warm
        : { strong: "#BBD9F2", weak: "#E6F1FB", head: "#3E8FCB" };  // צהריים - cool blue
      const header = days
        .map(([, label], idx) => {
          const d = parseIsoLocal(targetWeekStart);
          d.setDate(d.getDate() + idx);
          const dateStr = d.toLocaleDateString("he-IL", { day: "numeric", month: "numeric" });
          const note = dayNoteFor(idx);
          return `<th style="background:${pal.head};color:#fff">${label}<div class="date">${dateStr}</div>${note ? `<div class="note">📌 ${escapeHtml(note)}</div>` : ""}</th>`;
        })
        .join("");

      const body = types
        .map((dt, ri) => {
          const rowBg = ri % 2 === 0 ? pal.strong : pal.weak;
          const cells = days
            .map(([dayKey]) => {
              const id = weeklyMenu[dayKey]?.[slotKey]?.[dt.id];
              const m = resolveMenuCell(id, menuItems, targetWeekStart);
              return `<td style="background:${rowBg}">${m ? escapeHtml(m.name) : ""}</td>`;
            })
            .join("");
          return `<tr><th class="rowhead" style="background:${rowBg}">${escapeHtml(dt.name)}</th>${cells}</tr>`;
        })
        .join("");

      // Skip a meal slot entirely if nothing was planned for it.
      const anything = days.some(([dayKey]) =>
        types.some((dt) => resolveMenuCell(weeklyMenu[dayKey]?.[slotKey]?.[dt.id], menuItems, targetWeekStart))
      );
      if (!anything) return "";

      return `
        <h2 style="color:${pal.head}">ארוחת ${slotLabel}</h2>
        <table>
          <thead><tr><th class="corner" style="background:${pal.head}"></th>${header}</tr></thead>
          <tbody>${body}</tbody>
        </table>`;
    }

    const tables = MEAL_SLOTS.map(([k, l]) => tableFor(k, l)).join("");

    const html = `
      <!doctype html>
      <html lang="he" dir="rtl">
        <head>
          <meta charset="UTF-8" />
          <title>תפריט שבועי</title>
          <style>
            @page { size: A4 landscape; margin: 12mm; }
            * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
            body { font-family: Arial, sans-serif; padding: 8px; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
            h1 { text-align: center; font-size: 22px; margin: 0 0 4px; }
            .sub { text-align: center; font-size: 12px; color: #666; margin-bottom: 18px; }
            h2 { font-size: 16px; margin: 18px 0 6px; }
            table { width: 100%; border-collapse: collapse; margin-bottom: 10px; page-break-inside: avoid; }
            th, td { border: 1px solid #444; padding: 8px 6px; text-align: center; font-size: 14px; }
            thead th { color: #fff; font-size: 15px; }
            .date { font-size: 10px; font-weight: normal; opacity: 0.85; }
            .note { margin-top: 3px; background: #FFF3B0; color: #111; border-radius: 6px; padding: 1px 4px; font-size: 11px; }
            .rowhead { text-align: right; font-weight: bold; width: 110px; }
          </style>
        </head>
        <body>
          <h1>${parshaTitle ? `תפריט ${escapeHtml(parshaTitle)}` : "תפריט שבועי"}</h1>
          <div class="sub">${weekLabel(targetWeekStart)}</div>
          ${tables || '<p style="text-align:center">לא שובצו מנות לשבוע הזה</p>'}
          <script>window.onload = () => window.print();</script>
        </body>
      </html>
    `;
    const win = window.open("", "_blank");
    win.document.write(html);
    win.document.close();
  }

  // Save a readable copy of the current week's menu into a separate archive,
  // so it can be looked back on week to week. Never touches the live menu or dish types.
  async function saveCurrentMenu() {
    const slots = MEAL_SLOTS.map(([slotKey, slotLabel]) => ({
      slotKey,
      slotLabel,
      rows: dishTypesForSlot(dishTypes, slotKey).map((dt) => ({
        dishType: dt.name,
        cells: WEEK_DAYS.map(([dayKey, dayLabel]) => {
          const id = weeklyMenu[dayKey]?.[slotKey]?.[dt.id];
          const m = resolveMenuCell(id, menuItems, targetWeekStart);
          return { day: dayLabel, name: m ? m.name : "" };
        }),
      })),
    })).filter((s) => s.rows.some((r) => r.cells.some((c) => c.name)));

    if (slots.length === 0) { showToast("אין תפריט מלא לשמירה"); return; }

    const snap = {
      id: genId(),
      savedAt: Date.now(),
      weekLabel: weekLabel(targetWeekStart),
      parsha: parshaTitle || "",
      slots,
      menu: weeklyMenu,
    };
    await persistSavedMenus([snap, ...(savedMenus || [])].slice(0, 100));
    showToast("התפריט נשמר בהיסטוריית התפריטים");
  }
  async function deleteSavedMenu(id) {
    await persistSavedMenus((savedMenus || []).filter((s) => s.id !== id));
    showToast("התפריט נמחק מההיסטוריה");
  }


  return (
    <div>
      {askOrderReset && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(35,31,61,0.45)" }}>
          <div className="w-full max-w-sm p-5 rounded-3xl wh-body" style={{ background: C.paper, boxShadow: "0 12px 40px rgba(0,0,0,0.25)" }} dir="rtl">
            <div className="wh-display font-black text-lg mb-2" style={{ color: C.ink }}>🧾 יש הזמנה מהפעם הקודמת</div>
            <div className="text-sm mb-4" style={{ color: C.steel }}>
              נשארו כמויות וסימונים מהזמנה קודמת. לאפס ולהתחיל הזמנה חדשה, או להמשיך מאיפה שעצרת?
            </div>
            <div className="flex flex-col gap-2">
              <button className="w-full py-3 rounded-2xl font-bold text-sm" style={{ background: C.stamp, color: "#fff" }}
                onClick={() => { clearOrderDraft(); setSentSuppliers([]); setAskOrderReset(false); }}>
                🗑️ אפס והתחל הזמנה חדשה
              </button>
              <button className="w-full py-3 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
                onClick={() => setAskOrderReset(false)}>
                ↩️ המשך את ההזמנה הקודמת
              </button>
            </div>
          </div>
        </div>
      )}
      {toBuyPanel()}
      {usagePanel()}
      {drafts.length > 0 && (
        <details className="mb-4">
          <summary className="text-sm font-bold cursor-pointer" style={{ color: C.accent }}>💾 טיוטות שמורות ({drafts.length})</summary>
          <div className="mt-2 flex flex-col gap-2">
            {drafts.map((d) => (
              <div key={d.id} className="flex items-center gap-2 p-2 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
                <div className="flex-1">
                  <div className="text-sm font-bold" style={{ color: C.ink }}>{d.title && d.title !== "הזמנה" ? `${d.title} · ` : ""}{d.items.length} מוצרים · {new Date(d.updatedAt || d.createdAt).toLocaleDateString("he-IL")}</div>
                  <div className="text-xs" style={{ color: C.steel }}>{d.by}{d.updatedAt ? " · עודכן" : ""}</div>
                </div>
                <button onClick={() => loadDraft(d)} className="px-3 py-1 rounded-2xl text-sm font-bold" style={{ background: C.brand, color: "#fff" }}>ערוך</button>
                <button onClick={() => deleteDraft(d.id)} className="px-3 py-1 rounded-2xl text-sm" style={{ background: C.kraft, color: C.ink }}>מחק</button>
              </div>
            ))}
          </div>
        </details>
      )}
      {importPanel()}
      <div className="flex gap-2 mb-4 overflow-x-auto pb-1">
        <button
          onClick={() => setOrderMode("stock")}
          className="px-3 py-2 rounded-2xl text-sm font-bold whitespace-nowrap"
          style={{ background: orderMode === "stock" ? C.brand : C.kraft, color: orderMode === "stock" ? "#fff" : C.ink }}
        >
          לפי סף מלאי
        </button>
        <button
          onClick={() => setOrderMode("week")}
          className="px-3 py-2 rounded-2xl text-sm font-bold whitespace-nowrap"
          style={{ background: orderMode === "week" ? C.brand : C.kraft, color: orderMode === "week" ? "#fff" : C.ink }}
        >
          לפי תפריט שבועי
        </button>
        <button
          onClick={() => setOrderMode("history")}
          className="px-3 py-2 rounded-2xl text-sm font-bold whitespace-nowrap"
          style={{ background: orderMode === "history" ? C.brand : C.kraft, color: orderMode === "history" ? "#fff" : C.ink }}
        >
          📜 היסטוריה
        </button>
        <button
          onClick={() => setOrderMode("reminders")}
          className="px-3 py-2 rounded-2xl text-sm font-bold whitespace-nowrap"
          style={{ background: orderMode === "reminders" ? C.brand : C.kraft, color: orderMode === "reminders" ? "#fff" : C.ink }}
        >
          🔔 תזכורות{orderReminders.length ? ` (${orderReminders.length})` : ""}
        </button>
      </div>

      {orderMode !== "history" && orderMode !== "reminders" && (selectedForOrder.length > 0 || pickedIds.length > 0 || Object.keys(orderExtras).length > 0 || adHocItems.length > 0) && (
        <button
          onClick={() => { if (window.confirm("לאפס את כל ההזמנה? כל הסימונים והכמויות יימחקו.")) { clearOrderDraft(); setSentSuppliers([]); showToast("ההזמנה אופסה"); } }}
          className="w-full py-2 mb-4 rounded-2xl text-sm font-bold"
          style={{ background: C.kraft, color: C.stamp, border: `1.5px solid ${C.stamp}` }}
        >
          🗑️ אפס הזמנה (מחק הכל)
        </button>
      )}

      {orderMode === "reminders" && (
        <div className="rounded-2xl p-3 mb-4" style={{ background: C.kraft, border: `1px dashed ${C.kraftDark}` }}>
          <div className="w-full text-sm font-bold" style={{ color: C.ink }}>
            🔔 תזכורות הזמנה
          </div>
          <p className="text-xs mt-1" style={{ color: C.steel }}>התזכורות כאן נפרדות מהמשימות. בשעה שנקבעה תקפוץ הודעה על המסך ותישלח התראה לטלפון.</p>
          {(
            <div className="mt-3 flex flex-col gap-2">
              <div style={{ position: "relative" }}>
                <input
                  value={remProduct}
                  onChange={(e) => setRemProduct(e.target.value)}
                  placeholder="מוצר ספציפי (אופציונלי) — ריק = תזכורת הזמנה כללית"
                  className="w-full p-2 rounded-2xl border text-sm"
                  style={{ borderColor: C.kraftDark, background: C.kraft }}
                />
                {(() => {
                  const term = remProduct.trim();
                  if (!term) return null;
                  if (products.some((p) => (p.name || "").trim() === term)) return null;
                  const matches = products.filter((p) => (p.name || "").trim().startsWith(term)).slice(0, 6);
                  if (matches.length === 0) return null;
                  return (
                    <div style={{ position: "absolute", top: "100%", right: 0, left: 0, zIndex: 20, background: C.kraft, border: `1px solid ${C.kraftDark}`, borderRadius: 12, marginTop: 4, maxHeight: 180, overflowY: "auto", boxShadow: "0 6px 16px rgba(0,0,0,0.15)" }}>
                      {matches.map((p) => (
                        <button key={p.id} onClick={() => setRemProduct(p.name)} className="w-full text-right px-3 py-2 text-sm" style={{ color: C.ink, borderBottom: `1px solid ${C.kraft}`, background: C.kraft }}>
                          {p.name}
                        </button>
                      ))}
                    </div>
                  );
                })()}
              </div>
              <div className="flex gap-2">
                <input type="date" value={remDate} onChange={(e) => setRemDate(e.target.value)} className="flex-1 p-2 rounded-2xl border text-sm" style={{ borderColor: C.kraftDark }} />
                <input type="time" value={remTime} onChange={(e) => setRemTime(e.target.value)} className="w-28 p-2 rounded-2xl border text-sm" style={{ borderColor: C.kraftDark }} />
              </div>
              <input
                value={remNote}
                onChange={(e) => setRemNote(e.target.value)}
                placeholder="הערה (אופציונלי) — כמות, ספק וכו׳"
                className="w-full p-2 rounded-2xl border text-sm"
                style={{ borderColor: C.kraftDark }}
              />
              <button onClick={createOrderReminder} className="w-full py-2 rounded-2xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
                ➕ צור תזכורת
              </button>
              <p className="text-xs" style={{ color: C.steel }}>ההתראה תישלח אליך בתאריך ובשעה שקבעת.</p>

              <div className="mt-2 p-2 rounded-xl" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>
                <div className="text-xs font-bold mb-1" style={{ color: C.ink }}>🍟 תזכורות אוטומטיות מהתפריט</div>
                <p className="text-xs mb-2" style={{ color: C.steel }}>
                  בבחירת מנה בתפריט השבועי לחץ "🔔 הוסף תזכורת הזמנה" (למשל צ׳יפס / פיתות – יום לפני). התזכורות נוצרות ומתעדכנות לבד כשמשנים את התפריט.
                  {(() => {
                    const n = (menuItems || []).filter((m) => dishOrderReminderOf(m)).length;
                    return n ? ` כרגע ${n} מנות עם תזכורת.` : "";
                  })()}
                </p>
                <button onClick={() => syncMenuOrderReminders(true)} className="w-full py-2 rounded-xl text-sm font-bold" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                  🔄 צור תזכורות לפי התפריט ({menuWeek === "next" ? "שבוע הבא" : "השבוע"})
                </button>
              </div>

              {orderReminders.length > 0 && (
                <div className="mt-2 flex flex-col gap-1">
                  <div className="text-xs font-bold" style={{ color: C.steel }}>תזכורות פתוחות:</div>
                  {orderReminders.map((t) => (
                    <div key={t.id} className="flex justify-between items-center text-sm p-2 rounded-xl" style={{ background: t.followUpAt && t.followUpAt <= Date.now() ? "rgba(231,76,60,0.12)" : C.paper, border: `1px solid ${t.followUpAt && t.followUpAt <= Date.now() ? C.stamp : C.kraftDark}` }}>
                      <span style={{ color: C.ink }}>
                        {t.title.replace(/^🛒 (להזמין: )?/, "")}
                        {t.followUpAt ? <span style={{ color: C.steel }}> · {new Date(t.followUpAt).toLocaleDateString("he-IL", { weekday: "long", day: "numeric", month: "numeric" })} · {new Date(t.followUpAt).toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" })}</span> : null}
                      </span>
                      <span className="flex gap-1">
                        {t.followUpAt && t.followUpAt <= Date.now() && (
                          <button onClick={() => dismissOrderReminder(t)} className="px-2 py-1 rounded-lg text-xs font-bold" style={{ background: C.sage, color: "#fff" }}>✓ הוזמן</button>
                        )}
                        <button onClick={() => dismissOrderReminder(t)} title="הסר" className="px-2 py-1 rounded-lg text-xs font-bold" style={{ background: C.stamp, color: "#fff" }}>✕</button>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {orderMode === "history" && (
        <div className="flex flex-col gap-3">
          {(!orderHistory || orderHistory.length === 0) ? (
            <ShelfTag accent={C.steel}>
              <p className="text-sm text-center" style={{ color: C.steel }}>עדיין אין הזמנות בהיסטוריה.</p>
            </ShelfTag>
          ) : (
            orderHistory.map((o) => (
              <ShelfTag key={o.id} accent={C.sage}>
                <div className="flex justify-between items-start gap-2">
                  <div>
                    <div className="font-bold text-sm" style={{ color: C.ink }}>{o.supplierName || "ספק"}</div>
                    <div className="text-xs" style={{ color: C.steel }}>
                      {new Date(o.createdAt).toLocaleString("he-IL", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" })}
                      {o.by ? ` · ${o.by}` : ""}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="text-sm font-bold text-left" style={{ color: C.ink, whiteSpace: "nowrap" }}>
                      {(o.items?.length || 0)} פריטים{o.total ? ` · ₪${Math.round(o.total)}` : ""}
                    </div>
                    <button
                      onClick={() => {
                        if (typeof window !== "undefined" && !window.confirm("למחוק את ההזמנה מההיסטוריה?")) return;
                        deleteOrderHistoryEntry && deleteOrderHistoryEntry(o.id);
                      }}
                      title="מחק מההיסטוריה"
                      className="rounded-full flex items-center justify-center"
                      style={{ width: 26, height: 26, background: C.kraft, color: C.stamp, border: `1px solid ${C.kraftDark}`, flexShrink: 0 }}
                    >
                      🗑️
                    </button>
                  </div>
                </div>
                {Array.isArray(o.items) && o.items.length > 0 && (
                  <details className="mt-2">
                    <summary className="text-xs font-bold cursor-pointer" style={{ color: C.accent }}>הצג פריטים</summary>
                    <div className="mt-1">
                      {o.items.map((it, idx) => (
                        <div key={idx} className="flex justify-between text-xs py-1" style={{ color: C.ink, borderTop: idx ? `1px solid ${C.kraft}` : "none" }}>
                          <span>{it.name}</span>
                          <span style={{ color: C.steel }}>{it.qty} {it.unit || ""}</span>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
                <button
                  onClick={() => reorderFromHistory(o)}
                  className="w-full mt-2 py-2 rounded-2xl font-bold text-sm"
                  style={{ background: C.accent, color: "#fff" }}
                >
                  🔁 שכפל, ערוך ושלח שוב
                </button>
              </ShelfTag>
            ))
          )}
        </div>
      )}

      {!mayApprove && orderMode !== "history" && (
        <ShelfTag accent={C.accent} style={{ marginBottom: 16 }}>
          <div className="text-sm font-bold mb-1" style={{ color: C.ink }}>📤 מצב בקשות הזמנה</div>
          <p className="text-xs" style={{ color: C.steel }}>
            הרכב את ההזמנה ושלח אותה לאישור המנהל. הוא יאשר וישלח לספק.
          </p>
          {myPending.length > 0 && (
            <div className="mt-2 flex flex-col gap-1">
              {myPending.map((r) => (
                <div key={r.id} className="text-xs p-2 rounded-xl" style={{ background: C.paper, color: C.ink }}>
                  ⏳ ממתינה לאישור · {r.items.length} מוצרים · {r.source} ·{" "}
                  {new Date(r.createdAt).toLocaleDateString("he-IL")}
                </div>
              ))}
            </div>
          )}
        </ShelfTag>
      )}

      {!mayApprove && (
      <div className="mb-4">
        <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>
          {mayApprove ? "שלח הזמנה לספק" : "ספק מוצע (המנהל יוכל לשנות)"}
        </label>
        <select
          value={selectedSupplierId}
          onChange={(e) => setSelectedSupplierId(e.target.value)}
          className="p-2 rounded-2xl border w-full mb-3"
          style={{ borderColor: C.kraftDark }}
        >
          {suppliers.map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
          <option value="__manual__">יעד אחר (הזנה ידנית)</option>
        </select>

        {mayApprove && (selectedSupplierId === "__manual__" || suppliers.length === 0) && (
          <div className="flex flex-col gap-2 mt-2">
            <input
              value={manualPhone}
              onChange={(e) => setManualPhone(e.target.value)}
              placeholder="טלפון ליעד (לוואטסאפ/SMS): 972501234567"
              className="p-2 rounded-2xl border w-full"
              style={{ borderColor: C.kraftDark, direction: "ltr" }}
            />
            <input
              value={manualEmail}
              onChange={(e) => setManualEmail(e.target.value)}
              type="email"
              placeholder="מייל ליעד (אופציונלי): supplier@example.com"
              className="p-2 rounded-2xl border w-full"
              style={{ borderColor: C.kraftDark, direction: "ltr" }}
            />
          </div>
        )}

        {mayApprove && selectedSupplierId !== "__manual__" && suppliers.length > 0 && (() => {
          const s = suppliers.find((x) => x.id === selectedSupplierId);
          if (!s) return null;
          if (s.phone || s.email) return null;
          return (
            <p className="text-xs mt-2" style={{ color: C.stamp }}>
              לספק "{s.name}" לא שמור טלפון או מייל - הוסף במסך ניהול ← ספקים.
            </p>
          );
        })()}
      </div>
      )}

      {orderMode === "stock" && (() => {
        const baseList = orderSupplierFilter === "all"
          ? lowStock
          : orderSupplierFilter === "__all_products__"
            ? products
            : products.filter((p) => (p.supplierId || "__unassigned__") === orderSupplierFilter);
        const filteredLowStock = orderSearch
          ? baseList.filter((p) => (p.name || "").includes(orderSearch))
          : baseList;
        const supplierOptionsInList = Array.from(new Set(products.map((p) => p.supplierId || "__unassigned__")));

        return lowStock.length === 0 && orderSupplierFilter === "all" && !orderSearch ? (
          <ShelfTag accent={C.sage}>
            <p style={{ color: C.sage }} className="font-bold text-center">כל המלאי תקין ✓</p>
          </ShelfTag>
        ) : (
          <>
            <div className="flex gap-2 mb-3">
              <input
                value={orderSearch}
                onChange={(e) => setOrderSearch(e.target.value)}
                placeholder="חיפוש מוצר..."
                className="flex-1 p-2 rounded-2xl border"
                style={{ borderColor: C.kraftDark }}
              />
              <select
                value={orderSupplierFilter}
                onChange={(e) => setOrderSupplierFilter(e.target.value)}
                className="flex-1 p-2 rounded-2xl border text-sm"
                style={{ borderColor: C.kraftDark }}
              >
                <option value="all">מתחת לסף בלבד</option>
                <option value="__all_products__">כל המוצרים</option>
                {supplierOptionsInList.map((sid) => (
                  <option key={sid} value={sid}>
                    {sid === "__unassigned__" ? "ללא ספק משויך" : suppliers.find((s) => s.id === sid)?.name || "ספק"}
                  </option>
                ))}
              </select>
            </div>
            {orderSupplierFilter !== "all" && (
              <p className="text-xs mb-2" style={{ color: C.steel }}>
                {orderSupplierFilter === "__all_products__"
                  ? "מוצגים כאן כל המוצרים (גם מה שיש ממנו מספיק) - סמן ✔ והקלד כמות רק למה שבאמת רוצה להזמין."
                  : "מוצג כאן כל המלאי של הספק הזה (גם מה שיש ממנו מספיק) - סמן ✔ והקלד כמות רק למה שבאמת רוצה להזמין."}
              </p>
            )}

            {filteredLowStock.length === 0 ? (
              <p className="text-sm text-center py-6" style={{ color: C.steel }}>אין מוצרים תואמים לחיפוש/סינון</p>
            ) : (
              <>
                <div className="flex gap-2 mb-2">
                  <button
                    onClick={() => setSelectedForOrder((cur) => Array.from(new Set([...cur, ...filteredLowStock.map((p) => p.id)])))}
                    className="text-xs font-bold px-3 py-1 rounded-full"
                    style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
                  >
                    סמן הכל
                  </button>
                  <button
                    onClick={() => setSelectedForOrder((cur) => cur.filter((id) => !filteredLowStock.some((p) => p.id === id)))}
                    className="text-xs font-bold px-3 py-1 rounded-full"
                    style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
                  >
                    בטל סימון
                  </button>
                  <button
                    onClick={() => setShowOnlyMarked((v) => !v)}
                    className="text-xs font-bold px-3 py-1 rounded-full"
                    style={{ background: showOnlyMarked ? C.ink : C.mustard, color: showOnlyMarked ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
                  >
                    {showOnlyMarked ? "הצג הכל" : `מה מסומן (${selectedForOrder.length})`}
                  </button>
                  <span className="text-xs self-center" style={{ color: C.steel }}>
                    {selectedForOrder.length} מסומנים
                  </span>
                </div>
                <div className="flex flex-col gap-3 mb-4">
                  {filteredLowStock.filter((p) => !showOnlyMarked || selectedForOrder.includes(p.id)).map((p) => {
                    const isLow = Number(p.quantity) <= Number(p.threshold);
                    const checked = selectedForOrder.includes(p.id);
                    return (
                      <ShelfTag key={p.id} accent={isLow ? C.stamp : C.sage}>
                        <div className="flex justify-between items-center">
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setSelectedForOrder((cur) =>
                                  cur.includes(p.id) ? cur.filter((id) => id !== p.id) : [...cur, p.id]
                                )
                              }
                            />
                            <div>
                              <div className="wh-display font-bold" style={{ color: C.ink }}>{p.name}</div>
                              <div className="text-xs" style={{ color: C.steel }}>יש במלאי: {p.quantity} {p.unit} (סף: {p.threshold})</div>
                            </div>
                          </div>
                          <div className="flex items-center gap-1">
                            <button
                              onClick={() => setQtys((q) => ({ ...q, [p.id]: Math.max(0, (Number(q[p.id]) || 0) - 1) }))}
                              className="rounded-full font-bold flex items-center justify-center"
                              style={{ width: 30, height: 30, background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}`, flexShrink: 0 }}
                            >
                              −
                            </button>
                            <input
                              type="number"
                              inputMode="numeric"
                              placeholder="כמות"
                              value={qtys[p.id] == null || Number(qtys[p.id]) === 0 ? "" : qtys[p.id]}
                              onChange={(e) => setQtys((q) => ({ ...q, [p.id]: e.target.value === "" ? 0 : Math.max(0, Number(e.target.value)) }))}
                              className="w-14 text-center p-2 rounded-2xl border"
                              style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }}
                            />
                            <button
                              onClick={() => { setQtys((q) => ({ ...q, [p.id]: (Number(q[p.id]) || 0) + 1 })); setSelectedForOrder((cur) => cur.includes(p.id) ? cur : [...cur, p.id]); }}
                              className="rounded-full font-bold flex items-center justify-center"
                              style={{ width: 30, height: 30, background: C.brand, color: "#fff", flexShrink: 0 }}
                            >
                              +
                            </button>
                            <select
                              value={orderUnits[p.id] || p.unit || "יח׳"}
                              onChange={(e) => { setOrderUnits((u) => ({ ...u, [p.id]: e.target.value })); setSelectedForOrder((cur) => cur.includes(p.id) ? cur : [...cur, p.id]); }}
                              title="בחר יחידה: יח׳ / קרטון / ארגז"
                              className="px-1 rounded-xl font-bold text-xs"
                              style={{ height: 30, background: (orderUnits[p.id] || p.unit) === "ארגז" ? C.mustard : C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}`, flexShrink: 0 }}
                            >
                              {unitOptions(settings, [p.unit]).map((o) => (
                                <option key={o} value={o}>{o}</option>
                              ))}
                            </select>
                          </div>
                        </div>
                      </ShelfTag>
                    );
                  })}
                </div>
              </>
            )}
            {mayApprove ? (
              <button
                onClick={sendOrder}
                className="w-full py-3 rounded-2xl wh-display font-bold"
                style={{ background: mayApprove ? C.sage : C.accent, color: "#fff" }}
              >
                {mayApprove
                  ? `📤 שלח הזמנה`
                  : "📤 שלח בקשה לאישור מנהל"}
              </button>
            ) : (
              <button
                onClick={() => {
                  const items = products
                    .filter((p) => selectedForOrder.includes(p.id))
                    .map((p) => ({ product: { ...p, unit: orderUnits[p.id] || p.unit }, qty: qtys[p.id] ?? 1 }))
                    .filter(({ qty }) => Number(qty) > 0);
                  if (items.length === 0) { showToast("אין מוצרים עם כמות גדולה מאפס"); return; }
                  submitOrderRequest(items, selectedSupplierId, "הזמנה");
                }}
                className="w-full py-3 rounded-2xl wh-display font-bold"
                style={{ background: C.accent, color: "#fff" }}
              >
                📤 שלח בקשת הזמנה לאישור המנהל
              </button>
            )}
          </>
        );
      })()}

      {orderMode === "menu" && (
        menuItems.length === 0 ? (
          <ShelfTag accent={C.steel}>
            <p className="text-sm text-center" style={{ color: C.steel }}>
              אין עדיין מנות בתפריט. הוסף מנות במסך ניהול ← תפריט.
            </p>
          </ShelfTag>
        ) : (
          <>
            <div className="mb-3">
              <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>כמה מנות מוגשות</label>
              <input
                type="number"
                value={portions}
                onChange={(e) => setPortions(Math.max(1, Number(e.target.value)))}
                className="w-24 p-2 rounded-2xl border text-center"
                style={{ borderColor: C.kraftDark }}
              />
            </div>
            <div className="flex flex-col gap-2 mb-4">
              {menuItems.map((m) => {
                const active = selectedMenuIds.includes(m.id);
                const col = categoryColor(m.category);
                return (
                  <button
                    key={m.id}
                    onClick={() => toggleMenuItem(m.id)}
                    className="text-right p-3 rounded-2xl"
                    style={{ background: active ? col : C.kraft, color: active ? "#fff" : C.ink, border: `1.5px solid ${col}` }}
                  >
                    <div className="font-bold">{m.name}</div>
                    <div className="text-xs opacity-80">{m.category}</div>
                  </button>
                );
              })}
            </div>

            {selectedMenuIds.length > 0 && (
              <>
                <div className="flex justify-between items-center mb-2">
                  <div className="wh-display font-bold text-sm" style={{ color: C.ink }}>מה חסר לפי החישוב</div>
                  <div className="flex gap-1">
                    <button
                      onClick={() => setPickedIds(menuNeeds.map((n) => n.product.id))}
                      className="text-xs font-bold px-2 py-1 rounded-full"
                      style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
                    >
                      סמן הכל
                    </button>
                    <button
                      onClick={() => setPickedIds([])}
                      className="text-xs font-bold px-2 py-1 rounded-full"
                      style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
                    >
                      נקה
                    </button>
                    <button
                      onClick={() => setShowOnlyMarked((v) => !v)}
                      className="text-xs font-bold px-2 py-1 rounded-full"
                      style={{ background: showOnlyMarked ? C.ink : C.mustard, color: showOnlyMarked ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
                    >
                      {showOnlyMarked ? "הצג הכל" : "מה מסומן"}
                    </button>
                  </div>
                </div>
                <p className="text-xs mb-2" style={{ color: C.steel }}>
                  סמן ✔ מה נכנס להזמנה. {pickedIds.filter((id) => menuNeeds.some((n) => n.product.id === id)).length} מסומנים.
                </p>
                <div className="flex flex-col gap-2 mb-4">
                  {menuNeeds.filter((n) => !showOnlyMarked || pickedIds.includes(n.product.id)).map((n) => {
                    const supplierName = n.product.supplierId
                      ? suppliers.find((s) => s.id === n.product.supplierId)?.name
                      : null;
                    const picked = pickedIds.includes(n.product.id);
                    return (
                      <ShelfTag key={n.product.id} accent={picked ? (n.deficit > 0 ? C.stamp : C.sage) : C.kraftDark}>
                        <div className="flex justify-between items-center text-sm">
                          <div className="flex items-center gap-2">
                            <input type="checkbox" checked={picked} onChange={() => togglePicked(n.product.id)} />
                            <div>
                              <div style={{ color: C.ink }} className="font-bold">{n.product.name}</div>
                              <div style={{ color: C.steel }} className="text-xs">
                                צריך {n.totalNeeded} · יש {n.product.quantity}
                              </div>
                              <select
                                value={supplierOverrides[n.product.id] || n.product.supplierId || "__unassigned__"}
                                onChange={(e) => setSupplierOverrides((o) => ({ ...o, [n.product.id]: e.target.value }))}
                                onClick={(e) => e.stopPropagation()}
                                className="text-xs mt-1 p-1 rounded-lg border"
                                style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink, maxWidth: 170 }}
                              >
                                <option value="__unassigned__">ספק כללי</option>
                                {suppliers.map((s) => (
                                  <option key={s.id} value={s.id}>{s.name}</option>
                                ))}
                              </select>
                            </div>
                          </div>
                          <input
                            type="number"
                            value={getQty(menuQtys, n.product, n.deficit) === 0 ? "" : getQty(menuQtys, n.product, n.deficit)}
                            onChange={(e) =>
                              setMenuQtys((q) => ({ ...q, [n.product.id]: e.target.value === "" ? 0 : Number(e.target.value) }))
                            }
                            className="w-16 text-center p-2 rounded-2xl border"
                            style={{ borderColor: C.kraftDark }}
                          />
                        </div>
                      </ShelfTag>
                    );
                  })}
                </div>

                {ExtrasPanel()}

                {sentSuppliers.length > 0 && (
                  <div className="text-xs text-center mb-2 p-2 rounded-xl" style={{ background: "rgba(87,180,94,0.15)", color: C.sage }}>
                    ✓ כבר נשלח ({sentSuppliers.length}) — <button onClick={() => setSentSuppliers([])} style={{ textDecoration: "underline", color: C.accent, fontWeight: 700 }}>הצג שוב לשליחה חוזרת</button>
                  </div>
                )}
                {orderSummaryPanel(buildOrderRows(menuNeeds, menuQtys))}
                {Object.entries(groupRowsBySupplier(buildOrderRows(menuNeeds, menuQtys))).filter(([supplierId]) => !sentSuppliers.includes(supplierId)).map(([supplierId, items]) => {
                  const supplierName = supplierId === "__unassigned__" ? "ספק כללי" : suppliers.find((s) => s.id === supplierId)?.name || "ספק";
                  return (
                    <button
                      key={supplierId}
                      onClick={() =>
                        mayApprove
                          ? sendGroupOrder(items, "📋 הזמנה לפי תפריט", supplierId)
                          : setPendingOrder({ items, title: "לפי מנות בודדות", supplierId, isRequest: true, sourceLabel: "לפי מנות בודדות" })
                      }
                      className="w-full py-3 mb-2 rounded-2xl wh-display font-bold"
                      style={{ background: mayApprove ? C.sage : C.accent, color: "#fff" }}
                    >
                      {mayApprove
                        ? `📤 שלח ל${supplierName} (${items.length} מוצרים)`
                        : `📤 בקש אישור ל${supplierName} (${items.length} מוצרים)`}
                    </button>
                  );
                })}
              </>
            )}
          </>
        )
      )}

      {orderMode === "week" && (
        menuItems.length === 0 ? (
          <ShelfTag accent={C.steel}>
            <p className="text-sm text-center" style={{ color: C.steel }}>
              קודם הוסף מנות במסך ניהול ← תפריט, ואז תוכל לשבץ אותן כאן ללוח השבועי.
            </p>
          </ShelfTag>
        ) : (
          <>
            <HebrewCalendarWidget />
            <div className="mb-3">
              <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>מספר מנות/סועדים (לכל ארוחה משובצת)</label>
              <input
                type="number"
                value={weekPortions}
                onChange={(e) => setWeekPortions(Math.max(1, Number(e.target.value)))}
                className="w-24 p-2 rounded-2xl border text-center mb-2"
                style={{ borderColor: C.kraftDark }}
              />
              <div className="p-3 rounded-2xl mb-2" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
                <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>
                  התפריט הוא עבור
                </label>
                <div className="flex gap-2 mb-2">
                  <button
                    onClick={() => setMenuWeek("next")}
                    className="flex-1 py-1.5 rounded-xl text-xs font-bold"
                    style={{ background: menuWeek === "next" ? C.brand : C.paper, color: menuWeek === "next" ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
                  >
                    שבוע הבא
                  </button>
                  <button
                    onClick={() => setMenuWeek("this")}
                    className="flex-1 py-1.5 rounded-xl text-xs font-bold"
                    style={{ background: menuWeek === "this" ? C.brand : C.paper, color: menuWeek === "this" ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
                  >
                    השבוע הזה
                  </button>
                </div>

                <div className="text-center py-2 mb-2 rounded-xl" style={{ background: C.paper }}>
                  <div className="text-xs" style={{ color: C.steel }}>כותרת ההדפסה:</div>
                  <div className="wh-display font-black text-base" style={{ color: C.ink }}>
                    {parshaTitle ? `תפריט ${parshaTitle}` : "תפריט שבועי"}
                  </div>
                  <div className="text-xs" style={{ color: C.steel }}>{weekLabel(targetWeekStart)}</div>
                </div>

                <input
                  value={parshaOverride}
                  onChange={(e) => setParshaOverride(e.target.value)}
                  placeholder={autoParsha ? `לדריסה ידנית (כרגע: ${autoParsha})` : "שם הפרשה (לא נטען אוטומטית)"}
                  className="w-full p-2 rounded-xl border text-sm"
                  style={{ borderColor: C.kraftDark }}
                />
                <p className="text-xs mt-1" style={{ color: C.steel }}>
                  {autoParsha
                    ? "הפרשה נטענת אוטומטית. השדה הזה רק אם רוצים לשנות (למשל שבת חול המועד)."
                    : "לא הצלחתי לטעון את הפרשה - הזן ידנית."}
                </p>
              </div>

              <button
                onClick={printWeeklyMenu}
                className="w-full py-3 rounded-2xl text-sm font-bold"
                style={{ background: C.accent, color: "#fff" }}
              >
                🖨️ הדפס תפריט שבועי
              </button>

              <div className="flex gap-2 mt-2">
                <button
                  onClick={saveCurrentMenu}
                  className="flex-1 py-3 rounded-2xl text-sm font-bold"
                  style={{ background: C.sage, color: "#fff" }}
                >
                  💾 שמור עותק של התפריט
                </button>
                <button
                  onClick={() => setSavedMenusOpen(true)}
                  className="flex-1 py-3 rounded-2xl text-sm font-bold"
                  style={{ background: C.kraft, color: C.ink }}
                >
                  📚 תפריטים שמורים{savedMenus?.length ? ` (${savedMenus.length})` : ""}
                </button>
              </div>

              <button
                onClick={sendWeeklyMenuImage}
                className="w-full py-3 mt-2 rounded-2xl text-sm font-bold"
                style={{ background: "#25D366", color: "#fff" }}
              >
                🖼️ שלח תפריט כתמונה
              </button>

              <button
                onClick={sendWeeklyMenuWhatsApp}
                className="w-full py-3 mt-2 rounded-2xl text-sm font-bold"
                style={{ background: C.kraft, color: "#128C7E", border: "1px solid #128C7E" }}
              >
                💬 שלח כטקסט במקום
              </button>

              {(settings?.whatsappGroupLink || "").trim() && (
                <button
                  onClick={sendWeeklyMenuToGroup}
                  className="w-full py-3 mt-2 rounded-2xl text-sm font-bold"
                  style={{ background: "#128C7E", color: "#fff" }}
                >
                  👥 שלח לקבוצה הקבועה (הדבקה ידנית)
                </button>
              )}
            </div>

            <div className="flex gap-2 mb-3">
              <button
                onClick={() => setWeekView("grid")}
                className="flex-1 py-2 rounded-2xl text-sm font-bold"
                style={{ background: weekView === "grid" ? C.brand : C.kraft, color: weekView === "grid" ? "#fff" : C.ink }}
              >
                📊 טבלה
              </button>
              <button
                onClick={() => setWeekView("days")}
                className="flex-1 py-2 rounded-2xl text-sm font-bold"
                style={{ background: weekView === "days" ? C.brand : C.kraft, color: weekView === "days" ? "#fff" : C.ink }}
              >
                📅 יום-יום
              </button>
            </div>

            {weekView === "grid" && (
              <>
                <p className="text-xs mb-3" style={{ color: C.steel }}>
                  לחץ על תא כדי לבחור מנה. אפשר להחליק לצדדים כדי לראות את כל הימים.
                </p>
                <LostDishTypesRepair dishTypes={dishTypes} persistDishTypes={persistDishTypes} menuItems={menuItems} persistMenuItems={persistMenuItems} weeklyMenu={weeklyMenu} persistWeeklyMenu={persistWeeklyMenu} showToast={showToast} savedMenus={savedMenus} />
                <DishTypesMerge dishTypes={dishTypes} persistDishTypes={persistDishTypes} menuItems={menuItems} persistMenuItems={persistMenuItems} weeklyMenu={weeklyMenu} persistWeeklyMenu={persistWeeklyMenu} showToast={showToast} />
                {MEAL_SLOTS.map(([slotKey, slotLabel]) => (
                  <WeeklyMenuGrid
                    key={slotKey}
                    weeklyMenu={weeklyMenu}
                    setWeekSlot={setWeekSlot}
                    menuItems={menuItems}
                    dishTypes={dishTypes}
                    persistDishTypes={persistDishTypes}
                    slotKey={slotKey}
                    slotLabel={slotLabel}
                    weekStart={targetWeekStart}
                    onSaveDishReminder={saveDishReminder}
                    dayNotes={menuDayNotes}
                    onEditDayNote={openDayNoteEditor}
                    onceReminders={onceDishReminders}
                    onSaveOnceReminder={saveOnceDishReminder}
                  />
                ))}
              </>
            )}

            {weekView === "days" && (
            <div className="flex flex-col gap-2 mb-4">
              {WEEK_DAYS.map(([dayKey, dayLabel], dayIdx) => {
                const dateObj = dateForWeekdayIndex(dayIdx);
                const holiday = holidayForDate(dateObj);
                const dateStr = dateObj.toLocaleDateString("he-IL", { day: "numeric", month: "numeric" });
                return (
                <ShelfTag key={dayKey} accent={holiday ? C.stamp : C.accent}>
                  <div className="flex justify-between items-center mb-2">
                    <div className="wh-display font-bold text-sm" style={{ color: C.ink }}>{dayLabel} · {dateStr}</div>
                    {holiday && (
                      <span className="text-xs font-bold px-2 py-1 rounded-full" style={{ background: C.stamp, color: "#fff" }}>
                        🕎 {holiday.title}
                      </span>
                    )}
                  </div>
                  <button
                    onClick={() => openDayNoteEditor(dayIdx, dayLabel)}
                    className="w-full text-right text-xs font-bold px-3 py-1.5 rounded-xl mb-2"
                    style={dayNoteFor(dayIdx)
                      ? { background: "#FFF3B0", color: C.ink, border: `1px solid ${C.mustard}` }
                      : { background: C.paper, color: C.steel, border: `1px dashed ${C.kraftDark}` }}
                  >
                    {dayNoteFor(dayIdx) ? `📌 ${dayNoteFor(dayIdx)}` : "+ הוסף הערה ליום (למשל: מסיבת חנוכה)"}
                  </button>
                  <div className="flex flex-col gap-2">
                    {MEAL_SLOTS.map(([slotKey, slotLabel]) => {
                      const slotSelections = weeklyMenu[dayKey]?.[slotKey] || {};
                      const chosenNames = dishTypesForSlot(dishTypes, slotKey).map((dt) => {
                        const id = slotSelections[dt.id];
                        return resolveMenuCell(id, menuItems, targetWeekStart)?.name || null;
                      }).filter(Boolean);
                      return (
                        <button
                          key={slotKey}
                          onClick={() => setOpenPicker({ dayKey, dayLabel, slotKey, slotLabel })}
                          className="text-right p-3 rounded-2xl"
                          style={{ background: C.kraft, border: `1.5px solid ${C.kraftDark}` }}
                        >
                          <div className="text-xs font-bold mb-1" style={{ color: C.accent }}>{slotLabel}</div>
                          <div className="text-sm" style={{ color: C.ink }}>
                            {chosenNames.length > 0 ? chosenNames.join(" · ") : "לחץ לבחירת מנות"}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </ShelfTag>
                );
              })}
            </div>
            )}

            {dayNoteEdit && (
              <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.5)" }} onClick={() => setDayNoteEdit(null)}>
                <div
                  className="w-full wh-body"
                  style={{ background: C.paper, borderRadius: "24px 24px 0 0", padding: 16 }}
                  onClick={(e) => e.stopPropagation()}
                  dir="rtl"
                >
                  <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>📌 הערה ל{dayNoteEdit.label}</div>
                  <div className="text-xs mb-2" style={{ color: C.steel }}>{parseIsoLocal(dayNoteEdit.iso).toLocaleDateString("he-IL", { day: "numeric", month: "numeric", year: "numeric" })} · תופיע בטבלה, בהדפסה, בתמונה ובוואטסאפ</div>
                  <input
                    autoFocus
                    value={dayNoteEdit.text}
                    onChange={(e) => setDayNoteEdit({ ...dayNoteEdit, text: e.target.value })}
                    onKeyDown={async (e) => { if (e.key === "Enter") { await saveDayNote(dayNoteEdit.iso, dayNoteEdit.text); setDayNoteEdit(null); } }}
                    placeholder="למשל: מסיבת חנוכה"
                    className="w-full p-3 rounded-2xl border text-sm mb-3"
                    style={{ borderColor: C.kraftDark }}
                  />
                  <div className="flex gap-2">
                    <button onClick={async () => { await saveDayNote(dayNoteEdit.iso, dayNoteEdit.text); setDayNoteEdit(null); }} className="flex-1 py-2 rounded-2xl text-sm font-bold" style={{ background: C.sage, color: "#fff" }}>שמור</button>
                    {menuDayNotes[dayNoteEdit.iso] && (
                      <button onClick={async () => { await saveDayNote(dayNoteEdit.iso, ""); setDayNoteEdit(null); }} className="px-3 py-2 rounded-2xl text-sm font-bold" style={{ background: C.stamp, color: "#fff" }}>מחק</button>
                    )}
                    <button onClick={() => setDayNoteEdit(null)} className="px-3 py-2 rounded-2xl text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>ביטול</button>
                  </div>
                </div>
              </div>
            )}

            {openPicker && (
              <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.5)" }} onClick={() => setOpenPicker(null)}>
                <div
                  className="w-full wh-body"
                  style={{ background: C.paper, borderRadius: "24px 24px 0 0", maxHeight: "85vh", overflowY: "auto", padding: 16 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex justify-between items-center mb-3">
                    <div className="wh-display font-bold" style={{ color: C.ink }}>
                      {openPicker.dayLabel} · {openPicker.slotLabel}
                    </div>
                    <button onClick={() => setOpenPicker(null)} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.brand, color: "#fff" }}>
                      סיימתי
                    </button>
                  </div>
                  {dishTypesForSlot(dishTypes, openPicker.slotKey).length === 0 && (
                    <p className="text-sm text-center py-4" style={{ color: C.steel }}>
                      אין עדיין שורות לארוחה הזו - הוסף שורות בתצוגת הטבלה (רשת).
                    </p>
                  )}
                  {dishTypesForSlot(dishTypes, openPicker.slotKey).map((dt) => {
                    const options = menuItems.filter((m) => m.dishType === dt.id);
                    const currentId = weeklyMenu[openPicker.dayKey]?.[openPicker.slotKey]?.[dt.id] || "";
                    const curOnce = resolveMenuCell(currentId, menuItems, targetWeekStart);
                    const onceInput = (
                      <OnceDishInput
                        current={curOnce && curOnce.oneTime ? curOnce.name : ""}
                        currentRem={curOnce && curOnce.oneTime ? onceDishReminders[onceCellKey(targetWeekStart, openPicker.dayKey, openPicker.slotKey, dt.id)] || null : null}
                        onAdd={async (name, rem) => {
                          await setWeekSlot(openPicker.dayKey, openPicker.slotKey, dt.id, makeOnceDishId(targetWeekStart, name));
                          await saveOnceDishReminder(onceCellKey(targetWeekStart, openPicker.dayKey, openPicker.slotKey, dt.id), rem);
                        }}
                      />
                    );
                    return (
                      <div key={dt.id} className="mb-4">
                        <div className="text-sm font-bold mb-2" style={{ color: C.accent }}>{dt.name}</div>
                        {options.length === 0 ? (
                          <div className="flex flex-col gap-2">
                            <p className="text-xs" style={{ color: C.steel }}>אין עדיין מנות מהסוג הזה - הוסף במסך ניהול ← תפריט, או מנה חד פעמית:</p>
                            {onceInput}
                          </div>
                        ) : (
                          <div className="flex flex-col gap-2">
                            <button
                              onClick={() => setWeekSlot(openPicker.dayKey, openPicker.slotKey, dt.id, "")}
                              className="text-right p-2 rounded-2xl text-sm"
                              style={{
                                background: currentId === "" ? C.brand : C.kraft,
                                color: currentId === "" ? "#fff" : C.steel,
                                border: `1px solid ${C.kraftDark}`,
                              }}
                            >
                              — ללא —
                            </button>
                            {options.map((m) => (
                              <button
                                key={m.id}
                                onClick={() => setWeekSlot(openPicker.dayKey, openPicker.slotKey, dt.id, m.id)}
                                className="text-right p-2 rounded-2xl text-sm font-bold"
                                style={{
                                  background: currentId === m.id ? categoryColor(m.category) : C.kraft,
                                  color: currentId === m.id ? "#fff" : C.ink,
                                  border: `1.5px solid ${categoryColor(m.category)}`,
                                }}
                              >
                                {m.name}
                                {dishOrderReminderOf(m) && <span className="text-xs font-normal"> 🔔</span>}
                              </button>
                            ))}
                            {onceInput}
                            {(() => {
                              const curItem = currentId && menuItems.find((m) => m.id === currentId);
                              return curItem ? <DishOrderReminderEditor key={curItem.id} item={curItem} onSave={(rem) => saveDishReminder(curItem.id, rem)} /> : null;
                            })()}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {weekNeeds.problems.length > 0 && (
              <div className="mb-4 p-3 rounded-2xl" style={{ background: "rgba(245,166,35,0.12)", border: `1.5px solid ${C.mustard}` }}>
                <div className="font-bold text-sm mb-1" style={{ color: C.ink }}>⚠️ {weekNeeds.problems.length} מנות בתפריט לא מביאות מוצרים להזמנה</div>
                <p className="text-xs mb-2" style={{ color: C.steel }}>
                  למנות האלה לא מקושר אף מוצר מהמלאי (או שהמוצר שהיה מקושר נמחק), ולכן הן לא מופיעות ברשימה למטה. בחר מוצר והוסף – הוא יישמר במנה לפעם הבאה.
                </p>
                <div className="flex flex-col gap-2">
                  {weekNeeds.problems.map(({ dish, reason }) => {
                    const f = fixPick[dish.id] || {};
                    return (
                      <div key={dish.id} className="p-2 rounded-xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
                        <div className="text-sm font-bold mb-1" style={{ color: C.ink }}>
                          {dish.name} <span className="text-xs font-normal" style={{ color: C.steel }}>· {reason === "deleted" ? "המוצר המקושר נמחק" : "אין מוצרים מקושרים"}</span>
                        </div>
                        <div className="flex gap-1 flex-wrap">
                          <select
                            value={f.productId || ""}
                            onChange={(e) => { const v = e.target.value; setFixPick((x) => ({ ...x, [dish.id]: { ...(x[dish.id] || {}), productId: v } })); }}
                            className="flex-1 p-2 rounded-xl border text-sm"
                            style={{ borderColor: C.kraftDark, background: C.paper, color: C.ink, minWidth: 140 }}
                          >
                            <option value="">בחר מוצר…</option>
                            {[...products].sort((a, b) => String(a.name).localeCompare(String(b.name), "he")).map((p) => (
                              <option key={p.id} value={p.id}>{p.name}</option>
                            ))}
                          </select>
                          <input
                            type="number"
                            inputMode="decimal"
                            value={f.qty ?? ""}
                            onChange={(e) => { const v = e.target.value; setFixPick((x) => ({ ...x, [dish.id]: { ...(x[dish.id] || {}), qty: v } })); }}
                            placeholder="כמות"
                            className="w-16 text-center p-2 rounded-xl border text-sm"
                            style={{ borderColor: C.kraftDark, background: C.paper }}
                          />
                          <button onClick={() => addIngredientToDish(dish)} className="px-3 py-2 rounded-xl text-sm font-bold" style={{ background: C.sage, color: "#fff" }}>הוסף</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {weekNeeds.chosenDishNames.length > 0 && (
              <>
                <div className="flex justify-between items-center mb-2">
                  <div className="wh-display font-bold text-sm" style={{ color: C.ink }}>מה חסר לכל השבוע</div>
                  <div className="flex gap-1">
                    <button
                      onClick={() => setPickedIds(weekNeeds.rows.map((n) => n.product.id))}
                      className="text-xs font-bold px-2 py-1 rounded-full"
                      style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
                    >
                      סמן הכל
                    </button>
                    <button
                      onClick={() => setPickedIds([])}
                      className="text-xs font-bold px-2 py-1 rounded-full"
                      style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
                    >
                      נקה
                    </button>
                    <button
                      onClick={() => setShowOnlyMarked((v) => !v)}
                      className="text-xs font-bold px-2 py-1 rounded-full"
                      style={{ background: showOnlyMarked ? C.ink : C.mustard, color: showOnlyMarked ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
                    >
                      {showOnlyMarked ? "הצג הכל" : "מה מסומן"}
                    </button>
                  </div>
                </div>
                <p className="text-xs mb-2" style={{ color: C.steel }}>
                  סמן ✔ מה נכנס להזמנה. {pickedIds.filter((id) => weekNeeds.rows.some((n) => n.product.id === id)).length} מסומנים.
                </p>
                <div className="flex flex-col gap-2 mb-4">
                  {weekNeeds.rows.filter((n) => !showOnlyMarked || pickedIds.includes(n.product.id)).map((n) => {
                    const supplierName = n.product.supplierId
                      ? suppliers.find((s) => s.id === n.product.supplierId)?.name
                      : null;
                    const picked = pickedIds.includes(n.product.id);
                    return (
                      <ShelfTag key={n.product.id} accent={picked ? (n.deficit > 0 ? C.stamp : C.sage) : C.kraftDark}>
                        <div className="flex justify-between items-center text-sm">
                          <div className="flex items-center gap-2">
                            <input type="checkbox" checked={picked} onChange={() => togglePicked(n.product.id)} />
                            <div>
                              <div style={{ color: C.ink }} className="font-bold">{n.product.name}</div>
                              <div style={{ color: C.steel }} className="text-xs">
                                צריך {n.totalNeeded} · יש {n.product.quantity}
                              </div>
                              {n.sources && n.sources.length > 0 && (
                                <div style={{ color: C.steel, fontSize: 11, lineHeight: 1.35 }}>
                                  📅 {n.sources.map((src) => `${src.day} ${src.slot}${src.dish ? ` (${src.dish})` : ""}`).join(" · ")}
                                </div>
                              )}
                              <select
                                value={supplierOverrides[n.product.id] || n.product.supplierId || "__unassigned__"}
                                onChange={(e) => setSupplierOverrides((o) => ({ ...o, [n.product.id]: e.target.value }))}
                                onClick={(e) => e.stopPropagation()}
                                className="text-xs mt-1 p-1 rounded-lg border"
                                style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink, maxWidth: 170 }}
                              >
                                <option value="__unassigned__">ספק כללי</option>
                                {suppliers.map((s) => (
                                  <option key={s.id} value={s.id}>{s.name}</option>
                                ))}
                              </select>
                            </div>
                          </div>
                          <input
                            type="number"
                            value={getQty(weekQtys, n.product, n.deficit) === 0 ? "" : getQty(weekQtys, n.product, n.deficit)}
                            onChange={(e) =>
                              setWeekQtys((q) => ({ ...q, [n.product.id]: e.target.value === "" ? 0 : Number(e.target.value) }))
                            }
                            className="w-16 text-center p-2 rounded-2xl border"
                            style={{ borderColor: C.kraftDark }}
                          />
                        </div>
                      </ShelfTag>
                    );
                  })}
                </div>

                {ExtrasPanel()}

                {sentSuppliers.length > 0 && (
                  <div className="text-xs text-center mb-2 p-2 rounded-xl" style={{ background: "rgba(87,180,94,0.15)", color: C.sage }}>
                    ✓ כבר נשלח ({sentSuppliers.length}) — <button onClick={() => setSentSuppliers([])} style={{ textDecoration: "underline", color: C.accent, fontWeight: 700 }}>הצג שוב לשליחה חוזרת</button>
                  </div>
                )}
                {orderSummaryPanel(buildOrderRows(weekNeeds.rows, weekQtys))}
                {Object.entries(groupRowsBySupplier(buildOrderRows(weekNeeds.rows, weekQtys))).filter(([supplierId]) => !sentSuppliers.includes(supplierId)).map(([supplierId, items]) => {
                  const supplierName = supplierId === "__unassigned__" ? "ספק כללי" : suppliers.find((s) => s.id === supplierId)?.name || "ספק";
                  return (
                    <button
                      key={supplierId}
                      onClick={() =>
                        mayApprove
                          ? sendGroupOrder(items, "📅 הזמנה לפי תפריט שבועי", supplierId)
                          : setPendingOrder({ items, title: "לפי תפריט שבועי", supplierId, isRequest: true, sourceLabel: "לפי תפריט שבועי" })
                      }
                      className="w-full py-3 mb-2 rounded-2xl wh-display font-bold"
                      style={{ background: mayApprove ? C.sage : C.accent, color: "#fff" }}
                    >
                      {mayApprove
                        ? `📤 שלח ל${supplierName} (${items.length} מוצרים)`
                        : `📤 בקש אישור ל${supplierName} (${items.length} מוצרים)`}
                    </button>
                  );
                })}
              </>
            )}
          </>
        )
      )}

      {OrderSummarySheet()}

      {savedMenusOpen && (
        <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.55)" }} onClick={() => setSavedMenusOpen(false)}>
          <div
            dir="rtl"
            onClick={(e) => e.stopPropagation()}
            style={{ background: C.paper, width: "100%", maxWidth: 640, maxHeight: "90vh", overflowY: "auto", borderRadius: "20px 20px 0 0", padding: 16, margin: "0 auto" }}
          >
            <div className="flex justify-between items-center mb-3">
              <div className="wh-display font-black text-lg" style={{ color: C.ink }}>📚 תפריטים שמורים</div>
              <button onClick={() => setSavedMenusOpen(false)} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>סגור</button>
            </div>

            {(!savedMenus || savedMenus.length === 0) ? (
              <p className="text-sm text-center py-6" style={{ color: C.steel }}>עדיין לא שמרת תפריטים. לחץ "💾 שמור עותק של התפריט" כדי לשמור את תפריט השבוע.</p>
            ) : (
              <div className="flex flex-col gap-3">
                {savedMenus.map((snap) => (
                  <div key={snap.id} className="rounded-2xl p-3" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
                    <div className="flex justify-between items-center mb-1">
                      <div className="font-bold text-sm" style={{ color: C.ink }}>
                        {snap.parsha ? `תפריט ${snap.parsha}` : "תפריט"} · {snap.weekLabel}
                      </div>
                      <button
                        onClick={() => { if (typeof window !== "undefined" && !window.confirm("למחוק את התפריט השמור?")) return; deleteSavedMenu(snap.id); }}
                        title="מחק"
                        className="rounded-full flex items-center justify-center"
                        style={{ width: 26, height: 26, background: C.kraft, color: C.stamp, border: `1px solid ${C.kraftDark}`, flexShrink: 0 }}
                      >🗑️</button>
                    </div>
                    <div className="text-xs mb-2" style={{ color: C.steel }}>נשמר: {new Date(snap.savedAt).toLocaleString("he-IL", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" })}</div>
                    <details>
                      <summary className="text-xs font-bold cursor-pointer" style={{ color: C.accent }}>הצג תפריט</summary>
                      <div className="mt-2" style={{ overflowX: "auto" }}>
                        {(snap.slots || []).map((slot) => {
                          const pal = slot.slotKey === "dinner"
                            ? { strong: "#F6D2A6", weak: "#FCEBD4", head: "#DE9542" }
                            : { strong: "#BBD9F2", weak: "#E6F1FB", head: "#3E8FCB" };
                          const dayLabels = (slot.rows[0]?.cells || []).map((c) => c.day);
                          return (
                            <div key={slot.slotKey} className="mb-3">
                              <div className="font-bold text-sm mb-1" style={{ color: pal.head }}>ארוחת {slot.slotLabel}</div>
                              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                                <thead>
                                  <tr>
                                    <th style={{ background: pal.head, color: "#fff", border: `1px solid ${C.kraftDark}`, padding: "4px 6px" }}></th>
                                    {dayLabels.map((d, i) => (
                                      <th key={i} style={{ background: pal.head, color: "#fff", border: `1px solid ${C.kraftDark}`, padding: "4px 6px", whiteSpace: "nowrap" }}>{d}</th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody>
                                  {slot.rows.map((row, ri) => {
                                    const bg = ri % 2 === 0 ? pal.strong : pal.weak;
                                    return (
                                      <tr key={ri}>
                                        <th style={{ background: bg, color: C.ink, border: `1px solid ${C.kraftDark}`, padding: "4px 6px", textAlign: "right", fontWeight: 700 }}>{row.dishType}</th>
                                        {row.cells.map((c, ci) => (
                                          <td key={ci} style={{ background: bg, color: C.ink, border: `1px solid ${C.kraftDark}`, padding: "4px 6px", textAlign: "center" }}>{c.name}</td>
                                        ))}
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          );
                        })}
                      </div>
                    </details>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------- Tasks Tab ---------- */
/* ---------- Task detail: comment thread + follow-up reminder ---------- */
const FOLLOWUP_PRESETS = [
  ["מחר", 1],
  ["עוד יומיים", 2],
  ["עוד 3 ימים", 3],
  ["עוד שבוע", 7],
];

function daysFromNow(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  d.setHours(9, 0, 0, 0); // 09:00 - a sane hour to be nudged
  return d.getTime();
}
function fmtDateTime(ts) {
  return new Date(ts).toLocaleString("he-IL", {
    day: "numeric",
    month: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
function fmtRelative(ts) {
  const days = Math.round((ts - Date.now()) / 86400000);
  if (days < 0) return `באיחור ${Math.abs(days)} ימים`;
  if (days === 0) return "היום";
  if (days === 1) return "מחר";
  return `בעוד ${days} ימים`;
}
// Combine a date string ("2026-08-10") + time string ("14:30") into a local timestamp.
// Returns null if no date was chosen. Defaults to 09:00 when time is missing.
function combineDateTime(dateStr, timeStr) {
  if (!dateStr) return null;
  const parts = (timeStr || "09:00").split(":");
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  const d = new Date(dateStr);
  d.setHours(Number.isFinite(h) ? h : 9, Number.isFinite(m) ? m : 0, 0, 0);
  return d.getTime();
}

/* ---------- Dish order reminders ("להזמין צ'יפס יום לפני") ----------
   A menu item may carry orderReminder: { leadDays, time, what }. When that dish is
   planned in the weekly menu, an order-reminder task is created leadDays before the
   day it's served, so the existing follow-up engine sends the notification. */
function dishOrderReminderOf(m) {
  const r = m && m.orderReminder;
  if (!r) return null;
  if (r.mode === "weekday") return Number.isInteger(Number(r.weekday)) && Number(r.weekday) >= 0 && Number(r.weekday) <= 5 ? r : null;
  return Number(r.leadDays) > 0 ? r : null;
}
const ORDER_WEEKDAY_NAMES = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי"];
function orderReminderWhenLabel(r) {
  if (!r) return "";
  if (r.mode === "weekday") return `ביום ${ORDER_WEEKDAY_NAMES[Number(r.weekday)] || ""}`;
  return leadDaysLabel(r.leadDays, r.workDays !== false);
}
function leadDaysLabel(n, workDays) {
  const k = Number(n) || 0;
  const suffix = workDays ? " (ימי עבודה)" : "";
  if (k === 1) return workDays ? "יום עבודה לפני" : "יום לפני";
  if (k === 2) return `יומיים לפני${suffix}`;
  return `${k} ימים לפני${suffix}`;
}
function computeMenuOrderReminders(weeklyMenu, menuItems, weekStartIsoStr, onceReminders) {
  const byId = new Map((menuItems || []).map((m) => [m.id, m]));
  const slotLabel = Object.fromEntries(MEAL_SLOTS.map(([k, l]) => [k, l]));
  const acc = new Map(); // key -> { item, rem, dayIdx, dayKey, dayLabel, slots: [] }
  WEEK_DAYS.forEach(([dayKey, dayLabel], dayIdx) => {
    const day = (weeklyMenu || {})[dayKey] || {};
    MEAL_SLOTS.forEach(([slotKey]) => {
      const sel = day[slotKey] || {};
      Object.entries(sel).forEach(([dtId, itemId]) => {
        let item = itemId && byId.get(itemId);
        let rem = dishOrderReminderOf(item);
        const once = parseOnceDishId(itemId);
        if (once && once.week === weekStartIsoStr) {
          // one-time dish typed into this cell, with its own "buy it" reminder
          item = { id: itemId, name: once.name };
          rem = dishOrderReminderOf({ orderReminder: (onceReminders || {})[onceCellKey(weekStartIsoStr, dayKey, slotKey, dtId)] });
        }
        if (!item || !rem) return;
        const key = `${weekStartIsoStr}|${dayKey}|${item.id}`;
        if (!acc.has(key)) acc.set(key, { item, rem, dayIdx, dayKey, dayLabel, slots: [] });
        const e = acc.get(key);
        if (!e.slots.includes(slotLabel[slotKey])) e.slots.push(slotLabel[slotKey]);
      });
    });
  });
  const out = [];
  acc.forEach((e, key) => {
    const d = parseIsoLocal(weekStartIsoStr);
    if (e.rem.mode === "weekday") {
      // Fixed order day: the last chosen weekday BEFORE the day the dish is served.
      d.setDate(d.getDate() + e.dayIdx - 1);
      const want = Number(e.rem.weekday);
      for (let k = 0; k < 7 && d.getDay() !== want; k++) d.setDate(d.getDate() - 1);
    } else if (e.rem.workDays === false) {
      d.setDate(d.getDate() + e.dayIdx - Number(e.rem.leadDays));
    } else {
      // Count back WORK days only (Sunday–Thursday): a dish on Sunday with "יום לפני"
      // is reminded on Thursday, since nothing can be ordered on Friday/Shabbat.
      d.setDate(d.getDate() + e.dayIdx);
      let left = Number(e.rem.leadDays);
      while (left > 0) {
        d.setDate(d.getDate() - 1);
        if (d.getDay() <= 4) left--;
      }
    }
    if (d.getDay() === 6) d.setDate(d.getDate() - 1); // never on Shabbat — move to Friday
    const due = combineDateTime(isoLocalDate(d), e.rem.time || "10:00");
    const what = (e.rem.what || "").trim() || e.item.name;
    const forWhat = (e.rem.what || "").trim() && e.rem.what.trim() !== e.item.name ? ` (ל${e.item.name})` : "";
    const dayWord = e.dayLabel === "שבת" ? "לשבת" : `ל${e.dayLabel}`;
    out.push({
      autoKey: key,
      followUpAt: due,
      title: `🛒 להזמין: ${what}${forWhat} — ${dayWord} ${e.slots.join(" ו")}`.trim(),
    });
  });
  return out;
}

function DishOrderReminderEditor({ item, onSave }) {
  const cur = dishOrderReminderOf(item);
  const [open, setOpen] = useState(false);
  const [lead, setLead] = useState("1");
  const [time, setTime] = useState("10:00");
  const [what, setWhat] = useState("");
  const [mode, setMode] = useState("lead");
  const [weekday, setWeekday] = useState("3");
  const [workDays, setWorkDays] = useState(true);
  function startEdit() {
    setWorkDays(cur?.workDays !== false);
    setMode(cur?.mode === "weekday" ? "weekday" : "lead");
    setWeekday(String(cur?.weekday ?? 3));
    setLead(String(cur?.leadDays || 1));
    setTime(cur?.time || "10:00");
    setWhat(cur?.what || "");
    setOpen(true);
  }
  async function save() {
    const base = { time: time || "10:00", what: what.trim() };
    if (mode === "weekday") {
      await onSave({ ...base, mode: "weekday", weekday: Math.max(0, Math.min(5, parseInt(weekday, 10) || 0)) });
    } else {
      const n = Math.max(1, Math.min(14, parseInt(lead, 10) || 1));
      await onSave({ ...base, mode: "lead", leadDays: n, workDays });
    }
    setOpen(false);
  }
  async function clear() {
    await onSave(null);
    setOpen(false);
  }
  if (!open) {
    return (
      <button
        onClick={startEdit}
        className="w-full text-right text-xs px-3 py-2 rounded-xl mt-1"
        style={{ background: cur ? "rgba(76,175,80,0.12)" : C.paper, color: cur ? C.ink : C.steel, border: `1px dashed ${cur ? C.sage : C.kraftDark}` }}
      >
        {cur
          ? <>🔔 להזמין {(cur.what || "").trim() || item.name} · {orderReminderWhenLabel(cur)} · {cur.time || "10:00"} <span style={{ color: C.steel }}>(לשינוי)</span></>
          : <>🔔 הוסף תזכורת הזמנה למנה הזו (יום לפני / יום קבוע)</>}
      </button>
    );
  }
  return (
    <div className="mt-1 p-2 rounded-xl flex flex-col gap-2" style={{ background: C.paper, border: `1px solid ${C.sage}` }}>
      <div className="text-xs font-bold" style={{ color: C.ink }}>🔔 תזכורת הזמנה — {item.name}</div>
      <input
        value={what}
        onChange={(e) => setWhat(e.target.value)}
        placeholder={`מה להזמין (ריק = ${item.name})`}
        className="w-full p-2 rounded-xl border text-sm"
        style={{ borderColor: C.kraftDark }}
      />
      <div className="flex gap-1">
        {[["lead", "כמה ימים לפני"], ["weekday", "ביום קבוע בשבוע"]].map(([k, l]) => (
          <button key={k} type="button" onClick={() => setMode(k)} className="flex-1 py-1.5 rounded-xl text-xs font-bold" style={{ background: mode === k ? C.sage : C.kraft, color: mode === k ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}>{l}</button>
        ))}
      </div>
      {mode === "lead" ? (
        <div className="flex gap-2 items-center text-sm flex-wrap" style={{ color: C.ink }}>
          <input type="number" inputMode="numeric" min="1" max="14" value={lead} onChange={(e) => setLead(e.target.value)} className="w-14 p-2 rounded-xl border text-center" style={{ borderColor: C.kraftDark }} />
          <span>ימים לפני, בשעה</span>
          <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className="w-24 p-2 rounded-xl border" style={{ borderColor: C.kraftDark }} />
          <label className="flex items-center gap-2 text-xs w-full" style={{ color: C.ink }}>
            <input type="checkbox" checked={workDays} onChange={(e) => setWorkDays(e.target.checked)} />
            לספור ימי עבודה בלבד (ראשון–חמישי)
          </label>
        </div>
      ) : (
        <div className="flex gap-2 items-center text-sm flex-wrap" style={{ color: C.ink }}>
          <span>להזמין ביום</span>
          <select value={weekday} onChange={(e) => setWeekday(e.target.value)} className="p-2 rounded-xl border font-bold" style={{ borderColor: C.kraftDark, background: C.kraft }}>
            {ORDER_WEEKDAY_NAMES.map((n, i) => <option key={i} value={i}>{n}</option>)}
          </select>
          <span>בשעה</span>
          <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className="w-24 p-2 rounded-xl border" style={{ borderColor: C.kraftDark }} />
        </div>
      )}
      <p className="text-xs" style={{ color: C.steel }}>
        {mode === "lead"
          ? (workDays
            ? "בכל פעם שהמנה משובצת בתפריט, תישלח התראה לפי ימי עבודה (שישי ושבת לא נספרים). למשל: צ'יפס ביום ראשון + יום אחד לפני ← תזכורת ביום חמישי."
            : "בכל פעם שהמנה משובצת בתפריט, תישלח התראה כמה ימים לפני (ימים קלנדריים). תזכורת שיוצאת בשבת תוקדם ליום שישי.")
          : "בכל פעם שהמנה משובצת בתפריט, תישלח התראה ביום שבחרת שלפני היום שבו מגישים אותה (למשל: שווארמה ביום חמישי + יום קבוע רביעי ← תזכורת ביום רביעי)."}
      </p>
      <div className="flex gap-2">
        <button onClick={save} className="flex-1 py-2 rounded-xl text-sm font-bold" style={{ background: C.sage, color: "#fff" }}>שמור</button>
        {cur && <button onClick={clear} className="px-3 py-2 rounded-xl text-sm font-bold" style={{ background: C.stamp, color: "#fff" }}>הסר</button>}
        <button onClick={() => setOpen(false)} className="px-3 py-2 rounded-xl text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>ביטול</button>
      </div>
    </div>
  );
}

/* ---------- Repair shopping list (רשימת קניות לתיקונים) ----------
   Workers report from inside a task that something is missing and has to be bought;
   it lands in one shared list the manager opens from the 🛒 button in the header. */
function MissingItemReporter({ products, onReport, startOpen, onCancel }) {
  const [open, setOpen] = useState(!!startOpen);
  const [name, setName] = useState("");
  const [qty, setQty] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  async function send() {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      const entry = await onReport({ name, qty, note });
      if (entry) { setName(""); setQty(""); setNote(""); setOpen(false); }
    } finally { setBusy(false); }
  }
  const term = name.trim();
  const matches = term && !(products || []).some((p) => (p.name || "").trim() === term)
    ? (products || []).filter((p) => (p.name || "").includes(term)).slice(0, 5)
    : [];
  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="w-full py-2 mb-2 rounded-2xl text-sm font-bold"
        style={{ background: "rgba(245,166,35,0.15)", color: C.ink, border: `1.5px dashed ${C.mustard}` }}
      >
        🛒 חסר מוצר? דווח לרשימת הקניות
      </button>
    );
  }
  return (
    <div className="p-3 mb-2 rounded-2xl flex flex-col gap-2" style={{ background: C.paper, border: `1.5px solid ${C.mustard}` }}>
      <div className="text-sm font-bold" style={{ color: C.ink }}>🛒 מה צריך לקנות?</div>
      <div style={{ position: "relative" }}>
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="שם המוצר, למשל: ברז פרח, נורת לד"
          className="w-full p-2 rounded-xl border text-sm"
          style={{ borderColor: C.kraftDark }}
        />
        {matches.length > 0 && (
          <div style={{ position: "absolute", top: "100%", right: 0, left: 0, zIndex: 20, background: C.kraft, border: `1px solid ${C.kraftDark}`, borderRadius: 12, marginTop: 4, boxShadow: "0 6px 16px rgba(0,0,0,0.15)" }}>
            {matches.map((p) => (
              <button key={p.id} onClick={() => setName(p.name)} className="w-full text-right px-3 py-2 text-sm" style={{ color: C.ink, background: C.kraft }}>{p.name}</button>
            ))}
          </div>
        )}
      </div>
      <div className="flex gap-2">
        <input value={qty} onChange={(e) => setQty(e.target.value)} placeholder="כמות" className="w-20 p-2 rounded-xl border text-sm text-center" style={{ borderColor: C.kraftDark }} />
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="פירוט (מידה, דגם, איפה קונים...)" className="flex-1 p-2 rounded-xl border text-sm" style={{ borderColor: C.kraftDark }} />
      </div>
      <div className="flex gap-2">
        <button onClick={send} disabled={!name.trim() || busy} className="flex-1 py-2 rounded-xl text-sm font-bold" style={{ background: name.trim() ? C.sage : C.kraft, color: name.trim() ? "#fff" : C.steel }}>
          {busy ? "שולח..." : "שלח לרשימת הקניות"}
        </button>
        <button onClick={() => { setOpen(false); if (onCancel) onCancel(); }} className="px-3 py-2 rounded-xl text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>ביטול</button>
      </div>
    </div>
  );
}

function RepairShoppingScreen({ list, update, addItem, products, currentUser, isManager: canManage, showToast, onClose, onOpenTask }) {
  const [view, setView] = useState("open"); // open | bought
  const [adding, setAdding] = useState(false);
  const items = (list || []).filter((x) => (view === "open" ? x.status !== "bought" : x.status === "bought"));
  const openCount = (list || []).filter((x) => x.status !== "bought").length;
  const canEdit = (x) => canManage || x.byId === currentUser?.id;

  async function toggleBought(x) {
    const bought = x.status !== "bought";
    await update((l) => l.map((e) => (e.id === x.id ? { ...e, status: bought ? "bought" : "open", boughtAt: bought ? Date.now() : null, boughtBy: bought ? currentUser?.name || "" : "" } : e)));
    showToast(bought ? `"${x.name}" סומן כנקנה ✓` : `"${x.name}" הוחזר לרשימה`);
  }
  async function remove(x) {
    if (typeof window !== "undefined" && !window.confirm(`למחוק את "${x.name}" מהרשימה?`)) return;
    await update((l) => l.filter((e) => e.id !== x.id));
  }
  async function clearBought() {
    if (typeof window !== "undefined" && !window.confirm("למחוק את כל מה שכבר נקנה?")) return;
    await update((l) => l.filter((e) => e.status !== "bought"));
  }
  function shareText() {
    const open = (list || []).filter((x) => x.status !== "bought");
    if (!open.length) return showToast("הרשימה ריקה");
    const lines = ["*🛒 רשימת קניות לתיקונים*", ""];
    open.forEach((x) => {
      lines.push(`• ${x.name}${x.qty ? ` ×${x.qty}` : ""}${x.note ? ` — ${x.note}` : ""}${x.location ? ` (${x.location})` : ""}`);
    });
    openWhatsapp("", lines.join("\n"));
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col wh-body" style={{ background: C.paper }} dir="rtl">
      <div className="flex justify-between items-center p-4" style={{ background: C.brand, color: "#fff" }}>
        <div className="wh-display font-black text-lg">🛒 רשימת קניות לתיקונים</div>
        <button onClick={onClose} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: "rgba(255,255,255,0.25)", color: "#fff" }}>סגור</button>
      </div>
      <div className="p-4 flex-1 overflow-y-auto">
        <div className="flex gap-2 mb-3">
          <button onClick={() => setView("open")} className="flex-1 py-2 rounded-2xl text-sm font-bold" style={{ background: view === "open" ? C.brand : C.kraft, color: view === "open" ? "#fff" : C.ink }}>לקנות ({openCount})</button>
          <button onClick={() => setView("bought")} className="flex-1 py-2 rounded-2xl text-sm font-bold" style={{ background: view === "bought" ? C.brand : C.kraft, color: view === "bought" ? "#fff" : C.ink }}>נקנה</button>
        </div>

        {view === "open" && (
          <div className="mb-3">
            {adding ? (
              <MissingItemReporter products={products} onReport={async (it) => { const e = await addItem(it); if (e) { setAdding(false); showToast("נוסף לרשימה ✓"); } return e; }} />
            ) : (
              <div className="flex gap-2">
                <button onClick={() => setAdding(true)} className="flex-1 py-2 rounded-2xl text-sm font-bold" style={{ background: C.sage, color: "#fff" }}>➕ הוסף מוצר</button>
                {canManage && openCount > 0 && (
                  <button onClick={shareText} className="px-3 py-2 rounded-2xl text-sm font-bold" style={{ background: "#25D366", color: "#fff" }}>📤 וואטסאפ</button>
                )}
              </div>
            )}
          </div>
        )}

        {items.length === 0 ? (
          <p className="text-sm text-center py-8" style={{ color: C.steel }}>
            {view === "open" ? "אין כרגע מה לקנות. עובדים יכולים לדווח מתוך משימה: 🛒 חסר מוצר?" : "עדיין לא סומן שום דבר כנקנה."}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {items.map((x) => (
              <div key={x.id} className="p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, opacity: x.status === "bought" ? 0.75 : 1 }}>
                <div className="flex justify-between items-start gap-2">
                  <div className="flex-1">
                    <div className="font-bold" style={{ color: C.ink, textDecoration: x.status === "bought" ? "line-through" : "none" }}>
                      {x.name}{x.qty ? <span style={{ color: C.accent }}> ×{x.qty}</span> : null}
                    </div>
                    {x.note && <div className="text-sm" style={{ color: C.ink }}>{x.note}</div>}
                    <div className="text-xs mt-1" style={{ color: C.steel }}>
                      {x.byName ? `${x.byName} · ` : ""}{fmtStamp(x.createdAt)}{x.location ? ` · 📍 ${x.location}` : ""}
                      {x.status === "bought" && x.boughtAt ? ` · נקנה ${fmtStamp(x.boughtAt)}${x.boughtBy ? ` ע״י ${x.boughtBy}` : ""}` : ""}
                    </div>
                    {x.taskId && (
                      <button onClick={() => onOpenTask(x.taskId)} className="text-xs font-bold mt-1" style={{ color: C.accent }}>
                        📋 משימה{x.taskNum ? ` #${x.taskNum}` : ""}: {x.taskTitle}
                      </button>
                    )}
                  </div>
                  <div className="flex flex-col gap-1">
                    {canManage && (
                      <button onClick={() => toggleBought(x)} className="px-3 py-1.5 rounded-xl text-xs font-bold" style={{ background: x.status === "bought" ? C.kraft : C.sage, color: x.status === "bought" ? C.ink : "#fff", border: `1px solid ${C.kraftDark}` }}>
                        {x.status === "bought" ? "↩️ החזר" : "✓ נקנה"}
                      </button>
                    )}
                    {canEdit(x) && (
                      <button onClick={() => remove(x)} className="px-3 py-1.5 rounded-xl text-xs font-bold" style={{ background: C.paper, color: C.stamp, border: `1px solid ${C.kraftDark}` }}>🗑️</button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {view === "bought" && items.length > 0 && canManage && (
          <button onClick={clearBought} className="w-full mt-3 py-2 rounded-2xl text-sm font-bold" style={{ background: C.kraft, color: C.stamp, border: `1px solid ${C.stamp}` }}>🗑️ נקה את מה שנקנה</button>
        )}
      </div>
    </div>
  );
}

function TaskDetail({ task, users, currentUser, onSave, onClose, catById, notifyUser, onAddComment }) {
  const [comment, setComment] = useState("");
  const [customDate, setCustomDate] = useState("");
  const [customTime, setCustomTime] = useState("09:00");

  const comments = task.comments || [];
  const assignee = users.find((u) => u.id === task.assignedToId);
  const cat = catById(task.categoryId);

  async function addComment() {
    const text = comment.trim();
    if (!text) return;
    const entry = {
      id: genId(),
      userId: currentUser.id,
      userName: currentUser.name,
      text,
      createdAt: Date.now(),
    };
    if (onAddComment) await onAddComment(task.id, entry);
    else await onSave({ ...task, comments: [...comments, entry] });
    setComment("");
    // Tell the other side (one recipient only, so two quick notifications can't overwrite each other):
    // the worker's reply goes to whoever opened the task; anyone else's message goes to the assignee.
    if (notifyUser) {
      const other = currentUser.id === task.assignedToId ? task.createdById : (task.assignedToId || task.createdById);
      const preview = text.length > 70 ? text.slice(0, 70) + "…" : text;
      if (other) notifyUser(other, `💬 ${currentUser.name} כתב במשימה "${task.title}": ${preview}`, { tab: "tasks", taskId: task.id });
    }
  }

  async function setFollowUp(ts) {
    await onSave({
      ...task,
      followUpAt: ts,
      // A new date means it should fire again, even if a previous one already did.
      followUpFiredAt: null,
    });
  }

  async function clearFollowUp() {
    await onSave({ ...task, followUpAt: null, followUpFiredAt: null });
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.5)" }} onClick={onClose}>
      <div
        className="w-full wh-body"
        style={{ background: C.paper, borderRadius: "24px 24px 0 0", maxHeight: "90vh", overflowY: "auto", padding: 16 }}
        onClick={(e) => e.stopPropagation()}
        dir="rtl"
      >
        <div className="flex justify-between items-start mb-3">
          <div className="flex-1">
            <div className="wh-display font-black text-lg" style={{ color: C.ink }}><TaskNum task={task} style={{ marginLeft: 6, verticalAlign: "middle" }} />{task.title}</div>
            <div className="text-xs mt-1" style={{ color: C.steel }}>
              {cat && `${cat.icon || "📋"} ${cat.name} · `}
              {assignee?.name || "לא משויך"}
              {task.location && ` · 📍 ${task.location}`}
            </div>
          </div>
          <button onClick={onClose} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.brand, color: "#fff" }}>
            סגור
          </button>
        </div>

        {task.description && (
          <p className="text-sm mb-4 p-3 rounded-2xl" style={{ background: C.kraft, color: C.steel }}>
            {task.description}
          </p>
        )}

        {/* ---- Follow-up reminder ---- */}
        <ShelfTag accent={task.followUpAt ? C.mustard : C.kraftDark} style={{ marginBottom: 16 }}>
          <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>⏰ תזכורת המשך</div>

          {task.followUpAt ? (
            <>
              <div className="text-sm mb-2" style={{ color: C.ink }}>
                נקבעה ל-<b>{fmtDateTime(task.followUpAt)}</b>{" "}
                <span style={{ color: task.followUpAt < Date.now() ? C.stamp : C.steel }}>
                  ({fmtRelative(task.followUpAt)})
                </span>
              </div>
              {task.followUpFiredAt && (
                <div className="text-xs mb-2" style={{ color: C.sage }}>✓ ההתראה כבר נשלחה</div>
              )}
              <button onClick={clearFollowUp} className="w-full py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink }}>
                בטל תזכורת
              </button>
            </>
          ) : (
            <>
              <p className="text-xs mb-2" style={{ color: C.steel }}>
                תקבל התראה בתאריך ובשעה שתבחר, כדי לבדוק מה קרה עם המשימה.
              </p>
              <div className="flex flex-wrap gap-1.5 mb-2">
                {FOLLOWUP_PRESETS.map(([label, days]) => (
                  <button
                    key={label}
                    onClick={() => setFollowUp(daysFromNow(days))}
                    className="px-3 py-1.5 rounded-full text-xs font-bold"
                    style={{ background: C.kraft, color: C.mustard, border: `1.5px solid ${C.mustard}` }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="flex gap-2 mb-2">
                <input
                  type="date"
                  value={customDate}
                  onChange={(e) => setCustomDate(e.target.value)}
                  className="flex-1 p-2 rounded-2xl border text-sm"
                  style={{ borderColor: C.kraftDark }}
                />
                <input
                  type="time"
                  value={customTime}
                  onChange={(e) => setCustomTime(e.target.value)}
                  className="p-2 rounded-2xl border text-sm"
                  style={{ borderColor: C.kraftDark, width: 110 }}
                />
              </div>
              <button
                onClick={() => {
                  const ts = combineDateTime(customDate, customTime);
                  if (!ts) return;
                  setFollowUp(ts);
                }}
                className="w-full py-2 rounded-2xl font-bold text-sm"
                style={{ background: C.mustard, color: C.ink }}
              >
                קבע תזכורת
              </button>
            </>
          )}
        </ShelfTag>

        {/* ---- Comment thread ---- */}
        <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>
          💬 הערות והמשך טיפול {comments.length > 0 && `(${comments.length})`}
        </div>

        <div className="flex flex-col gap-2 mb-3">
          {comments.length === 0 && (
            <p className="text-xs text-center py-4" style={{ color: C.steel }}>
              אין עדיין הערות. כתוב כאן מה קרה, מה נעשה, ומה נשאר.
            </p>
          )}
          {comments.map((c) => {
            const mine = c.userId === currentUser.id;
            return (
              <div
                key={c.id}
                className="p-3 rounded-2xl"
                style={{
                  background: mine ? "rgba(124,92,252,0.15)" : C.kraft,
                  border: `1px solid ${C.kraftDark}`,
                }}
              >
                <div className="flex justify-between items-baseline mb-1">
                  <span className="text-xs font-bold" style={{ color: C.ink }}>{c.userName}</span>
                  <span className="text-xs" style={{ color: C.steel }}>{fmtDateTime(c.createdAt)}</span>
                </div>
                <div className="text-sm" style={{ color: C.ink, whiteSpace: "pre-wrap" }}>{c.text}</div>
              </div>
            );
          })}
        </div>

        {currentUser.id !== task.assignedToId && (
          <div className="flex gap-2 mb-2 flex-wrap">
            <button
              onClick={() => setComment("לא הבנתי מה הבעיה, אפשר לפרט?")}
              className="px-3 py-1 rounded-full text-xs font-bold"
              style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
            >
              ❓ מה הבעיה?
            </button>
            <button
              onClick={() => setComment("אפשר תמונה של הבעיה?")}
              className="px-3 py-1 rounded-full text-xs font-bold"
              style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
            >
              📷 תמונה בבקשה
            </button>
          </div>
        )}
        <div className="flex gap-2">
          <textarea
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="מה קרה? מה נעשה? מה נשאר לעשות?"
            rows={2}
            className="flex-1 p-3 rounded-2xl border text-sm"
            style={{ borderColor: C.kraftDark }}
          />
          <button
            onClick={addComment}
            disabled={!comment.trim()}
            className="px-4 rounded-2xl font-bold"
            style={{
              background: comment.trim() ? C.sage : C.kraft,
              color: comment.trim() ? "#fff" : C.steel,
            }}
          >
            הוסף
          </button>
        </div>
      </div>
    </div>
  );
}

const MAP_STATUS = {
  ok: { label: "רגיל", color: "#E5E7EB", text: "#231F3D" },
  clean: { label: "לניקוי", color: "#EF4444", text: "#fff" },
  progress: { label: "בטיפול", color: "#F59E0B", text: "#fff" },
  done: { label: "נוקה", color: "#22C55E", text: "#fff" },
};

function MapTab({ mapRooms, persistMapRooms, deleteMapRoomById, tasks, persistTasks, currentUser, showToast, notifyManagers, notifyUser, onOpenTask, users, taskCategories, locations }) {
  const [activeBuilding, setActiveBuilding] = useState(null);
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [selectedLocs, setSelectedLocs] = useState([]);
  const [sheetRoom, setSheetRoom] = useState(null);
  const [taskFormRoom, setTaskFormRoom] = useState(null);
  const [resolveId, setResolveId] = useState(null); // task being closed from the map → require issue/fix
  const [mIssue, setMIssue] = useState("");
  const [mFix, setMFix] = useState("");
  const [newBuilding, setNewBuilding] = useState("");
  const [buildingChoice, setBuildingChoice] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [reorderMode, setReorderMode] = useState(false);
  const [dragOrder, setDragOrder] = useState(null); // working copy while dragging
  const [dragId, setDragId] = useState(null);       // room being dragged
  const [dragBuilding, setDragBuilding] = useState(null); // building being dragged
  const dragIdRef = useRef(null);
  const dragBRef = useRef(null);
  const orderRef = useRef(null);
  useEffect(() => { dragIdRef.current = dragId; }, [dragId]);
  useEffect(() => { dragBRef.current = dragBuilding; }, [dragBuilding]);
  useEffect(() => { orderRef.current = dragOrder; }, [dragOrder]);

  // Open tasks that belong to a room: linked by id, by stamped roomId, or by matching location.
  function openTasksForRoom(room) {
    const roomLoc = `${room.building || "כללי"} · ${room.label}`;
    const seen = new Set();
    return (tasks || []).filter((t) => {
      if (t.status === "done") return false;
      const match = t.roomId === room.id || t.id === room.taskId || t.location === roomLoc;
      if (!match || seen.has(t.id)) return false;
      seen.add(t.id);
      return true;
    });
  }

  async function markTaskDoneFromRoom(taskId, resolution) {
    let base = tasks;
    try {
      const latest = await loadTasksFresh();
      if (Array.isArray(latest)) base = latest;
    } catch (e) {}
    const res = resolution && (resolution.issue?.trim() || resolution.fix?.trim())
      ? { issue: (resolution.issue || "").trim(), fix: (resolution.fix || "").trim(), at: Date.now(), by: currentUser?.name || "" }
      : null;
    await persistTasks(base.map((t) => (t.id === taskId ? { ...t, status: "done", completedAt: Date.now(), statusAt: Date.now(), ...(res ? { resolution: res } : {}) } : t)));
  }

  // Create a full task (any kind, not just cleaning) tied to a room.
  async function createRoomTask(payload, room) {
    const { notifyNow, ...rest } = payload;
    const created = {
      ...rest,
      id: genId(),
      roomId: room.id,
      status: "open",
      comments: [],
      createdAt: Date.now(),
      createdBy: currentUser?.name || "",
      createdById: currentUser?.id || "",
    };
    let baseTasks = tasks;
    try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) baseTasks = latest; } catch (e) {}
    await persistTasks([created, ...(baseTasks || [])]);
    setTaskFormRoom(null);
    if (notifyNow) {
      if (payload.assignedToId && notifyUser) {
        notifyUser(payload.assignedToId, `משימה חדשה: ${payload.title}`, { tab: "tasks", taskId: created.id });
      }
      if (notifyManagers) {
        notifyManagers(`🛠️ נפתחה משימה: ${room.building || "כללי"} ${room.label} — ${payload.title}`, { tab: "tasks", taskId: created.id });
      }
    }
    showToast("המשימה נוצרה");
  }

  // Drag-to-reorder (pointer based, works on touch). Rooms reorder within a building;
  // dragging a building's side-label reorders whole buildings.
  function startDrag(e, room) {
    if (!reorderMode) return;
    e.preventDefault();
    setDragId(room.id);
    setDragBuilding(null);
    setDragOrder((mapRooms || []).slice());
  }
  function startDragBuilding(e, b) {
    if (!reorderMode) return;
    e.preventDefault();
    setDragBuilding(b);
    setDragId(null);
    setDragOrder((mapRooms || []).slice());
  }
  // Rebuild the rooms array so buildings follow a new order (rooms within each kept).
  function moveBuildingBlock(list, fromB, toB) {
    if (fromB === toB) return list;
    const order = [];
    list.forEach((r) => { const b = r.building || "כללי"; if (!order.includes(b)) order.push(b); });
    const fi = order.indexOf(fromB), ti = order.indexOf(toB);
    if (fi < 0 || ti < 0) return list;
    order.splice(fi, 1);
    order.splice(ti, 0, fromB);
    const byB = {};
    list.forEach((r) => { const b = r.building || "כללי"; (byB[b] = byB[b] || []).push(r); });
    const out = [];
    order.forEach((b) => (byB[b] || []).forEach((r) => out.push(r)));
    return out;
  }
  const dragging = dragId || dragBuilding;
  useEffect(() => {
    if (!dragging) return;
    function onMove(ev) {
      const p = ev.touches ? ev.touches[0] : ev;
      if (!p) return;
      const el = document.elementFromPoint(p.clientX, p.clientY);
      if (!el || !el.closest) return;
      if (dragBRef.current) {
        const bl = el.closest("[data-building]");
        if (!bl) return;
        const overB = bl.getAttribute("data-building");
        const fromB = dragBRef.current;
        if (!overB || overB === fromB) return;
        setDragOrder(moveBuildingBlock(orderRef.current || [], fromB, overB));
      } else {
        const tile = el.closest("[data-room-id]");
        if (!tile) return;
        const overId = tile.getAttribute("data-room-id");
        const did = dragIdRef.current;
        if (!overId || overId === did) return;
        const list = (orderRef.current || []).slice();
        const from = list.findIndex((r) => r.id === did);
        const to = list.findIndex((r) => r.id === overId);
        if (from < 0 || to < 0) return;
        if ((list[from].building || "כללי") !== (list[to].building || "כללי")) return; // same building only
        const [moved] = list.splice(from, 1);
        list.splice(to, 0, moved);
        setDragOrder(list);
      }
    }
    function onUp() {
      const list = orderRef.current;
      setDragId(null);
      setDragBuilding(null);
      if (list) persistMapRooms(list);
      setDragOrder(null);
    }
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [dragging]);

  const displayRooms = dragOrder || mapRooms || [];
  // Buildings in first-appearance order (so a custom room order stays stable).
  const buildingOrder = [];
  displayRooms.forEach((r) => { const b = r.building || "כללי"; if (!buildingOrder.includes(b)) buildingOrder.push(b); });

  const buildings = Array.from(new Set((mapRooms || []).map((r) => r.building || "כללי"))).sort((a, b) => a.localeCompare(b, "he"));
  const building = activeBuilding && buildings.includes(activeBuilding) ? activeBuilding : buildings[0];
  const roomsHere = (mapRooms || []).filter((r) => (r.building || "כללי") === building);

  // If a room is linked to a task that got marked done, show it as "done" (green).
  function effStatus(room) {
    if (room.taskId) {
      const t = (tasks || []).find((x) => x.id === room.taskId);
      if (t && t.status === "done") return "done";
    }
    return room.status || "ok";
  }

  async function setRoomStatus(room, status) {
    await persistMapRooms((mapRooms || []).map((r) => (r.id === room.id ? { ...r, status, statusAt: Date.now() } : r)));
    setSheetRoom((cur) => (cur && cur.id === room.id ? { ...cur, status } : cur));
  }

  async function addRoom() {
    let b;
    if (buildingChoice && buildingChoice !== "__new__") b = buildingChoice;
    else b = newBuilding.trim();
    if (!b) b = "כללי";
    const l = newLabel.trim();
    if (!l) { showToast("הזן מספר/שם חדר"); return; }
    const room = { id: genId(), building: b, label: l };
    await persistMapRooms([...(mapRooms || []), room]);
    setNewLabel("");
    setActiveBuilding(b);
    showToast(`החדר נוסף ל${b}`);
  }

  async function deleteRoom(id) {
    await deleteMapRoomById(id);
    setSheetRoom(null);
  }

  // Which locations are already on the map (by building|label), to avoid duplicates.
  const existingKeys = new Set((mapRooms || []).map((r) => `${r.building || "כללי"}|${r.label}`));
  function locKey(l) { return `${l.group || "כללי"}|${l.name}`; }

  async function importSelectedLocations() {
    const toAdd = (locations || [])
      .filter((l) => selectedLocs.includes(l.id) && !existingKeys.has(locKey(l)))
      .map((l) => ({ id: genId(), building: l.group || "כללי", label: l.name, status: "ok", statusAt: Date.now() }));
    if (toAdd.length === 0) { showToast("לא נבחרו חדרים חדשים"); return; }
    await persistMapRooms([...(mapRooms || []), ...toAdd]);
    setSelectedLocs([]);
    setImportOpen(false);
    showToast(`נוספו ${toAdd.length} חדרים מהמקומות`);
  }

  async function createTaskForRoom(room) {
    const title = `ניקיון: ${room.building || "כללי"} · ${room.label}`;
    const task = {
      id: genId(),
      title,
      description: "",
      location: `${room.building || "כללי"} · ${room.label}`,
      roomId: room.id,
      assignedToId: "",
      priority: "normal",
      status: "open",
      comments: [],
      createdAt: Date.now(),
      createdBy: currentUser?.name || "",
      createdById: currentUser?.id || "",
    };
    let baseTasks = tasks;
    try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) baseTasks = latest; } catch (e) {}
    await persistTasks([task, ...(baseTasks || [])]);
    await persistMapRooms((mapRooms || []).map((r) => (r.id === room.id ? { ...r, status: "clean", statusAt: Date.now(), taskId: task.id } : r)));
    if (notifyManagers) notifyManagers(`🧹 נפתחה משימת ניקיון: ${room.building || "כללי"} ${room.label}`, { tab: "tasks", taskId: task.id });
    setSheetRoom(null);
    showToast("נוצרה משימה והחדר סומן לניקוי");
  }

  return (
    <div>
      <div className="flex justify-between items-center mb-3">
        <div className="wh-display font-black text-lg" style={{ color: C.ink }}>🗺️ מפת המוסד</div>
        <div className="flex gap-2">
          {displayRooms.length > 0 && (
            <button onClick={() => setReorderMode((v) => !v)} className="px-3 py-2 rounded-2xl text-sm font-bold" style={{ background: reorderMode ? C.sage : C.kraft, color: reorderMode ? "#fff" : C.ink }}>
              {reorderMode ? "✓ סיום סידור" : "↕️ סדר"}
            </button>
          )}
          <button onClick={() => setImportOpen(true)} className="px-3 py-2 rounded-2xl text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>
            📍 מהמקומות
          </button>
          <button onClick={() => { setBuildingChoice(buildingOrder[0] || "__new__"); setNewBuilding(""); setAddOpen(true); }} className="px-3 py-2 rounded-2xl text-sm font-bold" style={{ background: C.brand, color: "#fff" }}>
            ➕ הוסף חדר
          </button>
        </div>
      </div>

      {/* Legend */}
      <div className="flex gap-3 flex-wrap mb-3">
        <div className="flex items-center gap-1 text-xs" style={{ color: C.steel }}>
          <span style={{ width: 14, height: 14, borderRadius: 4, background: "#EF4444", border: `1px solid ${C.kraftDark}`, display: "inline-block" }} />
          יש משימה פתוחה
        </div>
        <div className="flex items-center gap-1 text-xs" style={{ color: C.steel }}>
          <span style={{ width: 14, height: 14, borderRadius: 4, background: "#E5E7EB", border: `1px solid ${C.kraftDark}`, display: "inline-block" }} />
          פנוי
        </div>
      </div>

      {buildings.length === 0 ? (
        <ShelfTag accent={C.steel}>
          <p className="text-sm text-center" style={{ color: C.steel }}>עדיין אין חדרים. לחץ "➕ הוסף חדר" כדי להתחיל.</p>
        </ShelfTag>
      ) : (
        <>
          {reorderMode && (
            <p className="text-xs mb-2 p-2 rounded-xl text-center" style={{ background: C.kraft, color: C.ink }}>
              גרור חדר כדי לסדר בתוך הבניין, או גרור את שם הבניין (בצד) כדי להעביר בניין שלם. לסיום לחץ "✓ סיום סידור".
            </p>
          )}
          {/* One scroll: every building is a row — name on the side, its rooms flowing next to it. */}
          {buildingOrder.map((b) => {
            const rooms = displayRooms.filter((r) => (r.building || "כללי") === b);
            return (
              <div key={b} style={{ display: "flex", gap: 8, alignItems: "flex-start", marginBottom: 14 }}>
                <div
                  data-building={b}
                  onPointerDown={reorderMode ? (e) => startDragBuilding(e, b) : undefined}
                  style={{
                    width: 54, flexShrink: 0, fontWeight: 900, fontSize: 13,
                    color: dragBuilding === b ? "#fff" : C.accent,
                    textAlign: "center", background: dragBuilding === b ? C.accent : C.kraft,
                    borderRadius: 10, padding: "8px 4px", wordBreak: "break-word", lineHeight: 1.2,
                    touchAction: reorderMode ? "none" : "auto",
                    cursor: reorderMode ? "grab" : "default",
                    boxShadow: dragBuilding === b ? `0 0 0 2px ${C.ink}` : "none",
                    opacity: dragBuilding && dragBuilding !== b ? 0.6 : 1,
                  }}
                >
                  {reorderMode ? "⠿ " : ""}{b}
                </div>
                <div style={{ flex: 1, display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(58px, 1fr))", gap: 6 }}>
                  {rooms.map((room) => {
                    const openCount = openTasksForRoom(room).length;
                    const hasOpen = openCount > 0;
                    const isDragging = dragId === room.id;
                    return (
                      <button
                        key={room.id}
                        data-room-id={room.id}
                        onClick={reorderMode ? undefined : () => setSheetRoom(room)}
                        onPointerDown={reorderMode ? (e) => startDrag(e, room) : undefined}
                        style={{
                          position: "relative",
                          background: hasOpen ? "#EF4444" : "#E5E7EB",
                          color: hasOpen ? "#fff" : "#231F3D",
                          border: `1px solid ${C.kraftDark}`,
                          borderRadius: 12, padding: "8px 4px", fontWeight: 800, fontSize: 13,
                          minHeight: 44, display: "flex", alignItems: "center", justifyContent: "center", textAlign: "center",
                          touchAction: reorderMode ? "none" : "auto",
                          opacity: isDragging ? 0.5 : 1,
                          boxShadow: isDragging ? `0 0 0 2px ${C.ink}` : "none",
                          cursor: reorderMode ? "grab" : "pointer",
                        }}
                      >
                        {reorderMode && <span style={{ position: "absolute", top: 2, right: 4, fontSize: 11, opacity: 0.7 }}>⠿</span>}
                        {openCount > 0 && !reorderMode && (
                          <span style={{ position: "absolute", top: -6, left: -6, minWidth: 18, height: 18, borderRadius: 9, background: C.stamp, color: "#fff", fontSize: 11, fontWeight: 900, display: "flex", alignItems: "center", justifyContent: "center", padding: "0 4px", border: "2px solid #fff" }}>
                            {openCount}
                          </span>
                        )}
                        {room.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </>
      )}

      {/* Add room sheet */}
      {addOpen && (
        <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.55)" }} onClick={() => setAddOpen(false)}>
          <div dir="rtl" onClick={(e) => e.stopPropagation()} style={{ background: C.paper, width: "100%", maxWidth: 520, borderRadius: "20px 20px 0 0", padding: 16, margin: "0 auto" }}>
            <div className="wh-display font-black text-lg mb-3" style={{ color: C.ink }}>➕ הוסף חדר</div>
            <label className="text-xs font-bold" style={{ color: C.steel }}>בחר בניין</label>
            {buildingOrder.length > 0 && (
              <select
                value={buildingChoice}
                onChange={(e) => setBuildingChoice(e.target.value)}
                className="w-full p-3 rounded-2xl border mb-3 mt-1"
                style={{ borderColor: C.kraftDark, background: C.kraft }}
              >
                {buildingOrder.map((b) => <option key={b} value={b}>{b}</option>)}
                <option value="__new__">➕ בניין חדש…</option>
              </select>
            )}
            {(buildingChoice === "__new__" || buildingOrder.length === 0) && (
              <input
                value={newBuilding}
                onChange={(e) => setNewBuilding(e.target.value)}
                placeholder="שם/מספר בניין חדש"
                autoFocus
                className="w-full p-3 rounded-2xl border mb-3 mt-1"
                style={{ borderColor: C.kraftDark, background: C.kraft }}
              />
            )}
            <label className="text-xs font-bold" style={{ color: C.steel }}>מספר / שם חדר</label>
            <input
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") addRoom(); }}
              placeholder="למשל 509"
              className="w-full p-3 rounded-2xl border mb-3 mt-1"
              style={{ borderColor: C.kraftDark, background: C.kraft }}
            />
            <div className="flex gap-2">
              <button onClick={addRoom} className="flex-1 py-3 rounded-2xl font-bold" style={{ background: C.sage, color: "#fff" }}>הוסף חדר</button>
              <button onClick={() => setAddOpen(false)} className="px-4 rounded-2xl font-bold" style={{ background: C.kraft, color: C.ink }}>סגור</button>
            </div>
            <p className="text-xs mt-2" style={{ color: C.steel }}>אפשר להוסיף כמה חדרים ברצף לאותו בניין — הבניין נשאר נבחר.</p>
          </div>
        </div>
      )}

      {/* Import from locations sheet */}
      {importOpen && (
        <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.55)" }} onClick={() => setImportOpen(false)}>
          <div dir="rtl" onClick={(e) => e.stopPropagation()} style={{ background: C.paper, width: "100%", maxWidth: 560, maxHeight: "88vh", overflowY: "auto", borderRadius: "20px 20px 0 0", padding: 16, margin: "0 auto" }}>
            <div className="flex justify-between items-center mb-2">
              <div className="wh-display font-black text-lg" style={{ color: C.ink }}>📍 הוספה מרשימת המקומות</div>
              <button onClick={() => setImportOpen(false)} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>סגור</button>
            </div>
            {(!locations || locations.length === 0) ? (
              <p className="text-sm text-center py-6" style={{ color: C.steel }}>אין מקומות מוגדרים. הוסף אותם בניהול ← מקומות.</p>
            ) : (
              <>
                {Array.from(new Set(locations.map((l) => l.group || "כללי"))).sort((a, b) => a.localeCompare(b, "he")).map((grp) => {
                  const inGroup = locations.filter((l) => (l.group || "כללי") === grp);
                  const selectableIds = inGroup.filter((l) => !existingKeys.has(locKey(l))).map((l) => l.id);
                  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selectedLocs.includes(id));
                  return (
                    <div key={grp} className="mb-3">
                      <div className="flex justify-between items-center mb-1">
                        <div className="font-bold text-sm" style={{ color: C.accent }}>{grp}</div>
                        {selectableIds.length > 0 && (
                          <button
                            onClick={() => setSelectedLocs((cur) => allSelected ? cur.filter((id) => !selectableIds.includes(id)) : Array.from(new Set([...cur, ...selectableIds])))}
                            className="text-xs font-bold px-2 py-1 rounded-full"
                            style={{ background: C.kraft, color: C.ink }}
                          >
                            {allSelected ? "בטל הכל" : "בחר הכל"}
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {inGroup.map((l) => {
                          const already = existingKeys.has(locKey(l));
                          const sel = selectedLocs.includes(l.id);
                          return (
                            <button
                              key={l.id}
                              disabled={already}
                              onClick={() => setSelectedLocs((cur) => sel ? cur.filter((id) => id !== l.id) : [...cur, l.id])}
                              className="px-3 py-1.5 rounded-full text-sm font-bold"
                              style={{
                                background: already ? "#E5E7EB" : sel ? C.sage : C.kraft,
                                color: already ? C.steel : sel ? "#fff" : C.ink,
                                border: `1px solid ${C.kraftDark}`,
                                opacity: already ? 0.6 : 1,
                              }}
                            >
                              {already ? "✓ " : sel ? "✓ " : ""}{l.name}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
                <button onClick={importSelectedLocations} className="w-full py-3 rounded-2xl font-bold sticky bottom-0" style={{ background: C.sage, color: "#fff" }}>
                  הוסף {selectedLocs.length > 0 ? `(${selectedLocs.length})` : ""} חדרים נבחרים
                </button>
                <p className="text-xs mt-2 text-center" style={{ color: C.steel }}>חדרים אפורים כבר קיימים במפה.</p>
              </>
            )}
          </div>
        </div>
      )}

      {/* Room status sheet */}
      {sheetRoom && (
        <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.55)" }} onClick={() => setSheetRoom(null)}>
          <div dir="rtl" onClick={(e) => e.stopPropagation()} style={{ background: C.paper, width: "100%", maxWidth: 520, borderRadius: "20px 20px 0 0", padding: 16, margin: "0 auto" }}>
            <div className="flex justify-between items-center mb-3">
              <div className="wh-display font-black text-lg" style={{ color: C.ink }}>{sheetRoom.building || "כללי"} · {sheetRoom.label}</div>
              <button onClick={() => setSheetRoom(null)} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>סגור</button>
            </div>

            {(() => {
              const openTasks = openTasksForRoom(sheetRoom);
              return (
                <div className="mb-3">
                  <div className="text-xs font-bold mb-1" style={{ color: C.steel }}>
                    משימות פתוחות על החדר {openTasks.length > 0 ? `(${openTasks.length})` : ""}
                  </div>
                  {openTasks.length === 0 ? (
                    <p className="text-sm py-2 px-3 rounded-xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, color: C.steel }}>
                      אין משימות פתוחות על החדר.
                    </p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {openTasks.map((t) => (
                        <div key={t.id} className="flex items-center gap-2 p-2 rounded-xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
                          <button
                            onClick={() => { setSheetRoom(null); onOpenTask && onOpenTask(t.id); }}
                            className="flex-1 text-right"
                            style={{ background: "none", border: "none", cursor: "pointer" }}
                          >
                            <div className="text-sm font-bold" style={{ color: C.accent, textDecoration: "underline" }}>{t.num ? `#${t.num} ` : ""}{t.title}</div>
                            {t.assignedToId ? null : <div className="text-xs" style={{ color: C.steel }}>לא משויך</div>}
                          </button>
                          <button
                            onClick={() => { setResolveId(t.id); setMIssue(""); setMFix(""); }}
                            className="px-3 py-1.5 rounded-full text-xs font-bold"
                            style={{ background: C.sage, color: "#fff" }}
                          >
                            ✓ בוצע
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            <button onClick={() => { const r = sheetRoom; setSheetRoom(null); setTaskFormRoom(r); }} className="w-full py-3 rounded-2xl font-bold mb-2" style={{ background: C.accent, color: "#fff" }}>
              ➕ צור משימה לחדר
            </button>
            <button onClick={() => createTaskForRoom(sheetRoom)} className="w-full py-2 rounded-2xl font-bold text-sm mb-2" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
              🧹 ניקיון מהיר
            </button>
            <button onClick={() => { if (typeof window !== "undefined" && !window.confirm("למחוק את החדר מהמפה?")) return; deleteRoom(sheetRoom.id); }} className="w-full py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.stamp, border: `1px solid ${C.kraftDark}` }}>
              🗑️ מחק חדר
            </button>
          </div>
        </div>
      )}

      {resolveId && (
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center" style={{ background: "rgba(35,31,61,0.55)" }} onClick={() => setResolveId(null)}>
          <div dir="rtl" onClick={(e) => e.stopPropagation()} style={{ background: C.paper, width: "100%", maxWidth: 480, borderRadius: "20px 20px 0 0", padding: 18, margin: "0 auto" }}>
            <div className="wh-display font-black text-lg mb-3" style={{ color: C.ink }}>סגירת משימה</div>
            <button
              onClick={() => {
                const id = resolveId;
                setResolveId(null);
                markTaskDoneFromRoom(id, { fix: "ללא בעיות" });
                showToast("המשימה נסגרה ✓");
              }}
              className="w-full py-3 rounded-2xl font-bold mb-3"
              style={{ background: C.sage, color: "#fff" }}
            >
              ✓ ללא בעיות (סגור מהר)
            </button>
            <textarea value={mFix} onChange={(e) => setMFix(e.target.value)} rows={2} placeholder="לא חובה - כתוב אם יש משהו לדווח / איך סודר" className="w-full p-3 rounded-2xl border text-sm mb-3" style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }} />
            <div className="flex gap-2">
              <button
                onClick={() => {
                  if (!mFix.trim()) { showToast("כתוב הערה, או לחץ 'ללא בעיות'"); return; }
                  const id = resolveId;
                  setResolveId(null);
                  markTaskDoneFromRoom(id, { fix: mFix });
                  showToast("המשימה נסגרה ✓");
                }}
                className="flex-1 py-3 rounded-2xl font-bold"
                style={{ background: C.accent, color: "#fff" }}
              >
                ✓ סגור עם הערה
              </button>
              <button onClick={() => setResolveId(null)} className="px-5 py-3 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                ביטול
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Full task form for a room — any kind of task, not just cleaning */}
      {taskFormRoom && (
        <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.55)" }} onClick={() => setTaskFormRoom(null)}>
          <div dir="rtl" onClick={(e) => e.stopPropagation()} style={{ background: C.paper, width: "100%", maxWidth: 560, maxHeight: "90vh", overflowY: "auto", borderRadius: "20px 20px 0 0", padding: 16, margin: "0 auto" }}>
            <div className="flex justify-between items-center mb-3">
              <div className="wh-display font-black text-lg" style={{ color: C.ink }}>➕ משימה חדשה — {taskFormRoom.building || "כללי"} · {taskFormRoom.label}</div>
              <button onClick={() => setTaskFormRoom(null)} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>סגור</button>
            </div>
            <NewTaskForm
              users={users || []}
              locations={locations}
              taskCategories={taskCategories}
              lockedLocationLabel={`${taskFormRoom.building || "כללי"} · ${taskFormRoom.label}`}
              onSubmit={(payload) => createRoomTask(payload, taskFormRoom)}
              onCancel={() => setTaskFormRoom(null)}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function TasksTab({ tasks, persistTasks, deleteTasksById, users, currentUser, showToast, notifyUser, locations, taskCategories, focusTaskId, onFocusConsumed, newTaskSignal, sharedFiles, onSharedConsumed, onReportMissing, products, missingHint }) {
  const [showNew, setShowNew] = useState(false);
  useEffect(() => {
    // Opened via the header "add task" button or the home-screen shortcut.
    if (newTaskSignal) setShowNew(true);
  }, [newTaskSignal]);
  const [filter, setFilter] = useState("open");
  const [employeeFilter, setEmployeeFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [editingTask, setEditingTask] = useState(null);
  const [detailTask, setDetailTask] = useState(null);
  const [resolveTask, setResolveTask] = useState(null); // task being closed → prompt for issue/fix
  const [reassignTask, setReassignTask] = useState(null); // task being moved to another employee
  const [missingTask, setMissingTask] = useState(null); // task whose "🛒 חסר מוצר" form is open
  const [reassignNotify, setReassignNotify] = useState(true);
  const [resIssue, setResIssue] = useState("");
  const [resFix, setResFix] = useState("");

  const cats = taskCategories || [];
  const catById = (id) => cats.find((c) => c.id === id);

  /* Arrived here by tapping a notification: open that task, and clear any filter
     that would have hidden it (e.g. it's already done, or in another category). */
  useEffect(() => {
    if (!focusTaskId) return;
    const t = tasks.find((x) => x.id === focusTaskId);
    if (t) {
      setFilter("all");
      setEmployeeFilter("all");
      setCategoryFilter("all");
      setDetailTask(t);
    } else {
      showToast("המשימה לא נמצאה - ייתכן שנמחקה");
    }
    if (onFocusConsumed) onFocusConsumed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTaskId]);

  // Every task mutation reads the freshest list from the server first, so a change made
  // on another device (e.g. a worker closing a task) is never overwritten by this device's
  // older in-memory copy. This is the main guard against "closed tasks reopening".
  async function freshTasks() {
    try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) return latest; } catch (e) {}
    return tasks;
  }

  // Add a comment to the freshest copy of the task, so a reply written on another device a moment
  // ago (or a status change) is never overwritten by this device's older copy of the task.
  async function addTaskComment(taskId, entry, keepDetailClosed) {
    const base = await freshTasks();
    let updated = null;
    const next = base.map((t) => {
      if (t.id !== taskId) return t;
      const have = t.comments || [];
      updated = have.some((c) => c.id === entry.id) ? t : { ...t, comments: [...have, entry] };
      return updated;
    });
    if (!updated) return;
    await persistTasks(next);
    if (!keepDetailClosed) setDetailTask(updated);
  }

  async function saveTask(updated) {
    const base = await freshTasks();
    const next = base.map((t) => (t.id === updated.id ? updated : t));
    await persistTasks(next);
    setDetailTask(updated);
  }

  // Everything below operates on what this user is *allowed* to see, not on the full list.
  const permitted = visibleTasksFor(currentUser, tasks);
  const restricted = permitted.length !== tasks.length;

  const visible = permitted
    .filter((t) => (filter === "all" ? true : filter === "open" ? t.status !== "done" : t.status === "done"))
    .filter((t) => (employeeFilter === "all" ? true : t.assignedToId === employeeFilter))
    .filter((t) => (categoryFilter === "all" ? true : t.categoryId === categoryFilter))
    .sort((a, b) => b.createdAt - a.createdAt);

  async function saveEdit(updated) {
    const base = await freshTasks();
    const original = base.find((t) => t.id === updated.id);
    const next = base.map((t) => (t.id === updated.id ? { ...t, ...updated } : t));
    await persistTasks(next);
    setEditingTask(null);
    showToast("המשימה עודכנה");
    if (notifyUser && original && updated.assignedToId && updated.assignedToId !== original.assignedToId) {
      notifyUser(updated.assignedToId, `שויכה אליך משימה: ${updated.title}`, { tab: "tasks", taskId: updated.id });
    }
  }

  async function updateStatus(task, status, resolution) {
    // Closing/reopening writes the whole task list, and last-writer-wins. If we build
    // it from a stale in-memory copy, another device's save can revert this change (the
    // task "reopens"). So read the freshest list first, then apply only this one task.
    let base = tasks;
    try {
      const latest = await loadTasksFresh();
      if (Array.isArray(latest)) base = latest;
    } catch (e) { /* offline - fall back to in-memory */ }
    const res = resolution && (resolution.issue?.trim() || resolution.fix?.trim())
      ? { issue: (resolution.issue || "").trim(), fix: (resolution.fix || "").trim(), at: Date.now(), by: currentUser?.name || "" }
      : null;
    const next = base.map((t) =>
      t.id === task.id
        ? { ...t, status, completedAt: status === "done" ? Date.now() : null, statusAt: Date.now(), ...(res ? { resolution: res } : {}) }
        : t
    );
    await persistTasks(next);
  }

  async function reassign(task, assignedToId, notify) {
    const base = await freshTasks();
    const next = base.map((t) => (t.id === task.id ? { ...t, assignedToId } : t));
    await persistTasks(next);
    if (notify && notifyUser && assignedToId && assignedToId !== task.assignedToId) {
      notifyUser(assignedToId, `שויכה אליך משימה: ${task.title}`, { tab: "tasks", taskId: task.id });
    }
  }

  async function deleteTask(task) {
    await deleteTasksById(task.id);
    showToast("המשימה נמחקה");
  }

  async function deleteAllDone() {
    const doneIds = (tasks || []).filter((t) => t.status === "done").map((t) => t.id);
    if (doneIds.length === 0) return showToast("אין משימות שהושלמו למחיקה");
    if (!window.confirm(`למחוק את כל ${doneIds.length} המשימות שהושלמו? פעולה זו אינה הפיכה.`)) return;
    await deleteTasksById(doneIds);
    showToast(`נמחקו ${doneIds.length} משימות שהושלמו`);
  }

  async function addTask(newTask) {
    const { notifyNow, ...rest } = newTask;
    const created = { ...rest, id: genId(), createdAt: Date.now(), createdBy: currentUser.name, createdById: currentUser.id, status: "open", comments: [] };
    const next = [...(await freshTasks()), created];
    await persistTasks(next);
    setShowNew(false);
    if (onSharedConsumed) onSharedConsumed();
    showToast("המשימה נוצרה");
    if (notifyNow && newTask.assignedToId && notifyUser) notifyUser(newTask.assignedToId, `משימה חדשה: ${newTask.title}`, { tab: "tasks", taskId: created.id });
  }

  async function notifyWhatsapp(task, mode = "share") {
    const user = users.find((u) => u.id === task.assignedToId);
    if (!user || !user.phone) {
      showToast("לא הוגדר מספר טלפון לעובד זה");
      return;
    }
    const priorityLabel = { low: "נמוכה", normal: "רגילה", urgent: "דחופה" }[task.priority] || "רגילה";
    const cat = catById(task.categoryId);
    const text = `🛠️ משימה/תקלה חדשה\nכותרת: ${task.title}${cat ? `\nקטגוריה: ${cat.name}` : ""}${task.location ? `\nמקום: ${task.location}` : ""}\nפירוט: ${task.description || "—"}\nעדיפות: ${priorityLabel}`;

    // Prefer the location photo if the task itself has none.
    const loc = (locations || []).find((l) => l.id === task.locationId);
    const photo = task.imageData || loc?.imageData || null;

    const waDigits = user.phone.replace(/\D/g, "");

    // "chat" mode: open this employee's chat directly. WhatsApp's wa.me protocol
    // has no media parameter, so this is always text-only - by design.
    if (mode === "chat") {
      openWhatsapp(waDigits, text);
      return;
    }

    if (!photo) {
      showToast("למשימה הזו אין תמונה מצורפת - נשלח טקסט בלבד");
      openWhatsapp(waDigits, text);
      return;
    }

    // Build the image File to share. For inline photos this is instant; for a
    // Storage URL we fetch the file first (works on Android/Chrome; iOS may fall
    // back to the manual-attach path below).
    let file = null;
    try {
      file = await photoToFile(photo, "task.jpg");
    } catch (e) {
      console.error("could not build file from image data", e);
      showToast("שגיאה: לא ניתן לקרוא את התמונה השמורה");
    }
    // Extra photos of the task (shared together with the main one when possible).
    const extraFiles = [];
    if (file && task.imageData) {
      for (const [i, u] of (task.moreImages || []).entries()) {
        try { extraFiles.push(await photoToFile(u, `task-${i + 2}.jpg`)); } catch (e) { console.error("extra photo skipped", e); }
      }
    }

    // Don't trust navigator.canShare here: inside an installed PWA (WebAPK) it often
    // reports false for files even though the share actually works. The real test is
    // to just try it. We attempt richest-first, then progressively simpler payloads.
    if (file && navigator.share) {
      const attempts = [
        ...(extraFiles.length ? [{ files: [file, ...extraFiles], text, title: "משימה" }, { files: [file, ...extraFiles], text }] : []),
        { files: [file], text, title: "משימה" },
        { files: [file], text },
        { files: [file] },
      ];
      for (const payload of attempts) {
        // Skip a payload the browser can explicitly reject up front, but never let
        // a *missing* canShare stop us.
        if (navigator.canShare && !navigator.canShare(payload)) continue;
        try {
          await navigator.share(payload);
          if (!payload.text) {
            try { await navigator.clipboard.writeText(text); } catch (_) {}
            showToast("התמונה שותפה. הטקסט הועתק - הדבק כהערה");
          }
          return; // success
        } catch (e) {
          if (e && e.name === "AbortError") return; // user closed the sheet
          console.error("share attempt failed", payload, e);
          // try the next, simpler payload
        }
      }
    }

    // Nothing worked (or no share support): download the photo + copy the text,
    // then open the chat so the image can be attached manually.
    if (!navigator.share) {
      showToast("הדפדפן לא תומך בשיתוף - התמונה תרד לצירוף ידני");
    }
    try { await navigator.clipboard.writeText(text); } catch (_) {}
    await downloadPhoto(photo, `task-${task.id}.jpg`);
    openWhatsapp(waDigits, text);
    showToast("התמונה ירדה והטקסט הועתק - צרף את התמונה בוואטסאפ ידנית");
  }

  // Open the phone's SMS app with the task details pre-filled to the assigned worker.
  function sendTaskSms(task) {
    const user = users.find((u) => u.id === task.assignedToId);
    if (!user || !user.phone) {
      showToast("לא הוגדר מספר טלפון לעובד זה");
      return;
    }
    const priorityLabel = { low: "נמוכה", normal: "רגילה", urgent: "דחופה" }[task.priority] || "רגילה";
    const cat = catById(task.categoryId);
    const text = `משימה/תקלה חדשה\nכותרת: ${task.title}${cat ? `\nקטגוריה: ${cat.name}` : ""}${task.location ? `\nמקום: ${task.location}` : ""}\nפירוט: ${task.description || "—"}\nעדיפות: ${priorityLabel}`;
    const digits = user.phone.replace(/\D/g, "");
    try {
      window.location.href = `sms:+${digits}?&body=${encodeURIComponent(text)}`;
    } catch (e) {
      console.error("sms open failed", e);
      showToast("לא ניתן לפתוח SMS במכשיר הזה");
    }
  }

  return (
    <div>
      <div className="flex justify-between items-center mb-3">
        <h2 className="wh-display font-black text-lg" style={{ color: C.ink }}>משימות ותיקונים</h2>
        <button
          onClick={() => setShowNew(true)}
          className="px-3 py-2 rounded-2xl text-sm font-bold"
          style={{ background: C.brand, color: "#fff" }}
        >
          + משימה חדשה
        </button>
      </div>

      <div className="flex gap-2 mb-4 items-center flex-wrap">
        {[["open", "פתוחות"], ["done", "סגורות"], ["all", "הכל"]].map(([val, label]) => (
          <button
            key={val}
            onClick={() => setFilter(val)}
            className="px-3 py-1 rounded-2xl text-sm font-bold"
            style={{
              background: filter === val ? C.brand : C.kraft,
              color: filter === val ? "#fff" : C.ink,
            }}
          >
            {label}
          </button>
        ))}
        {(isManager(currentUser) || restricted === false || (currentUser.permissions?.taskScope || "own") !== "own") && (
          <select
            value={employeeFilter}
            onChange={(e) => setEmployeeFilter(e.target.value)}
            className="px-2 py-1 rounded-2xl text-sm border"
            style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }}
          >
            <option value="all">כל העובדים</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>{u.name}</option>
            ))}
          </select>
        )}
        {isManager(currentUser) && (tasks || []).some((t) => t.status === "done") && (
          <button
            onClick={deleteAllDone}
            className="px-3 py-1 rounded-2xl text-sm font-bold"
            style={{ background: C.stamp, color: "#fff" }}
          >
            🗑️ מחק את כל שהושלמו
          </button>
        )}
      </div>

      {restricted && (
        <p className="text-xs mb-3 px-1" style={{ color: C.steel }}>
          {(currentUser.permissions?.taskScope || "own") === "own"
            ? "מוצגות המשימות שהוקצו לך."
            : "מוצגות המשימות שלך והקטגוריות שנפתחו לך."}
        </p>
      )}

      {cats.length > 0 && (
        <div className="flex gap-2 overflow-x-auto pb-2 mb-3">
          <button
            onClick={() => setCategoryFilter("all")}
            className="px-3 py-1.5 rounded-full text-sm font-bold whitespace-nowrap"
            style={{
              background: categoryFilter === "all" ? C.brand : C.kraft,
              color: categoryFilter === "all" ? "#fff" : C.ink,
              border: `1px solid ${C.kraftDark}`,
            }}
          >
            כל הקטגוריות
          </button>
          {cats.map((c) => {
            const col = categoryColor(c.name);
            const active = categoryFilter === c.id;
            const count = permitted.filter(
              (t) => t.categoryId === c.id && (filter === "all" ? true : filter === "open" ? t.status !== "done" : t.status === "done")
            ).length;
            return (
              <button
                key={c.id}
                onClick={() => setCategoryFilter(c.id)}
                className="px-3 py-1.5 rounded-full text-sm font-bold whitespace-nowrap"
                style={{
                  background: active ? col : C.kraft,
                  color: active ? "#fff" : col,
                  border: `1.5px solid ${col}`,
                }}
              >
                {c.icon || "📋"} {c.name}{count > 0 ? ` (${count})` : ""}
              </button>
            );
          })}
        </div>
      )}

      {showNew && (
        <NewTaskForm
          key={sharedFiles ? sharedFiles.stamp : "manual"}
          users={users}
          onSubmit={addTask}
          onCancel={() => { setShowNew(false); if (onSharedConsumed) onSharedConsumed(); }}
          locations={locations}
          taskCategories={cats}
          initialFiles={sharedFiles ? sharedFiles.files : null}
          initialText={sharedFiles ? sharedFiles.text : ""}
        />
      )}

      {detailTask && (
        <TaskDetail
          task={tasks.find((t) => t.id === detailTask.id) || detailTask}
          users={users}
          currentUser={currentUser}
          catById={catById}
          onSave={saveTask}
          onAddComment={addTaskComment}
          notifyUser={notifyUser}
          onClose={() => setDetailTask(null)}
        />
      )}

      {editingTask && (
        <EditTaskForm
          task={editingTask}
          users={users}
          locations={locations}
          taskCategories={cats}
          onSubmit={saveEdit}
          onCancel={() => setEditingTask(null)}
        />
      )}

      {resolveTask && (
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center" style={{ background: "rgba(35,31,61,0.55)" }} onClick={() => setResolveTask(null)}>
          <div dir="rtl" onClick={(e) => e.stopPropagation()} style={{ background: C.paper, width: "100%", maxWidth: 480, borderRadius: "20px 20px 0 0", padding: 18, margin: "0 auto" }}>
            <div className="wh-display font-black text-lg mb-1" style={{ color: C.ink }}>סגירת משימה</div>
            <div className="text-sm mb-3" style={{ color: C.steel }}>{resolveTask.title}</div>

            <button
              onClick={() => {
                const t = resolveTask;
                setResolveTask(null);
                updateStatus(t, "done", { fix: "ללא בעיות" });
                showToast("המשימה נסגרה ✓");
              }}
              className="w-full py-3 rounded-2xl font-bold mb-3"
              style={{ background: C.sage, color: "#fff" }}
            >
              ✓ ללא בעיות (סגור מהר)
            </button>

            <textarea value={resFix} onChange={(e) => setResFix(e.target.value)} rows={2} placeholder="לא חובה - כתוב אם יש משהו לדווח / איך סודר" className="w-full p-3 rounded-2xl border text-sm mb-3" style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }} />

            <div className="flex gap-2">
              <button
                onClick={() => {
                  if (!resFix.trim()) { showToast("כתוב הערה, או לחץ 'ללא בעיות'"); return; }
                  const t = resolveTask;
                  setResolveTask(null);
                  updateStatus(t, "done", { fix: resFix });
                  showToast("המשימה נסגרה ✓");
                }}
                className="flex-1 py-3 rounded-2xl font-bold"
                style={{ background: C.accent, color: "#fff" }}
              >
                ✓ סגור עם הערה
              </button>
              <button
                onClick={() => setResolveTask(null)}
                className="px-5 py-3 rounded-2xl font-bold text-sm"
                style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
              >
                ביטול
              </button>
            </div>
          </div>
        </div>
      )}

      {missingTask && (
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center" style={{ background: "rgba(35,31,61,0.55)" }} onClick={() => setMissingTask(null)}>
          <div dir="rtl" onClick={(e) => e.stopPropagation()} style={{ background: C.paper, width: "100%", maxWidth: 480, maxHeight: "85vh", overflowY: "auto", borderRadius: "20px 20px 0 0", padding: 18, margin: "0 auto" }}>
            <div className="wh-display font-black text-lg mb-1" style={{ color: C.ink }}>🛒 חסר מוצר לקנייה</div>
            <div className="text-sm mb-3" style={{ color: C.steel }}>{missingTask.num ? `#${missingTask.num} · ` : ""}{missingTask.title}</div>
            <MissingItemReporter
              startOpen
              products={products}
              onCancel={() => setMissingTask(null)}
              onReport={async (it) => {
                const task = missingTask;
                const entry = await onReportMissing({ ...it, taskId: task.id, taskTitle: task.title, taskNum: task.num || null, location: task.location || "" });
                if (entry) {
                  await addTaskComment(task.id, {
                    id: genId(),
                    userId: currentUser.id,
                    userName: currentUser.name,
                    text: `🛒 חסר לקנייה: ${entry.name}${entry.qty ? ` ×${entry.qty}` : ""}${entry.note ? ` — ${entry.note}` : ""}`,
                    createdAt: Date.now(),
                  }, true);
                  setMissingTask(null);
                  showToast(`"${entry.name}" נוסף לרשימת הקניות ✓`);
                }
                return entry;
              }}
            />
          </div>
        </div>
      )}

      {reassignTask && (
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center" style={{ background: "rgba(35,31,61,0.55)" }} onClick={() => setReassignTask(null)}>
          <div dir="rtl" onClick={(e) => e.stopPropagation()} style={{ background: C.paper, width: "100%", maxWidth: 480, maxHeight: "85vh", overflowY: "auto", borderRadius: "20px 20px 0 0", padding: 18, margin: "0 auto" }}>
            <div className="wh-display font-black text-lg mb-1" style={{ color: C.ink }}>👤 העבר משימה לעובד</div>
            <div className="text-sm mb-3" style={{ color: C.steel }}>{reassignTask.title}</div>

            <label className="flex items-center gap-2 mb-3 cursor-pointer p-2 rounded-xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
              <input type="checkbox" checked={reassignNotify} onChange={(e) => setReassignNotify(e.target.checked)} style={{ width: 18, height: 18 }} />
              <span className="text-sm font-bold" style={{ color: C.ink }}>🔔 שלח התראה לעובד</span>
            </label>

            <div className="text-xs font-bold mb-1" style={{ color: C.steel }}>בחר עובד:</div>
            <div className="flex flex-col gap-2">
              {users.map((u) => (
                <button
                  key={u.id}
                  onClick={() => { const t = reassignTask; setReassignTask(null); reassign(t, u.id, reassignNotify); showToast(`המשימה הועברה ל${u.name}`); }}
                  className="w-full text-right p-3 rounded-2xl text-sm font-bold"
                  style={{ background: u.id === reassignTask.assignedToId ? C.accent : C.kraft, color: u.id === reassignTask.assignedToId ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
                >
                  {u.name}{u.id === reassignTask.assignedToId ? " (נוכחי)" : ""}
                </button>
              ))}
            </div>
            <button onClick={() => setReassignTask(null)} className="w-full mt-3 py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
              ביטול
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-col gap-3">
        {visible.length === 0 && (
          <p className="text-sm text-center py-8" style={{ color: C.steel }}>אין משימות להצגה</p>
        )}
        {visible.map((t) => {
          const assignee = users.find((u) => u.id === t.assignedToId);
          const accent = t.priority === "urgent" ? C.stamp : t.priority === "low" ? C.sage : C.mustard;
          return (
            <ShelfTag key={t.id} accent={accent}>
              <div className="flex justify-between items-start">
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <TaskNum task={t} />
                    <div className="wh-display font-bold" style={{ color: C.ink }}>{t.title}</div>
                    {(() => {
                      const cat = catById(t.categoryId);
                      if (!cat) return null;
                      const col = categoryColor(cat.name);
                      return (
                        <span
                          className="text-xs px-2 py-0.5 rounded-full font-bold whitespace-nowrap"
                          style={{ background: col, color: "#fff" }}
                        >
                          {cat.icon || "📋"} {cat.name}
                        </span>
                      );
                    })()}
                  </div>
                  {t.description && <div className="text-sm mt-1" style={{ color: C.steel }}>{t.description}</div>}
                  {t.location && (
                    <div className="text-xs mt-1 font-bold" style={{ color: C.ink }}>📍 {t.location}</div>
                  )}
                  {t.imageData ? (
                    <div className="mt-2 flex gap-2 flex-wrap items-end">
                      <img src={t.imageData} alt="" onClick={() => openImage(t.imageData)} className="rounded-2xl" style={{ maxHeight: 120, maxWidth: 180, cursor: "zoom-in" }} />
                      {(t.moreImages || []).map((u, i) => (
                        <img key={i} src={u} alt="" onClick={() => openImage(u)} className="rounded-xl" style={{ width: 56, height: 56, objectFit: "cover", cursor: "zoom-in" }} />
                      ))}
                    </div>
                  ) : (
                    (() => {
                      const loc = (locations || []).find((l) => l.id === t.locationId);
                      return loc?.imageData ? (
                        <img src={loc.imageData} alt="" onClick={() => openImage(loc.imageData)} className="mt-2 rounded-2xl" style={{ maxHeight: 120, maxWidth: 180, cursor: "zoom-in" }} />
                      ) : null;
                    })()
                  )}
                  <div className="text-xs mt-2" style={{ color: C.steel }}>
                    שויך ל: <b style={{ color: C.ink }}>{assignee?.name || "לא משויך"}</b> · נוצר ע"י {t.createdBy}
                    {t.createdAt && <> · 🕐 {fmtStamp(t.createdAt)}</>}
                  </div>

                  {t.followUpAt && t.status !== "done" && (
                    <div
                      className="text-xs mt-2 inline-block px-2 py-1 rounded-full font-bold"
                      style={{
                        background: t.followUpAt < Date.now() ? C.stamp : C.mustard,
                        color: t.followUpAt < Date.now() ? "#fff" : C.ink,
                      }}
                    >
                      ⏰ {t.followUpAt < Date.now() ? "היה אמור: " : "נקבע ל-"}{fmtDateTime(t.followUpAt)} ({fmtRelative(t.followUpAt)})
                    </div>
                  )}

                  {(t.comments || []).length > 0 && (
                    <div className="text-xs mt-2 p-2 rounded-xl" style={{ background: C.paper, color: C.steel }}>
                      <b style={{ color: C.ink }}>{t.comments[t.comments.length - 1].userName}:</b>{" "}
                      {t.comments[t.comments.length - 1].text.slice(0, 80)}
                      {t.comments[t.comments.length - 1].text.length > 80 && "..."}
                    </div>
                  )}
                </div>
                <span
                  className="text-xs px-2 py-1 rounded-2xl font-bold whitespace-nowrap"
                  style={{ background: t.status === "done" ? C.sage : C.kraftDark, color: t.status === "done" ? "#fff" : C.ink }}
                >
                  {t.status === "done" ? "סגור" : t.status === "in_progress" ? "בביצוע" : "פתוח"}
                </span>
              </div>
              <div className="flex gap-2 mt-3 flex-wrap">
                {t.status !== "in_progress" && t.status !== "done" && (
                  <button onClick={() => updateStatus(t, "in_progress")} className="px-3 py-1 rounded-2xl text-sm font-bold" style={{ background: C.mustard, color: "#fff" }}>
                    ▶️ עובר לביצוע
                  </button>
                )}
                {t.status !== "done" && (
                  <button onClick={() => { setResolveTask(t); setResIssue(""); setResFix(""); }} className="px-3 py-1 rounded-2xl text-sm font-bold" style={{ background: C.sage, color: "#fff" }}>
                    סמן כסגור
                  </button>
                )}
                {t.status === "done" && (
                  <button onClick={() => updateStatus(t, "open")} className="px-3 py-1 rounded-2xl text-sm font-bold" style={{ background: "transparent", color: C.steel, border: `1.5px solid ${C.kraftDark}` }}>
                    ↩︎ החזר לפתוחה
                  </button>
                )}
                <button
                  onClick={() => setDetailTask(t)}
                  className="px-3 py-1 rounded-2xl text-sm font-bold"
                  style={{ background: C.mustard, color: C.ink }}
                >
                  💬 פרטים
                  {(t.comments || []).length > 0 && ` (${(t.comments || []).length})`}
                </button>
                <button
                  onClick={() => setEditingTask(t)}
                  className="px-3 py-1 rounded-2xl text-sm font-bold"
                  style={{ background: C.accent, color: "#fff" }}
                >
                  ✏️ ערוך
                </button>
                <button
                  onClick={() => { setReassignTask(t); setReassignNotify(true); }}
                  className="px-3 py-1 rounded-2xl text-sm font-bold"
                  style={{ background: C.brand, color: "#fff" }}
                >
                  👤 העבר לעובד
                </button>
                {onReportMissing && t.status !== "done" && (
                  <button
                    onClick={() => setMissingTask(t)}
                    className={`px-3 py-1 rounded-2xl text-sm font-bold${missingHint ? " whatsnew-pulse" : ""}`}
                    style={{ background: C.mustard, color: C.ink, ...(missingHint ? { outline: `3px solid ${C.stamp}`, outlineOffset: 2 } : {}) }}
                  >
                    🛒 חסר מוצר
                  </button>
                )}
                {(() => {
                  const loc = (locations || []).find((l) => l.id === t.locationId);
                  const hasPhoto = !!(t.imageData || loc?.imageData);
                  return (
                    <>
                      <button
                        onClick={() => notifyWhatsapp(t, "chat")}
                        className="px-3 py-1 rounded-2xl text-sm font-bold"
                        style={{ background: "#25D366", color: "#fff" }}
                      >
                        💬 שלח לצ'אט
                      </button>
                      <button
                        onClick={() => sendTaskSms(t)}
                        className="px-3 py-1 rounded-2xl text-sm font-bold"
                        style={{ background: C.accent2 || C.steel, color: "#fff" }}
                      >
                        ✉️ SMS
                      </button>
                      {hasPhoto && (
                        <button
                          onClick={() => notifyWhatsapp(t, "share")}
                          className="px-3 py-1 rounded-2xl text-sm font-bold"
                          style={{ background: C.accent, color: "#fff" }}
                        >
                          🖼️ שתף עם תמונה
                        </button>
                      )}
                    </>
                  );
                })()}
                <button
                  onClick={() => { if (window.confirm("למחוק את המשימה הזו?")) deleteTask(t); }}
                  className="px-3 py-1 rounded-2xl text-sm font-bold"
                  style={{ background: C.stamp, color: "#fff" }}
                >
                  מחק
                </button>
              </div>
              {t.status === "done" && t.resolution && (t.resolution.issue || t.resolution.fix) && (
                <div className="mt-2 p-2 rounded-xl text-xs" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, color: C.ink }}>
                  {t.resolution.issue && <div><b>תקלה:</b> {t.resolution.issue}</div>}
                  {t.resolution.fix && <div><b>טופל:</b> {t.resolution.fix}</div>}
                  <div style={{ color: C.steel, marginTop: 2 }}>
                    {t.resolution.by ? `נסגר ע"י ${t.resolution.by}` : ""}
                    {t.resolution.at ? ` · ${new Date(t.resolution.at).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit" })}` : ""}
                  </div>
                </div>
              )}
            </ShelfTag>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Convert a data URL to a File *synchronously*.
 * This matters: navigator.share() only works inside a user gesture, and awaiting
 * fetch(dataUrl) first would break the gesture chain and make the share fail.
 */
/* Renders the weekly menu as a PNG mirroring the print layout (rows = dish types,
   columns = days, right-to-left). Drawn straight onto a canvas so the app needs
   no extra npm dependency - the whole feature stays inside this file. */
function renderWeeklyMenuPng({ title, subtitle, days, types, slots, weeklyMenu, menuItems, weekStart, dayNotes }) {
  const S = 2;                 // supersample so text stays sharp on phone screens
  const PAD = 30;
  const LABEL_W = 140;
  const COL_W = 155;
  const notes = (dayNotes || []).map((n) => String(n || "").trim());
  const hasNotes = notes.some(Boolean);
  const HEAD_H = hasNotes ? 84 : 58;
  const ROW_PAD = 18;
  const LINE_H = 20;
  const TITLE_BLOCK = 84;
  const SLOT_H = 44;
  const TABLE_GAP = 28;

  const FONT_TITLE = "bold 26px Arial, sans-serif";
  const FONT_SUB = "15px Arial, sans-serif";
  const FONT_SLOT = "bold 19px Arial, sans-serif";
  const FONT_DAY = "bold 17px Arial, sans-serif";
  const FONT_DATE = "12px Arial, sans-serif";
  const FONT_ROWHEAD = "bold 15px Arial, sans-serif";
  const FONT_CELL = "15px Arial, sans-serif";

  const BLUE = "#2E86C4";
  const ROWHEAD_BG = "#D6E7F5";
  const STRIPE = "#F5F9FD";
  const BORDER = "#444444";

  const width = PAD * 2 + LABEL_W + COL_W * days.length;
  const meas = document.createElement("canvas").getContext("2d");

  function wrapText(text, maxW, font) {
    meas.font = font;
    const words = String(text || "").split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const lines = [];
    let cur = words[0];
    for (let i = 1; i < words.length; i++) {
      const test = `${cur} ${words[i]}`;
      if (meas.measureText(test).width <= maxW) cur = test;
      else { lines.push(cur); cur = words[i]; }
    }
    lines.push(cur);
    return lines;
  }

  // ---- Plan the layout first so the canvas can be sized exactly. ----
  const plan = [];
  slots.forEach(([slotKey, slotLabel]) => {
    const slotTypes = types.filter((dt) => !dt.slot || dt.slot === slotKey);
    const used = days.some(([dayKey]) => slotTypes.some((dt) => resolveMenuCell(weeklyMenu[dayKey]?.[slotKey]?.[dt.id], menuItems, weekStart)));
    if (!used) return; // skip a meal nobody planned, same as the printout

    const rows = slotTypes.map((dt) => {
      const cells = days.map(([dayKey]) => {
        const id = weeklyMenu[dayKey]?.[slotKey]?.[dt.id];
        const m = resolveMenuCell(id, menuItems, weekStart);
        return m ? wrapText(m.name, COL_W - 14, FONT_CELL) : [];
      });
      const headLines = wrapText(dt.name, LABEL_W - 16, FONT_ROWHEAD);
      const maxLines = Math.max(1, headLines.length, ...cells.map((c) => c.length || 1));
      return { headLines, cells, height: maxLines * LINE_H + ROW_PAD };
    });

    plan.push({ slotKey, slotLabel, rows });
  });

  if (!plan.length) return "";

  let height = PAD + TITLE_BLOCK;
  plan.forEach((t) => {
    height += SLOT_H + HEAD_H + t.rows.reduce((s, r) => s + r.height, 0) + TABLE_GAP;
  });
  height += PAD - TABLE_GAP;

  // ---- Draw ----
  const canvas = document.createElement("canvas");
  canvas.width = width * S;
  canvas.height = height * S;
  const ctx = canvas.getContext("2d");
  ctx.scale(S, S);
  try { ctx.direction = "rtl"; } catch (e) { /* older browsers ignore this */ }

  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, width, height);

  ctx.textBaseline = "middle";
  ctx.textAlign = "center";

  ctx.fillStyle = "#111111";
  ctx.font = FONT_TITLE;
  ctx.fillText(title, width / 2, PAD + 18);
  ctx.fillStyle = "#666666";
  ctx.font = FONT_SUB;
  ctx.fillText(subtitle, width / 2, PAD + 48);

  // Rightmost column is the dish-type label; days run right-to-left after it.
  const labelX = width - PAD - LABEL_W;
  const colX = (i) => width - PAD - LABEL_W - (i + 1) * COL_W;

  function cellBox(x, y, w, h, bg) {
    if (bg) { ctx.fillStyle = bg; ctx.fillRect(x, y, w, h); }
    ctx.strokeStyle = BORDER;
    ctx.lineWidth = 1;
    ctx.strokeRect(x, y, w, h);
  }

  function drawLines(lines, cx, cy, font, color) {
    ctx.font = font;
    ctx.fillStyle = color;
    const total = lines.length;
    lines.forEach((ln, i) => {
      ctx.fillText(ln, cx, cy - ((total - 1) * LINE_H) / 2 + i * LINE_H);
    });
  }

  let y = PAD + TITLE_BLOCK;

  plan.forEach((table) => {
    // Each meal slot gets its own colour, mirroring the on-screen table
    // (lunch = cool blue, dinner = warm orange).
    const pal = table.slotKey === "dinner"
      ? { strong: "#F6D2A6", weak: "#FCEBD4", head: "#DE9542" }
      : { strong: "#BBD9F2", weak: "#E6F1FB", head: "#3E8FCB" };

    ctx.textAlign = "right";
    ctx.font = FONT_SLOT;
    ctx.fillStyle = pal.head;
    ctx.fillText(`ארוחת ${table.slotLabel}`, width - PAD, y + SLOT_H / 2);
    ctx.textAlign = "center";
    y += SLOT_H;

    // header: empty corner over the label column, then a day per column
    cellBox(labelX, y, LABEL_W, HEAD_H, pal.head);
    days.forEach(([, label], i) => {
      const d = parseIsoLocal(weekStart);
      d.setDate(d.getDate() + i);
      const dateStr = d.toLocaleDateString("he-IL", { day: "numeric", month: "numeric" });
      const x = colX(i);
      cellBox(x, y, COL_W, HEAD_H, pal.head);
      const top = hasNotes ? y + 29 : y + HEAD_H / 2;
      ctx.fillStyle = "#FFFFFF";
      ctx.font = FONT_DAY;
      ctx.fillText(label, x + COL_W / 2, top - 8);
      ctx.font = FONT_DATE;
      ctx.fillText(dateStr, x + COL_W / 2, top + 12);
      if (notes[i]) {
        ctx.fillStyle = "#FFF3B0";
        ctx.fillRect(x + 6, y + HEAD_H - 26, COL_W - 12, 20);
        ctx.fillStyle = "#111111";
        ctx.font = "bold 12px Arial, sans-serif";
        let t = notes[i];
        meas.font = ctx.font;
        while (t.length > 1 && meas.measureText(t).width > COL_W - 20) t = t.slice(0, -1);
        if (t !== notes[i]) t = t.slice(0, -1) + "…";
        ctx.fillText(t, x + COL_W / 2, y + HEAD_H - 16);
      }
    });
    y += HEAD_H;

    table.rows.forEach((row, rIdx) => {
      const h = row.height;
      cellBox(labelX, y, LABEL_W, h, pal.strong);
      ctx.textAlign = "right";
      drawLines(row.headLines, width - PAD - 10, y + h / 2, FONT_ROWHEAD, "#111111");
      ctx.textAlign = "center";

      const stripe = rIdx % 2 === 1 ? pal.weak : "#FFFFFF";
      row.cells.forEach((lines, i) => {
        const x = colX(i);
        cellBox(x, y, COL_W, h, stripe);
        if (lines.length) drawLines(lines, x + COL_W / 2, y + h / 2, FONT_CELL, "#111111");
      });
      y += h;
    });

    y += TABLE_GAP;
  });

  return canvas.toDataURL("image/png");
}

/* Print an HTML document: open it in a new tab showing the printable page (the user
   prints from the browser menu). This is the behaviour that worked on the user's
   device; auto-print via iframe/script was unreliable inside the installed PWA. */
/* ---------- ליקוט לעובד שלא קורא עברית ----------
   המנהל שולח לעובד קישור (/api/pick) – דף בלי התחברות, באנגלית או בערבית,
   עם תמונה, כמות גדולה, ומיקום (מחסן/מקרר/מקפיא + מספר מדף + צבע מדבקה). */
const PICK_AREAS = [["warehouse", "📦 מחסן"], ["fridge", "❄️ מקרר"], ["freezer", "🧊 מקפיא"]];
const PICK_COLORS = [["red", "#E53935"], ["blue", "#1E88E5"], ["green", "#43A047"], ["yellow", "#FDD835"], ["orange", "#FB8C00"], ["purple", "#8E24AA"]];
const PICK_UNIT_TR = {
  "יח׳": ["pcs", "حبة"], "יח'": ["pcs", "حبة"], "יחידה": ["pcs", "حبة"], "קרטון": ["carton", "كرتونة"],
  "ארגז": ["crate", "صندوق"], "שק": ["sack", "شوال"], 'ק"ג': ["kg", "كيلو"], "קג": ["kg", "كيلو"],
  "קופסה": ["box", "علبة"], "בקבוק": ["bottle", "قزازة"], "מארז": ["pack", "باكيت"], "ליטר": ["liter", "لتر"],
};
/* Free Google Translate endpoint (no key). If it fails, names can be typed by hand in the product form. */
async function translateHe(text, tl) {
  const q = String(text || "").trim();
  if (!q) return "";
  const r = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=iw&tl=${tl}&dt=t&q=${encodeURIComponent(q)}`);
  if (!r.ok) throw new Error("translate " + r.status);
  const j = await r.json();
  return ((j && j[0]) || []).map((x) => (x && x[0]) || "").join("").trim();
}
function newPickToken() {
  const abc = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const a = new Uint8Array(22);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => abc[b % abc.length]).join("");
}
/* The custom domain is blocked by the kosher filter, so links go to the vercel.app address. */
function pickBaseUrl() {
  const h = location.hostname;
  return h.endsWith("vercel.app") ? location.origin : "https://nn-pied-nu.vercel.app";
}
const PICK_AREA_ICON = { warehouse: "📦", fridge: "❄️", freezer: "🧊" };
const PICK_COLOR_HE = { red: "אדום", blue: "כחול", green: "ירוק", yellow: "צהוב", orange: "כתום", purple: "סגול" };
/* Shelf stickers for printing. stickers = [{ area, color, shelf, names:[] }]
   Big colored square + big number (what the worker sees on his phone), area icon,
   and optionally the products that belong on that shelf. 6 stickers per A4 page. */
function buildShelfStickersHtml(stickers) {
  const hex = Object.fromEntries(PICK_COLORS);
  const cards = stickers.map((st) => {
    const bg = hex[st.color] || "#9E9E9E";
    const fg = st.color === "yellow" ? "#111" : "#fff";
    const names = (st.names || []).slice(0, 8).map((n) => `<div>${escapeHtml(n)}</div>`).join("") + ((st.names || []).length > 8 ? `<div>+${st.names.length - 8}</div>` : "");
    return `<div class="st"><div class="sq" style="background:${bg};color:${fg}">${escapeHtml(st.shelf || "")}</div>
      <div class="info"><div class="ar">${PICK_AREA_ICON[st.area] || ""}</div><div class="cl">${escapeHtml(PICK_COLOR_HE[st.color] || "")} ${escapeHtml(st.shelf || "")}</div>${names ? `<div class="nm">${names}</div>` : ""}</div></div>`;
  }).join("");
  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="UTF-8"><title>מדבקות מדפים</title>
  <style>
    @page { size: A4; margin: 8mm; }
    body { font-family: Arial, sans-serif; margin: 0; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6mm; }
    .st { border: 1.5px dashed #888; border-radius: 4mm; padding: 4mm; display: flex; gap: 4mm; height: 84mm; box-sizing: border-box; break-inside: avoid; }
    .sq { width: 52mm; min-width: 52mm; height: 52mm; border-radius: 4mm; display: flex; align-items: center; justify-content: center; font-size: 34mm; font-weight: 900; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .info { flex: 1; min-width: 0; }
    .ar { font-size: 14mm; line-height: 1; }
    .cl { font-size: 6mm; font-weight: 700; margin: 2mm 0; }
    .nm { font-size: 3.6mm; color: #333; line-height: 1.35; }
  </style></head><body><div class="grid">${cards}</div><script>window.onload=()=>window.print();</script></body></html>`;
}

/* Escape text before putting it inside HTML that is written into a print window. That window shares the
   app's origin, so an unescaped name like <img onerror=...> typed by a worker would run as the manager. */
function escapeHtml(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function printHtmlDoc(html, onBlocked) {
  try {
    const win = window.open("", "_blank");
    if (!win) {
      if (onBlocked) onBlocked();
      return false;
    }
    win.document.write(html);
    win.document.close();
    return true;
  } catch (e) {
    console.error("print failed", e);
    if (onBlocked) onBlocked();
    return false;
  }
}

/* Render a request (heading + sub + rows [{idx,name,qty}] + optional note) as a PNG
   data URL, so it can be shared/printed from a phone via the Android share sheet. */
/* Fixed print hint for a product (set in the product form):
   - alternate unit: "3 שקים גדולים" -> "אם אין: 8 שקים קטנים" (rounded up)
   - free note: printed as is ("רק מותג תנובה")
   qty = null -> no specific amount (blank template): shows the conversion ratio instead. */
function productPrintHint(product, qty) {
  if (!product) return "";
  const parts = [];
  const alt = String(product.altUnit || "").trim();
  // "X of the normal unit = Y of the alternate unit" (e.g. 3 big sacks = 8 small sacks)
  const base = Number(product.altBaseQty) || 1;
  const equals = Number(product.altEqualsQty) || 0;
  if (alt && equals > 0) {
    const q = Number(qty);
    if (qty == null || qty === "") {
      parts.push(`${base} ${String(product.unit || "יח׳").trim()} = ${equals} ${alt}`);
    } else if (q > 0) {
      parts.push(`אם אין: ${Math.max(1, Math.round((q * equals) / base))} ${alt}`);
    }
  }
  const note = String(product.printNote || "").trim();
  if (note) parts.push(note);
  return parts.join(" · ");
}

function drawRequestImageDataUrl(heading, sub, rows, note) {
  const W = 760, pad = 28, titleH = 40, subH = 26, gap = 14;
  const headerRowH = 46, rowH = 42;
  // rough note height (wrapped)
  const noteLines = note ? Math.max(1, Math.ceil(("הערה: " + note).length / 70)) : 0;
  const noteBlockH = note ? 16 + noteLines * 22 + 16 : 0;
  const tableTop = pad + titleH + subH + gap;
  const extraRowH = 62; // rows with a print hint get a second, smaller line
  const rowHeights = rows.map((r) => (r && r.extra ? extraRowH : rowH));
  const tableH = headerRowH + rowHeights.reduce((a, b) => a + b, 0);
  const H = tableTop + tableH + (note ? 18 + noteBlockH : 0) + pad;

  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = W * scale;
  canvas.height = H * scale;
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  try { ctx.direction = "rtl"; } catch (e) {}
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, W, H);

  // title + sub
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillStyle = "#111";
  ctx.font = "bold 26px Arial";
  ctx.fillText(heading, W / 2, pad + titleH / 2);
  ctx.fillStyle = "#555";
  ctx.font = "14px Arial";
  ctx.fillText(sub, W / 2, pad + titleH + subH / 2);

  // table geometry (RTL: # on the right, כמות on the left)
  const tableX = pad, tableW = W - pad * 2;
  const colHashW = 50, colQtyW = 160, colNameW = tableW - colHashW - colQtyW;
  const xHash = tableX + tableW - colHashW; // rightmost column (left coord)
  const xName = tableX + colQtyW;
  const xQty = tableX;

  let y = tableTop;
  // header
  ctx.fillStyle = "#3E8FCB";
  ctx.fillRect(tableX, y, tableW, headerRowH);
  ctx.fillStyle = "#fff";
  ctx.font = "bold 15px Arial";
  ctx.textAlign = "center";
  ctx.fillText("#", xHash + colHashW / 2, y + headerRowH / 2);
  ctx.fillText("מוצר", xName + colNameW / 2, y + headerRowH / 2);
  ctx.fillText("כמות", xQty + colQtyW / 2, y + headerRowH / 2);
  y += headerRowH;

  // rows
  rows.forEach((row, i) => {
    const h = rowHeights[i];
    ctx.fillStyle = i % 2 ? "#EAF3FB" : "#fff";
    ctx.fillRect(tableX, y, tableW, h);
    ctx.fillStyle = "#111";
    ctx.textAlign = "center";
    ctx.font = "15px Arial";
    ctx.fillText(String(row.idx), xHash + colHashW / 2, y + h / 2);
    ctx.fillText(row.qty, xQty + colQtyW / 2, y + h / 2);
    ctx.textAlign = "right";
    ctx.font = "bold 15px Arial";
    if (row.extra) {
      ctx.fillText(row.name, xName + colNameW - 10, y + 20);
      ctx.font = "13px Arial";
      ctx.fillStyle = "#8A4B12";
      let ex = "↳ " + row.extra;
      while (ex.length > 4 && ctx.measureText(ex).width > colNameW - 20) ex = ex.slice(0, -2);
      if (ex !== "↳ " + row.extra) ex += "…";
      ctx.fillText(ex, xName + colNameW - 10, y + 44);
    } else {
      ctx.fillText(row.name, xName + colNameW - 10, y + h / 2);
    }
    y += h;
  });

  // borders
  ctx.strokeStyle = "#444";
  ctx.lineWidth = 1;
  ctx.strokeRect(tableX, tableTop, tableW, tableH);
  ctx.beginPath();
  ctx.moveTo(xHash, tableTop); ctx.lineTo(xHash, tableTop + tableH);
  ctx.moveTo(xName, tableTop); ctx.lineTo(xName, tableTop + tableH);
  let yy = tableTop + headerRowH;
  for (let i = 0; i <= rows.length; i++) {
    ctx.moveTo(tableX, yy); ctx.lineTo(tableX + tableW, yy);
    if (i < rows.length) yy += rowHeights[i];
  }
  ctx.stroke();

  // note (wrapped)
  if (note) {
    const ny = tableTop + tableH + 18;
    ctx.strokeStyle = "#888";
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(tableX, ny, tableW, noteBlockH);
    ctx.setLineDash([]);
    ctx.fillStyle = "#111";
    ctx.textAlign = "right";
    ctx.font = "14px Arial";
    const words = ("הערה: " + note).split(/\s+/);
    let line = "", ly = ny + 22;
    const maxW = tableW - 20;
    words.forEach((w) => {
      const test = line ? line + " " + w : w;
      if (ctx.measureText(test).width > maxW && line) {
        ctx.fillText(line, tableX + tableW - 10, ly);
        line = w; ly += 22;
      } else {
        line = test;
      }
    });
    if (line) ctx.fillText(line, tableX + tableW - 10, ly);
  }

  return canvas.toDataURL("image/png");
}

function dataUrlToFile(dataUrl, filename) {
  const [header, base64] = String(dataUrl).split(",");
  const mime = (header.match(/:(.*?);/) || [])[1] || "image/jpeg";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new File([bytes], filename, { type: mime });
}

function downloadDataUrl(dataUrl, filename) {
  try {
    const a = document.createElement("a");
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } catch (e) {
    console.error("download failed", e);
    window.open(dataUrl, "_blank");
  }
}

function resizeImageToDataUrl(file, maxDim = 900, quality = 0.7) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        let { width, height } = img;
        if (width > height && width > maxDim) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else if (height > maxDim) {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/* ===== Share target (gallery -> share -> ישיבוס) =====
   The service worker receives the shared images, parks them in the "yeshivus-share"
   cache and opens the app with ?action=share-task. Here we read them back as Files
   and empty the cache. */
const SHARE_CACHE = "yeshivus-share";
async function readSharedFiles() {
  try {
    if (!("caches" in window)) return null;
    const cache = await caches.open(SHARE_CACHE);
    const metaRes = await cache.match("/__shared/meta");
    if (!metaRes) return null;
    const meta = await metaRes.json();
    const files = [];
    for (let i = 0; i < (meta.count || 0); i++) {
      const r = await cache.match(`/__shared/${i}`);
      if (!r) continue;
      const blob = await r.blob();
      files.push(new File([blob], (meta.names && meta.names[i]) || `shared-${i + 1}.jpg`, { type: blob.type || "image/jpeg" }));
    }
    await caches.delete(SHARE_CACHE);
    const text = [meta.title, meta.text, meta.url].filter(Boolean).join("\n");
    return { files, text, stamp: meta.stamp || Date.now() };
  } catch (e) {
    console.error("reading shared files failed", e);
    return null;
  }
}

/* Small row of extra photos with a remove button on each. */
function ExtraImagesStrip({ images, onRemove }) {
  if (!images || !images.length) return null;
  return (
    <div className="mt-2 flex gap-2 flex-wrap">
      {images.map((u, i) => (
        <div key={u + i} className="relative inline-block">
          <img src={u} alt="" onClick={() => openImage(u)} className="rounded-xl" style={{ width: 64, height: 64, objectFit: "cover", cursor: "zoom-in" }} />
          {onRemove && (
            <button onClick={() => onRemove(i)} className="absolute -top-2 -left-2 w-6 h-6 rounded-full font-bold text-xs" style={{ background: C.stamp, color: "#fff" }}>✕</button>
          )}
        </div>
      ))}
    </div>
  );
}

/* ===== Image storage helpers =====
   Images are uploaded to Supabase Storage (bucket "task-images") and only their
   short public URL is stored in the data blob. This keeps the shared blob tiny so
   Realtime never drops it, and the file itself is permanent/immutable. Old images
   that were saved inline as base64 ("data:...") keep working everywhere. */

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = reject;
    r.onload = () => resolve(r.result);
    r.readAsDataURL(blob);
  });
}

function dataUrlToBlob(dataUrl) {
  const [header, base64] = String(dataUrl).split(",");
  const mime = (header.match(/:(.*?);/) || [])[1] || "image/jpeg";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/* Resize a picked file to a small JPEG Blob (same dimensions/quality as before). */
function resizeImageToBlob(file, maxDim = 900, quality = 0.7) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        let { width, height } = img;
        if (width > height && width > maxDim) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else if (height > maxDim) {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error("toBlob failed"))),
          "image/jpeg",
          quality
        );
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/* Pick -> resize -> upload to Storage -> return public URL.
   If the upload fails (e.g. offline), falls back to an inline data URL so the
   user never loses the photo; it will simply be inline until re-saved online. */
async function uploadPickedImage(file) {
  const blob = await resizeImageToBlob(file);
  try {
    if (window.storage && window.storage.uploadImage) {
      return await window.storage.uploadImage(blob, "jpg");
    }
  } catch (e) {
    console.error("image upload failed, keeping inline copy", e);
  }
  return await blobToDataUrl(blob);
}

/* Upload an annotated image (produced as a data URL by the canvas) and return its URL. */
async function uploadDataUrlImage(dataUrl) {
  try {
    if (window.storage && window.storage.uploadImage) {
      const blob = dataUrlToBlob(dataUrl);
      return await window.storage.uploadImage(blob, "jpg");
    }
  } catch (e) {
    console.error("annotated image upload failed, keeping inline copy", e);
  }
  return dataUrl;
}

/* Turn any stored photo (inline data URL OR https Storage URL) into a File for sharing. */
async function photoToFile(photo, filename) {
  if (!photo) throw new Error("no photo");
  if (String(photo).startsWith("data:")) return dataUrlToFile(photo, filename);
  const res = await fetch(photo, { mode: "cors", cache: "no-store" });
  if (!res.ok) throw new Error("fetch failed: " + res.status);
  const blob = await res.blob();
  return new File([blob], filename, { type: blob.type || "image/jpeg" });
}

/* Download any stored photo (inline data URL OR https Storage URL). */
async function downloadPhoto(photo, filename) {
  try {
    if (String(photo).startsWith("data:")) {
      downloadDataUrl(photo, filename);
      return;
    }
    const res = await fetch(photo, { mode: "cors", cache: "no-store" });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    downloadDataUrl(url, filename);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (e) {
    console.error("download failed", e);
    window.open(photo, "_blank");
  }
}

/* Draw/annotate on an image: opens the photo on a canvas and lets you mark it with a
   finger/pen, then flattens the drawing onto the image and returns a new data URL. */
function ImageAnnotator({ src, onSave, onCancel }) {
  const canvasRef = useRef(null);
  const imgRef = useRef(null);
  const drawing = useRef(false);
  const [color, setColor] = useState("#E4572E");
  const COLORS = ["#E4572E", "#2660A4", "#2E8B57", "#111111", "#F4C542"];

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const img = new Image();
    img.crossOrigin = "anonymous"; // allow toDataURL on Storage-hosted images
    img.onload = () => {
      const maxDim = 1000;
      let { width, height } = img;
      if (width > height && width > maxDim) { height = Math.round((height * maxDim) / width); width = maxDim; }
      else if (height > maxDim) { width = Math.round((width * maxDim) / height); height = maxDim; }
      canvas.width = width;
      canvas.height = height;
      ctx.drawImage(img, 0, 0, width, height);
      imgRef.current = img;
    };
    img.src = src;
  }, [src]);

  function posOf(e) {
    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    const p = e.touches ? e.touches[0] : e;
    return {
      x: (p.clientX - rect.left) * (canvas.width / rect.width),
      y: (p.clientY - rect.top) * (canvas.height / rect.height),
    };
  }
  function start(e) {
    e.preventDefault();
    drawing.current = true;
    const ctx = canvasRef.current.getContext("2d");
    const { x, y } = posOf(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(3, Math.round(canvasRef.current.width / 130));
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
  }
  function move(e) {
    if (!drawing.current) return;
    e.preventDefault();
    const ctx = canvasRef.current.getContext("2d");
    const { x, y } = posOf(e);
    ctx.lineTo(x, y);
    ctx.stroke();
  }
  function end() { drawing.current = false; }
  function clearDrawing() {
    const canvas = canvasRef.current;
    const ctx = canvas.getContext("2d");
    if (imgRef.current) ctx.drawImage(imgRef.current, 0, 0, canvas.width, canvas.height);
  }

  return (
    <div className="fixed inset-0 z-[60] flex flex-col" style={{ background: "rgba(0,0,0,0.9)", padding: 12 }}>
      <div className="flex items-center gap-2 mb-2 flex-wrap">
        {COLORS.map((c) => (
          <button key={c} onClick={() => setColor(c)} style={{ width: 30, height: 30, borderRadius: "50%", background: c, border: color === c ? "3px solid #fff" : "2px solid rgba(255,255,255,0.5)" }} />
        ))}
        <button onClick={clearDrawing} className="px-3 py-1.5 rounded-xl text-sm font-bold" style={{ background: "#fff", color: "#111", marginRight: "auto" }}>נקה ציור</button>
      </div>
      <div className="flex-1 flex items-center justify-center overflow-auto">
        <canvas
          ref={canvasRef}
          onPointerDown={start}
          onPointerMove={move}
          onPointerUp={end}
          onPointerLeave={end}
          style={{ maxWidth: "100%", maxHeight: "70vh", touchAction: "none", borderRadius: 8, background: "#fff" }}
        />
      </div>
      <div className="flex gap-2 mt-2">
        <button onClick={() => onSave(canvasRef.current.toDataURL("image/jpeg", 0.7))} className="flex-1 py-3 rounded-2xl font-bold" style={{ background: "#2E8B57", color: "#fff" }}>✓ שמור סימון</button>
        <button onClick={onCancel} className="px-6 py-3 rounded-2xl font-bold" style={{ background: "#fff", color: "#111" }}>ביטול</button>
      </div>
    </div>
  );
}

/* Searchable location picker: a button that opens a bottom sheet with a search box and
   grouped results. Replaces the long native <select> when there are many rooms. */
function LocationPicker({ locations, value, onChange }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");

  const selected = (locations || []).find((l) => l.id === value);

  const groups = Object.entries(
    (locations || [])
      .filter((loc) => !q || (loc.name || "").includes(q) || (loc.group || "").includes(q))
      .reduce((acc, loc) => {
        const g = loc.group || "אחר";
        (acc[g] = acc[g] || []).push(loc);
        return acc;
      }, {})
  );

  return (
    <>
      <button
        onClick={() => { setOpen(true); setQ(""); }}
        className="p-2 rounded-2xl border w-full text-right flex justify-between items-center"
        style={{ borderColor: C.kraftDark, background: C.kraft, color: selected ? C.ink : C.steel }}
      >
        <span>{selected ? `📍 ${selected.name}` : "בחר מקום (אופציונלי)"}</span>
        <span style={{ color: C.steel }}>▾</span>
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.5)" }} onClick={() => setOpen(false)}>
          <div
            className="w-full wh-body"
            style={{ background: C.paper, borderRadius: "24px 24px 0 0", maxHeight: "80vh", overflowY: "auto", padding: 16 }}
            onClick={(e) => e.stopPropagation()}
            dir="rtl"
          >
            <div className="flex justify-between items-center mb-3">
              <div className="wh-display font-bold" style={{ color: C.ink }}>בחר מקום</div>
              <button onClick={() => setOpen(false)} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.brand, color: "#fff" }}>
                סגור
              </button>
            </div>

            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="חיפוש מקום או חדר... (למשל: 207, מטבח)"
              className="w-full p-3 rounded-2xl border mb-3"
              style={{ borderColor: C.kraftDark, background: C.kraft }}
              autoFocus
            />

            <button
              onClick={() => { onChange(""); setOpen(false); }}
              className="w-full p-2.5 rounded-2xl text-sm font-bold mb-2 text-right"
              style={{ background: C.kraft, color: C.steel, border: `1px solid ${C.kraftDark}` }}
            >
              — ללא מקום —
            </button>

            {groups.length === 0 && (
              <p className="text-sm text-center py-6" style={{ color: C.steel }}>לא נמצא מקום תואם</p>
            )}

            {groups.map(([g, items]) => (
              <div key={g} className="mb-3">
                <div className="text-xs font-bold mb-1" style={{ color: C.steel }}>{g}</div>
                <div className="flex flex-col gap-1.5">
                  {items.map((loc) => (
                    <button
                      key={loc.id}
                      onClick={() => { onChange(loc.id); setOpen(false); }}
                      className="p-2.5 rounded-2xl text-right font-bold text-sm flex items-center gap-2"
                      style={{
                        background: value === loc.id ? C.sage : C.kraft,
                        color: value === loc.id ? "#fff" : C.ink,
                        border: `1px solid ${value === loc.id ? C.sage : C.kraftDark}`,
                      }}
                    >
                      {loc.imageData && <img src={loc.imageData} alt="" style={{ width: 32, height: 32, borderRadius: 8, objectFit: "cover" }} />}
                      {value === loc.id && "✓ "}{loc.name}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

function EditTaskForm({ task, users, locations, taskCategories, onSubmit, onCancel }) {
  const [title, setTitle] = useState(task.title || "");
  const [description, setDescription] = useState(task.description || "");
  const [assignedToId, setAssignedToId] = useState(task.assignedToId || users[0]?.id || "");
  const [priority, setPriority] = useState(task.priority || "normal");
  const [categoryId, setCategoryId] = useState(task.categoryId || "");
  const [locationId, setLocationId] = useState(task.locationId || "");
  const [imageData, setImageData] = useState(task.imageData || null);
  const [moreImages, setMoreImages] = useState(task.moreImages || []);
  const [annotating, setAnnotating] = useState(false);

  const locationGroups = Object.entries(
    (locations || []).reduce((acc, loc) => {
      const g = loc.group || "אחר";
      (acc[g] = acc[g] || []).push(loc);
      return acc;
    }, {})
  );

  function submit() {
    if (!title.trim()) return;
    const loc = (locations || []).find((l) => l.id === locationId);
    onSubmit({
      id: task.id,
      title: title.trim(),
      description,
      assignedToId,
      priority,
      categoryId,
      locationId,
      location: loc ? loc.name : "",
      imageData,
      moreImages: imageData ? moreImages : [],
    });
  }

  const originalAssignee = users.find((u) => u.id === task.assignedToId);
  const changedAssignee = assignedToId !== task.assignedToId;

  return (
    <ShelfTag accent={C.accent} style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="wh-display font-bold text-sm" style={{ color: C.ink }}>עריכת משימה</div>

      <input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder="כותרת"
        className="p-2 rounded-2xl border"
        style={{ borderColor: C.kraftDark }}
        autoFocus
      />
      <textarea
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        placeholder="פירוט"
        className="p-2 rounded-2xl border"
        style={{ borderColor: C.kraftDark }}
        rows={2}
      />

      <div>
        <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>קטגוריה</label>
        <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
          <option value="">ללא קטגוריה</option>
          {(taskCategories || []).map((c) => (
            <option key={c.id} value={c.id}>{c.icon || "📋"} {c.name}</option>
          ))}
        </select>
      </div>

      <div>
        <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>שיוך לעובד</label>
        <select value={assignedToId} onChange={(e) => setAssignedToId(e.target.value)} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
          {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
        {changedAssignee && (
          <p className="text-xs mt-1" style={{ color: C.accent }}>
            העברה מ{originalAssignee?.name || "לא משויך"} — תישלח לו התראה על המשימה.
          </p>
        )}
      </div>

      <div>
        <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>מקום</label>
        <select value={locationId} onChange={(e) => setLocationId(e.target.value)} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
          <option value="">ללא מקום</option>
          {locationGroups.map(([g, items]) => (
            <optgroup key={g} label={g}>
              {items.map((loc) => (
                <option key={loc.id} value={loc.id}>{loc.name}</option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>

      <select value={priority} onChange={(e) => setPriority(e.target.value)} className="p-2 rounded-2xl border" style={{ borderColor: C.kraftDark }}>
        <option value="low">עדיפות נמוכה</option>
        <option value="normal">עדיפות רגילה</option>
        <option value="urgent">עדיפות דחופה</option>
      </select>

      <div>
        <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>תמונה</label>
        {imageData ? (
          <div className="flex flex-col gap-2">
            <img src={imageData} alt="" onClick={() => openImage(imageData)} className="rounded-2xl" style={{ maxHeight: 140, maxWidth: "100%", objectFit: "cover", cursor: "zoom-in" }} />
            <div className="flex gap-2 flex-wrap">
              <button onClick={() => setAnnotating(true)} className="flex-1 text-center py-2 rounded-2xl font-bold text-sm" style={{ background: C.accent, color: "#fff" }}>
                ✏️ סמן / צייר
              </button>
              <label className="flex-1 text-center py-2 rounded-2xl font-bold text-sm cursor-pointer" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                🖼️ החלף מהגלריה
                <input type="file" accept="image/*" style={{ display: "none" }} onChange={async (e) => { const f = e.target.files?.[0]; if (f) { try { setImageData(await uploadPickedImage(f)); } catch (err) {} } e.target.value = ""; }} />
              </label>
              <button onClick={() => { if (moreImages.length) { setImageData(moreImages[0]); setMoreImages(moreImages.slice(1)); } else setImageData(null); }} className="px-4 py-2 rounded-2xl font-bold text-sm" style={{ background: C.stamp, color: "#fff" }}>🗑️ הסר</button>
            </div>
            <ExtraImagesStrip images={moreImages} onRemove={(i) => setMoreImages((prev) => prev.filter((_, j) => j !== i))} />
          </div>
        ) : (
          <div className="flex gap-2">
            <label className="flex-1 block text-center py-2 rounded-2xl font-bold text-sm cursor-pointer" style={{ background: C.kraft, color: C.ink, border: `1px dashed ${C.kraftDark}` }}>
              🖼️ מהגלריה
              <input type="file" accept="image/*" style={{ display: "none" }} onChange={async (e) => { const f = e.target.files?.[0]; if (f) { try { setImageData(await uploadPickedImage(f)); } catch (err) {} } e.target.value = ""; }} />
            </label>
            <label className="flex-1 block text-center py-2 rounded-2xl font-bold text-sm cursor-pointer" style={{ background: C.kraft, color: C.ink, border: `1px dashed ${C.kraftDark}` }}>
              📷 מצלמה
              <input type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={async (e) => { const f = e.target.files?.[0]; if (f) { try { setImageData(await uploadPickedImage(f)); } catch (err) {} } e.target.value = ""; }} />
            </label>
          </div>
        )}
      </div>
      {annotating && imageData && (
        <ImageAnnotator src={imageData} onSave={async (d) => { setImageData(await uploadDataUrlImage(d)); setAnnotating(false); }} onCancel={() => setAnnotating(false)} />
      )}

      <div className="flex gap-2">
        <button onClick={submit} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.sage, color: "#fff" }}>
          שמור שינויים
        </button>
        <button onClick={onCancel} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.kraft, color: C.ink }}>
          ביטול
        </button>
      </div>
    </ShelfTag>
  );
}

function NewTaskForm({ users, onSubmit, onCancel, locations, taskCategories, lockedLocationLabel, initialFiles, initialText }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState(initialText || "");
  const [assignedToId, setAssignedToId] = useState(users[0]?.id || "");
  const [priority, setPriority] = useState("normal");
  const [categoryId, setCategoryId] = useState("");
  const [locationId, setLocationId] = useState("");
  const [imageData, setImageData] = useState(null);
  const [moreImages, setMoreImages] = useState([]);   // extra photos beyond the main one
  const [annotating, setAnnotating] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [remindDate, setRemindDate] = useState("");
  const [remindTime, setRemindTime] = useState("09:00");
  const [notifyNow, setNotifyNow] = useState(false);

  // Upload several files: the first fills the main photo (if empty), the rest go to the extras.
  async function addFiles(files, replaceMain) {
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length) return;
    setImageBusy(true);
    try {
      const urls = [];
      for (const f of list) {
        try { urls.push(await uploadPickedImage(f)); } catch (err) { console.error(err); }
      }
      if (!urls.length) return;
      let main = replaceMain ? null : imageData;
      if (!main) main = urls.shift();
      setImageData(main);
      if (urls.length) setMoreImages((prev) => [...prev, ...urls]);
    } finally {
      setImageBusy(false);
    }
  }

  async function handleImage(e) {
    const files = e.target.files;
    // A single pick replaces the main photo (old behaviour); picking several adds them all.
    await addFiles(files, files && files.length === 1);
    e.target.value = "";
  }

  // Images shared into the app from the phone's share menu.
  const sharedDoneRef = useRef(false);
  useEffect(() => {
    if (sharedDoneRef.current || !initialFiles || !initialFiles.length) return;
    sharedDoneRef.current = true;
    addFiles(initialFiles, false);
  }, [initialFiles]);

  return (
    <ShelfTag accent={C.mustard} style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 10 }}>
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="כותרת" className="p-2 rounded-2xl border" style={{ borderColor: C.kraftDark }} autoFocus />
      <textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="פירוט (אופציונלי)" className="p-2 rounded-2xl border" style={{ borderColor: C.kraftDark }} rows={2} />
      {lockedLocationLabel ? (
        <div className="p-2 rounded-2xl text-sm font-bold" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
          📍 {lockedLocationLabel}
        </div>
      ) : (
        <>
          <LocationPicker locations={locations} value={locationId} onChange={setLocationId} />
          {locationId && (() => {
            const loc = (locations || []).find((l) => l.id === locationId);
            return loc?.imageData ? (
              <img src={loc.imageData} alt="" onClick={() => openImage(loc.imageData)} className="rounded-2xl" style={{ maxHeight: 100, cursor: "zoom-in" }} />
            ) : null;
          })()}
        </>
      )}
      <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className="p-2 rounded-2xl border" style={{ borderColor: C.kraftDark }}>
        <option value="">בחר קטגוריה (אופציונלי)</option>
        {(taskCategories || []).map((c) => (
          <option key={c.id} value={c.id}>{c.icon || "📋"} {c.name}</option>
        ))}
      </select>
      <select value={assignedToId} onChange={(e) => setAssignedToId(e.target.value)} className="p-2 rounded-2xl border" style={{ borderColor: C.kraftDark }}>
        {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
      </select>
      <select value={priority} onChange={(e) => setPriority(e.target.value)} className="p-2 rounded-2xl border" style={{ borderColor: C.kraftDark }}>
        <option value="low">עדיפות נמוכה</option>
        <option value="normal">עדיפות רגילה</option>
        <option value="urgent">עדיפות דחופה</option>
      </select>

      <div>
        <div className="flex gap-2 flex-wrap">
          <label className="inline-block px-3 py-2 rounded-full text-sm font-bold cursor-pointer" style={{ background: C.paper, border: `1.5px solid ${C.kraftDark}`, color: C.ink }}>
            🖼️ {imageData ? "החלף / הוסף מהגלריה" : "מהגלריה"}
            <input type="file" accept="image/*" multiple onChange={handleImage} className="hidden" />
          </label>
          <label className="inline-block px-3 py-2 rounded-full text-sm font-bold cursor-pointer" style={{ background: C.paper, border: `1.5px solid ${C.kraftDark}`, color: C.ink }}>
            📷 מצלמה
            <input type="file" accept="image/*" capture="environment" onChange={handleImage} className="hidden" />
          </label>
          {imageData && (
            <button onClick={() => setAnnotating(true)} className="inline-block px-3 py-2 rounded-full text-sm font-bold" style={{ background: C.accent, color: "#fff" }}>
              ✏️ סמן / צייר
            </button>
          )}
        </div>
        {imageBusy && <p className="text-xs mt-1" style={{ color: C.steel }}>טוען תמונה...</p>}
        {imageData && (
          <div className="mt-2 relative inline-block">
            <img src={imageData} alt="" onClick={() => openImage(imageData)} className="rounded-2xl" style={{ maxHeight: 140, maxWidth: "100%", cursor: "zoom-in" }} />
            <button
              onClick={() => { if (moreImages.length) { setImageData(moreImages[0]); setMoreImages(moreImages.slice(1)); } else setImageData(null); }}
              className="absolute -top-2 -left-2 w-6 h-6 rounded-full font-bold text-xs"
              style={{ background: C.stamp, color: "#fff" }}
            >
              ✕
            </button>
          </div>
        )}
        <ExtraImagesStrip images={moreImages} onRemove={(i) => setMoreImages((prev) => prev.filter((_, j) => j !== i))} />
        {annotating && imageData && (
          <ImageAnnotator src={imageData} onSave={async (d) => { setImageData(await uploadDataUrlImage(d)); setAnnotating(false); }} onCancel={() => setAnnotating(false)} />
        )}
      </div>

      <div style={{ borderTop: `1px solid ${C.kraftDark}`, paddingTop: 10 }}>
        <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>
          ⏰ תזכורת / משימה עתידית (אופציונלי)
        </label>
        <div className="flex gap-2">
          <input
            type="date"
            value={remindDate}
            onChange={(e) => setRemindDate(e.target.value)}
            className="flex-1 p-2 rounded-2xl border text-sm"
            style={{ borderColor: C.kraftDark }}
          />
          <input
            type="time"
            value={remindTime}
            onChange={(e) => setRemindTime(e.target.value)}
            className="p-2 rounded-2xl border text-sm"
            style={{ borderColor: C.kraftDark, width: 110 }}
          />
        </div>
        {remindDate && (
          <p className="text-xs mt-1" style={{ color: C.steel }}>
            ההתראה תישלח בתאריך ובשעה שנבחרו — לא עכשיו.
          </p>
        )}
      </div>

      <div style={{ borderTop: `1px solid ${C.kraftDark}`, paddingTop: 10 }}>
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" checked={notifyNow} onChange={(e) => setNotifyNow(e.target.checked)} style={{ width: 18, height: 18 }} />
          <span className="text-sm font-bold" style={{ color: C.ink }}>🔔 התרע לעובד עכשיו (מיידי)</span>
        </label>
        <p className="text-xs mt-1" style={{ color: C.steel }}>
          בלי סימון — לא תישלח התראה כרגע. אם קבעת תזכורת למעלה, ההתראה תישלח בזמן שנקבע.
        </p>
      </div>

      <div className="flex gap-2">
        <button
          onClick={() => {
            if (imageBusy) return;
            if (!title.trim()) return;
            if (lockedLocationLabel) {
              onSubmit({ title, description, assignedToId, priority, categoryId, location: lockedLocationLabel, locationId: "", imageData, moreImages: imageData ? moreImages : [], followUpAt: combineDateTime(remindDate, remindTime), notifyNow });
              return;
            }
            const loc = (locations || []).find((l) => l.id === locationId);
            const locationLabel = loc ? `${loc.group || "אחר"} · ${loc.name}` : "";
            onSubmit({ title, description, assignedToId, priority, categoryId, location: locationLabel, locationId, imageData, moreImages: imageData ? moreImages : [], followUpAt: combineDateTime(remindDate, remindTime), notifyNow });
          }}
          className="flex-1 py-2 rounded-2xl font-bold"
          style={{ background: C.brand, color: "#fff" }}
        >
          צור משימה
        </button>
        <button onClick={onCancel} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.kraft, color: C.ink }}>
          ביטול
        </button>
      </div>
    </ShelfTag>
  );
}

/* ---------- Admin Tab ---------- */
function AdminTab({ users, updateUserProfile, deleteUserProfile, currentUser, products, persistProducts, settings, persistSettings, showToast, menuItems, persistMenuItems, weeklyMenu, persistWeeklyMenu, reminders, persistReminders, stockLog, locations, persistLocations, deleteLocationById, dishTypes, persistDishTypes, taskCategories, persistTaskCategories, orderRequests, persistOrderRequests, notifyUser, unitRequests, persistUnitRequests, logStockChange, initialSection, onSectionConsumed, tasks, persistTasks, orderHistory, unitTemplates, persistUnitTemplates, personalPurchases, persistPersonalPurchases, focusRequestId, onFocusRequestConsumed }) {
  const [section, setSection] = useState(initialSection || "products");

  // A notification can deep-link straight into a specific admin screen. Sync whenever
  // the requested section changes, and clear the parent flag on the next tick so the
  // section state is committed first (avoids landing on the default "products").
  useEffect(() => {
    if (!initialSection) return;
    setSection(initialSection);
    const id = setTimeout(() => onSectionConsumed && onSectionConsumed(), 0);
    return () => clearTimeout(id);
  }, [initialSection]);
  const [showNav, setShowNav] = useState(false);

  const pendingCount = (orderRequests || []).filter((r) => r.status === "pending").length;

  const allSections = [
    ["orderrequests", "בקשות הזמנה"],
    ["unitrequests", "בקשות מהמחסן"],
    ["reqhistory", "היסטוריית בקשות"],
    ["recovery", "🛟 סל שחזור"],
    ["products", "מוצרים"],
    ["users", "עובדים"],
    ["menu", "תפריט"],
    ["dishtypes", "סוגי מנות"],
    ["taskcats", "קטגוריות משימות"],
    ["locations", "מקומות"],
    ["reminders", "תזכורות"],
    ["analytics", "ניתוח"],
    ["personal", "קניות פרטיות"],
    ["settings", "הגדרות וספקים"],
    ["phone", "☎️ קו טלפוני"],
    ["backup", "גיבוי ושחזור"],
  ];
  // A supervisor only sees the admin screens the manager granted them.
  const sections = allSections.filter(([id]) => canSeeAdminSection(currentUser, id));

  // If the current section became unavailable, fall back to the first allowed one.
  useEffect(() => {
    if (sections.length > 0 && !sections.some(([id]) => id === section)) {
      setSection(sections[0][0]);
    }
  }, [sections.length, section]);

  if (sections.length === 0) {
    return <p className="text-sm text-center py-8" style={{ color: C.steel }}>אין לך הרשאות למסכי ניהול.</p>;
  }

  return (
    <div>
      <button
        onClick={() => setShowNav(true)}
        className="flex items-center gap-2 mb-4 px-3 py-2 rounded-2xl font-bold text-sm"
        style={{ background: C.brand, color: "#fff" }}
      >
        ☰ {sections.find(([v]) => v === section)?.[1]}
      </button>

      {showNav && (
        <>
          <div className="fixed inset-0 z-40" style={{ background: "rgba(35,31,61,0.4)" }} onClick={() => setShowNav(false)} />
          <div
            className="fixed top-0 right-0 bottom-0 z-50 flex flex-col wh-body"
            style={{ width: "72%", maxWidth: 280, background: C.paper, boxShadow: "-8px 0 24px rgba(35,31,61,0.25)", borderRadius: "24px 0 0 24px" }}
          >
            <div className="p-4" style={{ background: `linear-gradient(135deg, ${C.accent}, ${C.accent2})`, borderRadius: "24px 0 0 0" }}>
              <div className="wh-display font-black text-lg" style={{ color: "#fff" }}>ניהול</div>
            </div>
            <div className="flex flex-col p-3 gap-2 flex-1 overflow-y-auto">
              {sections.map(([val, label]) => (
                <button
                  key={val}
                  onClick={() => { setSection(val); setShowNav(false); }}
                  className="flex items-center justify-between text-right px-4 py-3 rounded-2xl wh-display text-sm font-bold"
                  style={{ background: section === val ? C.ink : "transparent", color: section === val ? "#fff" : C.ink }}
                >
                  <span>{label}</span>
                  {val === "orderrequests" && pendingCount > 0 && (
                    <span className="rounded-full text-[10px] px-1.5 py-0.5 font-bold" style={{ background: C.stamp, color: "#fff" }}>
                      {pendingCount}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      {section === "products" && (
        <ProductsAdmin products={products} persistProducts={persistProducts} showToast={showToast} settings={settings} persistSettings={persistSettings} />
      )}
      {section === "users" && (
        <UsersAdmin users={users} updateUserProfile={updateUserProfile} deleteUserProfile={deleteUserProfile} showToast={showToast} currentUser={currentUser} settings={settings} persistSettings={persistSettings} taskCategories={taskCategories} />
      )}
      {section === "menu" && <LostDishTypesRepair dishTypes={dishTypes} persistDishTypes={persistDishTypes} menuItems={menuItems} persistMenuItems={persistMenuItems} weeklyMenu={weeklyMenu} persistWeeklyMenu={persistWeeklyMenu} showToast={showToast} />}
      {section === "menu" && (
        <MenuAdmin menuItems={menuItems} persistMenuItems={persistMenuItems} products={products} persistProducts={persistProducts} showToast={showToast} weeklyMenu={weeklyMenu} persistWeeklyMenu={persistWeeklyMenu} dishTypes={dishTypes} />
      )}
      {section === "dishtypes" && (
        <>
          <LostDishTypesRepair dishTypes={dishTypes} persistDishTypes={persistDishTypes} menuItems={menuItems} persistMenuItems={persistMenuItems} weeklyMenu={weeklyMenu} persistWeeklyMenu={persistWeeklyMenu} showToast={showToast} />
          <DishTypesMerge dishTypes={dishTypes} persistDishTypes={persistDishTypes} menuItems={menuItems} persistMenuItems={persistMenuItems} weeklyMenu={weeklyMenu} persistWeeklyMenu={persistWeeklyMenu} showToast={showToast} />
          <DishTypesAdmin dishTypes={dishTypes} persistDishTypes={persistDishTypes} showToast={showToast} menuItems={menuItems} persistMenuItems={persistMenuItems} weeklyMenu={weeklyMenu} persistWeeklyMenu={persistWeeklyMenu} />
        </>
      )}
      {section === "orderrequests" && (
        <OrderRequestsAdmin
          orderRequests={orderRequests}
          persistOrderRequests={persistOrderRequests}
          settings={settings}
          products={products}
          showToast={showToast}
          notifyUser={notifyUser}
          currentUser={currentUser}
        />
      )}
      {section === "unitrequests" && (
        <UnitRequestsAdmin
          focusRequestId={focusRequestId}
          onFocusRequestConsumed={onFocusRequestConsumed}
          unitRequests={unitRequests}
          persistUnitRequests={persistUnitRequests}
          products={products}
          persistProducts={persistProducts}
          logStockChange={logStockChange}
          currentUser={currentUser}
          showToast={showToast}
          notifyUser={notifyUser}
          unitTemplates={unitTemplates}
          persistUnitTemplates={persistUnitTemplates}
          users={users}
          settings={settings}
        />
      )}
      {section === "recovery" && (
        <RecoveryBin tasks={tasks} persistTasks={persistTasks} showToast={showToast} />
      )}
      {section === "reqhistory" && (
        <RequestsHistory orderRequests={orderRequests} unitRequests={unitRequests} settings={settings} />
      )}
      {section === "taskcats" && (
        <TaskCategoriesAdmin taskCategories={taskCategories} persistTaskCategories={persistTaskCategories} showToast={showToast} />
      )}
      {section === "locations" && (
        <LocationsAdmin locations={locations} persistLocations={persistLocations} deleteLocationById={deleteLocationById} showToast={showToast} />
      )}
      {section === "reminders" && (
        <RemindersAdmin reminders={reminders} persistReminders={persistReminders} products={products} users={users} showToast={showToast} />
      )}
      {section === "analytics" && (
        <AnalyticsAdmin products={products} stockLog={stockLog} tasks={tasks} orderHistory={orderHistory} unitRequests={unitRequests} users={users} />
      )}
      {section === "personal" && isManager(currentUser) && (
        <PersonalPurchasesAdmin
          products={products}
          personalPurchases={personalPurchases}
          persistPersonalPurchases={persistPersonalPurchases}
          currentUser={currentUser}
          users={users}
          showToast={showToast}
        />
      )}
      {section === "settings" && (
        <SuppliersAdmin settings={settings} persistSettings={persistSettings} showToast={showToast} />
      )}
      {section === "phone" && isManager(currentUser) && (
        <PhoneAdmin C={C} currentUser={currentUser} showToast={showToast} loadKey={loadKey} saveKey={saveKey} />
      )}
      {section === "backup" && isManager(currentUser) && (
        <BackupAdmin currentUser={currentUser} showToast={showToast} />
      )}
    </div>
  );
}

/* ---------- Backup & restore ----------
   Reads/writes every data key through the same loadKey/saveKey helpers the rest of
   the app uses, so it captures the real persisted state and will keep working
   unchanged after we namespace the keys per-organization. Manager-only.
   NOTE: user accounts and org membership live in the auth layer (Supabase profiles),
   not in kv_store, so they are NOT part of this backup and are unaffected by data changes. */
const BACKUP_KEYS = [
  [KEYS.products, "מוצרים"],
  [KEYS.tasks, "משימות"],
  [KEYS.settings, "הגדרות"],
  [KEYS.notifications, "התראות"],
  [KEYS.menuItems, "פריטי תפריט"],
  [KEYS.weeklyMenu, "תפריט שבועי"],
  [KEYS.reminders, "תזכורות"],
  [KEYS.stockLog, "יומן מלאי"],
  [KEYS.orderHistory, "היסטוריית הזמנות"],
  [KEYS.locations, "מקומות"],
  [KEYS.dishTypes, "סוגי מנות"],
  [KEYS.taskCategories, "קטגוריות משימות"],
  [KEYS.orderRequests, "בקשות הזמנה"],
  [KEYS.orderDrafts, "טיוטות הזמנה"],
  [KEYS.unitRequests, "בקשות מהמחסן"],
  [KEYS.unitTemplates, "תבניות מחסן"],
  [KEYS.personalPurchases, "קניות פרטיות"],
  [KEYS.repairShopping, "רשימת קניות לתיקונים"],
  [KEYS.messages, "צ'אט פנימי"],
  [KEYS.chatReads, "סימוני קריאה"],
];

function countOf(v) {
  if (Array.isArray(v)) return v.length;
  if (v && typeof v === "object") return Object.keys(v).length;
  return v == null ? 0 : 1;
}

function BackupAdmin({ currentUser, showToast }) {
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState(null);
  const [legacyInfo, setLegacyInfo] = useState(null);
  const fileRef = useRef(null);
  const importModeRef = useRef("replace"); // "merge" | "replace"

  async function handleExport() {
    setBusy(true);
    try {
      const data = {};
      const counts = [];
      for (const [key, label] of BACKUP_KEYS) {
        const v = await loadKey(key, null);
        data[key] = v;
        counts.push([label, countOf(v)]);
      }
      const payload = {
        __format: "wh-mosad-backup",
        __version: 1,
        orgId: currentUser?.orgId || null,
        exportedAt: new Date().toISOString(),
        data,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const tag = (currentUser?.orgId || "data").slice(0, 8);
      a.href = url;
      a.download = `gibuy-mosad-${tag}-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setSummary({ when: new Date().toLocaleString("he-IL"), counts });
      showToast && showToast("הגיבוי נוצר והורד ✓");
    } catch (e) {
      console.error("export failed", e);
      showToast && showToast("שגיאה ביצירת הגיבוי");
    } finally {
      setBusy(false);
    }
  }

  async function handleImportFile(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = ""; // let the same file be picked again later
    if (!file) return;

    let payload;
    try {
      payload = JSON.parse(await file.text());
    } catch (err) {
      showToast && showToast("הקובץ אינו קובץ גיבוי תקין");
      return;
    }
    if (!payload || payload.__format !== "wh-mosad-backup" || !payload.data) {
      showToast && showToast("זה לא קובץ גיבוי של האפליקציה");
      return;
    }

    const keys = Object.keys(payload.data);
    const when = payload.exportedAt ? new Date(payload.exportedAt).toLocaleString("he-IL") : "לא ידוע";
    if (importModeRef.current === "merge") {
      if (!window.confirm(`השלמה מגיבוי מתאריך ${when}.\n\nיתווספו רק פריטים שחסרים עכשיו. שום דבר קיים לא יימחק ולא ישתנה. להמשיך?`)) return;
      setBusy(true);
      try {
        const { total } = await mergeRestoreData(payload.data);
        if (total === 0) { showToast && showToast("לא נמצא מה להשלים – הכול כבר קיים"); setBusy(false); return; }
        showToast && showToast(`הושלמו ${total} פריטים מהגיבוי. טוען מחדש...`);
        setTimeout(() => window.location.reload(), 900);
      } catch (err) {
        console.error("merge restore failed", err);
        showToast && showToast("שגיאה בהשלמה מהגיבוי");
        setBusy(false);
      }
      return;
    }
    const ok1 = window.confirm(
      `שחזור גיבוי מתאריך ${when}.\n\nהפעולה תדרוס את כל הנתונים הנוכחיים ותחזיר את הנתונים מהקובץ (${keys.length} קטגוריות).\n\nלא ניתן לבטל. להמשיך?`
    );
    if (!ok1) return;
    const ok2 = window.confirm("אישור אחרון — הנתונים הנוכחיים יימחקו ויוחלפו בגיבוי. להמשיך?");
    if (!ok2) return;

    setBusy(true);
    try {
      for (const key of keys) {
        if (payload.data[key] === undefined) continue;
        await saveKey(key, payload.data[key]);
      }
      showToast && showToast("השחזור הושלם. טוען מחדש...");
      setTimeout(() => window.location.reload(), 900);
    } catch (err) {
      console.error("restore failed", err);
      showToast && showToast("שגיאה בשחזור");
      setBusy(false);
    }
  }

  // One-time: pull the old, un-separated data (written before the per-org fix)
  // into THIS organization. Run once, from the org that owns the data.
  async function checkLegacy() {
    setBusy(true);
    try {
      const counts = [];
      let total = 0;
      for (const [key, label] of BACKUP_KEYS) {
        const v = await loadLegacyRaw(key);
        const n = countOf(v);
        total += n;
        if (n > 0) counts.push([label, n]);
      }
      setLegacyInfo({ counts, total });
      if (total === 0) showToast && showToast("לא נמצאו נתונים ישנים להעברה");
    } catch (e) {
      console.error("legacy check failed", e);
      showToast && showToast("שגיאה בבדיקה");
    } finally {
      setBusy(false);
    }
  }

  async function handleMigrateLegacy() {
    const ok1 = window.confirm(
      "העברת הנתונים הישנים (הלא-מופרדים) אל המוסד הנוכחי.\n\nהרץ פעם אחת בלבד, ומהמוסד שאליו הנתונים שייכים. הפעולה תדרוס את נתוני המוסד הנוכחי בנתונים הישנים.\n\nלהמשיך?"
    );
    if (!ok1) return;
    setBusy(true);
    try {
      let moved = 0;
      for (const [key] of BACKUP_KEYS) {
        const v = await loadLegacyRaw(key);
        if (v !== undefined) {
          await saveKey(key, v);
          moved++;
        }
      }
      showToast && showToast(`הועברו ${moved} קטגוריות. טוען מחדש...`);
      setTimeout(() => window.location.reload(), 900);
    } catch (e) {
      console.error("migration failed", e);
      showToast && showToast("שגיאה בהעברה");
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h2 className="wh-display font-black text-lg" style={{ color: C.ink }}>גיבוי ושחזור נתונים</h2>
        <p className="text-sm mt-1" style={{ color: C.steel }}>
          כאן ניתן להוריד עותק מלא של כל נתוני האפליקציה לקובץ, ולשחזר אותו במקרה הצורך.
          מומלץ ליצור גיבוי לפני כל שינוי משמעותי.
        </p>
      </div>

      {/* Export */}
      <div className="rounded-2xl p-4" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
        <div className="font-bold text-sm mb-1" style={{ color: C.ink }}>הורדת גיבוי</div>
        <p className="text-xs mb-3" style={{ color: C.steel }}>
          יורד קובץ <span dir="ltr">JSON</span> עם כל הנתונים. שמור אותו במקום בטוח (למשל במייל לעצמך או ב-Drive).
        </p>
        <button
          onClick={handleExport}
          disabled={busy}
          className="w-full py-3 rounded-2xl font-bold text-sm"
          style={{ background: C.accent, color: "#fff", opacity: busy ? 0.6 : 1 }}
        >
          {busy ? "רגע..." : "צור גיבוי והורד"}
        </button>

        {summary && (
          <div className="mt-3 rounded-xl p-3 text-xs" style={{ background: C.paper, color: C.steel }}>
            <div className="font-bold mb-1" style={{ color: C.ink }}>גיבוי אחרון: {summary.when}</div>
            {summary.counts.map(([label, n]) => (
              <div key={label} className="flex justify-between py-0.5">
                <span>{label}</span>
                <span dir="ltr">{n}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* One-time migration of legacy (un-separated) data */}
      <div className="rounded-2xl p-4" style={{ background: C.kraft, border: `1px solid ${C.mustard}` }}>
        <div className="font-bold text-sm mb-1" style={{ color: C.ink }}>העברת נתונים קיימים למוסד זה</div>
        <p className="text-xs mb-3" style={{ color: C.steel }}>
          חד-פעמי. אם לפני העדכון הנתונים לא היו מופרדים בין מוסדות, לחץ כאן כדי לשייך את הנתונים הקיימים למוסד הזה.
          הרץ פעם אחת בלבד, מהמוסד שאליו הנתונים שייכים.
        </p>
        <button
          onClick={checkLegacy}
          disabled={busy}
          className="w-full py-2.5 rounded-2xl font-bold text-sm mb-2"
          style={{ background: "transparent", color: C.ink, border: `1.5px solid ${C.mustard}`, opacity: busy ? 0.6 : 1 }}
        >
          בדוק אילו נתונים קיימים
        </button>

        {legacyInfo && (
          <div className="rounded-xl p-3 text-xs mb-2" style={{ background: C.paper, color: C.steel }}>
            {legacyInfo.total === 0 ? (
              <div>לא נמצאו נתונים ישנים להעברה.</div>
            ) : (
              <>
                <div className="font-bold mb-1" style={{ color: C.ink }}>נמצאו נתונים להעברה:</div>
                {legacyInfo.counts.map(([label, n]) => (
                  <div key={label} className="flex justify-between py-0.5">
                    <span>{label}</span>
                    <span dir="ltr">{n}</span>
                  </div>
                ))}
              </>
            )}
          </div>
        )}

        {legacyInfo && legacyInfo.total > 0 && (
          <button
            onClick={handleMigrateLegacy}
            disabled={busy}
            className="w-full py-3 rounded-2xl font-bold text-sm"
            style={{ background: C.mustard, color: C.ink, opacity: busy ? 0.6 : 1 }}
          >
            העבר את הנתונים האלה למוסד זה
          </button>
        )}
      </div>

      {/* Restore */}
      <div className="rounded-2xl p-4" style={{ background: C.kraft, border: `1px solid ${C.stamp}` }}>
        <div className="font-bold text-sm mb-1" style={{ color: C.stamp }}>שחזור מגיבוי</div>
        <p className="text-xs mb-3" style={{ color: C.steel }}>
          <b>השלמה</b> מוסיפה רק פריטים שחסרים עכשיו ולא נוגעת בקיים (פריט שמחקת בכוונה אחרי הגיבוי – יחזור). <b>שחזור מלא</b> ידרוס את כל הנתונים הנוכחיים.
        </p>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          onChange={handleImportFile}
          style={{ display: "none" }}
        />
        <button
          onClick={() => { importModeRef.current = "merge"; fileRef.current && fileRef.current.click(); }}
          disabled={busy}
          className="w-full py-3 mb-2 rounded-2xl font-bold text-sm"
          style={{ background: C.sage, color: "#fff", opacity: busy ? 0.6 : 1 }}
        >
          🧩 השלם מגיבוי – רק מה שחסר (לא מוחק כלום)
        </button>
        <button
          onClick={() => { importModeRef.current = "replace"; fileRef.current && fileRef.current.click(); }}
          disabled={busy}
          className="w-full py-3 rounded-2xl font-bold text-sm"
          style={{ background: "transparent", color: C.stamp, border: `1.5px solid ${C.stamp}`, opacity: busy ? 0.6 : 1 }}
        >
          שחזור מלא – דורס את הנתונים הנוכחיים
        </button>
      </div>

      <p className="text-[11px] leading-relaxed" style={{ color: C.steel }}>
        הערה: חשבונות המשתמשים והשיוך למוסד נשמרים בשכבת ההתחברות (לא בקובץ הזה), ולכן אינם מושפעים משינויי נתונים.
      </p>
    </div>
  );
}

/* Manager-only ledger of items taken from institutional stock for personal use,
   so they can be paid back. Does NOT touch inventory - it's a private tally. */
function PersonalPurchasesAdmin({ products, personalPurchases, persistPersonalPurchases, currentUser, users, showToast }) {
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");
  const [filterPerson, setFilterPerson] = useState("all");
  const [scanning, setScanning] = useState(false);

  const list = Array.isArray(personalPurchases) ? personalPurchases : [];

  // ברקוד: התאמה גם עם/בלי 0 מוביל (UPC-A מול EAN-13)
  const sameCode = (a, b) => {
    a = String(a || "").trim(); b = String(b || "").trim();
    if (!a || !b) return false;
    return a === b || "0" + a === b || a === "0" + b;
  };
  const findByCode = (code) => products.find((p) => sameCode(p.barcode, code));

  async function addByBarcode(code) {
    const product = findByCode(code);
    if (!product) {
      showToast(`ברקוד ${code} לא נמצא במלאי – חפש לפי שם`);
      setAdding(true);
      setSearch("");
      return;
    }
    // אם כבר יש לי רישום פתוח של אותו מוצר – מוסיפים כמות במקום שורה חדשה
    const existing = list.find((e) => !e.paid && e.productId === product.id && e.byId === currentUser.id);
    if (existing) {
      await persistPersonalPurchases(list.map((e) => (e.id === existing.id ? { ...e, qty: (Number(e.qty) || 1) + 1 } : e)));
      showToast(`${product.name} – כמות ${(Number(existing.qty) || 1) + 1}`);
    } else {
      await addItem(product);
      showToast(`נוסף: ${product.name}`);
    }
  }

  // Who has entries (so a manager can track their own separately from others).
  const buyers = Array.from(new Set(list.map((e) => e.byId))).map((id) => ({
    id,
    name: users.find((u) => u.id === id)?.name || "לא ידוע",
  }));

  const shown = filterPerson === "all" ? list : list.filter((e) => e.byId === filterPerson);
  const unpaid = shown.filter((e) => !e.paid);
  const paidTotal = shown.filter((e) => e.paid).reduce((s, e) => s + e.price * e.qty, 0);
  const unpaidTotal = unpaid.reduce((s, e) => s + e.price * e.qty, 0);

  async function addItem(product) {
    const entry = {
      id: genId(),
      productId: product.id,
      name: product.name,
      unit: product.unit,
      qty: 1,
      price: Number(product.price || 0),
      byId: currentUser.id,
      byName: currentUser.name,
      paid: false,
      takenAt: Date.now(),
    };
    await persistPersonalPurchases([entry, ...list]);
    setSearch("");
  }

  async function setQty(id, qty) {
    await persistPersonalPurchases(list.map((e) => (e.id === id ? { ...e, qty: Math.max(1, Number(qty) || 1) } : e)));
  }
  async function setPrice(id, price) {
    await persistPersonalPurchases(list.map((e) => (e.id === id ? { ...e, price: Math.max(0, Number(price) || 0) } : e)));
  }
  async function togglePaid(id) {
    await persistPersonalPurchases(list.map((e) => (e.id === id ? { ...e, paid: !e.paid, paidAt: !e.paid ? Date.now() : null } : e)));
  }
  async function remove(id) {
    await persistPersonalPurchases(list.filter((e) => e.id !== id));
  }
  async function markAllPaid() {
    if (!window.confirm("לסמן את כל הפריטים שלא שולמו כשולמו?")) return;
    await persistPersonalPurchases(list.map((e) => (shown.some((x) => x.id === e.id) && !e.paid ? { ...e, paid: true, paidAt: Date.now() } : e)));
    showToast("סומנו כשולמו");
  }

  const pickable = products
    .filter((p) => !search || (p.name || "").includes(search) || (p.barcode || "").includes(search.trim()))
    .slice(0, 30);

  const fmtDate = (ts) => new Date(ts).toLocaleString("he-IL", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" });

  return (
    <div>
      <h2 className="wh-display font-black text-lg mb-1" style={{ color: C.ink }}>קניות פרטיות</h2>
      <p className="text-xs mb-4" style={{ color: C.steel }}>
        פריטים שלקחת מהמלאי של המוסד לשימוש אישי, כדי לשלם עליהם בנפרד. זה רישום פרטי בלבד - הוא לא משנה את המלאי.
      </p>

      {buyers.length > 1 && (
        <select
          value={filterPerson}
          onChange={(e) => setFilterPerson(e.target.value)}
          className="w-full p-2 rounded-2xl border mb-3 text-sm"
          style={{ borderColor: C.kraftDark }}
        >
          <option value="all">כולם</option>
          {buyers.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
      )}

      {/* Totals */}
      <div className="grid grid-cols-2 gap-3 mb-4">
        <div className="rounded-2xl p-3 text-center" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, borderTop: `4px solid ${C.stamp}` }}>
          <div className="wh-display font-black" style={{ color: C.stamp, fontSize: 26 }}>₪{unpaidTotal.toFixed(0)}</div>
          <div className="text-xs" style={{ color: C.steel }}>חוב פתוח ({unpaid.length})</div>
        </div>
        <div className="rounded-2xl p-3 text-center" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, borderTop: `4px solid ${C.sage}` }}>
          <div className="wh-display font-black" style={{ color: C.sage, fontSize: 26 }}>₪{paidTotal.toFixed(0)}</div>
          <div className="text-xs" style={{ color: C.steel }}>שולם</div>
        </div>
      </div>

      <div className="flex gap-2 mb-3">
        <button
          onClick={() => setAdding((v) => !v)}
          className="flex-1 py-3 rounded-2xl font-bold"
          style={{ background: adding ? C.kraft : C.ink, color: adding ? C.brand : C.paper, border: adding ? `1px solid ${C.kraftDark}` : "none" }}
        >
          {adding ? "סגור" : "➕ הוסף מוצר שלקחתי"}
        </button>
        <button
          onClick={() => setScanning(true)}
          className="px-4 py-3 rounded-2xl font-bold"
          style={{ background: C.mustard, color: C.ink }}
          title="סריקת ברקוד"
        >
          📷 סרוק
        </button>
      </div>

      {scanning && (
        <BarcodeScanner
          onDetected={(code) => { setScanning(false); addByBarcode(code); }}
          onClose={() => setScanning(false)}
        />
      )}

      {adding && (
        <ShelfTag accent={C.accent} style={{ marginBottom: 12 }}>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              // סורק ברקוד חיצוני (מקלדת) שולח Enter בסוף
              if (e.key === "Enter" && /^\d{6,14}$/.test(search.trim())) { e.preventDefault(); addByBarcode(search.trim()); setSearch(""); }
            }}
            placeholder="חיפוש מוצר או ברקוד..."
            className="w-full p-2 rounded-2xl border mb-2 text-sm"
            style={{ borderColor: C.kraftDark }}
            autoFocus
          />
          <div className="flex flex-col gap-1.5" style={{ maxHeight: 240, overflowY: "auto" }}>
            {pickable.map((p) => (
              <button
                key={p.id}
                onClick={() => addItem(p)}
                className="flex justify-between items-center p-2.5 rounded-2xl text-right"
                style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}
              >
                <div>
                  <div className="text-sm font-bold" style={{ color: C.ink }}>{p.name}</div>
                  <div className="text-xs" style={{ color: C.steel }}>₪{Number(p.price || 0).toFixed(0)} ל{p.unit}</div>
                </div>
                <span className="text-lg font-bold" style={{ color: C.sage }}>+</span>
              </button>
            ))}
          </div>
        </ShelfTag>
      )}

      {unpaid.length > 0 && (
        <button onClick={markAllPaid} className="w-full py-2 rounded-2xl font-bold text-sm mb-3" style={{ background: C.sage, color: "#fff" }}>
          ✓ סמן הכל כשולם
        </button>
      )}

      <div className="flex flex-col gap-2">
        {shown.length === 0 && (
          <p className="text-sm text-center py-8" style={{ color: C.steel }}>אין עדיין רישומים</p>
        )}
        {shown.map((e) => (
          <ShelfTag key={e.id} accent={e.paid ? C.sage : C.stamp}>
            <div className="flex justify-between items-start mb-2">
              <div>
                <div className="font-bold text-sm" style={{ color: C.ink }}>
                  {e.name} {e.paid && <span style={{ color: C.sage }}>✓ שולם</span>}
                </div>
                <div className="text-xs" style={{ color: C.steel }}>
                  {fmtDate(e.takenAt)}{filterPerson === "all" && buyers.length > 1 ? ` · ${e.byName}` : ""}
                </div>
              </div>
              <button onClick={() => remove(e.id)} className="rounded-xl font-bold" style={{ background: C.stamp, color: "#fff", width: 28, height: 28 }}>✕</button>
            </div>
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1">
                <span className="text-xs" style={{ color: C.steel }}>כמות</span>
                <input type="number" value={e.qty} onChange={(ev) => setQty(e.id, ev.target.value)} className="w-14 text-center p-1.5 rounded-xl border" style={{ borderColor: C.kraftDark }} />
              </div>
              <div className="flex items-center gap-1">
                <span className="text-xs" style={{ color: C.steel }}>₪ ליח'</span>
                <input type="number" value={e.price} onChange={(ev) => setPrice(e.id, ev.target.value)} className="w-16 text-center p-1.5 rounded-xl border" style={{ borderColor: C.kraftDark }} />
              </div>
              <div className="flex-1 text-left font-bold" style={{ color: C.ink }}>
                ₪{(e.price * e.qty).toFixed(0)}
              </div>
            </div>
            <button
              onClick={() => togglePaid(e.id)}
              className="w-full mt-2 py-1.5 rounded-xl font-bold text-xs"
              style={{ background: e.paid ? C.kraft : C.sage, color: e.paid ? C.brand : C.kraft, border: e.paid ? `1px solid ${C.kraftDark}` : "none" }}
            >
              {e.paid ? "בטל סימון תשלום" : "✓ סמן כשולם"}
            </button>
          </ShelfTag>
        ))}
      </div>
    </div>
  );
}

function AnalyticsAdmin({ products, stockLog, tasks = [], orderHistory = [], unitRequests = [], users = [] }) {
  const [view, setView] = useState("overview"); // overview | stock | tasks | orders
  const [range, setRange] = useState(30); // days
  const [categoryFilter, setCategoryFilter] = useState("all");

  const cutoff = Date.now() - range * 24 * 60 * 60 * 1000;

  // ---- Task stats ----
  const openTasks = tasks.filter((t) => t.status !== "done");
  const doneTasks = tasks.filter((t) => t.status === "done");
  const doneInRange = doneTasks.filter((t) => (t.completedAt || t.createdAt || 0) >= cutoff);
  const overdueFollowups = tasks.filter((t) => t.followUpAt && t.followUpAt < Date.now() && t.status !== "done");
  const perWorker = {};
  tasks.forEach((t) => {
    const u = users.find((x) => x.id === t.assignedToId);
    const name = u?.name || "לא משויך";
    if (!perWorker[name]) perWorker[name] = { open: 0, done: 0 };
    if (t.status === "done") perWorker[name].done++;
    else perWorker[name].open++;
  });

  // ---- Order stats ----
  const ordersInRange = orderHistory.filter((o) => o.createdAt >= cutoff);
  const orderTotal = ordersInRange.reduce((sum, o) => sum + Number(o.total || 0), 0);
  const perSupplier = {};
  ordersInRange.forEach((o) => {
    const name = o.supplierName || "ספק כללי";
    if (!perSupplier[name]) perSupplier[name] = { count: 0, total: 0 };
    perSupplier[name].count++;
    perSupplier[name].total += Number(o.total || 0);
  });

  const fmtDate = (ts) => new Date(ts).toLocaleDateString("he-IL", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" });

  return (
    <div>
      <h2 className="wh-display font-black text-lg mb-3" style={{ color: C.ink }}>סיכום ונתונים</h2>

      <div className="flex gap-2 mb-3 overflow-x-auto pb-1">
        {[["overview", "כללי"], ["tasks", "משימות"], ["orders", "הזמנות"], ["stock", "צריכת מלאי"]].map(([id, label]) => (
          <button
            key={id}
            onClick={() => setView(id)}
            className="px-4 py-2 rounded-2xl text-sm font-bold whitespace-nowrap"
            style={{ background: view === id ? C.brand : C.kraft, color: view === id ? "#fff" : C.ink }}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="flex gap-2 mb-4">
        {[7, 30, 90].map((d) => (
          <button
            key={d}
            onClick={() => setRange(d)}
            className="flex-1 py-1.5 rounded-xl text-xs font-bold"
            style={{ background: range === d ? C.accent : C.kraft, color: range === d ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
          >
            {d} ימים
          </button>
        ))}
      </div>

      {view === "overview" && (
        <>
          <div className="grid grid-cols-2 gap-3 mb-4">
            <StatCard label="משימות פתוחות" value={openTasks.length} color={C.mustard} />
            <StatCard label={`הושלמו (${range} ימים)`} value={doneInRange.length} color={C.sage} />
            <StatCard label={`הזמנות (${range} ימים)`} value={ordersInRange.length} color={C.accent} />
            <StatCard label={`סכום הזמנות`} value={`₪${orderTotal.toFixed(0)}`} color={C.ink} />
          </div>
          {overdueFollowups.length > 0 && (
            <ShelfTag accent={C.stamp} style={{ marginBottom: 12 }}>
              <div className="font-bold text-sm" style={{ color: C.stamp }}>
                ⏰ {overdueFollowups.length} תזכורות המשך באיחור
              </div>
              <p className="text-xs" style={{ color: C.steel }}>משימות שקבעת להן בדיקת המשך והתאריך עבר.</p>
            </ShelfTag>
          )}
          <ShelfTag accent={C.steel}>
            <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>עומס לפי עובד</div>
            {Object.entries(perWorker).length === 0 ? (
              <p className="text-xs" style={{ color: C.steel }}>אין נתונים</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {Object.entries(perWorker).sort((a, b) => b[1].open - a[1].open).map(([name, s]) => (
                  <div key={name} className="flex justify-between text-sm">
                    <span style={{ color: C.ink }}>{name}</span>
                    <span style={{ color: C.steel }}>
                      <b style={{ color: C.mustard }}>{s.open}</b> פתוחות · <b style={{ color: C.sage }}>{s.done}</b> הושלמו
                    </span>
                  </div>
                ))}
              </div>
            )}
          </ShelfTag>
        </>
      )}

      {view === "tasks" && (
        <>
          <div className="grid grid-cols-3 gap-2 mb-4">
            <StatCard label="פתוחות" value={openTasks.length} color={C.mustard} small />
            <StatCard label="הושלמו" value={doneTasks.length} color={C.sage} small />
            <StatCard label="באיחור" value={overdueFollowups.length} color={C.stamp} small />
          </div>
          <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>
            הושלמו לאחרונה
          </div>
          <div className="flex flex-col gap-2">
            {doneTasks.sort((a, b) => (b.completedAt || b.createdAt || 0) - (a.completedAt || a.createdAt || 0)).slice(0, 20).map((t) => {
              const u = users.find((x) => x.id === t.assignedToId);
              return (
                <ShelfTag key={t.id} accent={C.sage}>
                  <div className="flex justify-between items-center">
                    <div>
                      <div className="font-bold text-sm" style={{ color: C.ink }}>{t.num ? `#${t.num} ` : ""}{t.title}</div>
                      <div className="text-xs" style={{ color: C.steel }}>{u?.name || "—"}</div>
                    </div>
                    <span className="text-xs" style={{ color: C.steel }}>
                      {t.completedAt ? fmtDate(t.completedAt) : ""}
                    </span>
                  </div>
                </ShelfTag>
              );
            })}
            {doneTasks.length === 0 && <p className="text-sm text-center py-6" style={{ color: C.steel }}>עדיין לא הושלמו משימות</p>}
          </div>
        </>
      )}

      {view === "orders" && (
        <>
          <div className="grid grid-cols-2 gap-3 mb-4">
            <StatCard label={`הזמנות (${range} ימים)`} value={ordersInRange.length} color={C.accent} />
            <StatCard label="סכום כולל" value={`₪${orderTotal.toFixed(0)}`} color={C.ink} />
          </div>

          {Object.keys(perSupplier).length > 0 && (
            <ShelfTag accent={C.accent} style={{ marginBottom: 12 }}>
              <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>לפי ספק</div>
              <div className="flex flex-col gap-1.5">
                {Object.entries(perSupplier).sort((a, b) => b[1].total - a[1].total).map(([name, s]) => (
                  <div key={name} className="flex justify-between text-sm">
                    <span style={{ color: C.ink }}>{name}</span>
                    <span style={{ color: C.steel }}>{s.count} הזמנות · ₪{s.total.toFixed(0)}</span>
                  </div>
                ))}
              </div>
            </ShelfTag>
          )}

          <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>הזמנות אחרונות</div>
          <div className="flex flex-col gap-2">
            {ordersInRange.length === 0 && (
              <ShelfTag accent={C.steel}>
                <p className="text-sm text-center" style={{ color: C.steel }}>
                  לא נשלחו הזמנות בטווח הזה.
                  <br />
                  <span className="text-xs">היסטוריית הזמנות נשמרת מרגע העדכון הזה והלאה.</span>
                </p>
              </ShelfTag>
            )}
            {ordersInRange.map((o) => (
              <details key={o.id}>
                <summary className="cursor-pointer">
                  <ShelfTag accent={channelMeta(o.channel).color} style={{ display: "inline-block", width: "100%" }}>
                    <div className="flex justify-between items-center">
                      <div>
                        <div className="font-bold text-sm" style={{ color: C.ink }}>
                          {channelMeta(o.channel).icon} {o.supplierName}
                        </div>
                        <div className="text-xs" style={{ color: C.steel }}>
                          {fmtDate(o.createdAt)} · {o.items?.length || 0} מוצרים
                          {o.by && ` · ${o.by}`}
                        </div>
                      </div>
                      <span className="font-bold text-sm" style={{ color: C.ink }}>₪{Number(o.total || 0).toFixed(0)}</span>
                    </div>
                  </ShelfTag>
                </summary>
                <div className="px-3 py-2 text-xs" style={{ color: C.steel }}>
                  {(o.items || []).map((it, i) => (
                    <div key={i} className="flex justify-between">
                      <span>{it.name}</span>
                      <span>{it.qty} {it.unit}</span>
                    </div>
                  ))}
                </div>
              </details>
            ))}
          </div>
        </>
      )}

      {view === "stock" && (
        <AnalyticsStock products={products} stockLog={stockLog} range={range} categoryFilter={categoryFilter} setCategoryFilter={setCategoryFilter} />
      )}
    </div>
  );
}

function StatCard({ label, value, color, small }) {
  return (
    <div className="rounded-2xl p-3 text-center" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, borderTop: `4px solid ${color}` }}>
      <div className="wh-display font-black" style={{ color, fontSize: small ? 22 : 28 }}>{value}</div>
      <div className="text-xs" style={{ color: C.steel }}>{label}</div>
    </div>
  );
}

function AnalyticsStock({ products, stockLog, range, categoryFilter, setCategoryFilter }) {
  const cutoff = Date.now() - range * 24 * 60 * 60 * 1000;
  const relevantLog = stockLog.filter((e) => e.timestamp >= cutoff);

  const perProduct = {};
  relevantLog.forEach((e) => {
    if (e.delta >= 0) return;
    if (!perProduct[e.productId]) perProduct[e.productId] = 0;
    perProduct[e.productId] += Math.abs(e.delta);
  });

  const rows = Object.entries(perProduct)
    .map(([pid, consumed]) => {
      const p = products.find((x) => x.id === pid);
      if (!p) return null;
      if (categoryFilter !== "all" && (p.category || "ללא קטגוריה") !== categoryFilter) return null;
      return { product: p, consumed };
    })
    .filter(Boolean)
    .sort((a, b) => b.consumed - a.consumed);

  const categories = Array.from(new Set(products.map((p) => p.category || "ללא קטגוריה")));
  const max = rows.length ? rows[0].consumed : 1;

  return (
    <>
      <select
        value={categoryFilter}
        onChange={(e) => setCategoryFilter(e.target.value)}
        className="p-2 rounded-2xl border w-full mb-3 text-sm"
        style={{ borderColor: C.kraftDark }}
      >
        <option value="all">כל הקטגוריות</option>
        {categories.map((c) => <option key={c} value={c}>{c}</option>)}
      </select>

      <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>המוצרים הכי נצרכים</div>
      {rows.length === 0 ? (
        <p className="text-sm text-center py-6" style={{ color: C.steel }}>אין תנועת מלאי בטווח הזה</p>
      ) : (
        <div className="flex flex-col gap-2">
          {rows.slice(0, 25).map(({ product, consumed }) => (
            <div key={product.id}>
              <div className="flex justify-between text-sm mb-0.5">
                <span style={{ color: C.ink }}>{product.name}</span>
                <span className="font-bold" style={{ color: C.ink }}>{consumed} {product.unit}</span>
              </div>
              <div className="rounded-full overflow-hidden" style={{ background: C.kraft, height: 8 }}>
                <div style={{ background: C.accent, height: "100%", width: `${(consumed / max) * 100}%` }} />
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function OldAnalyticsAdmin({ products, stockLog }) {
  const [range, setRange] = useState(30); // days
  const [categoryFilter, setCategoryFilter] = useState("all");

  const cutoff = Date.now() - range * 24 * 60 * 60 * 1000;
  const relevantLog = stockLog.filter((e) => e.timestamp >= cutoff);

  const perProduct = {};
  relevantLog.forEach((e) => {
    if (e.delta >= 0) return; // only count consumption (decreases)
    if (!perProduct[e.productId]) perProduct[e.productId] = 0;
    perProduct[e.productId] += Math.abs(e.delta);
  });

  let rows = Object.entries(perProduct)
    .map(([productId, consumed]) => {
      const product = products.find((p) => p.id === productId);
      if (!product) return null;
      return { product, consumed };
    })
    .filter(Boolean);

  if (categoryFilter !== "all") {
    rows = rows.filter((r) => (r.product.category || "ללא קטגוריה") === categoryFilter);
  }

  rows.sort((a, b) => b.consumed - a.consumed);
  const maxConsumed = rows.length > 0 ? rows[0].consumed : 1;
  const totalEvents = relevantLog.length;

  const categories = Array.from(new Set(products.map((p) => p.category || "ללא קטגוריה")));

  return (
    <div>
      <div className="flex gap-2 mb-3 overflow-x-auto pb-1">
        {[7, 30, 90].map((d) => (
          <button
            key={d}
            onClick={() => setRange(d)}
            className="px-3 py-2 rounded-2xl text-sm font-bold whitespace-nowrap"
            style={{ background: range === d ? C.brand : C.kraft, color: range === d ? "#fff" : C.ink }}
          >
            {d} ימים אחרונים
          </button>
        ))}
      </div>

      <div className="mb-4">
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="p-2 rounded-2xl border w-full text-sm"
          style={{ borderColor: C.kraftDark }}
        >
          <option value="all">כל הקטגוריות</option>
          {categories.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
      </div>

      {totalEvents === 0 ? (
        <ShelfTag accent={C.steel}>
          <p className="text-sm text-center" style={{ color: C.steel }}>
            עדיין אין מספיק היסטוריית שינויי מלאי בטווח הזה. ברגע שיתבצעו עדכוני כמות במסך המלאי, הנתונים כאן יתמלאו אוטומטית.
          </p>
        </ShelfTag>
      ) : rows.length === 0 ? (
        <ShelfTag accent={C.steel}>
          <p className="text-sm text-center" style={{ color: C.steel }}>אין ירידות במלאי בקטגוריה הזו בטווח שנבחר</p>
        </ShelfTag>
      ) : (
        <div className="flex flex-col gap-2">
          {rows.map(({ product, consumed }) => {
            const pct = Math.max(6, Math.round((consumed / maxConsumed) * 100));
            const col = categoryColor(product.category || "ללא קטגוריה");
            return (
              <ShelfTag key={product.id} accent={col}>
                <div className="flex justify-between items-center mb-2 text-sm">
                  <span className="font-bold" style={{ color: C.ink }}>{product.name}</span>
                  <span style={{ color: C.steel }}>{consumed} {product.unit} · ₪{(consumed * Number(product.price)).toFixed(0)}</span>
                </div>
                <div style={{ background: C.paper, borderRadius: 8, height: 10, overflow: "hidden" }}>
                  <div style={{ width: `${pct}%`, background: col, height: "100%" }} />
                </div>
              </ShelfTag>
            );
          })}
        </div>
      )}
    </div>
  );
}

function LocationsAdmin({ locations, persistLocations, deleteLocationById, showToast }) {
  const empty = { name: "", group: "", imageData: null };
  const [form, setForm] = useState(empty);
  const [editingId, setEditingId] = useState(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [search, setSearch] = useState("");
  const fileInputRef = useRef(null);
  const [importing, setImporting] = useState(false);

  async function handleImage(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImageBusy(true);
    try {
      const url = await uploadPickedImage(file);
      setForm((f) => ({ ...f, imageData: url }));
    } catch (err) {
      console.error(err);
    } finally {
      setImageBusy(false);
    }
  }

  function downloadTemplate() {
    const rows = [
      { "שם מקום/חדר": "חדר 101", "קבוצה/אזור": "קומה 1" },
      { "שם מקום/חדר": "מטבח בשרי", "קבוצה/אזור": "מטבחים" },
    ];
    const sheet = XLSX.utils.json_to_sheet(rows);
    sheet["!cols"] = [{ wch: 26 }, { wch: 22 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, "Locations");
    XLSX.writeFile(wb, "locations-template.xlsx");
  }

  function exportLocations() {
    const rows = locations.map((l) => ({ "שם מקום/חדר": l.name, "קבוצה/אזור": l.group || "" }));
    const sheet = XLSX.utils.json_to_sheet(rows.length ? rows : [{ "שם מקום/חדר": "", "קבוצה/אזור": "" }]);
    sheet["!cols"] = [{ wch: 26 }, { wch: 22 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, "Locations");
    XLSX.writeFile(wb, "locations-export.xlsx");
    showToast("הקובץ יורד עכשיו");
  }

  async function handleFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImporting(true);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array" });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
      const norm = (s) => String(s).trim().toLowerCase();
      function pick(row, keys) {
        for (const k of Object.keys(row)) {
          if (keys.includes(norm(k))) return row[k];
        }
        return "";
      }
      const imported = rows
        .map((row) => {
          const name = pick(row, ["name", "שם", "שם מקום", "שם מקום/חדר", "חדר"]);
          if (!name) return null;
          const group = String(pick(row, ["group", "קבוצה", "קבוצה/אזור", "אזור", "קומה"]) || "");
          return { name: String(name), group };
        })
        .filter(Boolean);

      if (imported.length === 0) {
        showToast("לא נמצאו שורות עם שם מקום תקין");
        return;
      }
      let next = [...locations];
      let added = 0, updated = 0;
      for (const item of imported) {
        const idx = next.findIndex((l) => String(l.name || "").trim().toLowerCase() === item.name.trim().toLowerCase());
        if (idx >= 0) {
          next[idx] = { ...next[idx], ...item };
          updated++;
        } else {
          next.push({ ...item, id: genId(), imageData: null });
          added++;
        }
      }
      await persistLocations(next);
      showToast(`נוספו ${added} מקומות, עודכנו ${updated}`);
    } catch (err) {
      console.error(err);
      showToast("שגיאה בקריאת הקובץ");
    } finally {
      setImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function save() {
    if (!form.name.trim()) return showToast("יש להזין שם מקום/חדר");
    let next;
    if (editingId) {
      next = locations.map((l) => (l.id === editingId ? { ...form, id: editingId } : l));
    } else {
      next = [...locations, { ...form, id: genId() }];
    }
    await persistLocations(next);
    setForm(empty);
    setEditingId(null);
    showToast("המקום נשמר");
  }

  async function remove(id) {
    await deleteLocationById(id);
  }

  const filtered = locations.filter((l) => !search || (l.name || "").includes(search) || (l.group || "").includes(search));
  const grouped = Object.entries(
    filtered.reduce((acc, l) => {
      const g = l.group || "אחר";
      (acc[g] = acc[g] || []).push(l);
      return acc;
    }, {})
  );

  return (
    <div>
      <div className="mb-4">
        <input ref={fileInputRef} type="file" accept=".xlsx,.xls,.csv" onChange={handleFile} className="hidden" />
        <div className="flex gap-2 mb-2">
          <button onClick={downloadTemplate} className="flex-1 py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
            📄 הורד תבנית ריקה
          </button>
          <button onClick={exportLocations} className="flex-1 py-2 rounded-2xl font-bold text-sm" style={{ background: C.accent, color: "#fff" }}>
            📤 ייצא רשימה קיימת
          </button>
        </div>
        <button
          onClick={() => fileInputRef.current?.click()}
          disabled={importing}
          className="w-full py-2 rounded-2xl font-bold text-sm"
          style={{ background: C.mustard, color: C.ink }}
        >
          {importing ? "מייבא..." : "📥 ייבוא מקומות מקובץ אקסל/CSV"}
        </button>
        <p className="text-xs mt-1 text-center" style={{ color: C.steel }}>
          עמודות: שם מקום/חדר, קבוצה/אזור. התאמה לפי שם מעדכנת מקום קיים במקום ליצור כפול.
        </p>
      </div>

      <ShelfTag accent={C.accent} style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 10 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>
          {editingId ? "עריכת מקום" : "הוספת מקום/חדר"}
        </div>
        <p className="text-xs" style={{ color: C.steel }}>
          כל מוסד שונה - הרשימה הזו שלך לגמרי, אפשר להוסיף, לערוך ולמחוק חדרים/מקומות כרצונך.
        </p>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>שם המקום/חדר</label>
          <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} placeholder="לדוגמה: חדר 105" />
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>קבוצה/אזור (לארגון ברשימה)</label>
          <input value={form.group} onChange={(e) => setForm({ ...form, group: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} placeholder="לדוגמה: קומה 1" />
        </div>
        <div>
          <label className="inline-block px-3 py-2 rounded-full text-sm font-bold cursor-pointer" style={{ background: C.paper, border: `1.5px solid ${C.kraftDark}`, color: C.ink }}>
            {imageBusy ? "טוען תמונה..." : form.imageData ? "📷 החלף תמונה" : "📷 צרף תמונה של המקום"}
            <input type="file" accept="image/*" capture="environment" onChange={handleImage} className="hidden" />
          </label>
          {form.imageData && (
            <div className="mt-2 relative inline-block">
              <img src={form.imageData} alt="" className="rounded-2xl" style={{ maxHeight: 140, maxWidth: "100%" }} />
              <button onClick={() => setForm({ ...form, imageData: null })} className="absolute -top-2 -left-2 w-6 h-6 rounded-full font-bold text-xs" style={{ background: C.stamp, color: "#fff" }}>✕</button>
            </div>
          )}
        </div>
        <div className="flex gap-2">
          <button onClick={save} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.brand, color: "#fff" }}>
            {editingId ? "שמור שינויים" : "הוסף מקום"}
          </button>
          {editingId && (
            <button onClick={() => { setForm(empty); setEditingId(null); }} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.kraft, color: C.ink }}>ביטול</button>
          )}
        </div>
      </ShelfTag>

      <input
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="חיפוש מקום..."
        className="p-2 rounded-2xl border w-full mb-3"
        style={{ borderColor: C.kraftDark, background: C.kraft }}
      />

      <div className="flex flex-col gap-4">
        {locations.length === 0 && (
          <p className="text-sm text-center py-4" style={{ color: C.steel }}>אין עדיין מקומות - הוסף למעלה</p>
        )}
        {grouped.map(([g, items]) => (
          <div key={g}>
            <div className="wh-display font-bold text-sm mb-2" style={{ color: C.steel }}>{g} ({items.length})</div>
            <div className="flex flex-col gap-2">
              {items.map((l) => (
                <div key={l.id} className="flex justify-between items-center p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
                  <div className="flex items-center gap-2">
                    {l.imageData && <img src={l.imageData} alt="" className="rounded-xl" style={{ width: 40, height: 40, objectFit: "cover" }} />}
                    <div className="font-bold text-sm" style={{ color: C.ink }}>{l.name}</div>
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => { setForm(l); setEditingId(l.id); }} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.kraft }}>ערוך</button>
                    <button onClick={() => remove(l.id)} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.stamp, color: "#fff" }}>מחק</button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function RemindersAdmin({ reminders, persistReminders, products, users, showToast }) {
  const empty = { title: "", productId: "", categoryId: "", assignedToId: users[0]?.id || "", scheduleType: "weekly", dayOfWeek: 0, date: "", active: true };
  const [form, setForm] = useState(empty);
  const [editingId, setEditingId] = useState(null);
  const categories = Array.from(new Set(products.map((p) => p.category).filter(Boolean)));

  async function save() {
    if (!form.title.trim() && !form.productId && !form.categoryId) return showToast("יש להזין כותרת, מוצר או קטגוריה");
    if (form.scheduleType === "date" && !form.date) return showToast("בחר תאריך לתזכורת");
    let next;
    if (editingId) {
      next = reminders.map((r) => (r.id === editingId ? { ...form, id: editingId, lastTriggeredDate: r.lastTriggeredDate } : r));
    } else {
      next = [...reminders, { ...form, id: genId(), lastTriggeredDate: null }];
    }
    await persistReminders(next);
    setForm(empty);
    setEditingId(null);
    showToast("התזכורת נשמרה");
  }

  async function remove(id) {
    await persistReminders(reminders.filter((r) => r.id !== id));
  }

  async function toggleActive(rem) {
    await persistReminders(reminders.map((r) => (r.id === rem.id ? { ...r, active: !r.active } : r)));
  }

  return (
    <div>
      <ShelfTag accent={C.accent2} style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 10 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>
          {editingId ? "עריכת תזכורת" : "תזכורת שבועית חדשה"}
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>מוצר לבדיקה (אופציונלי)</label>
          <select value={form.productId} onChange={(e) => setForm({ ...form, productId: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
            <option value="">— ללא מוצר ספציפי —</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>או קטגוריה שלמה (אופציונלי)</label>
          <select value={form.categoryId} onChange={(e) => setForm({ ...form, categoryId: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
            <option value="">— ללא קטגוריה —</option>
            {categories.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>כותרת/פירוט התזכורת</label>
          <input
            value={form.title}
            onChange={(e) => setForm({ ...form, title: e.target.value })}
            placeholder={form.productId ? "לדוגמה: לבדוק תוקף ולספור מלאי" : "לדוגמה: לבדוק מקפיא תחתון"}
            className="p-2 rounded-2xl border w-full"
            style={{ borderColor: C.kraftDark }}
          />
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>מתי להזכיר</label>
          <select value={form.scheduleType} onChange={(e) => setForm({ ...form, scheduleType: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
            <option value="weekly">כל שבוע ביום קבוע</option>
            <option value="date">בתאריך מסוים (חד־פעמי)</option>
          </select>
        </div>
        {form.scheduleType === "date" ? (
          <div>
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>תאריך</label>
            <input type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark, direction: "ltr" }} />
          </div>
        ) : (
          <div>
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>יום בשבוע לתזכורת</label>
            <select value={form.dayOfWeek} onChange={(e) => setForm({ ...form, dayOfWeek: Number(e.target.value) })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
              {WEEK_DAYS.map(([key, label], idx) => <option key={key} value={idx}>{label}</option>)}
            </select>
          </div>
        )}
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>שלח תזכורת לעובד</label>
          <select value={form.assignedToId} onChange={(e) => setForm({ ...form, assignedToId: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
            {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </div>
        <div className="flex gap-2">
          <button onClick={save} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.brand, color: "#fff" }}>
            {editingId ? "שמור שינויים" : "צור תזכורת"}
          </button>
          {editingId && (
            <button onClick={() => { setForm(empty); setEditingId(null); }} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.kraft, color: C.ink }}>
              ביטול
            </button>
          )}
        </div>
        <p className="text-xs" style={{ color: C.steel }}>
          התזכורת תיצור אוטומטית משימה ותשלח התראה לעובד בכל פעם שמישהו פותח את האפליקציה ביום הנבחר (או אחריו) ועוד לא נוצרה תזכורת השבוע.
        </p>
      </ShelfTag>

      <div className="flex flex-col gap-2">
        {reminders.length === 0 && (
          <p className="text-sm text-center py-4" style={{ color: C.steel }}>אין תזכורות עדיין</p>
        )}
        {reminders.map((r) => {
          const product = products.find((p) => p.id === r.productId);
          const assignee = users.find((u) => u.id === r.assignedToId);
          return (
            <div key={r.id} className="p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, opacity: r.active ? 1 : 0.5 }}>
              <div className="flex justify-between items-center">
                <div>
                  <div className="font-bold text-sm" style={{ color: C.ink }}>{product ? `בדוק ${product.name}` : r.categoryId ? `הזמנה: ${r.categoryId}` : r.title}</div>
                  <div className="text-xs" style={{ color: C.steel }}>
                    {r.scheduleType === "date" ? `בתאריך ${r.date}` : WEEK_DAYS[r.dayOfWeek]?.[1]} · {assignee ? assignee.name : "—"} {!r.active && "· מושהה"}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button onClick={() => toggleActive(r)} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.kraft }}>
                    {r.active ? "השהה" : "הפעל"}
                  </button>
                  <button onClick={() => { setForm({ scheduleType: "weekly", categoryId: "", date: "", ...r }); setEditingId(r.id); }} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.kraft }}>ערוך</button>
                  <button onClick={() => remove(r.id)} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.stamp, color: "#fff" }}>מחק</button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ---------- Backup "complete" (merge) restore ----------
   Fills in only what's missing: nothing that exists now is deleted or changed.
   - lists: items from the backup whose id isn't in the current list are added
   - objects (settings, weekly menu…): keys missing now are added, recursively
   - anything that already has a value keeps the current value */
function mergeBackupValue(current, incoming) {
  if (incoming === undefined || incoming === null) return { value: current, added: 0 };
  if (current === undefined || current === null) {
    const n = Array.isArray(incoming) ? incoming.length : 1;
    return { value: incoming, added: n };
  }
  if (Array.isArray(current) && Array.isArray(incoming)) {
    const idOf = (x) => (x && typeof x === "object" && x.id != null ? "id:" + x.id : "js:" + JSON.stringify(x));
    const have = new Set(current.map(idOf));
    const extra = incoming.filter((x) => !have.has(idOf(x)));
    return { value: extra.length ? [...current, ...extra] : current, added: extra.length };
  }
  if (typeof current === "object" && typeof incoming === "object" && !Array.isArray(current) && !Array.isArray(incoming)) {
    let added = 0;
    const out = { ...current };
    Object.keys(incoming).forEach((k) => {
      // A key that exists now with an empty value (e.g. a menu cell you cleared)
      // was emptied on purpose — leave it empty.
      if (Object.prototype.hasOwnProperty.call(current, k) && (current[k] === null || current[k] === "")) return;
      const r = mergeBackupValue(current[k], incoming[k]);
      if (r.added) { out[k] = r.value; added += r.added; }
    });
    return { value: added ? out : current, added };
  }
  return { value: current, added: 0 }; // different types / plain values: keep what's there now
}
async function mergeRestoreData(data) {
  let total = 0, cats = 0;
  for (const key of Object.keys(data || {})) {
    if (data[key] === undefined) continue;
    let cur = null;
    try { cur = await loadKey(key, null); } catch (e) {}
    const r = mergeBackupValue(cur, data[key]);
    if (r.added > 0) { await saveKey(key, r.value); total += r.added; cats++; }
  }
  return { total, cats };
}

/* ---------- Full-screen image viewer ----------
   openImage(src) from anywhere opens the photo full-screen. Tap the image to zoom,
   ✕ / tap outside / the phone's Back button closes it. */
function openImage(src) {
  if (!src) return;
  try { window.dispatchEvent(new CustomEvent("yb-open-image", { detail: src })); } catch (e) {}
}
function ImageLightbox() {
  const [src, setSrc] = useState(null);
  const [zoom, setZoom] = useState(false);
  const openRef = useRef(false);
  useEffect(() => {
    const onOpen = (e) => {
      setZoom(false);
      setSrc(e.detail);
      if (!openRef.current) {
        openRef.current = true;
        try { window.history.pushState({ ...(window.history.state || {}), ybImage: true }, ""); } catch (err) {}
      }
    };
    // Capture phase + stopImmediatePropagation: the Back press only closes the
    // viewer and doesn't reach the app's tab-navigation popstate handler.
    const onPop = (e) => {
      if (!openRef.current) return;
      e.stopImmediatePropagation();
      openRef.current = false;
      setSrc(null);
    };
    window.addEventListener("yb-open-image", onOpen);
    window.addEventListener("popstate", onPop, true);
    return () => {
      window.removeEventListener("yb-open-image", onOpen);
      window.removeEventListener("popstate", onPop, true);
    };
  }, []);
  function close() {
    if (openRef.current) { try { window.history.back(); } catch (e) { openRef.current = false; setSrc(null); } }
    else setSrc(null);
  }
  if (!src) return null;
  return (
    <div
      onClick={close}
      className="fixed inset-0 flex items-center justify-center"
      style={{ zIndex: 300, background: "rgba(5,8,16,0.94)", overflow: zoom ? "auto" : "hidden" }}
    >
      <img
        src={src}
        alt=""
        onClick={(e) => { e.stopPropagation(); setZoom((z) => !z); }}
        style={zoom
          ? { width: "200%", maxWidth: "none", height: "auto", cursor: "zoom-out" }
          : { maxWidth: "100%", maxHeight: "100%", objectFit: "contain", cursor: "zoom-in" }}
      />
      <button
        onClick={(e) => { e.stopPropagation(); close(); }}
        aria-label="סגור"
        className="fixed top-4 left-4 w-11 h-11 rounded-full text-xl font-bold"
        style={{ background: "rgba(255,255,255,0.18)", color: "#fff", zIndex: 301 }}
      >
        ✕
      </button>
      {!String(src).startsWith("data:") && <a
        href={src}
        target="_blank"
        rel="noreferrer"
        onClick={(e) => e.stopPropagation()}
        className="fixed bottom-6 left-1/2 px-4 py-2 rounded-2xl text-sm font-bold wh-body"
        style={{ transform: "translateX(-50%)", background: "rgba(255,255,255,0.18)", color: "#fff", zIndex: 301, textDecoration: "none" }}
      >
        פתח בגודל מקורי
      </a>}
    </div>
  );
}

/* ---------- Kiosk exit PIN ---------- */
function KioskPinModal({ pin, onSuccess, onCancel }) {
  const [val, setVal] = useState("");
  const [err, setErr] = useState(false);
  function submit() {
    if (val === String(pin)) { onSuccess(); }
    else { setErr(true); setVal(""); }
  }
  return (
    <div className="fixed inset-0 flex items-center justify-center wh-body" style={{ zIndex: 200, background: "rgba(10,15,30,0.6)" }} dir="rtl">
      <div className="w-full mx-6 p-5 rounded-3xl" style={{ maxWidth: 340, background: C.paper, boxShadow: "0 20px 50px rgba(0,0,0,0.35)" }}>
        <div className="wh-display font-black text-lg text-center mb-1" style={{ color: C.ink }}>🔒 יציאה ממצב קיוסק</div>
        <p className="text-sm text-center mb-3" style={{ color: C.steel }}>הקש את קוד היציאה</p>
        <input
          autoFocus
          type="password"
          inputMode="numeric"
          pattern="[0-9]*"
          value={val}
          onChange={(e) => { setVal(e.target.value.replace(/\D/g, "")); setErr(false); }}
          onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
          className="w-full p-3 rounded-2xl text-center text-2xl font-bold"
          style={{ letterSpacing: "0.4em", background: C.kraft, color: C.ink, border: `2px solid ${err ? C.stamp : C.kraftDark}` }}
        />
        {err && <div className="text-sm text-center mt-2 font-bold" style={{ color: C.stamp }}>קוד שגוי</div>}
        <div className="flex gap-2 mt-4">
          <button onClick={submit} className="flex-1 py-2.5 rounded-2xl font-bold" style={{ background: C.accent, color: "#fff" }}>אישור</button>
          <button onClick={onCancel} className="flex-1 py-2.5 rounded-2xl font-bold" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>ביטול</button>
        </div>
      </div>
    </div>
  );
}

function KioskPinEditor({ settings, persistSettings, showToast }) {
  const current = settings?.kioskPin ? String(settings.kioskPin) : "";
  const [val, setVal] = useState("");
  async function save() {
    if (!/^\d{4,8}$/.test(val)) return showToast("הקוד צריך להיות 4–8 ספרות");
    await persistSettings({ ...settings, kioskPin: val });
    setVal("");
    showToast("קוד היציאה מקיוסק נשמר ✓");
  }
  async function clear() {
    if (!window.confirm("לבטל את קוד היציאה? אחרי זה כל אחד יוכל לצאת ממצב קיוסק.")) return;
    await persistSettings({ ...settings, kioskPin: "" });
    showToast("קוד היציאה בוטל");
  }
  return (
    <div>
      <div className="text-xs mb-2 font-bold" style={{ color: current ? C.sage : C.steel }}>
        {current ? "✓ מוגדר קוד יציאה" : "לא מוגדר קוד – אפשר לצאת מקיוסק בלי קוד"}
      </div>
      <div className="flex gap-2">
        <input
          type="password"
          inputMode="numeric"
          pattern="[0-9]*"
          value={val}
          onChange={(e) => setVal(e.target.value.replace(/\D/g, "").slice(0, 8))}
          placeholder={current ? "קוד חדש (4–8 ספרות)" : "קוד (4–8 ספרות)"}
          className="flex-1 p-2 rounded-2xl border text-sm"
          style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }}
        />
        <button onClick={save} className="px-4 rounded-2xl font-bold text-sm" style={{ background: C.accent, color: "#fff" }}>שמור</button>
        {current && (
          <button onClick={clear} className="px-3 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.stamp, border: `1px solid ${C.kraftDark}` }}>בטל</button>
        )}
      </div>
    </div>
  );
}

function WelcomeTextEditor({ settings, persistSettings, showToast }) {
  const [text, setText] = useState(settings?.welcomeSubtitle || "ניהול חכם לישיבה");
  async function save() {
    const v = text.trim() || "ניהול חכם לישיבה";
    await persistSettings({ ...settings, welcomeSubtitle: v });
    try { localStorage.setItem("kitchen-welcome-subtitle", v); } catch (e) {}
    showToast("טקסט הפתיחה נשמר ✓");
  }
  return (
    <div className="flex gap-2">
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="לניהול ישיבת קרית מלאכי"
        className="flex-1 p-2 rounded-2xl border text-sm"
        style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }}
      />
      <button onClick={save} className="px-4 rounded-2xl font-bold text-sm" style={{ background: C.accent, color: "#fff" }}>
        שמור
      </button>
    </div>
  );
}

function UnitsEditor({ settings, persistSettings, showToast }) {
  const units = settings && Array.isArray(settings.units) && settings.units.length ? settings.units : DEFAULT_UNITS;
  const [newUnit, setNewUnit] = useState("");
  async function addUnit() {
    const v = newUnit.trim();
    if (!v) return;
    if (units.includes(v)) { setNewUnit(""); return showToast("היחידה כבר קיימת"); }
    await persistSettings({ ...settings, units: [...units, v] });
    setNewUnit("");
    showToast("נוספה יחידה ✓");
  }
  async function removeUnit(u) {
    await persistSettings({ ...settings, units: units.filter((x) => x !== u) });
  }
  return (
    <div>
      <div className="flex flex-wrap gap-2 mb-2">
        {units.map((u) => (
          <span key={u} className="flex items-center gap-1 px-3 py-1.5 rounded-full text-sm font-bold" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
            {u}
            <button onClick={() => removeUnit(u)} style={{ color: C.stamp, fontWeight: 900, marginRight: 2 }}>✕</button>
          </span>
        ))}
      </div>
      <div className="flex gap-2">
        <input
          value={newUnit}
          onChange={(e) => setNewUnit(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") addUnit(); }}
          placeholder="יחידה חדשה (למשל: תבנית, ליטר)"
          className="flex-1 p-2 rounded-2xl border text-sm"
          style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }}
        />
        <button onClick={addUnit} className="px-4 rounded-2xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>הוסף</button>
      </div>
    </div>
  );
}

function GroupLinkEditor({ settings, persistSettings, showToast }) {
  const [link, setLink] = useState(settings?.whatsappGroupLink || "");
  const waApp = settings?.whatsappApp || "wa";

  async function setWaApp(v) {
    await persistSettings({ ...settings, whatsappApp: v });
    if (typeof window !== "undefined") window.__waApp = v;
    showToast("אפליקציית וואטסאפ נשמרה ✓");
  }

  async function save() {
    const v = link.trim();
    if (v && !v.includes("chat.whatsapp.com") && !v.startsWith("https://")) {
      return showToast("הקישור לא נראה תקין - הוא צריך להתחיל ב-https://chat.whatsapp.com");
    }
    await persistSettings({ ...settings, whatsappGroupLink: v });
    showToast(v ? "קישור הקבוצה נשמר ✓" : "קישור הקבוצה נמחק");
  }

  return (
    <>
    <div className="mb-3">
      <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>איזו אפליקציית וואטסאפ לפתוח בשליחה</label>
      <div className="flex gap-2">
        {[["wa", "שאל / ברירת מחדל"], ["business", "Business"], ["regular", "רגיל"]].map(([val, lbl]) => (
          <button
            key={val}
            onClick={() => setWaApp(val)}
            className="flex-1 py-2 rounded-2xl text-sm font-bold"
            style={{ background: waApp === val ? C.brand : C.kraft, color: waApp === val ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
          >
            {lbl}
          </button>
        ))}
      </div>
      <p className="text-xs mt-1" style={{ color: C.steel }}>אם מותקנות שתי אפליקציות וואטסאפ, זה קובע לאיזו ההודעות ייפתחו. עובד על אנדרואיד.</p>
    </div>
    <div className="flex gap-2">
      <input
        value={link}
        onChange={(e) => setLink(e.target.value)}
        placeholder="https://chat.whatsapp.com/..."
        className="flex-1 p-2 rounded-2xl border text-sm"
        style={{ borderColor: C.kraftDark, direction: "ltr" }}
      />
      <button onClick={save} className="px-4 rounded-2xl font-bold text-sm" style={{ background: "#128C7E", color: "#fff" }}>
        שמור
      </button>
    </div>
    </>
  );
}

function SuppliersAdmin({ settings, persistSettings, showToast }) {
  const suppliers = settings.suppliers || [];
  const empty = { name: "", phone: "", email: "" };
  const [form, setForm] = useState(empty);
  const [editingId, setEditingId] = useState(null);
  const contactsSupported = typeof navigator !== "undefined" && "contacts" in navigator && "ContactsManager" in window;

  function normalizePhone(raw) {
    let digits = String(raw || "").replace(/\D/g, "");
    if (digits.startsWith("0")) digits = "972" + digits.slice(1);
    return digits;
  }

  async function pickContact() {
    if (!contactsSupported) {
      showToast("הדפדפן הזה לא תומך בייבוא מאנשי קשר (זמין כרגע רק ב-Chrome באנדרואיד)");
      return;
    }
    try {
      const contacts = await navigator.contacts.select(["name", "tel", "email"], { multiple: true });
      if (!contacts || contacts.length === 0) {
        showToast("לא נבחרו אנשי קשר");
        return;
      }
      const newSuppliers = contacts
        .map((c) => ({
          id: genId(),
          name: c.name?.[0] || "ללא שם",
          phone: normalizePhone(c.tel?.[0] || ""),
          email: (c.email?.[0] || "").trim(),
        }))
        .filter((s) => s.phone || s.email);

      if (newSuppliers.length === 0) {
        showToast("לאנשי הקשר שנבחרו אין טלפון או מייל שמורים");
        return;
      }

      await persistSettings({ ...settings, suppliers: [...suppliers, ...newSuppliers] });
      showToast(`נוספו ${newSuppliers.length} ספקים מאנשי הקשר`);
    } catch (err) {
      console.error(err);
      if (window.matchMedia("(display-mode: standalone)").matches) {
        showToast("ייבוא מאנשי קשר לא עובד באפליקציה המותקנת - פתח את האתר בכרום רגיל (לא מהאייקון) ונסה שוב");
      } else {
        showToast("שגיאה בייבוא אנשי קשר: " + (err?.message || "לא ידועה"));
      }
    }
  }

  async function save() {
    if (!form.name.trim()) return showToast("יש להזין שם ספק");
    if (!form.phone.trim() && !form.email.trim())
      return showToast("יש להזין לפחות טלפון או מייל");
    let next;
    if (editingId) {
      next = suppliers.map((s) => (s.id === editingId ? { ...form, id: editingId } : s));
    } else {
      next = [...suppliers, { ...form, id: genId() }];
    }
    await persistSettings({ ...settings, suppliers: next });
    setForm(empty);
    setEditingId(null);
    showToast("הספק נשמר");
  }

  async function remove(id) {
    await persistSettings({ ...settings, suppliers: suppliers.filter((s) => s.id !== id) });
  }

  return (
    <div>
      <ShelfTag accent={C.accent} style={{ marginBottom: 16 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>👋 טקסט מסך פתיחה</div>
        <p className="text-xs mb-2" style={{ color: C.steel }}>
          הטקסט שמופיע מתחת ל"ברוכים הבאים" במסך הפתיחה (למשל: לניהול ישיבת קרית מלאכי).
        </p>
        <WelcomeTextEditor settings={settings} persistSettings={persistSettings} showToast={showToast} />
      </ShelfTag>
      <ShelfTag accent={C.stamp} style={{ marginBottom: 16 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>🔒 קוד יציאה ממצב קיוסק</div>
        <p className="text-xs mb-2" style={{ color: C.steel }}>
          אם מוגדר קוד, יציאה ממסך מלא (קיוסק) ומתחנות הסריקה והדיווח תדרוש להקיש אותו.
        </p>
        <KioskPinEditor settings={settings} persistSettings={persistSettings} showToast={showToast} />
      </ShelfTag>
      <ShelfTag accent={C.sage} style={{ marginBottom: 16 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>📦 יחידות מידה</div>
        <p className="text-xs mb-2" style={{ color: C.steel }}>
          היחידות שיופיעו בבורר בהזמנות ובבקשות (יח׳ / קרטון / ארגז / שק…). הוסף או הסר כרצונך.
        </p>
        <UnitsEditor settings={settings} persistSettings={persistSettings} showToast={showToast} />
      </ShelfTag>
      <ShelfTag accent="#128C7E" style={{ marginBottom: 16 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>👥 קבוצת וואטסאפ להזמנות</div>
        <p className="text-xs mb-2" style={{ color: C.steel }}>
          אם יש קבוצת ספקים בוואטסאפ, הדבק כאן את קישור ההזמנה שלה. אז בסיכום ההזמנה יופיע כפתור "שלח לקבוצה" שמעתיק את ההזמנה ופותח את הקבוצה.
        </p>
        <GroupLinkEditor settings={settings} persistSettings={persistSettings} showToast={showToast} />
        <details className="mt-2">
          <summary className="text-xs font-bold cursor-pointer" style={{ color: C.accent }}>איך משיגים את קישור הקבוצה?</summary>
          <p className="text-xs mt-1" style={{ color: C.steel, lineHeight: 1.6 }}>
            בוואטסאפ: פתח את הקבוצה ← שם הקבוצה למעלה ← "הזמנה באמצעות קישור" ← "העתק קישור". הדבק אותו כאן.
            הקישור נראה כך: <span style={{ direction: "ltr", display: "inline-block" }}>chat.whatsapp.com/...</span>
          </p>
        </details>
      </ShelfTag>

      <ShelfTag accent={C.accent} style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 8 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>
          {editingId ? "עריכת ספק" : "הוספת ספק"}
        </div>
        <button
          onClick={pickContact}
          className="py-2 rounded-2xl font-bold text-sm"
          style={{ background: contactsSupported ? C.accent : C.kraft, color: contactsSupported ? "#fff" : C.steel, border: `1px solid ${C.kraftDark}` }}
        >
          📇 ייבוא ספקים מאנשי קשר (אפשר לבחור כמה)
        </button>
        {!contactsSupported && (
          <p className="text-xs" style={{ color: C.steel }}>
            זמין כרגע רק ב-Chrome באנדרואיד. בדפדפנים אחרים אפשר להזין ידנית למטה.
          </p>
        )}
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>שם הספק</label>
          <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} />
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>טלפון (לוואטסאפ / SMS)</label>
          <input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="972501234567" className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark, direction: "ltr" }} />
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>מייל (לשליחת הזמנה במייל)</label>
          <input value={form.email || ""} onChange={(e) => setForm({ ...form, email: e.target.value })} type="email" placeholder="supplier@example.com" className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark, direction: "ltr" }} />
        </div>
        <div className="flex gap-2">
          <button onClick={save} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.brand, color: "#fff" }}>
            {editingId ? "שמור שינויים" : "הוסף ספק"}
          </button>
          {editingId && (
            <button onClick={() => { setForm(empty); setEditingId(null); }} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.kraft, color: C.ink }}>
              ביטול
            </button>
          )}
        </div>
      </ShelfTag>

      <div className="flex flex-col gap-2">
        {suppliers.length === 0 && (
          <p className="text-sm text-center py-4" style={{ color: C.steel }}>אין ספקים עדיין - הוסף למעלה</p>
        )}
        {suppliers.map((s) => (
          <div key={s.id} className="flex justify-between items-center p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
            <div>
              <div className="font-bold text-sm" style={{ color: C.ink }}>{s.name}</div>
              <div className="text-xs" style={{ color: C.steel, direction: "ltr", textAlign: "right" }}>
                {s.phone || "ללא טלפון"}
              </div>
              <div className="text-xs" style={{ color: s.email ? C.steel : C.kraftDark, direction: "ltr", textAlign: "right" }}>
                {s.email || "ללא מייל"}
              </div>
            </div>
            <div className="flex gap-2">
              <button onClick={() => { setForm({ email: "", ...s }); setEditingId(s.id); }} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.kraft }}>ערוך</button>
              <button onClick={() => remove(s.id)} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.stamp, color: "#fff" }}>מחק</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function UnitRequestsAdmin({
  unitRequests,
  persistUnitRequests,
  products,
  persistProducts,
  logStockChange,
  currentUser,
  showToast,
  notifyUser,
  unitTemplates,
  persistUnitTemplates,
  users,
  settings,
  focusRequestId,
  onFocusRequestConsumed,
}) {
  const [tab, setTab] = useState("pending");
  const [editing, setEditing] = useState(null); // { requestId, items, note }
  const [highlightId, setHighlightId] = useState(null);
  const [pickBusy, setPickBusy] = useState(false);
  const [pickLink, setPickLink] = useState(null); // { url, unitName }

  /* Picking link for a worker who can't read Hebrew: translate the names (once – saved on
     the product), take a snapshot of the list and send a link that opens without login. */
  async function sendPickLink(items, unitName, requestId) {
    const list = (items || []).filter((i) => Number(i.give ?? i.qty) > 0);
    if (!list.length) return showToast("אין פריטים לליקוט");
    const org = getActiveOrg();
    if (!org) return showToast("לא נמצא ארגון פעיל");
    if (pickBusy) return;
    setPickBusy(true);
    try {
      const byId = new Map((products || []).map((p) => [p.id, p]));
      const updates = new Map();
      const out = await Promise.all(list.map(async (i) => {
        const p = byId.get(i.productId);
        const he = String(p?.name || i.name || "").trim();
        let en = String(p?.nameEn || "").trim();
        let ar = String(p?.nameAr || "").trim();
        if (!en || !ar) {
          try {
            const [e1, a1] = await Promise.all([en ? en : translateHe(he, "en"), ar ? ar : translateHe(he, "ar")]);
            en = en || e1; ar = ar || a1;
            if (p && (en || ar)) updates.set(p.id, { nameEn: en, nameAr: ar });
          } catch (e) { console.warn("translate failed", he, e); }
        }
        const unit = String(i.unit || p?.unit || "").trim();
        let [unitEn, unitAr] = PICK_UNIT_TR[unit] || ["", ""];
        if (unit && !unitEn) {
          try { [unitEn, unitAr] = await Promise.all([translateHe(unit, "en"), translateHe(unit, "ar")]); } catch (e) {}
        }
        const img = String(p?.imageData || "");
        return {
          k: String(i.productId || genId()),
          he, en, ar,
          img: img && (!img.startsWith("data:") || img.length < 200000) ? img : "",
          area: p?.pickArea || "",
          shelf: String(p?.pickShelf || "").trim(),
          color: p?.pickColor || "",
          qty: Number(i.give ?? i.qty) || 0,
          unit, unitEn, unitAr,
        };
      }));
      if (updates.size) {
        await persistProducts(products.map((p) => {
          const u = updates.get(p.id);
          return u ? { ...p, nameEn: p.nameEn || u.nameEn, nameAr: p.nameAr || u.nameAr } : p;
        }));
      }
      const token = newPickToken();
      await saveKey("pick-" + token, {
        token, requestId: requestId || "", unitName: unitName || "",
        createdAt: Date.now(), createdBy: currentUser?.name || "",
        items: out, status: {}, doneAt: null,
      });
      if (requestId) {
        await persistUnitRequests((l) => (l || []).map((r) => (r.id === requestId ? { ...r, pick: { token, sentAt: Date.now(), count: out.length } } : r)));
      }
      setPickLink({ url: `${pickBaseUrl()}/api/pick?o=${encodeURIComponent(org)}&t=${token}`, unitName });
    } catch (e) {
      console.error(e);
      showToast("לא הצלחתי ליצור קישור ליקוט – בדוק חיבור לאינטרנט");
    } finally {
      setPickBusy(false);
    }
  }

  const pickPanel = pickLink && (
    <div onClick={() => setPickLink(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 1000, display: "flex", alignItems: "flex-end", justifyContent: "center" }}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: C.paper || "#fff", width: "100%", maxWidth: 480, borderRadius: "22px 22px 0 0", padding: 18 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>🌍 קישור ליקוט לעובד</div>
        <p className="text-xs mb-3" style={{ color: C.steel }}>העובד פותח את הקישור בטלפון – בלי התחברות – ורואה את הרשימה באנגלית או בערבית, עם תמונות ומיקום. כשהוא מסיים תקבל התראה, ופריטים שלא מצא יסומנו אצלך.</p>
        <div dir="ltr" className="text-xs p-2 rounded-xl mb-3" style={{ background: C.kraft, color: C.ink, wordBreak: "break-all" }}>{pickLink.url}</div>
        <div className="flex gap-2">
          <button onClick={() => window.open(`https://wa.me/?text=${encodeURIComponent(`🧺 Picking list · قائمة الطلبات\n${pickLink.url}`)}`, "_blank")} className="flex-1 py-2.5 rounded-2xl font-bold text-sm" style={{ background: "#25D366", color: "#fff" }}>💬 וואטסאפ</button>
          <button onClick={async () => { try { await navigator.clipboard.writeText(pickLink.url); showToast("הקישור הועתק"); } catch (e) { showToast("לא הצלחתי להעתיק"); } }} className="flex-1 py-2.5 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>📋 העתק</button>
          <button onClick={() => window.open(pickLink.url, "_blank")} className="flex-1 py-2.5 rounded-2xl font-bold text-sm" style={{ background: C.brand, color: "#fff" }}>👁️ פתח</button>
        </div>
        <button onClick={() => setPickLink(null)} className="w-full mt-2 py-2 text-sm font-bold" style={{ color: C.steel }}>סגור</button>
      </div>
    </div>
  );

  // Opened from a notification about a specific request: switch to its tab,
  // scroll to it and highlight it for a few seconds.
  function focusRequest(id) {
    const r = (unitRequests || []).find((x) => x.id === id);
    if (!r) return false;
    setTab(r.status === "submitted" ? "pending" : "done");
    setHighlightId(id);
    setTimeout(() => {
      const el = document.getElementById("ureq-" + id);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 250);
    setTimeout(() => setHighlightId((h) => (h === id ? null : h)), 4000);
    return true;
  }
  useEffect(() => {
    if (!focusRequestId) return;
    if (focusRequest(focusRequestId) && onFocusRequestConsumed) onFocusRequestConsumed();
  }, [focusRequestId, unitRequests]);

  // Manager-side: open a new request with the items a unit reported as missing
  // (for reports sent before this was automatic, or if it wasn't created).
  async function createShortageFollowUp(r) {
    const missing = (r.items || []).filter((i) => i.missing);
    if (missing.length === 0) return showToast("לא סומנו פריטים חסרים בבקשה הזו");
    const now = Date.now();
    const origDate = new Date(r.submittedAt || r.createdAt || now).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit" });
    const followUp = {
      id: genId(),
      unitId: r.unitId,
      unitName: r.unitName,
      weekOf: weekStartIso(),
      createdAt: now,
      submittedAt: now,
      updatedAt: now,
      status: "submitted",
      fromShortageOf: r.id,
      items: missing.map((i) => { const { missing: _m, ...rest } = i; return { ...rest }; }),
      note: `🔁 השלמת חוסרים מבקשה מ-${origDate}` + (r.missingNote ? ` · ${r.missingNote}` : ""),
    };
    await persistUnitRequests((list) => {
      const arr = list || [];
      const others = arr.filter((x) => x.id !== r.id);
      const orig = arr.find((x) => x.id === r.id) || r;
      return [...others, { ...orig, shortageRequestId: followUp.id }, followUp];
    });
    if (notifyUser) await notifyUser(r.unitId, `🔁 נפתחה בקשת השלמה לחוסרים (${missing.length} פריטים)`, { tab: "unitrequest" });
    showToast("נפתחה בקשת השלמה ✓ – מופיעה בממתינות");
    setTab("pending");
    setHighlightId(followUp.id);
    setTimeout(() => {
      const el = document.getElementById("ureq-" + followUp.id);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 300);
  }
  const [managingTemplate, setManagingTemplate] = useState(null); // unitId whose fixed list we're editing
  const [addSearch, setAddSearch] = useState("");
  const [addSelectedId, setAddSelectedId] = useState("");
  const [addQty, setAddQty] = useState(1);

  const all = [...(unitRequests || [])].sort((a, b) => (b.submittedAt || b.createdAt) - (a.submittedAt || a.createdAt));
  const pending = all.filter((r) => r.status === "submitted");
  const done = all.filter((r) => r.status === "fulfilled" || r.status === "rejected");
  const shown = tab === "pending" ? pending : done;

  const stockOf = (id) => Number(products.find((p) => p.id === id)?.quantity ?? 0);

  /* Build the plain-text list from whatever items are on screen. */
  function buildListText(reqOrItems, unitName, weekOf) {
    const items = Array.isArray(reqOrItems) ? reqOrItems : reqOrItems.items || [];
    const lines = items
      .filter((i) => (i.give ?? i.qty) > 0)
      .map((i) => `▫️ ${i.name}: ${i.give ?? i.qty} ${i.unit || ""}`);
    return [
      `🧺 רשימת ליקוט למחסן`,
      unitName ? `יחידה: ${unitName}` : "",
      weekOf ? `שבוע: ${weekLabel(weekOf)}` : "",
      "",
      ...lines,
      "",
      `סה"כ ${lines.length} פריטים`,
    ].filter(Boolean).join("\n");
  }

  /* Send the picking list to a worker on WhatsApp. */
  function sendListWhatsapp(items, unitName, weekOf) {
    const text = buildListText(items, unitName, weekOf);
    // No specific number - open the share/chooser so the manager picks the worker.
    const url = `https://wa.me/?text=${encodeURIComponent(text)}`;
    window.open(url, "_blank");
  }

  function sendListEmail(items, unitName, weekOf) {
    const text = buildListText(items, unitName, weekOf);
    const subject = `רשימת ליקוט למחסן${unitName ? " - " + unitName : ""}`;
    window.location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;
  }

  function sendListSms(items, unitName, weekOf) {
    const text = buildListText(items, unitName, weekOf);
    window.location.href = `sms:?body=${encodeURIComponent(text)}`;
  }

  /* Print a clean picking sheet to take to the warehouse. */
  function printList(items, unitName, weekOf) {
    const rows = items
      .filter((i) => (i.give ?? i.qty) > 0)
      .map((i) => { const hint = productPrintHint((products || []).find((p) => p.id === i.productId), i.give ?? i.qty); return `<tr><td>☐</td><td>${escapeHtml(i.name)}${hint ? `<div style="font-size:12.5px;color:#8A4B12;margin-top:3px">↳ ${escapeHtml(hint)}</div>` : ""}</td><td style="text-align:center">${escapeHtml(`${i.give ?? i.qty} ${i.unit || ""}`)}</td></tr>`; })
      .join("");
    const html = `
      <!doctype html><html lang="he" dir="rtl"><head><meta charset="UTF-8"><title>רשימת ליקוט</title>
      <style>
        @page { size: A4; margin: 15mm; }
        body { font-family: Arial, sans-serif; color: #111; }
        h1 { font-size: 22px; margin: 0 0 4px; }
        .sub { color: #666; font-size: 13px; margin-bottom: 16px; }
        table { width: 100%; border-collapse: collapse; }
        th, td { border: 1px solid #444; padding: 10px 8px; font-size: 15px; }
        thead th { background: #2E86C4; color: #fff; }
        td:first-child { width: 32px; text-align: center; font-size: 20px; }
      </style></head><body>
        <h1>🧺 רשימת ליקוט למחסן</h1>
        <div class="sub">${unitName ? `יחידה: ${escapeHtml(unitName)} · ` : ""}${weekOf ? weekLabel(weekOf) : ""}</div>
        <table><thead><tr><th>✓</th><th>מוצר</th><th>כמות</th></tr></thead><tbody>${rows}</tbody></table>
        <script>window.onload=()=>window.print();</script>
      </body></html>`;
    const win = window.open("", "_blank");
    win.document.write(html);
    win.document.close();
  }

  /* Delete a whole request permanently. */
  async function deleteRequest(reqId, unitName) {
    if (!window.confirm(`למחוק לצמיתות את הבקשה של ${unitName}? לא ניתן לשחזר.`)) return;
    await persistUnitRequests((list) => (list || []).filter((r) => r.id !== reqId));
    setEditing(null);
    showToast("הבקשה נמחקה");
  }

  /* Clear all completed history. */
  async function clearHistory() {
    if (!window.confirm("למחוק את כל היסטוריית הבקשות שטופלו? לא ניתן לשחזר.")) return;
    await persistUnitRequests((list) => (list || []).filter((r) => r.status === "submitted"));
    showToast("ההיסטוריה נמחקה");
  }

  function openReview(r) {
    setEditing({
      requestId: r.id,
      unitName: r.unitName,
      weekOf: r.weekOf,
      reopened: !!r.reopened,
      priorIssued: r.priorIssued || [],
      items: (r.items || []).map((i) => ({ ...i, give: r.reopened || (r.pick?.missingKeys || []).includes(String(i.productId)) ? 0 : Math.min(i.qty, stockOf(i.productId)) })),
      note: r.managerNote || "",
      itemsSig: JSON.stringify((r.items || []).map((i) => [i.productId, i.qty, i.unit])),
    });
  }
  // The unit may add to a pending request while the manager has it open — pull in the
  // change, keeping the quantities the manager already set for the items that were there.
  function syncEditingWithLive() {
    const live = all.find((r) => r.id === editing?.requestId);
    if (!live) return;
    setEditing((cur) => {
      const prevGive = {};
      (cur.items || []).forEach((i) => { prevGive[i.productId] = i.give; });
      return {
        ...cur,
        items: (live.items || []).map((i) => ({
          ...i,
          give: prevGive[i.productId] !== undefined ? Math.min(prevGive[i.productId], i.qty) : (cur.reopened ? 0 : Math.min(i.qty, stockOf(i.productId))),
        })),
        itemsSig: JSON.stringify((live.items || []).map((i) => [i.productId, i.qty, i.unit])),
      };
    });
    showToast("השינויים של היחידה נטענו");
  }

  // Return an already-fulfilled request to "pending" so the manager can add to it and
  // issue the extra. Keeps a record of what was already issued so nothing is double-counted.
  async function reopenForMore(r) {
    await persistUnitRequests(
      (unitRequests || []).map((x) =>
        x.id === r.id
          ? { ...x, status: "submitted", reopened: true, priorIssued: x.issuedItems || x.priorIssued || [] }
          : x
      )
    );
    showToast("הבקשה הוחזרה לטיפול — הוסף ונפק את התוספת");
  }

  function setGive(productId, val) {
    setEditing((cur) => ({
      ...cur,
      items: cur.items.map((i) => (i.productId === productId ? { ...i, give: Math.max(0, Number(val) || 0) } : i)),
    }));
  }

  function removeItem(productId) {
    setEditing((cur) => ({ ...cur, items: cur.items.filter((i) => i.productId !== productId) }));
  }

  // Manager adds an item: resolve the typed text to a catalog product (picked from
  // the suggestions, or an exact name match), otherwise add it as a free-text product.
  function addItemToReview() {
    const q = Math.max(1, Number(addQty) || 1);
    const term = addSearch.trim();
    let p = addSelectedId ? products.find((x) => x.id === addSelectedId) : null;
    if (!p && term) p = products.find((x) => (x.name || "").trim() === term);
    if (p) {
      setEditing((cur) => {
        if (cur.items.some((i) => i.productId === p.id)) {
          return { ...cur, items: cur.items.map((i) => (i.productId === p.id ? { ...i, qty: (i.qty || 0) + q, give: (i.give || 0) + q } : i)) };
        }
        return { ...cur, items: [...cur.items, { productId: p.id, name: p.name, unit: p.unit, qty: q, give: q }] };
      });
    } else if (term) {
      setEditing((cur) => ({ ...cur, items: [...cur.items, { productId: "custom-" + genId(), name: term, unit: "", qty: q, give: q, custom: true }] }));
    } else {
      return;
    }
    setAddSearch(""); setAddSelectedId(""); setAddQty(1);
  }

  function giveAll() {
    // Issue the full requested quantity for every item - even beyond what's in stock.
    setEditing((cur) => ({
      ...cur,
      items: cur.items.map((i) => ({ ...i, give: i.qty })),
    }));
  }

  function giveNone() {
    setEditing((cur) => ({ ...cur, items: cur.items.map((i) => ({ ...i, give: 0 })) }));
  }

  async function fulfill() {
    const req = all.find((r) => r.id === editing.requestId);
    const issued = editing.items.filter((i) => i.give > 0);
    if (issued.length === 0) return showToast("לא הוגדרה כמות לניפוק");

    // Deduct from stock and log who issued what.
    const next = products.map((p) => {
      const hit = issued.find((i) => i.productId === p.id);
      if (!hit) return p;
      return { ...p, quantity: Math.max(0, Number(p.quantity) - hit.give) };
    });
    await persistProducts(next);
    for (const i of issued) {
      if (logStockChange) await logStockChange(i.productId, -i.give, `${currentUser.name} → ${req.unitName}`);
    }

    // Cumulative record: if this request was reopened after a prior issue, add the new
    // amounts on top of what was already given (so history shows the full total).
    const prior = editing.priorIssued || [];
    const mergedMap = {};
    [...prior, ...issued.map((i) => ({ productId: i.productId, name: i.name, unit: i.unit, qty: i.give }))].forEach((it) => {
      const k = it.productId;
      if (mergedMap[k]) mergedMap[k] = { ...mergedMap[k], qty: (Number(mergedMap[k].qty) || 0) + (Number(it.qty) || 0) };
      else mergedMap[k] = { ...it };
    });
    const mergedIssued = Object.values(mergedMap);

    await persistUnitRequests(
      (unitRequests || []).map((r) =>
        r.id === editing.requestId
          ? {
              ...r,
              status: "fulfilled",
              fulfilledAt: Date.now(),
              fulfilledBy: currentUser.name,
              managerNote: editing.note,
              issuedItems: mergedIssued,
              reopened: false,
              priorIssued: [],
            }
          : r
      )
    );

    const shortages = editing.items.filter((i) => i.give < i.qty);
    if (notifyUser) {
      const msg = shortages.length
        ? `🧺 הבקשה שלך נופקה חלקית (${shortages.length} מוצרים בחוסר) — אפשר להדפיס כטבלה מההיסטוריה`
        : "🧺 הבקשה שלך נופקה במלואה ✓ — אפשר להדפיס כטבלה מההיסטוריה";
      await notifyUser(req.unitId, msg, { tab: "unitrequest" });
    }
    setEditing(null);
    showToast("נופק והמלאי עודכן ✓");
  }

  /* Close a request without touching stock: for when the goods were handed over
     outside the app, or the stock count was already corrected by hand. */
  async function markHandled(reqId, note) {
    const req = all.find((r) => r.id === reqId);
    await persistUnitRequests(
      (unitRequests || []).map((r) =>
        r.id === reqId
          ? {
              ...r,
              status: "fulfilled",
              fulfilledAt: Date.now(),
              fulfilledBy: currentUser.name,
              stockUntouched: true,
              managerNote: note || r.managerNote || "",
              issuedItems: (r.items || []).map((i) => ({ ...i })),
            }
          : r
      )
    );
    if (notifyUser && req) {
      await notifyUser(req.unitId, "🧺 הבקשה שלך טופלה ✓ — אפשר להדפיס כטבלה מההיסטוריה", { tab: "unitrequest" });
    }
    setEditing(null);
    showToast("הבקשה סומנה כטופלה (המלאי לא שונה)");
  }

  async function reject() {
    const req = all.find((r) => r.id === editing.requestId);
    await persistUnitRequests(
      (unitRequests || []).map((r) =>
        r.id === editing.requestId ? { ...r, status: "rejected", managerNote: editing.note } : r
      )
    );
    if (notifyUser) await notifyUser(req.unitId, `הבקשה השבועית שלך נדחתה${editing.note ? `: ${editing.note}` : ""}`, { tab: "unitrequest" });
    setEditing(null);
    showToast("הבקשה נדחתה");
  }

  if (editing) {
    const req = all.find((r) => r.id === editing.requestId);
    const shortages = editing.items.filter((i) => stockOf(i.productId) < i.qty);

    return (
      <div>
        {pickPanel}
        <button onClick={() => setEditing(null)} className="mb-3 text-sm font-bold" style={{ color: C.accent }}>
          ← חזרה לרשימה
        </button>

        <ShelfTag accent={C.mustard} style={{ marginBottom: 16 }}>
          <div className="wh-display font-bold" style={{ color: C.ink }}>{req.unitName}</div>
          <div className="text-xs" style={{ color: C.steel }}>שבוע {weekLabel(req.weekOf)}</div>
        </ShelfTag>

        {shortages.length > 0 && (
          <ShelfTag accent={C.stamp} style={{ marginBottom: 16 }}>
            <div className="font-bold text-sm mb-1" style={{ color: C.stamp }}>⚠️ {shortages.length} מוצרים במלאי חסר</div>
            <p className="text-xs" style={{ color: C.steel }}>
              הכמויות למטה כבר הותאמו למה שיש בפועל. אפשר לנפק חלקית ולהזמין את החסר מהספק.
            </p>
          </ShelfTag>
        )}

        {(() => {
          const reqNote = (all.find((r) => r.id === editing.requestId) || {}).note;
          return reqNote ? (
            <ShelfTag accent={C.accent} style={{ marginBottom: 12 }}>
              <div className="text-xs font-bold mb-1" style={{ color: C.steel }}>📝 הערת המזמין</div>
              <div className="text-sm" style={{ color: C.ink, whiteSpace: "pre-wrap" }}>{reqNote}</div>
            </ShelfTag>
          ) : null;
        })()}

        {(() => {
          const live = all.find((r) => r.id === editing.requestId);
          if (!live || !editing.itemsSig) return null;
          const liveSig = JSON.stringify((live.items || []).map((i) => [i.productId, i.qty, i.unit]));
          if (liveSig === editing.itemsSig) return null;
          return (
            <div className="mb-3 p-2 rounded-xl flex justify-between items-center gap-2" style={{ background: "rgba(255,179,71,0.18)", border: `1.5px solid ${C.mustard}` }}>
              <span className="text-sm font-bold" style={{ color: C.ink }}>🆕 {live.unitName} עדכן את הבקשה מאז שפתחת אותה</span>
              <button onClick={syncEditingWithLive} className="px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap" style={{ background: C.mustard, color: C.ink }}>טען שינויים</button>
            </div>
          );
        })()}

        <div className="flex justify-between items-center mb-2">
          <div className="wh-display font-bold text-sm" style={{ color: C.ink }}>
            מה לנפק ({editing.items.length} מוצרים)
          </div>
          <div className="flex gap-1">
            <button
              onClick={giveAll}
              className="text-xs font-bold px-2 py-1 rounded-full"
              style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
            >
              נפק הכל
            </button>
            <button
              onClick={giveNone}
              className="text-xs font-bold px-2 py-1 rounded-full"
              style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
            >
              אפס הכל
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-2 mb-4">
          {editing.reopened && (
            <div className="text-xs p-2 rounded-xl" style={{ background: "rgba(232,168,77,0.15)", color: C.ink, border: `1px solid ${C.mustard}` }}>
              הבקשה כבר נופקה קודם. הכמויות מתחילות מ-0 — הזן כמות רק למה שאתה <b>מוסיף עכשיו</b>. מה שכבר ניפקת נשמר ולא יורד מהמלאי שוב.
            </div>
          )}
          {editing.items.length === 0 && (
            <ShelfTag accent={C.stamp}>
              <p className="text-sm text-center" style={{ color: C.steel }}>
                הסרת את כל המוצרים. אפשר לדחות את הבקשה, או לחזור ולפתוח אותה מחדש.
              </p>
            </ShelfTag>
          )}
          {editing.items.map((i) => {
            const have = stockOf(i.productId);
            const short = have < i.qty;
            return (
              <ShelfTag key={i.productId} accent={i.give === 0 ? C.kraftDark : short ? C.stamp : C.sage}>
                <div className="flex justify-between items-center">
                  <div className="flex-1">
                    <div className="font-bold text-sm" style={{ color: i.give === 0 ? C.steel : C.ink }}>
                      {i.name}
                      {i.addedLater && <span className="text-xs font-bold" style={{ color: C.sage }}> · 🆕 נוסף אחרי השליחה</span>}
                      {i.give === 0 && <span className="text-xs font-normal"> (לא ינופק)</span>}
                    </div>
                    <div className="text-xs" style={{ color: short ? C.stamp : C.steel }}>
                      ביקשו {i.qty} {i.unit} · במלאי {have} {i.unit}
                      {short && ` · חסר ${i.qty - have}`}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="text-center">
                      <div className="text-xs mb-1" style={{ color: C.steel }}>לנפק</div>
                      <input
                        type="number"
                        value={i.give === 0 ? "" : i.give}
                        onChange={(e) => setGive(i.productId, e.target.value)}
                        placeholder="0"
                        className="w-16 text-center p-2 rounded-2xl border"
                        style={{ borderColor: C.kraftDark }}
                      />
                    </div>
                    <button
                      onClick={() => removeItem(i.productId)}
                      title="הסר מהבקשה"
                      className="rounded-xl font-bold"
                      style={{ background: C.stamp, color: "#fff", width: 32, height: 32, marginTop: 14 }}
                    >
                      ✕
                    </button>
                  </div>
                </div>
              </ShelfTag>
            );
          })}
        </div>

        <div className="rounded-2xl p-3 mb-3" style={{ background: C.kraft, border: `1px dashed ${C.kraftDark}` }}>
          <div className="text-sm font-bold mb-2" style={{ color: C.ink }}>➕ הוסף פריט לרשימה</div>
          <div className="flex gap-2">
            <div style={{ position: "relative", flex: 1 }}>
              <input
                value={addSearch}
                onChange={(e) => { setAddSearch(e.target.value); setAddSelectedId(""); }}
                onKeyDown={(e) => { if (e.key === "Enter") addItemToReview(); }}
                placeholder="הקלד שם מוצר..."
                className="w-full p-2 rounded-xl border text-sm"
                style={{ borderColor: C.kraftDark, background: C.kraft }}
              />
              {(() => {
                const term = addSearch.trim();
                if (!term || addSelectedId) return null;
                const matches = products.filter((p) => (p.name || "").trim().startsWith(term)).slice(0, 8);
                if (matches.length === 0) return null;
                return (
                  <div style={{ position: "absolute", top: "100%", right: 0, left: 0, zIndex: 20, background: C.kraft, border: `1px solid ${C.kraftDark}`, borderRadius: 12, marginTop: 4, maxHeight: 220, overflowY: "auto", boxShadow: "0 6px 16px rgba(0,0,0,0.15)" }}>
                    {matches.map((p) => (
                      <button
                        key={p.id}
                        onClick={() => { setAddSearch(p.name); setAddSelectedId(p.id); }}
                        className="w-full text-right px-3 py-2 text-sm"
                        style={{ color: C.ink, borderBottom: `1px solid ${C.kraft}`, background: C.kraft }}
                      >
                        {p.name}
                      </button>
                    ))}
                  </div>
                );
              })()}
            </div>
            <input
              type="number"
              value={addQty}
              onChange={(e) => setAddQty(Math.max(1, Number(e.target.value) || 1))}
              className="w-16 text-center p-2 rounded-xl border"
              style={{ borderColor: C.kraftDark }}
            />
            <button onClick={addItemToReview} className="px-4 rounded-xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
              הוסף
            </button>
          </div>
          <p className="text-xs mt-1" style={{ color: C.steel }}>בחר מההצעות שקופצות, או הקלד שם חדש והוסף.</p>
        </div>

        <textarea
          value={editing.note}
          onChange={(e) => setEditing({ ...editing, note: e.target.value })}
          placeholder="הערה למעון (אופציונלי)"
          rows={2}
          className="w-full p-3 rounded-2xl border mb-3"
          style={{ borderColor: C.kraftDark }}
        />

        {/* Take the list to the warehouse: small icons for each channel. */}
        <div className="flex gap-4 justify-center flex-wrap mb-3">
          {(() => {
            const ic = (bg, emoji, label, onClick, dark) => (
              <button onClick={onClick} title={label} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, background: "transparent", border: "none", cursor: "pointer" }}>
                <span style={{ width: 46, height: 46, borderRadius: "50%", background: bg, color: dark ? C.brand : C.kraft, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22, boxShadow: "0 2px 8px rgba(0,0,0,0.22)" }}>{emoji}</span>
                <span style={{ fontSize: 11, color: C.steel, fontWeight: 700 }}>{label}</span>
              </button>
            );
            return (
              <>
                {ic("#25D366", "💬", "וואטסאפ", () => sendListWhatsapp(editing.items, editing.unitName, editing.weekOf))}
                {ic(C.mustard, "✉️", "SMS", () => sendListSms(editing.items, editing.unitName, editing.weekOf), true)}
                {ic(C.steel, "📧", "מייל", () => sendListEmail(editing.items, editing.unitName, editing.weekOf))}
                {ic(C.accent, "🖨️", "הדפס", () => printList(editing.items, editing.unitName, editing.weekOf))}
                {ic(C.brand, pickBusy ? "⏳" : "🌍", "לעובד EN/عربي", () => sendPickLink(editing.items, editing.unitName, editing.requestId))}
              </>
            );
          })()}
        </div>

        <button onClick={fulfill} className="w-full py-3 rounded-2xl wh-display font-bold mb-2" style={{ background: C.sage, color: "#fff" }}>
          ✓ נפק והורד מהמלאי
        </button>
        <button
          onClick={() => markHandled(editing.requestId, editing.note)}
          className="w-full py-2 rounded-2xl font-bold text-sm mb-2"
          style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
        >
          ✓ סמן כטופל — בלי לשנות מלאי
        </button>
        <p className="text-xs text-center mb-3" style={{ color: C.steel }}>
          השתמש בזה אם מסרת להם ידנית, או אם כבר עדכנת את המלאי בעצמך.
        </p>
        <div className="flex gap-2">
          <button onClick={reject} className="flex-1 py-2 rounded-2xl font-bold text-sm" style={{ background: C.stamp, color: "#fff" }}>
            דחה בקשה
          </button>
          <button
            onClick={() => deleteRequest(editing.requestId, editing.unitName)}
            className="flex-1 py-2 rounded-2xl font-bold text-sm"
            style={{ background: C.kraft, color: C.stamp, border: `1.5px solid ${C.stamp}` }}
          >
            🗑️ מחק בקשה
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      {pickPanel}
      <h2 className="wh-display font-black text-lg mb-1" style={{ color: C.ink }}>בקשות מהמחסן</h2>
      <p className="text-xs mb-3" style={{ color: C.steel }}>
        בקשות שיחידות (מעון וכו') שלחו. אישור מנפיק מהמלאי שלך ומוריד את הכמות.
      </p>

      <div className="flex gap-2 mb-4">
        <button
          onClick={() => setTab("pending")}
          className="flex-1 py-2 rounded-2xl text-sm font-bold"
          style={{ background: tab === "pending" ? C.brand : C.kraft, color: tab === "pending" ? "#fff" : C.ink }}
        >
          ממתינות {pending.length > 0 && `(${pending.length})`}
        </button>
        <button
          onClick={() => setTab("done")}
          className="flex-1 py-2 rounded-2xl text-sm font-bold"
          style={{ background: tab === "done" ? C.brand : C.kraft, color: tab === "done" ? "#fff" : C.ink }}
        >
          טופלו
        </button>
        <button
          onClick={() => setTab("templates")}
          className="flex-1 py-2 rounded-2xl text-sm font-bold"
          style={{ background: tab === "templates" ? C.brand : C.kraft, color: tab === "templates" ? "#fff" : C.ink }}
        >
          רשימות קבועות
        </button>
      </div>

      {tab === "templates" && (
        <UnitTemplatesManager
          unitTemplates={unitTemplates}
          persistUnitTemplates={persistUnitTemplates}
          users={users}
          products={products}
          showToast={showToast}
        />
      )}

      {tab === "done" && done.length > 0 && (
        <button onClick={clearHistory} className="w-full py-2 rounded-2xl font-bold text-sm mb-3" style={{ background: C.kraft, color: C.stamp, border: `1.5px solid ${C.stamp}` }}>
          🗑️ נקה את כל ההיסטוריה
        </button>
      )}

      {tab !== "templates" && (
      <div className="flex flex-col gap-2">
        {shown.length === 0 && (
          <p className="text-sm text-center py-8" style={{ color: C.steel }}>
            {tab === "pending" ? "אין בקשות ממתינות" : "אין בקשות שטופלו"}
          </p>
        )}
        {shown.map((r) => {
          const st = UNIT_STATUS[r.status] || UNIT_STATUS.open;
          const shortCount = (r.items || []).filter((i) => stockOf(i.productId) < i.qty).length;
          return (
            <div key={r.id} id={"ureq-" + r.id} style={{ borderRadius: 18, transition: "box-shadow 0.3s", boxShadow: highlightId === r.id ? `0 0 0 3px ${C.accent}` : "none" }}>
            <ShelfTag accent={st.color}>
              <div className="flex justify-between items-center">
                <div>
                  <div className="wh-display font-bold text-sm" style={{ color: C.ink }}>
                    {r.unitName}
                    {r.fromShortageOf && (
                      <span className="text-xs font-bold px-2 py-0.5 rounded-full mr-2" style={{ background: "rgba(255,90,95,0.15)", color: C.stamp }}>🔁 השלמת חוסרים</span>
                    )}
                  </div>
                  <div className="text-xs" style={{ color: C.steel }}>
                    שבוע {weekLabel(r.weekOf)} · {(r.items || []).length} מוצרים
                    {r.status === "submitted" && shortCount > 0 && (
                      <span style={{ color: C.stamp }}> · {shortCount} בחוסר</span>
                    )}
                    {r.status === "fulfilled" && r.fulfilledBy && (
                      <span> · ע"י {r.fulfilledBy}</span>
                    )}
                    {r.status === "fulfilled" && r.stockUntouched && (
                      <span style={{ color: C.mustard }}> · המלאי לא שונה</span>
                    )}
                  </div>
                  {r.pick && (
                    <div className="text-xs font-bold mt-0.5" style={{ color: r.pick.doneAt ? (r.pick.missing?.length ? C.stamp : C.sage) : C.accent }}>
                      {r.pick.doneAt
                        ? `🌍 העובד סיים ליקוט${r.pick.missing?.length ? ` · לא מצא: ${r.pick.missing.join(", ")}` : " · הכל נמצא ✓"}`
                        : "🌍 נשלח לעובד – בליקוט"}
                    </div>
                  )}
                </div>
                {r.status === "submitted" ? (
                  <div className="flex flex-col gap-1.5">
                    <button onClick={() => openReview(r)} className="px-4 py-2 rounded-2xl font-bold text-sm" style={{ background: C.brand, color: "#fff" }}>
                      בדוק ונפק
                    </button>
                    <button
                      onClick={() => {
                        if (!window.confirm(`לסמן את הבקשה של ${r.unitName} כטופלה? המלאי לא ישתנה.`)) return;
                        markHandled(r.id);
                      }}
                      className="px-4 py-1.5 rounded-2xl font-bold text-xs"
                      style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
                    >
                      ✓ סמן כטופל
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-col gap-1.5 items-end">
                    <span className="text-xs font-bold px-2 py-1 rounded-full" style={{ background: st.color, color: "#fff" }}>
                      {st.label}
                    </span>
                    {r.status === "fulfilled" && (
                      <div className="flex gap-1.5">
                        <button
                          onClick={() => reopenForMore(r)}
                          className="px-3 py-1 rounded-2xl font-bold text-xs"
                          style={{ background: C.mustard, color: C.ink }}
                        >
                          ↩️ החזר להוספה
                        </button>
                        <button
                          onClick={() => sendListWhatsapp(r.issuedItems || r.items || [], r.unitName, r.weekOf)}
                          className="px-3 py-1 rounded-2xl font-bold text-xs"
                          style={{ background: "#25D366", color: "#fff" }}
                        >
                          💬
                        </button>
                        <button
                          onClick={() => printList(r.issuedItems || r.items || [], r.unitName, r.weekOf)}
                          className="px-3 py-1 rounded-2xl font-bold text-xs"
                          style={{ background: C.accent, color: "#fff" }}
                        >
                          🖨️ הדפס
                        </button>
                        <button
                          onClick={() => sendPickLink(r.issuedItems || r.items || [], r.unitName, r.id)}
                          className="px-3 py-1 rounded-2xl font-bold text-xs"
                          style={{ background: C.brand, color: "#fff" }}
                        >
                          🌍
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
              {r.missingReportedAt && (() => {
                const miss = (r.items || []).filter((i) => i.missing);
                return (
                  <div className="mt-2 p-2 rounded-xl text-xs" style={{ background: "rgba(255,90,95,0.08)", border: `1px solid ${C.stamp}` }}>
                    <div className="font-bold" style={{ color: C.stamp }}>❗ דווחו חוסרים ({miss.length}): {miss.map((i) => i.name).join(", ")}</div>
                    {r.missingNote && <div className="mt-1" style={{ color: C.ink }}>📝 {r.missingNote}</div>}
                    {r.shortageRequestId ? (
                      <button onClick={() => focusRequest(r.shortageRequestId)} className="mt-1.5 underline font-bold" style={{ color: C.accent, background: "none", border: "none" }}>
                        🔁 נפתחה בקשת השלמה – הצג
                      </button>
                    ) : (
                      <button onClick={() => createShortageFollowUp(r)} className="mt-1.5 px-3 py-1 rounded-xl font-bold" style={{ background: C.stamp, color: "#fff" }}>
                        🔁 פתח בקשת השלמה לחוסרים
                      </button>
                    )}
                  </div>
                );
              })()}
            </ShelfTag>
            </div>
          );
        })}
      </div>
      )}
    </div>
  );
}

function UnitTemplatesManager({ unitTemplates, persistUnitTemplates, users, products, showToast }) {
  const [selectedUnit, setSelectedUnit] = useState("");
  const [addSearch, setAddSearch] = useState("");

  const templates = unitTemplates || {};
  // Any user who has a saved fixed list, plus units you might want to build one for.
  const unitIds = Object.keys(templates).filter((id) => (templates[id] || []).length > 0);
  const unitName = (id) => users.find((u) => u.id === id)?.name || "יחידה";

  const activeUnit = selectedUnit || unitIds[0] || "";
  const list = templates[activeUnit] || [];

  async function updateList(next) {
    await persistUnitTemplates({ ...templates, [activeUnit]: next });
  }

  async function setQty(productId, qty) {
    const p = products.find((x) => x.id === productId);
    if (!p) return;
    const q = Math.max(0, Number(qty) || 0);
    const next = list.filter((i) => i.productId !== productId);
    if (q > 0) next.push({ productId, qty: q });
    await updateList(next);
  }

  async function removeFromList(productId) {
    await updateList(list.filter((i) => i.productId !== productId));
  }

  async function clearList() {
    if (!window.confirm(`למחוק את כל הרשימה הקבועה של ${unitName(activeUnit)}?`)) return;
    const next = { ...templates };
    delete next[activeUnit];
    await persistUnitTemplates(next);
    showToast("הרשימה הקבועה נמחקה");
  }

  if (unitIds.length === 0 && !selectedUnit) {
    return (
      <ShelfTag accent={C.steel}>
        <p className="text-sm text-center" style={{ color: C.steel }}>
          אין עדיין רשימות קבועות. יחידה יוצרת רשימה קבועה מהמסך שלה ("שמור כקבועה"),
          ואז תוכל לנהל אותה כאן.
        </p>
      </ShelfTag>
    );
  }

  const pickable = products
    .filter((p) => !list.some((i) => i.productId === p.id))
    .filter((p) => !addSearch || (p.name || "").includes(addSearch));

  return (
    <div>
      {unitIds.length > 1 && (
        <select
          value={activeUnit}
          onChange={(e) => setSelectedUnit(e.target.value)}
          className="w-full p-2 rounded-2xl border mb-3 text-sm"
          style={{ borderColor: C.kraftDark }}
        >
          {unitIds.map((id) => (
            <option key={id} value={id}>{unitName(id)} ({(templates[id] || []).length} מוצרים)</option>
          ))}
        </select>
      )}

      <ShelfTag accent={C.accent} style={{ marginBottom: 12 }}>
        <div className="flex justify-between items-center">
          <div className="wh-display font-bold text-sm" style={{ color: C.ink }}>
            רשימה קבועה: {unitName(activeUnit)}
          </div>
          {list.length > 0 && (
            <button onClick={clearList} className="text-xs px-2 py-1 rounded-xl font-bold" style={{ background: C.stamp, color: "#fff" }}>
              מחק הכל
            </button>
          )}
        </div>
      </ShelfTag>

      <div className="flex flex-col gap-2 mb-4">
        {list.length === 0 && <p className="text-sm text-center py-4" style={{ color: C.steel }}>הרשימה ריקה</p>}
        {list.map((i) => {
          const p = products.find((x) => x.id === i.productId);
          if (!p) return null;
          return (
            <ShelfTag key={i.productId} accent={C.sage}>
              <div className="flex justify-between items-center">
                <div className="font-bold text-sm" style={{ color: C.ink }}>{p.name}</div>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    value={i.qty}
                    onChange={(e) => setQty(i.productId, e.target.value)}
                    className="w-16 text-center p-2 rounded-2xl border"
                    style={{ borderColor: C.kraftDark }}
                  />
                  <span className="text-xs" style={{ color: C.steel }}>{p.unit}</span>
                  <button onClick={() => removeFromList(i.productId)} className="rounded-xl font-bold" style={{ background: C.stamp, color: "#fff", width: 30, height: 30 }}>
                    ✕
                  </button>
                </div>
              </div>
            </ShelfTag>
          );
        })}
      </div>

      <div className="wh-display font-bold text-sm mb-2" style={{ color: C.ink }}>הוסף מוצר לרשימה</div>
      <input
        value={addSearch}
        onChange={(e) => setAddSearch(e.target.value)}
        placeholder="חיפוש מוצר..."
        className="w-full p-2 rounded-2xl border mb-2 text-sm"
        style={{ borderColor: C.kraftDark }}
      />
      <div className="flex flex-col gap-1.5">
        {pickable.slice(0, 30).map((p) => (
          <button
            key={p.id}
            onClick={() => { setQty(p.id, 1); setAddSearch(""); }}
            className="flex justify-between items-center p-2.5 rounded-2xl text-right"
            style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}
          >
            <span className="text-sm font-bold" style={{ color: C.ink }}>{p.name}</span>
            <span className="text-lg font-bold" style={{ color: C.sage }}>+</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function RecoveryBin({ tasks, persistTasks, showToast }) {
  const [log, setLog] = useState(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try { setLog((await loadKey("recovery-log", [])) || []); } catch (e) { setLog([]); }
  }
  useEffect(() => { load(); }, []);

  async function restore(entry) {
    if (busy) return;
    setBusy(true);
    try {
      let base = tasks;
      try { const latest = await loadTasksFresh(); if (Array.isArray(latest)) base = latest; } catch (e) {}
      if (!base.some((t) => t.id === entry.data.id)) {
        await persistTasks([{ ...entry.data }, ...base]);
      }
      const nextLog = (log || []).filter((e) => e.id !== entry.id);
      await saveKey("recovery-log", nextLog);
      setLog(nextLog);
      showToast("שוחזר ✓");
    } finally { setBusy(false); }
  }

  async function removeEntry(entry) {
    const nextLog = (log || []).filter((e) => e.id !== entry.id);
    await saveKey("recovery-log", nextLog);
    setLog(nextLog);
  }

  async function clearAll() {
    if (!window.confirm("לנקות את כל יומן השחזור?")) return;
    await saveKey("recovery-log", []);
    setLog([]);
  }

  if (log === null) return <p className="text-sm text-center py-6" style={{ color: C.steel }}>טוען...</p>;

  return (
    <div>
      <p className="text-sm mb-3" style={{ color: C.steel }}>
        כאן נשמר כל מה שהסנכרון הסיר או דרס - כדי שלא ילך לאיבוד. אפשר לשחזר פריט בחזרה או למחוק מהיומן.
      </p>
      <div className="flex gap-2 mb-3">
        <button onClick={load} className="px-3 py-1.5 rounded-2xl text-sm font-bold" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>🔄 רענן</button>
        {log.length > 0 && (
          <button onClick={clearAll} className="px-3 py-1.5 rounded-2xl text-sm font-bold" style={{ background: C.stamp, color: "#fff" }}>נקה יומן</button>
        )}
      </div>
      {log.length === 0 ? (
        <ShelfTag accent={C.sage}>
          <p className="text-sm text-center" style={{ color: C.steel }}>אין פריטים שנדרסו - הכול תקין 👍</p>
        </ShelfTag>
      ) : (
        <div className="flex flex-col gap-3">
          {log.map((entry) => (
            <ShelfTag key={entry.id} accent={C.stamp}>
              <div className="flex justify-between items-center mb-1">
                <span className="text-xs font-bold px-2 py-0.5 rounded-full" style={{ background: C.stamp, color: "#fff" }}>{entry.kind || "פריט"}</span>
                <span className="text-xs" style={{ color: C.steel }}>{entry.at ? new Date(entry.at).toLocaleString("he-IL", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : ""}</span>
              </div>
              <div className="font-bold text-sm mb-2" style={{ color: C.ink }}>{entry.title}</div>
              <div className="flex gap-2">
                <button onClick={() => restore(entry)} disabled={busy} className="flex-1 py-1.5 rounded-xl text-xs font-bold" style={{ background: C.sage, color: "#fff" }}>↩️ שחזר</button>
                <button onClick={() => removeEntry(entry)} className="px-3 py-1.5 rounded-xl text-xs font-bold" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>הסר מהיומן</button>
              </div>
            </ShelfTag>
          ))}
        </div>
      )}
    </div>
  );
}

function RequestsHistory({ orderRequests, unitRequests, settings }) {
  const [filter, setFilter] = useState("all"); // all | order | unit
  const suppliers = settings?.suppliers || [];

  const orderStatusLabel = { pending: "ממתינה", approved: "אושרה ונשלחה", rejected: "נדחתה" };
  const unitStatusLabel = { open: "טיוטה", submitted: "ממתינה", fulfilled: "נופקה", rejected: "נדחתה" };

  const rows = [];
  (orderRequests || []).forEach((r) => {
    rows.push({
      id: "o-" + r.id,
      kind: "order",
      when: r.decidedAt || r.createdAt || 0,
      who: r.createdByName || "מנהל מטבח",
      status: orderStatusLabel[r.status] || r.status,
      items: r.items || [],
      extra: r.approvedSupplierId ? (suppliers.find((s) => s.id === r.approvedSupplierId)?.name || "") : "",
    });
  });
  (unitRequests || []).forEach((r) => {
    if (r.status === "open") return; // skip unsent drafts
    rows.push({
      id: "u-" + r.id,
      kind: "unit",
      when: r.fulfilledAt || r.submittedAt || r.createdAt || 0,
      who: r.unitName || "יחידה",
      status: unitStatusLabel[r.status] || r.status,
      items: (r.status === "fulfilled" && Array.isArray(r.issuedItems) && r.issuedItems.length) ? r.issuedItems : (r.items || []),
    });
  });

  const shown = rows
    .filter((r) => filter === "all" || r.kind === filter)
    .sort((a, b) => b.when - a.when);

  return (
    <div>
      <div className="flex gap-2 mb-3">
        {[["all", "הכל"], ["order", "📤 בקשות הזמנה"], ["unit", "🧺 בקשות מחסן"]].map(([val, label]) => (
          <button
            key={val}
            onClick={() => setFilter(val)}
            className="px-3 py-1.5 rounded-full text-xs font-bold"
            style={{ background: filter === val ? C.brand : C.kraft, color: filter === val ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}
          >
            {label}
          </button>
        ))}
      </div>

      {shown.length === 0 ? (
        <ShelfTag accent={C.steel}>
          <p className="text-sm text-center" style={{ color: C.steel }}>אין עדיין היסטוריית בקשות.</p>
        </ShelfTag>
      ) : (
        <div className="flex flex-col gap-3">
          {shown.map((r) => (
            <ShelfTag key={r.id} accent={r.kind === "order" ? C.accent : C.sage}>
              <div className="flex justify-between items-center mb-1">
                <span className="text-xs font-bold px-2 py-0.5 rounded-full" style={{ background: r.kind === "order" ? C.accent : C.sage, color: "#fff" }}>
                  {r.kind === "order" ? "📤 בקשת הזמנה" : "🧺 בקשת מחסן"}
                </span>
                <span className="text-xs" style={{ color: C.steel }}>{r.when ? new Date(r.when).toLocaleDateString("he-IL") : ""}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="font-bold text-sm" style={{ color: C.ink }}>{r.who}</span>
                <span className="text-xs font-bold" style={{ color: C.steel }}>{r.status}{r.extra ? ` · ${r.extra}` : ""}</span>
              </div>
              {r.items.length > 0 && (
                <div className="mt-2 flex flex-col gap-0.5">
                  {r.items.map((i, idx) => (
                    <div key={idx} className="flex justify-between text-xs" style={{ color: C.ink }}>
                      <span>{i.name}</span>
                      <span className="font-bold">{i.qty} {i.unit || ""}</span>
                    </div>
                  ))}
                </div>
              )}
            </ShelfTag>
          ))}
        </div>
      )}
    </div>
  );
}

function OrderRequestsAdmin({ orderRequests, persistOrderRequests, settings, products, showToast, notifyUser, currentUser }) {
  const suppliers = settings?.suppliers || [];
  const requests = [...(orderRequests || [])].sort((a, b) => b.createdAt - a.createdAt);

  const [tab, setTab] = useState("pending");
  const [editing, setEditing] = useState(null); // { requestId, items:[...], supplierId, channel }

  const shown = requests.filter((r) => (tab === "pending" ? r.status === "pending" : r.status !== "pending"));
  const pendingCount = requests.filter((r) => r.status === "pending").length;

  function openReview(r) {
    setEditing({
      requestId: r.id,
      items: r.items.map((i) => ({ ...i })),
      supplierId: r.suggestedSupplierId || "",
      channel: "whatsapp",
    });
  }

  function setItemQty(productId, qty) {
    setEditing((cur) => ({
      ...cur,
      items: cur.items.map((i) => (i.productId === productId ? { ...i, qty: Math.max(0, Number(qty) || 0) } : i)),
    }));
  }
  function removeItem(productId) {
    setEditing((cur) => ({ ...cur, items: cur.items.filter((i) => i.productId !== productId) }));
  }

  async function approveAndSend() {
    const req = requests.find((r) => r.id === editing.requestId);
    const items = editing.items.filter((i) => i.qty > 0);
    if (items.length === 0) return showToast("אין מוצרים עם כמות");

    const supplier = suppliers.find((s) => s.id === editing.supplierId);
    const text = items.map((i) => `- ${i.qty} ${i.unit} ${i.name}`).join("\n");

    const res = sendViaChannel(editing.channel, {
      phone: supplier?.phone || settings?.supplierPhone || "",
      email: supplier?.email || settings?.supplierEmail || "",
      text,
      subject: `הזמנת מלאי — ${todayStr()}`,
    });
    if (!res.ok) return showToast(res.error);

    await persistOrderRequests(
      (orderRequests || []).map((r) =>
        r.id === editing.requestId
          ? {
              ...r,
              status: "approved",
              items,
              approvedSupplierId: editing.supplierId,
              decidedAt: Date.now(),
              decidedByName: currentUser.name,
            }
          : r
      )
    );
    if (notifyUser && req) {
      notifyUser(req.createdById, `✅ בקשת ההזמנה שלך אושרה ונשלחה${supplier ? ` ל${supplier.name}` : ""}`, { tab: "order" });
    }
    setEditing(null);
    showToast("הבקשה אושרה ונשלחה");
  }

  async function reject(r) {
    const reason = window.prompt("סיבת הדחייה (אופציונלי):", "");
    if (reason === null) return; // cancelled
    await persistOrderRequests(
      (orderRequests || []).map((x) =>
        x.id === r.id
          ? { ...x, status: "rejected", rejectReason: reason, decidedAt: Date.now(), decidedByName: currentUser.name }
          : x
      )
    );
    if (notifyUser) {
      notifyUser(r.createdById, `❌ בקשת ההזמנה שלך נדחתה${reason ? `: ${reason}` : ""}`, { tab: "order" });
    }
    setEditing(null);
    showToast("הבקשה נדחתה");
  }

  const statusChip = (r) => {
    if (r.status === "approved") return <span className="text-xs px-2 py-0.5 rounded-full font-bold" style={{ background: C.sage, color: "#fff" }}>אושרה</span>;
    if (r.status === "rejected") return <span className="text-xs px-2 py-0.5 rounded-full font-bold" style={{ background: C.stamp, color: "#fff" }}>נדחתה</span>;
    return <span className="text-xs px-2 py-0.5 rounded-full font-bold" style={{ background: C.mustard, color: "#fff" }}>ממתינה</span>;
  };

  return (
    <div>
      <h2 className="wh-display font-black text-lg mb-1" style={{ color: C.ink }}>בקשות הזמנה</h2>
      <p className="text-xs mb-3" style={{ color: C.steel }}>
        בקשות שמנהלי המטבח שלחו. אפשר לערוך כמויות, לבחור ספק, ואז לאשר ולשלוח.
      </p>

      <div className="flex gap-2 mb-4">
        <button
          onClick={() => { setTab("pending"); setEditing(null); }}
          className="flex-1 py-2 rounded-2xl text-sm font-bold"
          style={{ background: tab === "pending" ? C.brand : C.kraft, color: tab === "pending" ? "#fff" : C.ink }}
        >
          ממתינות{pendingCount > 0 ? ` (${pendingCount})` : ""}
        </button>
        <button
          onClick={() => { setTab("history"); setEditing(null); }}
          className="flex-1 py-2 rounded-2xl text-sm font-bold"
          style={{ background: tab === "history" ? C.brand : C.kraft, color: tab === "history" ? "#fff" : C.ink }}
        >
          היסטוריה
        </button>
      </div>

      {shown.length === 0 && (
        <ShelfTag accent={C.steel}>
          <p className="text-sm text-center mb-2" style={{ color: C.steel }}>
            {tab === "pending" ? "אין בקשות ממתינות ✓" : "אין עדיין היסטוריה"}
          </p>
          {tab === "pending" && (
            <p className="text-xs text-center" style={{ color: C.steel, lineHeight: 1.6 }}>
              כמנהל, ההזמנות שלך יוצאות ישירות לספק ולא נכנסות לכאן. המסך הזה מתמלא רק כשעובד שולח בקשה שדורשת את אישורך.
              <br />
              <b>מחפש את הבקשות של המעון?</b> הן נמצאות בניהול ← "בקשות מהמחסן".
            </p>
          )}
        </ShelfTag>
      )}

      <div className="flex flex-col gap-3">
        {shown.map((r) => {
          const reviewing = editing?.requestId === r.id;
          const accent = r.status === "approved" ? C.sage : r.status === "rejected" ? C.stamp : C.mustard;

          return (
            <ShelfTag key={r.id} accent={accent}>
              <div className="flex justify-between items-start mb-2">
                <div>
                  <div className="wh-display font-bold text-sm" style={{ color: C.ink }}>
                    {r.createdByName}
                  </div>
                  <div className="text-xs" style={{ color: C.steel }}>
                    {r.source} · {r.items.length} מוצרים ·{" "}
                    {new Date(r.createdAt).toLocaleString("he-IL", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" })}
                  </div>
                </div>
                {statusChip(r)}
              </div>

              {!reviewing && (
                <div className="flex flex-col gap-1 mb-2">
                  {r.items.map((i) => (
                    <div key={i.productId} className="text-xs flex justify-between" style={{ color: C.steel }}>
                      <span>{i.name}</span>
                      <span className="font-bold" style={{ color: C.ink }}>{i.qty} {i.unit}</span>
                    </div>
                  ))}
                  {r.rejectReason && (
                    <div className="text-xs mt-1" style={{ color: C.stamp }}>סיבה: {r.rejectReason}</div>
                  )}
                </div>
              )}

              {reviewing && (
                <div className="flex flex-col gap-2 mb-2">
                  {editing.items.map((i) => (
                    <div key={i.productId} className="flex items-center gap-2">
                      <span className="flex-1 text-sm" style={{ color: C.ink }}>{i.name}</span>
                      <input
                        type="number"
                        value={i.qty === 0 ? "" : i.qty}
                        onChange={(e) => setItemQty(i.productId, e.target.value)}
                        className="w-16 text-center p-1.5 rounded-xl border"
                        style={{ borderColor: C.kraftDark }}
                      />
                      <span className="text-xs" style={{ color: C.steel }}>{i.unit}</span>
                      <button onClick={() => removeItem(i.productId)} className="text-xs px-2 py-1 rounded-xl" style={{ background: C.stamp, color: "#fff" }}>✕</button>
                    </div>
                  ))}

                  <div>
                    <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>ספק</label>
                    <select
                      value={editing.supplierId}
                      onChange={(e) => setEditing({ ...editing, supplierId: e.target.value })}
                      className="p-2 rounded-2xl border w-full text-sm"
                      style={{ borderColor: C.kraftDark }}
                    >
                      <option value="">ללא ספק (מספר/מייל ברירת מחדל)</option>
                      {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
                  </div>

                  <ChannelPicker value={editing.channel} onChange={(c) => setEditing({ ...editing, channel: c })} />
                </div>
              )}

              {r.status === "pending" && (
                <div className="flex gap-2 mt-2">
                  {reviewing ? (
                    <>
                      <button onClick={approveAndSend} className="flex-1 py-2 rounded-2xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
                        ✅ אשר ושלח
                      </button>
                      <button onClick={() => reject(r)} className="px-3 py-2 rounded-2xl font-bold text-sm" style={{ background: C.stamp, color: "#fff" }}>
                        דחה
                      </button>
                      <button onClick={() => setEditing(null)} className="px-3 py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink }}>
                        סגור
                      </button>
                    </>
                  ) : (
                    <>
                      <button onClick={() => openReview(r)} className="flex-1 py-2 rounded-2xl font-bold text-sm" style={{ background: C.brand, color: "#fff" }}>
                        בדוק ואשר
                      </button>
                      <button onClick={() => reject(r)} className="px-3 py-2 rounded-2xl font-bold text-sm" style={{ background: C.stamp, color: "#fff" }}>
                        דחה
                      </button>
                    </>
                  )}
                </div>
              )}
            </ShelfTag>
          );
        })}
      </div>
    </div>
  );
}

function TaskCategoriesAdmin({ taskCategories, persistTaskCategories, showToast }) {
  const ICON_CHOICES = ["⚡", "🔧", "🪚", "❄️", "🧹", "🍳", "🚿", "🔨", "🪟", "🚪", "💡", "🧯", "🌱", "📋"];
  const [name, setName] = useState("");
  const [icon, setIcon] = useState("📋");
  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState("");
  const [editIcon, setEditIcon] = useState("📋");

  const cats = taskCategories || [];

  async function add() {
    if (!name.trim()) return showToast("יש להזין שם קטגוריה");
    if (cats.some((c) => c.name.trim() === name.trim())) return showToast("קטגוריה כזו כבר קיימת");
    await persistTaskCategories([...cats, { id: genId(), name: name.trim(), icon }]);
    setName("");
    setIcon("📋");
    showToast("הקטגוריה נוספה");
  }

  async function saveEdit() {
    if (!editName.trim()) return showToast("יש להזין שם קטגוריה");
    await persistTaskCategories(
      cats.map((c) => (c.id === editingId ? { ...c, name: editName.trim(), icon: editIcon } : c))
    );
    setEditingId(null);
    showToast("הקטגוריה עודכנה");
  }

  async function remove(id) {
    if (!window.confirm("למחוק את הקטגוריה? משימות שכבר משויכות אליה יישארו, אבל יוצגו ללא קטגוריה.")) return;
    await persistTaskCategories(cats.filter((c) => c.id !== id));
    showToast("הקטגוריה נמחקה");
  }

  async function move(id, dir) {
    const idx = cats.findIndex((c) => c.id === id);
    const newIdx = idx + dir;
    if (newIdx < 0 || newIdx >= cats.length) return;
    const next = [...cats];
    [next[idx], next[newIdx]] = [next[newIdx], next[idx]];
    await persistTaskCategories(next);
  }

  return (
    <div>
      <h2 className="wh-display font-black text-lg mb-1" style={{ color: C.ink }}>קטגוריות משימות</h2>
      <p className="text-xs mb-3" style={{ color: C.steel }}>
        חשמל, אינסטלציה, נגרות... הקטגוריה נבחרת ביצירת משימה, ואפשר לסנן לפיה במסך המשימות.
      </p>

      <ShelfTag accent={C.mustard} style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 10 }}>
        <div className="text-sm font-bold" style={{ color: C.ink }}>הוסף קטגוריה</div>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="שם הקטגוריה (למשל: גינון)"
          className="p-2 rounded-2xl border"
          style={{ borderColor: C.kraftDark }}
        />
        <div>
          <div className="text-xs font-bold mb-1" style={{ color: C.steel }}>בחר אייקון</div>
          <div className="flex flex-wrap gap-1">
            {ICON_CHOICES.map((ic) => (
              <button
                key={ic}
                onClick={() => setIcon(ic)}
                className="text-lg rounded-xl"
                style={{
                  width: 38,
                  height: 38,
                  background: icon === ic ? C.brand : C.kraft,
                  border: `1.5px solid ${icon === ic ? C.brand : C.kraftDark}`,
                }}
              >
                {ic}
              </button>
            ))}
          </div>
        </div>
        <button onClick={add} className="py-2 rounded-2xl font-bold" style={{ background: C.brand, color: "#fff" }}>
          הוסף
        </button>
      </ShelfTag>

      <div className="flex flex-col gap-2">
        {cats.length === 0 && (
          <p className="text-sm text-center py-6" style={{ color: C.steel }}>אין עדיין קטגוריות</p>
        )}
        {cats.map((c, idx) => (
          <ShelfTag key={c.id} accent={categoryColor(c.name)}>
            {editingId === c.id ? (
              <div className="flex flex-col gap-2">
                <input
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  className="p-2 rounded-2xl border"
                  style={{ borderColor: C.kraftDark }}
                  autoFocus
                />
                <div className="flex flex-wrap gap-1">
                  {ICON_CHOICES.map((ic) => (
                    <button
                      key={ic}
                      onClick={() => setEditIcon(ic)}
                      className="text-lg rounded-xl"
                      style={{
                        width: 34,
                        height: 34,
                        background: editIcon === ic ? C.brand : C.kraft,
                        border: `1.5px solid ${editIcon === ic ? C.brand : C.kraftDark}`,
                      }}
                    >
                      {ic}
                    </button>
                  ))}
                </div>
                <div className="flex gap-2">
                  <button onClick={saveEdit} className="flex-1 py-2 rounded-2xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
                    שמור
                  </button>
                  <button onClick={() => setEditingId(null)} className="flex-1 py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink }}>
                    ביטול
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex justify-between items-center">
                <div className="font-bold text-sm" style={{ color: C.ink }}>
                  {c.icon || "📋"} {c.name}
                </div>
                <div className="flex gap-1">
                  <button onClick={() => move(c.id, -1)} disabled={idx === 0} className="text-xs px-2 py-1 rounded-xl" style={{ background: C.kraft, opacity: idx === 0 ? 0.4 : 1 }}>▲</button>
                  <button onClick={() => move(c.id, 1)} disabled={idx === cats.length - 1} className="text-xs px-2 py-1 rounded-xl" style={{ background: C.kraft, opacity: idx === cats.length - 1 ? 0.4 : 1 }}>▼</button>
                  <button
                    onClick={() => { setEditingId(c.id); setEditName(c.name); setEditIcon(c.icon || "📋"); }}
                    className="text-xs px-2 py-1 rounded-xl"
                    style={{ background: C.kraft }}
                  >
                    ערוך
                  </button>
                  <button onClick={() => remove(c.id)} className="text-xs px-2 py-1 rounded-xl" style={{ background: C.stamp, color: "#fff" }}>מחק</button>
                </div>
              </div>
            )}
          </ShelfTag>
        ))}
      </div>
    </div>
  );
}

function DishTypesAdmin({ dishTypes, persistDishTypes, showToast, menuItems, persistMenuItems, weeklyMenu, persistWeeklyMenu }) {
  const [name, setName] = useState("");
  const [splitId, setSplitId] = useState(null);
  const [splitPick, setSplitPick] = useState({}); // itemId -> "lunch" | "dinner" | "both"
  const canSplit = !!(persistMenuItems && persistWeeklyMenu);

  // Which meals each dish of a row is actually used in on the weekly menu.
  function usageOf(rowId) {
    const use = {};
    Object.values(weeklyMenu || {}).forEach((day) => {
      Object.entries(day || {}).forEach(([sk, map]) => {
        const v = map && map[rowId];
        if (v) (use[v] = use[v] || new Set()).add(sk);
      });
    });
    return use;
  }
  function openSplit(d) {
    const use = usageOf(d.id);
    const pick = {};
    (menuItems || []).filter((m) => m.dishType === d.id).forEach((m) => {
      const u = use[m.id];
      pick[m.id] = !u ? "both" : u.has("lunch") && u.has("dinner") ? "both" : u.has("dinner") ? "dinner" : "lunch";
    });
    setSplitPick(pick);
    setSplitId(d.id);
  }
  // Split one shared row into a lunch row (keeps the id) and a new dinner row.
  // Dishes go to lunch, dinner or both (a copy is made for dinner); dinner menu cells move to the new row.
  async function doSplit() {
    const d = dishTypes.find((x) => x.id === splitId);
    if (!d) return;
    const newId = genId();
    const copyOf = {};
    const nextItems = [];
    (menuItems || []).forEach((m) => {
      if (m.dishType !== d.id) return nextItems.push(m);
      const p = splitPick[m.id] || "both";
      if (p === "dinner") { nextItems.push({ ...m, dishType: newId }); copyOf[m.id] = m.id; }
      else if (p === "both") { const c = { ...m, id: genId(), dishType: newId }; nextItems.push(m, c); copyOf[m.id] = c.id; }
      else nextItems.push(m);
    });
    const nextMenu = {};
    Object.entries(weeklyMenu || {}).forEach(([dk, day]) => {
      nextMenu[dk] = { ...(day || {}) };
      const din = day && day.dinner;
      if (din && din[d.id] !== undefined) {
        const nd = { ...din };
        const v = nd[d.id];
        delete nd[d.id];
        if (v) nd[newId] = copyOf[v] || v;
        nextMenu[dk].dinner = nd;
      }
    });
    const idx = dishTypes.findIndex((x) => x.id === d.id);
    const nextTypes = [...dishTypes];
    nextTypes.splice(idx, 1, { ...d, slot: "lunch" }, { id: newId, name: d.name, slot: "dinner" });
    await persistMenuItems(nextItems);
    await persistWeeklyMenu(nextMenu);
    await persistDishTypes(nextTypes);
    setSplitId(null);
    showToast(`"${d.name}" פוצל לצהריים ולערב ✓`);
  }
  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState("");

  async function add() {
    if (!name.trim()) return showToast("יש להזין שם קטגוריה");
    if (dishTypes.some((d) => d.name.trim() === name.trim())) return showToast("קטגוריה כזו כבר קיימת");
    await persistDishTypes([...dishTypes, { id: genId(), name: name.trim() }]);
    setName("");
    showToast("הקטגוריה נוספה");
  }

  async function saveEdit() {
    if (!editName.trim()) return showToast("יש להזין שם");
    await persistDishTypes(dishTypes.map((d) => (d.id === editingId ? { ...d, name: editName.trim() } : d)));
    setEditingId(null);
    setEditName("");
  }

  async function remove(id) {
    await persistDishTypes(dishTypes.filter((d) => d.id !== id));
  }

  async function setSlot(id, slot) {
    await persistDishTypes(dishTypes.map((d) => {
      if (d.id !== id) return d;
      const { slot: _old, ...rest } = d;
      return slot ? { ...rest, slot } : rest;
    }));
    const lbl = MEAL_SLOTS.find(([k]) => k === slot)?.[1];
    showToast(slot ? `השורה תופיע רק ב${lbl} ✓` : "השורה תופיע בכל הארוחות ✓");
  }

  function move(id, dir) {
    const idx = dishTypes.findIndex((d) => d.id === id);
    const newIdx = idx + dir;
    if (newIdx < 0 || newIdx >= dishTypes.length) return;
    const next = [...dishTypes];
    [next[idx], next[newIdx]] = [next[newIdx], next[idx]];
    persistDishTypes(next);
  }

  return (
    <div>
      <ShelfTag accent={C.mustard} style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 10 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>סוגי מנות/קטגוריות בארוחה</div>
        <p className="text-xs" style={{ color: C.steel }}>
          כאן בונים מה מרכיב ארוחה אצלכם - כמה קטגוריות שרוצים (למשל: מנה עיקרית, תוספת, ירקנית, סלט, ללא גלוטן...). כל מוסד יכול לבנות סגנון שונה. ליד כל שורה בוחרים אם היא מופיעה בכל הארוחות או רק בצהריים / רק בערב.
        </p>
        <div className="flex gap-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="לדוגמה: סלט"
            className="flex-1 p-2 rounded-2xl border"
            style={{ borderColor: C.kraftDark }}
          />
          <button onClick={add} className="px-4 rounded-2xl font-bold" style={{ background: C.sage, color: "#fff" }}>+ הוסף</button>
        </div>
      </ShelfTag>

      <div className="flex flex-col gap-2">
        {dishTypes.length === 0 && (
          <p className="text-sm text-center py-4" style={{ color: C.steel }}>אין עדיין קטגוריות - הוסף למעלה</p>
        )}
        {dishTypes.map((d, idx) => (
          <div key={d.id} className="flex flex-wrap justify-between items-center p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
            {editingId === d.id ? (
              <input
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                className="flex-1 p-1 rounded-xl border ml-2"
                style={{ borderColor: C.kraftDark }}
                autoFocus
              />
            ) : (
              <div className="flex items-center gap-2">
                <div className="font-bold text-sm" style={{ color: C.ink }}>{d.name}</div>
                <select
                  value={d.slot || ""}
                  onChange={(e) => setSlot(d.id, e.target.value)}
                  title="באיזו ארוחה השורה מופיעה"
                  className="text-xs px-2 py-1 rounded-full border"
                  style={{ background: d.slot ? "#D6E7F5" : C.paper, color: C.ink, borderColor: C.kraftDark }}
                >
                  <option value="">כל הארוחות</option>
                  {MEAL_SLOTS.map(([sk, sl]) => <option key={sk} value={sk}>רק {sl}</option>)}
                </select>
              </div>
            )}
            <div className="flex gap-1 items-center">
              <button onClick={() => move(d.id, -1)} disabled={idx === 0} className="text-xs px-2 py-1 rounded-xl" style={{ background: C.kraft, opacity: idx === 0 ? 0.4 : 1 }}>▲</button>
              <button onClick={() => move(d.id, 1)} disabled={idx === dishTypes.length - 1} className="text-xs px-2 py-1 rounded-xl" style={{ background: C.kraft, opacity: idx === dishTypes.length - 1 ? 0.4 : 1 }}>▼</button>
              {editingId === d.id ? (
                <button onClick={saveEdit} className="text-xs px-2 py-1 rounded-xl" style={{ background: C.sage, color: "#fff" }}>שמור</button>
              ) : (
                <button onClick={() => { setEditingId(d.id); setEditName(d.name); }} className="text-xs px-2 py-1 rounded-xl" style={{ background: C.kraft }}>ערוך</button>
              )}
              {canSplit && !d.slot && editingId !== d.id && (
                <button onClick={() => (splitId === d.id ? setSplitId(null) : openSplit(d))} className="text-xs px-2 py-1 rounded-xl" style={{ background: "#D6E7F5", color: C.ink }}>✂️ פצל</button>
              )}
              <button onClick={() => remove(d.id)} className="text-xs px-2 py-1 rounded-xl" style={{ background: C.stamp, color: "#fff" }}>מחק</button>
            </div>
            {splitId === d.id && (
              <div className="w-full mt-3 p-3 rounded-xl" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>
                <div className="text-sm font-bold mb-1" style={{ color: C.ink }}>פיצול "{d.name}" לשתי שורות: צהריים וערב</div>
                <p className="text-xs mb-2" style={{ color: C.steel }}>
                  בחר לכל מנה לאיזו שורה היא שייכת. "שניהם" = המנה תופיע בשתי השורות. מה שכבר משובץ בתפריט הערב יעבור לשורת הערב.
                </p>
                {Object.keys(splitPick).length === 0 && <p className="text-xs mb-2" style={{ color: C.steel }}>אין מנות בשורה הזו.</p>}
                <div className="flex flex-col gap-1 mb-3" style={{ maxHeight: 260, overflowY: "auto" }}>
                  {(menuItems || []).filter((m) => m.dishType === d.id).map((m) => (
                    <div key={m.id} className="flex items-center justify-between gap-2">
                      <span className="text-sm" style={{ color: C.ink }}>{m.name}</span>
                      <div className="flex gap-1">
                        {[["lunch", "צהריים"], ["dinner", "ערב"], ["both", "שניהם"]].map(([k, l]) => (
                          <button key={k} onClick={() => setSplitPick((p) => ({ ...p, [m.id]: k }))} className="text-xs px-2 py-1 rounded-lg font-bold"
                            style={{ background: splitPick[m.id] === k ? C.sage : C.kraft, color: splitPick[m.id] === k ? "#fff" : C.ink }}>{l}</button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="flex gap-2">
                  <button onClick={doSplit} className="flex-1 py-2 rounded-xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>✂️ פצל</button>
                  <button onClick={() => setSplitId(null)} className="px-4 py-2 rounded-xl text-sm" style={{ background: C.kraft, color: C.ink }}>ביטול</button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function MenuAdmin({ menuItems, persistMenuItems, products, persistProducts, showToast, weeklyMenu, persistWeeklyMenu, dishTypes }) {
  /* Adds a missing product straight to inventory without leaving the meal being built. */
  async function quickAddProduct(rawName) {
    const name = (rawName || "").trim();
    if (!name) return null;
    const existing = (products || []).find((p) => p.name === name);
    if (existing) return existing;
    if (!persistProducts) {
      showToast("לא ניתן להוסיף מוצר מכאן");
      return null;
    }
    const newProduct = {
      id: genId(),
      name,
      barcode: "",
      quantity: 0,
      threshold: 1,
      price: 0,
      unit: "יח׳",
      unitsPerCarton: 0,
      category: "",
      supplierId: "",
      unitVisible: true,
      imageData: null,
    };
    await persistProducts([...(products || []), newProduct]);
    showToast(`"${name}" נוסף למלאי — אפשר להשלים פרטים במסך מוצרים`);
    return newProduct;
  }

  const emptyEdit = { name: "", category: "בשרי", dishType: "", ingredients: [] };
  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState(emptyEdit);
  const [editIngProductId, setEditIngProductId] = useState(products[0]?.id || "");
  const [editIngQty, setEditIngQty] = useState(1);

  const [mealCategory, setMealCategory] = useState("בשרי");
  const [rows, setRows] = useState([]);
  const [assignDay, setAssignDay] = useState("");
  const [assignMeal, setAssignMeal] = useState("lunch");

  useEffect(() => {
    if (rows.length === 0 && dishTypes.length > 0) {
      setRows(dishTypes.map((d) => ({ rowId: genId(), dishType: d.id, locked: true, name: "", ingredients: [] })));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dishTypes.length]);

  function addRow() {
    setRows((r) => [...r, { rowId: genId(), dishType: "", locked: false, name: "", ingredients: [] }]);
  }
  function removeRow(rowId) {
    setRows((r) => r.filter((row) => row.rowId !== rowId));
  }
  function updateRow(rowId, fields) {
    setRows((r) => r.map((row) => (row.rowId === rowId ? { ...row, ...fields } : row)));
  }
  function addIngredientToRow(rowId) {
    setRows((r) =>
      r.map((row) =>
        row.rowId === rowId
          ? { ...row, ingredients: [...row.ingredients, { ingId: genId(), label: "", productId: "", qty: 1 }] }
          : row
      )
    );
  }
  function updateIngredientInRow(rowId, key, fields) {
    setRows((r) =>
      r.map((row) =>
        row.rowId === rowId
          ? { ...row, ingredients: row.ingredients.map((i) => ((i.ingId || i.productId) === key ? { ...i, ...fields } : i)) }
          : row
      )
    );
  }
  function removeIngredientFromRow(rowId, key) {
    setRows((r) =>
      r.map((row) => (row.rowId === rowId ? { ...row, ingredients: row.ingredients.filter((i) => (i.ingId || i.productId) !== key) } : row))
    );
  }

  async function createMeal() {
    const filled = rows.filter((r) => r.name.trim());
    if (filled.length === 0) return showToast("מלא לפחות שורה אחת עם שם מנה");
    const missingType = filled.find((r) => !r.dishType);
    if (missingType) return showToast("בחר סוג מנה לכל שורה שמילאת");

    const created = filled.map((r) => ({
      id: genId(),
      name: r.name.trim(),
      category: mealCategory,
      dishType: r.dishType,
      ingredients: r.ingredients.filter((i) => i.productId),
    }));
    await persistMenuItems([...menuItems, ...created]);

    if (assignDay && persistWeeklyMenu) {
      const daySlots = weeklyMenu[assignDay] || {};
      const slotTypes = { ...(daySlots[assignMeal] || {}) };
      created.forEach((item) => {
        slotTypes[item.dishType] = item.id;
      });
      await persistWeeklyMenu({ ...weeklyMenu, [assignDay]: { ...daySlots, [assignMeal]: slotTypes } });
    }

    setRows(dishTypes.map((d) => ({ rowId: genId(), dishType: d.id, locked: true, name: "", ingredients: [] })));
    setAssignDay("");
    showToast(assignDay ? "הארוחה נשמרה ושובצה ללוח השבועי" : "הארוחה נשמרה");
  }

  function startEdit(m) {
    setEditForm({ ...m, ingredients: Array.isArray(m.ingredients) ? m.ingredients : [] });
    setEditingId(m.id);
  }
  function addEditIngredient() {
    setEditForm((f) => ({ ...f, ingredients: [...f.ingredients, { ingId: genId(), label: "", productId: "", qty: 1 }] }));
  }
  function updateEditIngredient(key, fields) {
    setEditForm((f) => ({ ...f, ingredients: f.ingredients.map((i) => ((i.ingId || i.productId) === key ? { ...i, ...fields } : i)) }));
  }
  function removeEditIngredient(key) {
    setEditForm((f) => ({ ...f, ingredients: f.ingredients.filter((i) => (i.ingId || i.productId) !== key) }));
  }
  async function saveEdit() {
    if (!editForm.name.trim()) return showToast("יש להזין שם מנה");
    await persistMenuItems(menuItems.map((m) => (m.id === editingId ? { ...editForm, id: editingId } : m)));
    setEditingId(null);
    showToast("המנה עודכנה");
  }

  async function remove(id) {
    await persistMenuItems(menuItems.filter((m) => m.id !== id));
  }

  return (
    <div>
      <ShelfTag accent={C.mustard} style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>בניית ארוחה</div>
        <p className="text-xs" style={{ color: C.steel }}>
          שורה אחת לכל סוג מנה שהגדרת (במסך "סוגי מנות"). מלא מה שרלוונטי, ואפשר להוסיף עוד שורות בכפתור למטה.
        </p>

        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>כשרות הארוחה</label>
          <select value={mealCategory} onChange={(e) => setMealCategory(e.target.value)} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
            <option value="בשרי">בשרי</option>
            <option value="חלבי">חלבי</option>
            <option value="פרווה">פרווה</option>
          </select>
        </div>

        {dishTypes.length === 0 && (
          <p className="text-xs" style={{ color: C.steel }}>אין עדיין סוגי מנות מוגדרים - הוסף במסך ניהול ← סוגי מנות כדי להתחיל.</p>
        )}

        {rows.map((row) => (
          <div key={row.rowId} className="p-3 rounded-2xl" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>
            <div className="flex justify-between items-center mb-2">
              {row.locked ? (
                <div className="font-bold text-sm" style={{ color: C.accent }}>
                  {dishTypes.find((d) => d.id === row.dishType)?.name || "סוג לא ידוע"}
                </div>
              ) : (
                <select
                  value={row.dishType}
                  onChange={(e) => updateRow(row.rowId, { dishType: e.target.value })}
                  className="flex-1 p-2 rounded-xl border text-sm ml-2"
                  style={{ borderColor: C.kraftDark }}
                >
                  <option value="">בחר סוג מנה</option>
                  {dishTypes.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              )}
              <button onClick={() => removeRow(row.rowId)} className="text-xs px-2 py-1 rounded-xl" style={{ background: C.stamp, color: "#fff" }}>✕ הסר שורה</button>
            </div>
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>המנה (מהמלאי) — הבחירה היא גם השם וגם המוצר</label>
            {(() => {
              const mainIng = findMainIngredient(row.ingredients, row.name, products);
              const mainKey = mainIng ? (mainIng.ingId || mainIng.productId) : null;
              return (
                <div className="flex gap-2 mb-3">
                  <div className="flex-1">
                    <ProductAutocomplete
                      products={products}
                      value={row.name}
                      valueMode="name"
                      bold
                      placeholder="הקלד אות לחיפוש מנה..."
                      onCreateProduct={quickAddProduct}
                      onPick={(p) =>
                        updateRow(row.rowId, {
                          name: p.name,
                          ingredients: applyMainProduct(row.ingredients, row.name, products, p),
                        })
                      }
                    />
                  </div>
                  <input
                    type="number"
                    value={mainIng ? mainIng.qty : 1}
                    onChange={(e) => mainKey && updateIngredientInRow(row.rowId, mainKey, { qty: Number(e.target.value) })}
                    disabled={!mainIng}
                    className="w-14 p-2 rounded-xl border text-center text-sm"
                    style={{ borderColor: C.kraftDark, background: mainIng ? "#fff" : C.paper }}
                  />
                </div>
              );
            })()}
            <RowIngredientPicker
              products={products}
              ingredients={(row.ingredients || []).filter((i) => i !== findMainIngredient(row.ingredients, row.name, products))}
              onAdd={() => addIngredientToRow(row.rowId)}
              onCreateProduct={quickAddProduct}
              onUpdate={(key, fields) => updateIngredientInRow(row.rowId, key, fields)}
              onRemove={(key) => removeIngredientFromRow(row.rowId, key)}
            />
          </div>
        ))}

        <button onClick={addRow} className="py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
          + הוסף שורת מנה
        </button>

        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>שיבוץ ללוח השבועי (אופציונלי)</label>
          <div className="flex gap-2">
            <select value={assignDay} onChange={(e) => setAssignDay(e.target.value)} className="flex-1 p-2 rounded-2xl border" style={{ borderColor: C.kraftDark }}>
              <option value="">— לא לשבץ עכשיו —</option>
              {WEEK_DAYS.map(([val, label], idx) => <option key={val} value={val}>{label} ({weekdayDateLabel(idx)})</option>)}
            </select>
            <select value={assignMeal} onChange={(e) => setAssignMeal(e.target.value)} className="flex-1 p-2 rounded-2xl border" style={{ borderColor: C.kraftDark }}>
              {MEAL_SLOTS.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
            </select>
          </div>
        </div>

        <button onClick={createMeal} className="py-2 rounded-2xl font-bold" style={{ background: C.brand, color: "#fff" }}>
          שמור ארוחה
        </button>
      </ShelfTag>

      {editingId && (
        <ShelfTag accent={C.sage} style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>עריכת מנה</div>
          <label className="text-xs font-bold block" style={{ color: C.steel }}>המנה (מהמלאי) — הבחירה היא גם השם וגם המוצר</label>
          {(() => {
            const mainIng = findMainIngredient(editForm.ingredients, editForm.name, products);
            const mainKey = mainIng ? (mainIng.ingId || mainIng.productId) : null;
            return (
              <div className="flex gap-2">
                <div className="flex-1">
                  <ProductAutocomplete
                    products={products}
                    value={editForm.name}
                    valueMode="name"
                    bold
                    placeholder="הקלד אות לחיפוש מנה..."
                    onCreateProduct={quickAddProduct}
                    onPick={(p) =>
                      setEditForm((f) => ({
                        ...f,
                        name: p.name,
                        ingredients: applyMainProduct(f.ingredients, f.name, products, p),
                      }))
                    }
                  />
                </div>
                <input
                  type="number"
                  value={mainIng ? mainIng.qty : 1}
                  onChange={(e) => mainKey && updateEditIngredient(mainKey, { qty: Number(e.target.value) })}
                  disabled={!mainIng}
                  className="w-14 p-2 rounded-xl border text-center text-sm"
                  style={{ borderColor: C.kraftDark, background: mainIng ? "#fff" : C.paper }}
                />
              </div>
            );
          })()}
          <select value={editForm.category} onChange={(e) => setEditForm({ ...editForm, category: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
            <option value="בשרי">בשרי</option>
            <option value="חלבי">חלבי</option>
            <option value="פרווה">פרווה</option>
          </select>
          <select value={editForm.dishType || ""} onChange={(e) => setEditForm({ ...editForm, dishType: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
            <option value="">בחר סוג מנה</option>
            {dishTypes.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
          <label className="text-xs font-bold block" style={{ color: C.steel }}>תוספות למנה</label>
          <div className="flex flex-col gap-2">
            {editForm.ingredients
              .filter((i) => i !== findMainIngredient(editForm.ingredients, editForm.name, products))
              .map((ing) => {
              const key = ing.ingId || ing.productId;
              return (
                <div key={key} className="p-2 rounded-xl" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>
                  <div className="flex gap-2">
                    <div className="flex-1">
                      <ProductAutocomplete
                        products={products}
                        value={ing.productId}
                        onCreateProduct={quickAddProduct}
                        onChange={(pid) => updateEditIngredient(key, { productId: pid })}
                      />
                    </div>
                    <input type="number" value={ing.qty} onChange={(e) => updateEditIngredient(key, { qty: Number(e.target.value) })} className="w-14 p-2 rounded-xl border text-center text-sm" style={{ borderColor: C.kraftDark }} />
                    <button onClick={() => removeEditIngredient(key)} className="px-3 rounded-xl font-bold" style={{ background: C.stamp, color: "#fff" }}>✕</button>
                  </div>
                </div>
              );
            })}
          </div>
          <button onClick={addEditIngredient} className="w-full py-2 rounded-xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
            + הוסף תוספת
          </button>
          <DishOrderReminderEditor
            key={editingId}
            item={editForm}
            onSave={async (rem) => {
              setEditForm((f) => {
                const { orderReminder, ...rest } = f;
                return rem ? { ...rest, orderReminder: rem } : rest;
              });
            }}
          />
          <p className="text-xs" style={{ color: C.steel }}>התזכורת נשמרת עם "שמור שינויים".</p>
          <div className="flex gap-2">
            <button onClick={saveEdit} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.brand, color: "#fff" }}>שמור שינויים</button>
            <button onClick={() => setEditingId(null)} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.kraft, color: C.ink }}>ביטול</button>
          </div>
        </ShelfTag>
      )}

      <div className="flex flex-col gap-2">
        {menuItems.length === 0 && (
          <p className="text-sm text-center py-4" style={{ color: C.steel }}>אין מנות בתפריט עדיין</p>
        )}
        {menuItems.map((m) => (
          <div key={m.id} className="p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
            <div className="flex justify-between items-center">
              <div>
                <div className="font-bold text-sm" style={{ color: C.ink }}>
                  {m.name} <span style={{ color: categoryColor(m.category) }}>· {m.category}</span>
                  {m.dishType && <span style={{ color: C.steel }}> · {dishTypes.find((d) => d.id === m.dishType)?.name || ""}</span>}
                </div>
                <div className="text-xs mt-1" style={{ color: C.steel }}>
                  {(m.ingredients || []).map((ing) => {
                    const p = products.find((pp) => pp.id === ing.productId);
                    if (!p) return "";
                    return ing.label ? `${ing.label}: ${p.name} (${ing.qty})` : `${p.name} (${ing.qty})`;
                  }).filter(Boolean).join(" · ")}
                </div>
              </div>
              <div className="flex gap-2">
                <button onClick={() => startEdit(m)} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.kraft }}>ערוך</button>
                <button onClick={() => remove(m.id)} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.stamp, color: "#fff" }}>מחק</button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* The "main" ingredient is the one whose product IS the dish name.
   Falls back to matching by name so meals saved before this change still work. */
function findMainIngredient(ingredients, dishName, products) {
  const list = ingredients || [];
  return (
    list.find((i) => i.main) ||
    (dishName ? list.find((i) => (products || []).find((p) => p.id === i.productId)?.name === dishName) : null) ||
    null
  );
}

/* Picking a product sets BOTH the dish name and the dish's main product. */
function applyMainProduct(ingredients, dishName, products, product) {
  const list = ingredients || [];
  const current = findMainIngredient(list, dishName, products);
  if (current) {
    const key = current.ingId || current.productId;
    return list.map((i) => ((i.ingId || i.productId) === key ? { ...i, main: true, productId: product.id } : i));
  }
  return [{ ingId: genId(), main: true, label: "", productId: product.id, qty: 1 }, ...list];
}

/* Type-ahead product picker: type a letter and matching products appear below. */
function ProductAutocomplete({ products, value, onChange, onPick, onCreateProduct, valueMode = "id", placeholder = "הקלד לחיפוש מוצר...", bold = false }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);

  const selected =
    valueMode === "id"
      ? (products || []).find((p) => p.id === value)
      : (products || []).find((p) => p.name === value);

  const display = open ? q : (selected ? selected.name : (valueMode === "name" && value ? value : ""));

  const matches = (products || [])
    .filter((p) => !q.trim() || (p.name || "").includes(q.trim()))
    .slice(0, 30);

  function pick(p) {
    if (onPick) onPick(p);
    else onChange(valueMode === "id" ? p.id : p.name);
    setQ("");
    setOpen(false);
  }

  const typed = q.trim();
  const hasExact = (products || []).some((p) => p.name === typed);

  async function createAndPick() {
    if (!typed || !onCreateProduct) return;
    const created = await onCreateProduct(typed);
    if (created) pick(created);
  }

  return (
    <div style={{ position: "relative" }}>
      <input
        value={display}
        onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onFocus={() => { setQ(""); setOpen(true); }}
        onBlur={() => setTimeout(() => {
          // Forgiving: if they typed a brand-new name that matches no existing product,
          // add it to inventory automatically so it isn't silently lost on save.
          const t = q.trim();
          if (t && !hasExact && onCreateProduct && matches.length === 0) {
            createAndPick();
          }
          setOpen(false);
        }, 150)}
        placeholder={placeholder}
        className={`p-2 rounded-xl border w-full text-sm ${bold ? "font-bold" : ""}`}
        style={{ borderColor: C.kraftDark, background: C.kraft, fontSize: bold ? "1rem" : undefined }}
      />
      {open && (
        <div
          style={{
            position: "absolute", top: "100%", right: 0, left: 0, zIndex: 40,
            background: C.kraft, border: `1px solid ${C.kraftDark}`, borderRadius: 12,
            marginTop: 4, maxHeight: 200, overflowY: "auto",
            boxShadow: "0 6px 18px rgba(20,33,61,0.15)",
          }}
        >
          {matches.length === 0 && !(typed && onCreateProduct) && (
            <div className="text-xs p-3 text-center" style={{ color: C.steel }}>לא נמצא מוצר תואם</div>
          )}
          {matches.map((p) => (
            <button
              key={p.id}
              onMouseDown={(e) => { e.preventDefault(); pick(p); }}
              className="w-full text-right p-2.5 text-sm"
              style={{ background: C.kraft, color: C.ink, borderBottom: `1px solid ${C.paper}` }}
            >
              {p.name}
              {p.unit && <span style={{ color: C.steel }}> · {p.unit}</span>}
            </button>
          ))}
          {typed && !hasExact && onCreateProduct && (
            <button
              onMouseDown={(e) => { e.preventDefault(); createAndPick(); }}
              className="w-full text-right p-3 text-sm font-bold"
              style={{ background: C.paper, color: C.sage, borderTop: `1px solid ${C.kraftDark}` }}
            >
              ➕ הוסף "{typed}" למלאי ובחר
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function RowIngredientPicker({ products, ingredients, onAdd, onUpdate, onRemove, onCreateProduct }) {
  return (
    <div>
      <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>תוספות למנה</label>
      <div className="flex flex-col gap-2 mb-2">
        {ingredients.length === 0 && (
          <p className="text-xs" style={{ color: C.steel }}>אין תוספות. אפשר להוסיף בכפתור למטה.</p>
        )}
        {ingredients.map((ing) => {
          const key = ing.ingId || ing.productId;
          return (
            <div key={key} className="p-2 rounded-xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
              <div className="flex gap-2">
                <div className="flex-1">
                  <ProductAutocomplete
                    products={products}
                    value={ing.productId}
                    onCreateProduct={onCreateProduct}
                    onChange={(pid) => onUpdate(key, { productId: pid })}
                  />
                </div>
                <input
                  type="number"
                  value={ing.qty}
                  onChange={(e) => onUpdate(key, { qty: Number(e.target.value) })}
                  className="w-14 p-2 rounded-xl border text-center text-sm"
                  style={{ borderColor: C.kraftDark }}
                />
                <button onClick={() => onRemove(key)} className="px-3 rounded-xl font-bold" style={{ background: C.stamp, color: "#fff" }}>✕</button>
              </div>
            </div>
          );
        })}
      </div>
      <button onClick={onAdd} className="w-full py-2 rounded-xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
        + הוסף תוספת
      </button>
    </div>
  );
}

/* Starting set only - the real list lives in settings.productCategories and is editable. */
const DEFAULT_PRODUCT_CATEGORIES = [
  "יבשים",
  "מוצרי ניקיון",
  "חד פעמי",
  "קפואים",
  "קירור / ירקות",
  "אחר",
];

// Best-effort match of an invoice line name to an existing product id.
function bestProductMatch(itemName, products) {
  const n = (itemName || "").trim();
  if (!n) return "";
  let m = products.find((p) => (p.name || "").trim() === n);
  if (m) return m.id;
  m = products.find((p) => n.includes((p.name || "").trim()) || (p.name || "").trim().includes(n));
  if (m) return m.id;
  const nt = n.split(/\s+/).filter(Boolean);
  let best = "", bestScore = 0;
  products.forEach((p) => {
    const pt = (p.name || "").split(/\s+/).filter(Boolean);
    const score = pt.filter((w) => nt.includes(w)).length;
    if (score > bestScore) { bestScore = score; best = p.id; }
  });
  return bestScore > 0 ? best : "";
}

function InvoiceScanner({ products, persistProducts, showToast, onClose }) {
  const SUPABASE_URL = "https://axkgksyoaysvhthbxoee.supabase.co";
  const SUPABASE_ANON_KEY =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImF4a2drc3lvYXlzdmh0aGJ4b2VlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODM0MTMwOTUsImV4cCI6MjA5ODk4OTA5NX0.zHJHvNwmiaFRRijy1HT53thIg72ELa8w0vZmKA9MWgA";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [rows, setRows] = useState(null); // [{ name, price, unit, productId }]
  const [preview, setPreview] = useState(null);

  async function handleFile(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setError("");
    setBusy(true);
    setRows(null);
    try {
      const dataUrl = await new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(r.result);
        r.onerror = () => rej(new Error("read failed"));
        r.readAsDataURL(file);
      });
      setPreview(dataUrl);
      // Phone photos are several MB. Shrink to max 1600px JPEG before sending —
      // much faster on mobile data and avoids uploads that time out or get cut off.
      const small = await new Promise((res) => {
        try {
          const img = new Image();
          img.onload = () => {
            try {
              const max = 1600;
              const k = Math.min(1, max / Math.max(img.width, img.height));
              const c = document.createElement("canvas");
              c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
              c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
              res(c.toDataURL("image/jpeg", 0.8));
            } catch (e) { res(null); }
          };
          img.onerror = () => res(null);
          img.src = dataUrl;
        } catch (e) { res(null); }
      });
      const base64 = String(small || dataUrl).split(",")[1];
      const mediaType = small ? "image/jpeg" : (file.type || "image/jpeg");

      let token = SUPABASE_ANON_KEY;
      try { const sess = await window.auth?.getSession?.(); if (sess?.access_token) token = sess.access_token; } catch (e) {}

      // The deployed Edge Function is "smooth-processor" ("parse-invoice" doesn't exist → "Failed to fetch").
      const resp = await fetch(`${SUPABASE_URL}/functions/v1/smooth-processor`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY },
        body: JSON.stringify({ imageBase64: base64, mediaType }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || "שגיאה בקריאת החשבונית");
      const items = data.items || [];
      if (items.length === 0) { setError("לא זוהו מוצרים בתמונה. נסה תמונה ברורה יותר."); setBusy(false); return; }
      setRows(items.map((it) => ({ name: it.name, price: it.price || 0, unit: it.unit || "", productId: bestProductMatch(it.name, products) })));
    } catch (err) {
      const msg = String(err.message || err);
      setError(/failed to fetch|networkerror|load failed/i.test(msg)
        ? "לא ניתן להתחבר לשרת הסריקה. בדוק חיבור לאינטרנט. אם יש סינון (נטפרי) – ייתכן שהוא חוסם שליחת תמונות לכתובת axkgksyoaysvhthbxoee.supabase.co וצריך לבקש לפתוח אותה."
        : msg);
    }
    setBusy(false);
  }

  function updateRow(i, patch) {
    setRows((cur) => cur.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  }

  async function applyPrices() {
    const updates = (rows || []).filter((r) => r.productId && Number(r.price) > 0);
    if (updates.length === 0) { showToast("אין שורות עם מוצר ומחיר לעדכון"); return; }
    if (typeof window !== "undefined" && !window.confirm(`לעדכן מחיר ל-${updates.length} מוצרים?`)) return;
    const byId = {};
    updates.forEach((r) => { byId[r.productId] = Number(r.price); });
    const next = products.map((p) => (byId[p.id] != null ? { ...p, price: byId[p.id] } : p));
    await persistProducts(next);
    showToast(`עודכנו מחירים ל-${updates.length} מוצרים`);
    onClose();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end" style={{ background: "rgba(35,31,61,0.55)" }} onClick={onClose}>
      <div
        dir="rtl"
        onClick={(e) => e.stopPropagation()}
        style={{ background: C.paper, width: "100%", maxWidth: 520, maxHeight: "90vh", overflowY: "auto", borderRadius: "20px 20px 0 0", padding: 16, margin: "0 auto" }}
      >
        <div className="flex justify-between items-center mb-3">
          <div className="wh-display font-black text-lg" style={{ color: C.ink }}>📸 סריקת חשבונית</div>
          <button onClick={onClose} className="px-3 py-1 rounded-full text-sm font-bold" style={{ background: C.kraft, color: C.ink }}>סגור</button>
        </div>

        {!rows && (
          <div>
            <p className="text-sm mb-3" style={{ color: C.steel }}>
              צלם או העלה תמונה של חשבונית/תעודת משלוח, והמערכת תזהה את המוצרים והמחירים ותתאים אותם למלאי.
            </p>
            <label
              className="block w-full text-center py-3 rounded-2xl font-bold cursor-pointer"
              style={{ background: C.brand, color: "#fff" }}
            >
              {busy ? "קורא את החשבונית…" : "📷 צלם / העלה חשבונית"}
              <input type="file" accept="image/*" onChange={handleFile} style={{ display: "none" }} disabled={busy} />
            </label>
            {busy && <p className="text-xs text-center mt-3" style={{ color: C.steel }}>מזהה מוצרים ומחירים… זה עשוי לקחת כמה שניות.</p>}
            {error && <p className="text-sm mt-3 p-2 rounded-xl" style={{ background: "#fde8e8", color: C.stamp }}>{error}</p>}
          </div>
        )}

        {rows && (
          <div>
            <p className="text-xs mb-2" style={{ color: C.steel }}>
              בדוק את הזיהוי, התאם כל שורה למוצר במלאי (או "דלג"), ותקן מחיר אם צריך. רק שורות עם מוצר ומחיר יעודכנו.
            </p>
            <div className="flex flex-col gap-2 mb-3">
              {rows.map((r, i) => (
                <div key={i} className="p-2 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
                  <div className="text-sm font-bold mb-1" style={{ color: C.ink }}>{r.name}{r.unit ? ` · ${r.unit}` : ""}</div>
                  <div className="flex items-center gap-2">
                    <select
                      value={r.productId}
                      onChange={(e) => updateRow(i, { productId: e.target.value })}
                      className="flex-1 p-2 rounded-xl border text-sm"
                      style={{ borderColor: C.kraftDark, background: r.productId ? "#fff" : "rgba(232,168,77,0.15)" }}
                    >
                      <option value="">— דלג (לא לעדכן) —</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                    <div className="flex items-center gap-1">
                      <span style={{ color: C.steel }}>₪</span>
                      <input
                        type="number"
                        value={r.price === 0 ? "" : r.price}
                        onChange={(e) => updateRow(i, { price: Math.max(0, Number(e.target.value) || 0) })}
                        className="w-20 text-center p-2 rounded-xl border"
                        style={{ borderColor: C.kraftDark }}
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
            <div className="flex gap-2">
              <button onClick={applyPrices} className="flex-1 py-3 rounded-2xl font-bold" style={{ background: C.sage, color: "#fff" }}>
                ✓ עדכן מחירים במלאי
              </button>
              <button onClick={() => { setRows(null); setPreview(null); setError(""); }} className="px-4 rounded-2xl font-bold" style={{ background: C.kraft, color: C.ink }}>
                חשבונית אחרת
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ProductsAdmin({ products, persistProducts, showToast, settings, persistSettings }) {
  const suppliers = settings?.suppliers || [];
  const categories = settings?.productCategories || DEFAULT_PRODUCT_CATEGORIES;
  const [showCatManager, setShowCatManager] = useState(false);
  const [invoiceOpen, setInvoiceOpen] = useState(false);
  const [newCat, setNewCat] = useState("");
  const [renamingCat, setRenamingCat] = useState(null);
  const [renameValue, setRenameValue] = useState("");

  async function persistCategories(next) {
    await persistSettings({ ...settings, productCategories: next });
  }

  async function addCategory() {
    const name = newCat.trim();
    if (!name) return showToast("יש להזין שם קטגוריה");
    if (categories.includes(name)) return showToast("קטגוריה כזו כבר קיימת");
    await persistCategories([...categories, name]);
    setNewCat("");
    showToast(`הקטגוריה "${name}" נוספה`);
  }

  async function renameCategory(oldName) {
    const name = renameValue.trim();
    if (!name) return showToast("יש להזין שם קטגוריה");
    if (name !== oldName && categories.includes(name)) return showToast("קטגוריה כזו כבר קיימת");
    await persistCategories(categories.map((c) => (c === oldName ? name : c)));
    // Keep existing products pointing at the renamed category.
    const affected = products.filter((p) => p.category === oldName);
    if (affected.length > 0) {
      await persistProducts(products.map((p) => (p.category === oldName ? { ...p, category: name } : p)));
    }
    setRenamingCat(null);
    showToast(`שונה ל"${name}"${affected.length ? ` · ${affected.length} מוצרים עודכנו` : ""}`);
  }

  async function removeCategory(name) {
    const inUse = products.filter((p) => p.category === name).length;
    const msg = inUse > 0
      ? `יש ${inUse} מוצרים בקטגוריה "${name}". למחוק אותה? המוצרים יישארו אבל יעברו ל"ללא קטגוריה".`
      : `למחוק את הקטגוריה "${name}"?`;
    if (!window.confirm(msg)) return;
    await persistCategories(categories.filter((c) => c !== name));
    if (inUse > 0) {
      await persistProducts(products.map((p) => (p.category === name ? { ...p, category: "" } : p)));
    }
    showToast("הקטגוריה נמחקה");
  }

  async function moveCategory(name, dir) {
    const idx = categories.indexOf(name);
    const newIdx = idx + dir;
    if (newIdx < 0 || newIdx >= categories.length) return;
    const next = [...categories];
    [next[idx], next[newIdx]] = [next[newIdx], next[idx]];
    await persistCategories(next);
  }

  const empty = { name: "", orderName: "", barcode: "", quantity: 0, threshold: 1, price: 0, unit: "יח׳", unitsPerCarton: 0, weeklyUsage: 0, category: "", supplierId: "", unitVisible: true, imageData: null, altUnit: "", altBaseQty: 1, altEqualsQty: 0, printNote: "", nameEn: "", nameAr: "", pickArea: "", pickShelf: "", pickColor: "" };
  const [form, setForm] = useState(empty);
  const [editingId, setEditingId] = useState(null);
  const [scanningBarcode, setScanningBarcode] = useState(false);
  const fileInputRef = useRef(null);
  const [importing, setImporting] = useState(false);
  const [pasteMode, setPasteMode] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [namesMode, setNamesMode] = useState(false);
  const [namesText, setNamesText] = useState("");
  const [namesRows, setNamesRows] = useState(null); // null while typing; array once previewing
  const [nDefUnit, setNDefUnit] = useState("יח׳");
  const [nDefThreshold, setNDefThreshold] = useState(1);
  const [nDefCategory, setNDefCategory] = useState("");
  const [nDefSupplier, setNDefSupplier] = useState("");
  const [adminSearch, setAdminSearch] = useState("");
  const [visFilter, setVisFilter] = useState("all"); // all | open | hidden
  const [selectedIds, setSelectedIds] = useState([]);
  const [bulkThreshold, setBulkThreshold] = useState("");
  const [bulkLoc, setBulkLoc] = useState({ area: "", shelf: "", color: "" });
  async function applyBulkLocation() {
    if (selectedIds.length === 0) return showToast("בחר לפחות מוצר אחד");
    if (!bulkLoc.area && !bulkLoc.shelf && !bulkLoc.color) return showToast("בחר מקום, צבע או מספר מדף");
    await persistProducts(products.map((p) => (selectedIds.includes(p.id) ? { ...p, pickArea: bulkLoc.area, pickShelf: bulkLoc.shelf.trim(), pickColor: bulkLoc.color } : p)));
    showToast(`${selectedIds.length} מוצרים שויכו למדף`);
    setSelectedIds([]);
  }
  /* Print one sticker per shelf that has products on it (with the product names). */
  function printUsedShelfStickers() {
    const groups = new Map();
    products.forEach((p) => {
      if (!p.pickColor && !p.pickShelf) return;
      const key = [p.pickArea || "", p.pickColor || "", String(p.pickShelf || "").trim()].join("|");
      if (!groups.has(key)) groups.set(key, { area: p.pickArea || "", color: p.pickColor || "", shelf: String(p.pickShelf || "").trim(), names: [] });
      groups.get(key).names.push(p.name);
    });
    const order = ["warehouse", "fridge", "freezer", ""];
    const list = [...groups.values()].sort((a, b) => order.indexOf(a.area) - order.indexOf(b.area) || a.color.localeCompare(b.color) || String(a.shelf).localeCompare(String(b.shelf), undefined, { numeric: true }));
    if (!list.length) return showToast("עוד לא שויכו מוצרים למדפים – סמן מוצרים ושייך מיקום");
    printHtmlDoc(buildShelfStickersHtml(list), () => showToast("הדפדפן חסם את ההדפסה – אשר חלונות קופצים ונסה שוב"));
  }
  /* Blank numbered stickers: every color, numbers 1..N. */
  function printBlankShelfStickers() {
    const n = Number(window.prompt("כמה מספרים לכל צבע? (6 צבעים, 6 מדבקות בעמוד)", "10"));
    if (!n || n < 1) return;
    const list = [];
    PICK_COLORS.forEach(([color]) => { for (let i = 1; i <= Math.min(n, 60); i++) list.push({ area: "", color, shelf: String(i), names: [] }); });
    printHtmlDoc(buildShelfStickersHtml(list), () => showToast("הדפדפן חסם את ההדפסה – אשר חלונות קופצים ונסה שוב"));
  }
  const [bulkCategory, setBulkCategory] = useState("");
  const [bulkSupplier, setBulkSupplier] = useState("");
  const [photoBusy, setPhotoBusy] = useState(false);

  const formRef = useRef(null);

  async function handleProductPhoto(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setPhotoBusy(true);
    try {
      const url = await uploadPickedImage(file);
      setForm((f) => ({ ...f, imageData: url }));
    } catch (err) {
      console.error(err);
    } finally {
      setPhotoBusy(false);
    }
  }

  function toggleSelect(id) {
    setSelectedIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  }

  async function applyBulkThreshold() {
    if (selectedIds.length === 0) return showToast("בחר לפחות מוצר אחד");
    if (bulkThreshold === "" || Number(bulkThreshold) < 0) return showToast("הזן סף מינימום תקין");
    const next = products.map((p) =>
      selectedIds.includes(p.id) ? { ...p, threshold: Number(bulkThreshold) } : p
    );
    await persistProducts(next);
    showToast(`עודכן סף מינימום ל-${bulkThreshold} עבור ${selectedIds.length} מוצרים`);
    setSelectedIds([]);
    setBulkThreshold("");
  }

  async function applyBulkCategory() {
    if (selectedIds.length === 0) return showToast("בחר לפחות מוצר אחד");
    if (!bulkCategory) return showToast("בחר קטגוריה");
    const next = products.map((p) =>
      selectedIds.includes(p.id) ? { ...p, category: bulkCategory } : p
    );
    await persistProducts(next);
    showToast(`עודכנה קטגוריה ל-${selectedIds.length} מוצרים`);
    setSelectedIds([]);
    setBulkCategory("");
  }
  async function applyBulkSupplier() {
    if (selectedIds.length === 0) return showToast("בחר לפחות מוצר אחד");
    const next = products.map((p) =>
      selectedIds.includes(p.id) ? { ...p, supplierId: bulkSupplier || "" } : p
    );
    await persistProducts(next);
    const label = bulkSupplier
      ? suppliers.find((sp) => sp.id === bulkSupplier)?.name || "ספק"
      : "ללא ספק";
    showToast(`${selectedIds.length} מוצרים שויכו ל${label}`);
    setSelectedIds([]);
    setBulkSupplier("");
  }

  async function toggleUnitVisible(product) {
    const next = products.map((p) =>
      p.id === product.id ? { ...p, unitVisible: p.unitVisible === false } : p
    );
    await persistProducts(next);
    showToast(
      product.unitVisible === false
        ? `"${product.name}" נפתח להזמנת יחידות`
        : `"${product.name}" הוסתר מהיחידות`
    );
  }

  async function applyBulkVisibility(visible) {
    if (selectedIds.length === 0) return showToast("בחר לפחות מוצר אחד");
    await persistProducts(
      products.map((p) => (selectedIds.includes(p.id) ? { ...p, unitVisible: visible } : p))
    );
    showToast(
      visible
        ? `${selectedIds.length} מוצרים נפתחו להזמנה ליחידות`
        : `${selectedIds.length} מוצרים הוסתרו מהיחידות`
    );
    setSelectedIds([]);
  }


  function selectAllInCategory(cat) {
    const ids = products.filter((p) => (p.category || "ללא קטגוריה") === cat).map((p) => p.id);
    setSelectedIds((cur) => Array.from(new Set([...cur, ...ids])));
  }

  function startEdit(p) {
    setForm(p);
    setEditingId(p.id);
    setTimeout(() => formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  }

  async function save() {
    if (!form.name.trim()) return showToast("יש להזין שם מוצר");
    let next;
    if (editingId) {
      next = products.map((p) => (p.id === editingId ? { ...form, id: editingId } : p));
    } else {
      next = [...products, { ...form, id: genId() }];
    }
    await persistProducts(next);
    setForm(empty);
    setEditingId(null);
    showToast("המוצר נשמר");
  }

  async function remove(id) {
    await persistProducts(products.filter((p) => p.id !== id));
  }

  function normKey(s) { return String(s).trim().toLowerCase(); }
  function pickField(row, keys) {
    for (const k of Object.keys(row)) {
      if (keys.includes(normKey(k))) return row[k];
    }
    return "";
  }

  async function applyImportedRows(rows) {
    const suppliers = settings?.suppliers || [];
    const newSuppliersFound = [];

    function resolveSupplierId(supplierName) {
      if (!supplierName) return "";
      const clean = supplierName.trim();
      if (!clean) return "";
      const existing = suppliers.find((s) => s.name.trim() === clean);
      if (existing) return existing.id;
      const alreadyQueued = newSuppliersFound.find((s) => s.name === clean);
      if (alreadyQueued) return alreadyQueued.id;
      const id = genId();
      newSuppliersFound.push({ id, name: clean, phone: "" });
      return id;
    }

    const imported = rows
      .map((row) => {
        const name = pickField(row, ["name", "שם", "שם מוצר", "מוצר"]);
        if (!name) return null;
        const barcode = String(pickField(row, ["barcode", "ברקוד", "קוד"]) || "");
        const quantity = Number(pickField(row, ["quantity", "כמות", "מלאי"]) || 0);
        const threshold = Number(pickField(row, ["threshold", "סף", "סף מינימום", "סף מינ׳"]) || 1);
        const price = Number(pickField(row, ["price", "מחיר"]) || 0);
        const unit = String(pickField(row, ["unit", "יחידה", "יח׳"]) || "יח׳");
        const unitsPerCarton = Number(pickField(row, ["unitspercarton", "יחידות בקרטון", "בקרטון", "יח בקרטון"]) || 0);
        const category = String(pickField(row, ["category", "קטגוריה", "קטגוריא"]) || "");
        const supplierName = String(pickField(row, ["supplier", "ספק"]) || "");
        const supplierId = resolveSupplierId(supplierName);
        return { name: String(name), barcode, quantity, threshold, price, unit, unitsPerCarton, category, supplierId };
      })
      .filter(Boolean);

    if (imported.length === 0) {
      showToast("לא נמצאו שורות עם שם מוצר תקין");
      return;
    }

    if (newSuppliersFound.length > 0 && persistSettings) {
      await persistSettings({ ...settings, suppliers: [...suppliers, ...newSuppliersFound] });
    }

    let next = [...products];
    let added = 0, updated = 0;
    for (const item of imported) {
      const normName = (s) => String(s).trim().toLowerCase();
      const existingIdx = item.barcode
        ? next.findIndex((p) => p.barcode && p.barcode === item.barcode)
        : next.findIndex((p) => normName(p.name) === normName(item.name));
      if (existingIdx >= 0) {
        next[existingIdx] = { ...next[existingIdx], ...item };
        updated++;
      } else {
        next.push({ ...item, id: genId() });
        added++;
      }
    }
    await persistProducts(next);
    const supplierNote = newSuppliersFound.length > 0 ? ` (נוצרו ${newSuppliersFound.length} ספקים חדשים - הוסף להם טלפון בהגדרות)` : "";
    showToast(`יובאו ${added} מוצרים חדשים, עודכנו ${updated}${supplierNote}`);
  }

  async function handleFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImporting(true);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array" });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
      await applyImportedRows(rows);
    } catch (err) {
      console.error(err);
      showToast("שגיאה בקריאת הקובץ. ודא שזה קובץ Excel או CSV תקין");
    } finally {
      setImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  function parseNamesList() {
    const lines = namesText.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) { showToast("הדבק שמות מוצרים - שם לכל שורה"); return; }
    const rows = lines.map((l) => {
      const parts = l.split(/[,\t]/).map((x) => x.trim());
      const name = parts[0];
      const qtyRaw = parts[1];
      const qty = qtyRaw !== undefined && qtyRaw !== "" && !isNaN(Number(qtyRaw)) ? Number(qtyRaw) : 0;
      return { name, qty };
    }).filter((r) => r.name);
    setNamesRows(rows);
  }

  async function addNamesList() {
    const rows = namesRows || [];
    const normName = (s) => String(s).trim().toLowerCase();
    let next = [...products];
    let added = 0, skipped = 0;
    for (const r of rows) {
      const nm = (r.name || "").trim();
      if (!nm) continue;
      if (next.some((p) => normName(p.name) === normName(nm))) { skipped++; continue; }
      next.push({
        ...empty,
        id: genId(),
        name: nm,
        quantity: Number(r.qty) || 0,
        threshold: Number(nDefThreshold) || 1,
        unit: r.unit || nDefUnit || "יח׳",
        category: nDefCategory || "",
        supplierId: nDefSupplier || "",
      });
      added++;
    }
    await persistProducts(next);
    showToast(`נוספו ${added} מוצרים${skipped ? `, דילגתי על ${skipped} שכבר קיימים` : ""}`);
    setNamesMode(false); setNamesText(""); setNamesRows(null);
  }

  async function handlePasteImport() {
    if (!pasteText.trim()) return showToast("הדבק קודם נתונים בתיבה");
    setImporting(true);
    try {
      const wb = XLSX.read(pasteText, { type: "string" });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
      await applyImportedRows(rows);
      setPasteText("");
      setPasteMode(false);
    } catch (err) {
      console.error(err);
      showToast("שגיאה בפענוח הטקסט שהודבק");
    } finally {
      setImporting(false);
    }
  }

  function exportToExcel() {
    const rows = products.map((p) => ({
      "שם מוצר": p.name,
      "ברקוד": p.barcode || "",
      "כמות": p.quantity,
      "יחידות בקרטון": p.unitsPerCarton || "",
      "סף מינימום": p.threshold,
      "מחיר": p.price,
      "יחידה": p.unit,
      "קטגוריה": p.category || "",
      "ספק": suppliers.find((s) => s.id === p.supplierId)?.name || "",
    }));
    if (rows.length === 0) {
      rows.push({
        "שם מוצר": "", "ברקוד": "", "כמות": "", "יחידות בקרטון": "",
        "סף מינימום": "", "מחיר": "", "יחידה": "", "קטגוריה": "", "ספק": "",
      });
    }
    const sheet = XLSX.utils.json_to_sheet(rows);
    sheet["!cols"] = [
      { wch: 26 }, { wch: 20 }, { wch: 10 }, { wch: 16 },
      { wch: 12 }, { wch: 10 }, { wch: 12 }, { wch: 18 }, { wch: 20 },
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, "Products");
    XLSX.writeFile(wb, "products-export.xlsx");
    showToast("הקובץ יורד עכשיו");
  }

  return (
    <div>
      {invoiceOpen && (
        <InvoiceScanner products={products} persistProducts={persistProducts} showToast={showToast} onClose={() => setInvoiceOpen(false)} />
      )}
      <div className="mb-4">
        <button
          onClick={() => setInvoiceOpen(true)}
          className="w-full py-3 rounded-2xl font-bold mb-2"
          style={{ background: C.sage, color: "#fff" }}
        >
          📸 סרוק חשבונית ועדכן מחירים
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".xlsx,.xls,.csv"
          onChange={handleFile}
          className="hidden"
        />
        <div className="flex gap-2 mb-2">
          <button
            onClick={exportToExcel}
            className="flex-1 py-2 rounded-2xl font-bold text-sm"
            style={{ background: C.accent, color: "#fff" }}
          >
            📤 ייצוא טבלה לאקסל
          </button>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={importing}
            className="flex-1 py-2 rounded-2xl font-bold text-sm"
            style={{ background: C.mustard, color: C.ink }}
          >
            {importing ? "מייבא..." : "📥 בחר קובץ אקסל/CSV"}
          </button>
          <button
            onClick={() => setPasteMode((v) => !v)}
            className="flex-1 py-2 rounded-2xl font-bold text-sm"
            style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
          >
            📋 הדבקת נתונים
          </button>
        </div>
        <button
          onClick={() => { setNamesMode((v) => !v); setNamesRows(null); }}
          className="w-full mt-2 py-2 rounded-2xl font-bold text-sm"
          style={{ background: C.ink, color: C.paper }}
        >
          📝 הדבקת רשימת שמות (והגדרת כמויות)
        </button>

        {namesMode && (
          <div className="mt-2 p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
            {!namesRows ? (
              <>
                <p className="text-xs mb-2" style={{ color: C.steel }}>
                  הדבק שמות מוצרים - שם אחד לכל שורה. אפשר גם "שם, כמות" (למשל: אורז, 20).
                </p>
                <textarea
                  value={namesText}
                  onChange={(e) => setNamesText(e.target.value)}
                  placeholder={"אורז\nסוכר\nשמן, 12\nקמח"}
                  rows={7}
                  className="w-full p-2 rounded-2xl border text-sm mb-2"
                  style={{ borderColor: C.kraftDark }}
                />
                <button onClick={parseNamesList} className="w-full py-2 rounded-2xl font-bold text-sm" style={{ background: C.accent, color: "#fff" }}>
                  המשך להגדרת כמויות ←
                </button>
              </>
            ) : (
              <>
                <div className="text-xs font-bold mb-1" style={{ color: C.ink }}>הגדרות שיחולו על כל המוצרים:</div>
                <div className="grid grid-cols-2 gap-2 mb-3">
                  <select value={nDefUnit} onChange={(e) => setNDefUnit(e.target.value)} className="p-2 rounded-xl border text-sm" style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }}>
                    <option value="יח׳">יחידה ברירת מחדל: יח׳</option>
                    <option value="קרטון">ברירת מחדל: קרטון</option>
                    <option value="ארגז">ברירת מחדל: ארגז</option>
                    <option value="שק">ברירת מחדל: שק</option>
                    <option value='ק"ג'>ברירת מחדל: ק"ג</option>
                  </select>
                  <input type="number" value={nDefThreshold} onChange={(e) => setNDefThreshold(e.target.value)} placeholder="סף מינימום" className="p-2 rounded-xl border text-sm" style={{ borderColor: C.kraftDark }} />
                  <select value={nDefCategory} onChange={(e) => setNDefCategory(e.target.value)} className="p-2 rounded-xl border text-sm" style={{ borderColor: C.kraftDark, background: C.kraft }}>
                    <option value="">בלי קטגוריה</option>
                    {categories.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                  <select value={nDefSupplier} onChange={(e) => setNDefSupplier(e.target.value)} className="p-2 rounded-xl border text-sm" style={{ borderColor: C.kraftDark, background: C.kraft }}>
                    <option value="">בלי ספק</option>
                    {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
                <div className="text-xs font-bold mb-1" style={{ color: C.ink }}>{namesRows.length} מוצרים - קבע כמות ויחידה לכל אחד:</div>
                <div className="flex flex-col gap-1 mb-3" style={{ maxHeight: 260, overflowY: "auto" }}>
                  {namesRows.map((r, i) => (
                    <div key={i} className="flex items-center gap-1.5">
                      <input
                        value={r.name}
                        onChange={(e) => setNamesRows((rows) => rows.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                        className="flex-1 p-1.5 rounded-lg border text-sm"
                        style={{ borderColor: C.kraftDark }}
                      />
                      <input
                        type="number"
                        value={r.qty}
                        onChange={(e) => setNamesRows((rows) => rows.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))}
                        placeholder="כמות"
                        className="w-14 p-1.5 text-center rounded-lg border text-sm"
                        style={{ borderColor: C.kraftDark }}
                      />
                      <select
                        value={r.unit ?? nDefUnit}
                        onChange={(e) => setNamesRows((rows) => rows.map((x, j) => (j === i ? { ...x, unit: e.target.value } : x)))}
                        className="p-1.5 rounded-lg border text-sm"
                        style={{ borderColor: C.kraftDark, background: C.kraft, color: C.ink }}
                      >
                        <option value="יח׳">יח׳</option>
                        <option value="קרטון">קרטון</option>
                        <option value="ארגז">ארגז</option>
                        <option value="שק">שק</option>
                        <option value='ק"ג'>ק"ג</option>
                        <option value="מארז">מארז</option>
                        <option value="בקבוק">בקבוק</option>
                      </select>
                      <button onClick={() => setNamesRows((rows) => rows.filter((_, j) => j !== i))} className="px-2 py-1 rounded-lg text-xs font-bold" style={{ background: C.stamp, color: "#fff" }}>✕</button>
                    </div>
                  ))}
                </div>
                <div className="flex gap-2">
                  <button onClick={addNamesList} className="flex-1 py-2 rounded-2xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
                    ➕ הוסף {namesRows.length} מוצרים
                  </button>
                  <button onClick={() => setNamesRows(null)} className="px-4 py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                    חזור
                  </button>
                </div>
              </>
            )}
          </div>
        )}
        <p className="text-xs mt-1 text-center" style={{ color: C.steel }}>
          עמודות מזוהות: שם מוצר, ברקוד, כמות, סף מינימום, מחיר, יחידה. אם יש ברקוד - מתאים לפיו; אם אין ברקוד - מתאים לפי שם מדויק. במקרה של התאמה, המוצר מתעדכן ולא מתווסף כפול.
        </p>

        {pasteMode && (
          <div className="mt-2 flex flex-col gap-2">
            <p className="text-xs" style={{ color: C.steel }}>
              פתח את קובץ האקסל, סמן את כל הטבלה כולל שורת הכותרות, העתק (Ctrl+C), והדבק כאן:
            </p>
            <textarea
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder={"שם מוצר\tברקוד\tכמות\tסף מינימום\tמחיר\tיחידה\nאורז\t123456\t20\t5\t24.9\tשק"}
              rows={6}
              className="p-2 rounded-2xl border text-xs"
              style={{ borderColor: C.kraftDark, direction: "ltr", fontFamily: "monospace" }}
            />
            <button
              onClick={handlePasteImport}
              disabled={importing}
              className="py-2 rounded-2xl font-bold text-sm"
              style={{ background: C.sage, color: "#fff" }}
            >
              {importing ? "מייבא..." : "ייבא מהטקסט שהודבק"}
            </button>
          </div>
        )}
      </div>

      <div ref={formRef}>
      <ShelfTag accent={C.sage} style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 10 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>
          {editingId ? "עריכת מוצר" : "הוספת מוצר חדש"}
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>שם מוצר</label>
          <input placeholder="שם מוצר" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} />
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>שם אצל הספק (להזמנה)</label>
          <input placeholder="ריק = אותו שם כמו למעלה" value={form.orderName || ""} onChange={(e) => setForm({ ...form, orderName: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} />
          <p className="text-xs mt-1" style={{ color: C.steel }}>אם הספק מכיר את המוצר בשם אחר (למשל "נתחי עוף"), כתוב אותו כאן — הוא יופיע בהזמנה במקום שם התפריט.</p>
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>ברקוד</label>
          <div className="flex gap-2">
            <input placeholder="ברקוד" value={form.barcode} onChange={(e) => setForm({ ...form, barcode: e.target.value })} className="p-2 rounded-2xl border flex-1" style={{ borderColor: C.kraftDark, direction: "ltr" }} />
            <button
              type="button"
              onClick={() => setScanningBarcode(true)}
              className="px-4 rounded-2xl font-bold whitespace-nowrap"
              style={{ background: C.steel, color: "#fff" }}
            >
              📷 סרוק
            </button>
          </div>
        </div>
        {scanningBarcode && (
          <BarcodeScanner
            onDetected={(code) => {
              const clash = products.find((p) => p.barcode === code && p.id !== editingId);
              if (clash) showToast && showToast(`⚠️ הברקוד כבר משויך ל"${clash.name}"`);
              else showToast && showToast(`ברקוד נקלט: ${code}`);
              setForm((f) => ({ ...f, barcode: code }));
              setScanningBarcode(false);
            }}
            onClose={() => setScanningBarcode(false)}
          />
        )}
        <div className="flex gap-2">
          <div className="flex-1">
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>כמות במלאי</label>
            <input type="number" placeholder="כמות" value={form.quantity === 0 ? "" : form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value === "" ? 0 : Number(e.target.value) })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} />
          </div>
          <div className="flex-1">
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>סף מינימום</label>
            <input type="number" placeholder="סף מינ׳" value={form.threshold === 0 ? "" : form.threshold} onChange={(e) => setForm({ ...form, threshold: e.target.value === "" ? 0 : Number(e.target.value) })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} />
          </div>
        </div>
        <div className="flex gap-2">
          <div className="flex-1">
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>מחיר ליחידה (₪)</label>
            <input type="number" placeholder="מחיר ליחידה" value={form.price === 0 ? "" : form.price} onChange={(e) => setForm({ ...form, price: e.target.value === "" ? 0 : Number(e.target.value) })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} />
          </div>
          <div className="flex-1">
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>יחידת מידה</label>
            <input placeholder="ק״ג, יח׳..." value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} />
          </div>
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>יחידות בקרטון (אופציונלי)</label>
          <input type="number" placeholder="יחידות בקרטון" value={form.unitsPerCarton || ""} onChange={(e) => setForm({ ...form, unitsPerCarton: Number(e.target.value) })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} />
        </div>
        <div className="p-3 rounded-2xl" style={{ background: C.paper, border: `1px dashed ${C.kraftDark}` }}>
          <div className="text-xs font-bold mb-2" style={{ color: C.ink }}>🖨️ הערה קבועה בהדפסת בקשה מהמחסן (אופציונלי)</div>
          <label className="text-xs block mb-1" style={{ color: C.steel }}>יחידה חלופית (אם אין את הרגילה)</label>
          <div className="flex items-center gap-1.5 flex-wrap text-sm" style={{ color: C.ink }}>
            <input type="number" min="1" value={form.altBaseQty || ""} placeholder="3" onChange={(e) => setForm({ ...form, altBaseQty: e.target.value === "" ? 0 : Number(e.target.value) })} className="p-2 rounded-2xl border text-center" style={{ borderColor: C.kraftDark, width: 64 }} />
            <span>{form.unit || "יח׳"} =</span>
            <input type="number" min="0" value={form.altEqualsQty || ""} placeholder="8" onChange={(e) => setForm({ ...form, altEqualsQty: e.target.value === "" ? 0 : Number(e.target.value) })} className="p-2 rounded-2xl border text-center" style={{ borderColor: C.kraftDark, width: 64 }} />
            <input placeholder="שקים קטנים" value={form.altUnit || ""} onChange={(e) => setForm({ ...form, altUnit: e.target.value })} className="p-2 rounded-2xl border flex-1" style={{ borderColor: C.kraftDark, minWidth: 110 }} />
          </div>
          <label className="text-xs block mt-2 mb-1" style={{ color: C.steel }}>הערה חופשית</label>
          <input placeholder="למשל: רק מותג תנובה / לבדוק תוקף" value={form.printNote || ""} onChange={(e) => setForm({ ...form, printNote: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} />
          {productPrintHint(form, 3) && (
            <p className="text-xs mt-2" style={{ color: "#8A4B12" }}>
              דוגמה בהדפסה (3 {form.unit || "יח׳"}): ↳ {productPrintHint(form, 3)}
            </p>
          )}
        </div>
        <div className="p-3 rounded-2xl" style={{ background: C.paper, border: `1px dashed ${C.kraftDark}` }}>
          <div className="text-xs font-bold mb-2" style={{ color: C.ink }}>🌍 ליקוט לעובד שלא קורא עברית (אופציונלי)</div>
          <div className="flex gap-1.5 mb-1.5">
            <input dir="ltr" placeholder="English name" value={form.nameEn || ""} onChange={(e) => setForm({ ...form, nameEn: e.target.value })} className="p-2 rounded-2xl border flex-1" style={{ borderColor: C.kraftDark, minWidth: 0 }} />
            <input dir="rtl" placeholder="الاسم بالعربي" value={form.nameAr || ""} onChange={(e) => setForm({ ...form, nameAr: e.target.value })} className="p-2 rounded-2xl border flex-1" style={{ borderColor: C.kraftDark, minWidth: 0 }} />
          </div>
          <button
            type="button"
            onClick={async () => {
              if (!form.name.trim()) return showToast("קודם יש להזין שם מוצר");
              try {
                const [en, ar] = await Promise.all([translateHe(form.name, "en"), translateHe(form.name, "ar")]);
                setForm((f) => ({ ...f, nameEn: en || f.nameEn, nameAr: ar || f.nameAr }));
              } catch (e) {
                showToast("התרגום האוטומטי לא זמין כרגע – אפשר להקליד ידנית");
              }
            }}
            className="text-xs font-bold px-3 py-1.5 rounded-2xl mb-2"
            style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
          >
            🌐 תרגם אוטומטית
          </button>
          <label className="text-xs block mb-1" style={{ color: C.steel }}>איפה המוצר נמצא</label>
          <div className="flex gap-1.5 flex-wrap mb-2">
            {PICK_AREAS.map(([id, label]) => (
              <button type="button" key={id} onClick={() => setForm({ ...form, pickArea: form.pickArea === id ? "" : id })} className="px-3 py-1.5 rounded-2xl text-sm font-bold" style={{ background: form.pickArea === id ? C.brand : C.kraft, color: form.pickArea === id ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}>
                {label}
              </button>
            ))}
          </div>
          <label className="text-xs block mb-1" style={{ color: C.steel }}>מספר מדף + צבע המדבקה על המדף</label>
          <div className="flex items-center gap-1.5 flex-wrap">
            <input placeholder="3" value={form.pickShelf || ""} onChange={(e) => setForm({ ...form, pickShelf: e.target.value })} className="p-2 rounded-2xl border text-center" style={{ borderColor: C.kraftDark, width: 64 }} />
            {PICK_COLORS.map(([id, hex]) => (
              <button type="button" key={id} title={id} onClick={() => setForm({ ...form, pickColor: form.pickColor === id ? "" : id })} style={{ width: 30, height: 30, borderRadius: 8, background: hex, border: form.pickColor === id ? `3px solid ${C.ink}` : "2px solid #fff", boxShadow: "0 1px 4px rgba(0,0,0,0.25)" }} />
            ))}
          </div>
          <p className="text-xs mt-2" style={{ color: C.steel }}>מדביקים על המדף מדבקה בצבע הזה עם המספר – והעובד רואה בטלפון את אותו ריבוע צבעוני.</p>
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>צריכה שבועית (למעקב הזמנות)</label>
          <input type="number" placeholder={`כמה ${form.unit || "יח׳"} נגמר כל שבוע`} value={form.weeklyUsage || ""} onChange={(e) => setForm({ ...form, weeklyUsage: Number(e.target.value) })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} />
          <p className="text-xs mt-1" style={{ color: C.steel }}>אם תמלא כאן (למשל 33), במסך ההזמנות תירשם כמה הגיע והאפליקציה תתריע להזמין לפני שייגמר.</p>
        </div>
        <div>
          <div className="flex justify-between items-center mb-1">
            <label className="text-xs font-bold" style={{ color: C.steel }}>קטגוריה</label>
            <button
              onClick={() => setShowCatManager((v) => !v)}
              className="text-xs font-bold underline"
              style={{ color: C.accent }}
            >
              {showCatManager ? "סגור ניהול קטגוריות" : "⚙️ נהל קטגוריות"}
            </button>
          </div>
          <select value={form.category || ""} onChange={(e) => setForm({ ...form, category: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
            <option value="">ללא קטגוריה</option>
            {categories.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>

          {showCatManager && (
            <div className="mt-2 p-3 rounded-2xl" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>
              <div className="flex gap-2 mb-3">
                <input
                  value={newCat}
                  onChange={(e) => setNewCat(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && addCategory()}
                  placeholder="שם קטגוריה חדשה"
                  className="flex-1 p-2 rounded-xl border text-sm"
                  style={{ borderColor: C.kraftDark, background: C.kraft }}
                />
                <button onClick={addCategory} className="px-4 rounded-xl font-bold text-sm" style={{ background: C.brand, color: "#fff" }}>
                  הוסף
                </button>
              </div>

              <div className="flex flex-col gap-1.5">
                {categories.map((c, idx) => {
                  const count = products.filter((p) => p.category === c).length;
                  const col = categoryColor(c);
                  return (
                    <div key={c} className="flex items-center gap-1.5 p-2 rounded-xl" style={{ background: C.kraft, borderRight: `4px solid ${col}` }}>
                      {renamingCat === c ? (
                        <>
                          <input
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={(e) => e.key === "Enter" && renameCategory(c)}
                            className="flex-1 p-1.5 rounded-lg border text-sm"
                            style={{ borderColor: C.kraftDark }}
                            autoFocus
                          />
                          <button onClick={() => renameCategory(c)} className="text-xs px-2 py-1 rounded-lg font-bold" style={{ background: C.sage, color: "#fff" }}>שמור</button>
                          <button onClick={() => setRenamingCat(null)} className="text-xs px-2 py-1 rounded-lg" style={{ background: C.kraft, color: C.ink }}>ביטול</button>
                        </>
                      ) : (
                        <>
                          <span className="flex-1 text-sm font-bold" style={{ color: C.ink }}>
                            {c} <span className="font-normal text-xs" style={{ color: C.steel }}>({count})</span>
                          </span>
                          <button onClick={() => moveCategory(c, -1)} disabled={idx === 0} className="text-xs px-1.5 py-1 rounded-lg" style={{ background: C.kraft, opacity: idx === 0 ? 0.35 : 1 }}>▲</button>
                          <button onClick={() => moveCategory(c, 1)} disabled={idx === categories.length - 1} className="text-xs px-1.5 py-1 rounded-lg" style={{ background: C.kraft, opacity: idx === categories.length - 1 ? 0.35 : 1 }}>▼</button>
                          <button onClick={() => { setRenamingCat(c); setRenameValue(c); }} className="text-xs px-2 py-1 rounded-lg" style={{ background: C.kraft, color: C.ink }}>שנה שם</button>
                          <button onClick={() => removeCategory(c)} className="text-xs px-2 py-1 rounded-lg" style={{ background: C.stamp, color: "#fff" }}>מחק</button>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
              <p className="text-xs mt-2" style={{ color: C.steel }}>
                שינוי שם מעדכן אוטומטית את כל המוצרים בקטגוריה.
              </p>
            </div>
          )}
        </div>
        <div>
          <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>ספק קבוע למוצר (אופציונלי)</label>
          <select value={form.supplierId || ""} onChange={(e) => setForm({ ...form, supplierId: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
            <option value="">ללא ספק קבוע</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          {suppliers.length === 0 && (
            <p className="text-xs mt-1" style={{ color: C.steel }}>הוסף ספקים במסך ניהול ← הגדרות כדי לבחור כאן.</p>
          )}
        </div>
        <div className="p-3 rounded-2xl" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>
          <label className="flex items-start gap-2 text-sm" style={{ color: C.ink }}>
            <input
              type="checkbox"
              checked={form.unitVisible !== false}
              onChange={(e) => setForm({ ...form, unitVisible: e.target.checked })}
              style={{ marginTop: 4 }}
            />
            <span>
              <b>👁️ פתוח להזמנת יחידות</b>
              <span className="block text-xs" style={{ color: C.steel }}>
                יחידות כמו המעון יראו את המוצר ויוכלו להזמין אותו ממך. הורד את הסימון כדי להסתיר אותו מהן.
              </span>
            </span>
          </label>
        </div>
        <div>
          <label className="inline-block px-3 py-2 rounded-full text-sm font-bold cursor-pointer" style={{ background: C.paper, border: `1.5px solid ${C.kraftDark}`, color: C.ink }}>
            {photoBusy ? "טוען תמונה..." : form.imageData ? "📷 החלף תמונת מוצר" : "📷 צרף תמונת מוצר"}
            <input type="file" accept="image/*" capture="environment" onChange={handleProductPhoto} className="hidden" />
          </label>
          {form.imageData && (
            <div className="mt-2 relative inline-block">
              <img src={form.imageData} alt="" className="rounded-2xl" style={{ maxHeight: 140, maxWidth: "100%" }} />
              <button onClick={() => setForm({ ...form, imageData: null })} className="absolute -top-2 -left-2 w-6 h-6 rounded-full font-bold text-xs" style={{ background: C.stamp, color: "#fff" }}>✕</button>
            </div>
          )}
        </div>
        <div className="flex gap-2">
          <button onClick={save} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.brand, color: "#fff" }}>
            {editingId ? "שמור שינויים" : "הוסף מוצר"}
          </button>
          {editingId && (
            <button onClick={() => { setForm(empty); setEditingId(null); }} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.kraft, color: C.ink }}>
              ביטול
            </button>
          )}
        </div>
      </ShelfTag>
      </div>

      <div className="flex gap-2 mb-3">
        <button onClick={printUsedShelfStickers} className="flex-1 py-2 rounded-2xl text-xs font-bold" style={{ background: C.brand, color: "#fff" }}>
          🏷️ מדבקות למדפים (עם המוצרים)
        </button>
        <button onClick={printBlankShelfStickers} className="flex-1 py-2 rounded-2xl text-xs font-bold" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
          🏷️ מדבקות ריקות ממוספרות
        </button>
      </div>

      <input
        value={adminSearch}
        onChange={(e) => setAdminSearch(e.target.value)}
        placeholder="חיפוש מוצר..."
        className="p-2 rounded-2xl border w-full mb-3"
        style={{ borderColor: C.kraftDark, background: C.kraft }}
      />

      <div className="flex gap-2 mb-3">
        {[
          ["all", `הכל (${products.length})`],
          ["open", `👁️ פתוחים ליחידות (${products.filter((p) => p.unitVisible !== false).length})`],
          ["hidden", `🚫 מוסתרים (${products.filter((p) => p.unitVisible === false).length})`],
        ].map(([id, label]) => (
          <button
            key={id}
            onClick={() => setVisFilter(id)}
            className="flex-1 py-2 rounded-2xl text-xs font-bold"
            style={{
              background: visFilter === id ? C.brand : C.kraft,
              color: visFilter === id ? "#fff" : C.ink,
              border: `1px solid ${C.kraftDark}`,
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {selectedIds.length > 0 && (
        <ShelfTag accent={C.accent} style={{ marginBottom: 16 }}>
          <div className="text-sm font-bold mb-2" style={{ color: C.ink }}>
            {selectedIds.length} מוצרים נבחרו
          </div>
          <div className="flex gap-2 mb-2">
            <input
              type="number"
              value={bulkThreshold}
              onChange={(e) => setBulkThreshold(e.target.value)}
              placeholder="סף מינימום חדש"
              className="flex-1 p-2 rounded-2xl border text-center"
              style={{ borderColor: C.kraftDark }}
            />
            <button onClick={applyBulkThreshold} className="px-4 rounded-2xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
              עדכן סף
            </button>
          </div>
          <div className="flex gap-2 mb-2">
            <select value={bulkCategory} onChange={(e) => setBulkCategory(e.target.value)} className="flex-1 p-2 rounded-2xl border text-sm" style={{ borderColor: C.kraftDark }}>
              <option value="">בחר קטגוריה חדשה</option>
              {categories.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <button onClick={applyBulkCategory} className="px-4 rounded-2xl font-bold text-sm" style={{ background: C.accent, color: "#fff" }}>
              עדכן קטגוריה
            </button>
          </div>
          <div className="flex gap-2 mb-2">
            <select value={bulkSupplier} onChange={(e) => setBulkSupplier(e.target.value)} className="flex-1 p-2 rounded-2xl border text-sm" style={{ borderColor: C.kraftDark }}>
              <option value="">ללא ספק קבוע</option>
              {suppliers.map((sp) => <option key={sp.id} value={sp.id}>{sp.name}</option>)}
            </select>
            <button onClick={applyBulkSupplier} className="px-4 rounded-2xl font-bold text-sm" style={{ background: C.mustard, color: C.ink }}>
              שייך ספק
            </button>
          </div>
          <div className="p-2 rounded-2xl mb-2" style={{ background: C.paper, border: `1px dashed ${C.kraftDark}` }}>
            <div className="text-xs font-bold mb-1.5" style={{ color: C.ink }}>📍 שייך למדף (לליקוט)</div>
            <div className="flex gap-1.5 flex-wrap mb-1.5">
              {PICK_AREAS.map(([id, label]) => (
                <button key={id} onClick={() => setBulkLoc((b) => ({ ...b, area: b.area === id ? "" : id }))} className="px-2.5 py-1 rounded-2xl text-xs font-bold" style={{ background: bulkLoc.area === id ? C.brand : C.kraft, color: bulkLoc.area === id ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}>{label}</button>
              ))}
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              <input placeholder="מדף" value={bulkLoc.shelf} onChange={(e) => setBulkLoc((b) => ({ ...b, shelf: e.target.value }))} className="p-1.5 rounded-xl border text-center text-sm" style={{ borderColor: C.kraftDark, width: 56 }} />
              {PICK_COLORS.map(([id, hex]) => (
                <button key={id} title={PICK_COLOR_HE[id]} onClick={() => setBulkLoc((b) => ({ ...b, color: b.color === id ? "" : id }))} style={{ width: 26, height: 26, borderRadius: 7, background: hex, border: bulkLoc.color === id ? `3px solid ${C.ink}` : "2px solid #fff", boxShadow: "0 1px 3px rgba(0,0,0,0.25)" }} />
              ))}
              <button onClick={applyBulkLocation} className="px-3 py-1.5 rounded-2xl font-bold text-xs mr-auto" style={{ background: C.accent, color: "#fff" }}>שייך מיקום</button>
            </div>
          </div>
          <div className="flex gap-2 mb-2">
            <button onClick={() => applyBulkVisibility(true)} className="flex-1 py-2 rounded-2xl font-bold text-sm" style={{ background: C.sage, color: "#fff" }}>
              👁️ פתח להזמנת יחידות
            </button>
            <button onClick={() => applyBulkVisibility(false)} className="flex-1 py-2 rounded-2xl font-bold text-sm" style={{ background: C.steel, color: "#fff" }}>
              🚫 הסתר מיחידות
            </button>
          </div>
          {suppliers.length === 0 && (
            <p className="text-xs mb-2" style={{ color: C.steel }}>אין ספקים מוגדרים - הוסף במסך ניהול ← הגדרות.</p>
          )}
          <button onClick={() => setSelectedIds([])} className="w-full py-2 rounded-2xl font-bold text-sm" style={{ background: C.kraft, color: C.ink }}>
            נקה בחירה
          </button>
        </ShelfTag>
      )}

      <div className="flex flex-col gap-4">
        {Object.entries(
          products
            .filter((p) => !adminSearch || (p.name || "").includes(adminSearch) || (p.barcode || "").includes(adminSearch))
            .filter((p) =>
              visFilter === "all"
                ? true
                : visFilter === "open"
                ? p.unitVisible !== false
                : p.unitVisible === false
            )
            .reduce((acc, p) => {
              const cat = p.category || "ללא קטגוריה";
              (acc[cat] = acc[cat] || []).push(p);
              return acc;
            }, {})
        ).map(([cat, items]) => (
          <div key={cat}>
            <div className="flex justify-between items-center mb-2">
              <div className="wh-display font-bold text-sm" style={{ color: C.steel }}>{cat} ({items.length})</div>
              <button onClick={() => selectAllInCategory(cat)} className="text-xs px-2 py-1 rounded-full" style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}>
                סמן את כל הקטגוריה
              </button>
            </div>
            <div className="flex flex-col gap-2">
              {items.map((p) => {
                const openToUnits = p.unitVisible !== false;
                return (
                <div key={p.id} className="flex justify-between items-center p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}`, borderRight: `5px solid ${openToUnits ? C.sage : C.steel}` }}>
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selectedIds.includes(p.id)}
                      onChange={() => toggleSelect(p.id)}
                    />
                    {p.imageData && <img src={p.imageData} alt="" className="rounded-xl" style={{ width: 40, height: 40, objectFit: "cover" }} />}
                    <div>
                      <div className="font-bold text-sm flex items-center gap-1.5" style={{ color: C.ink }}>
                        {p.name}
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded-full font-bold whitespace-nowrap"
                          style={{ background: openToUnits ? C.sage : C.steel, color: "#fff" }}
                        >
                          {openToUnits ? "👁️ פתוח ליחידות" : "🚫 מוסתר"}
                        </span>
                        {(p.pickColor || p.pickShelf) && (
                          <span className="text-[11px] font-black px-1.5 py-0.5 rounded-md whitespace-nowrap" title="מיקום במחסן" style={{ background: Object.fromEntries(PICK_COLORS)[p.pickColor] || C.steel, color: p.pickColor === "yellow" ? "#111" : "#fff" }}>
                            {PICK_AREA_ICON[p.pickArea] || ""}{p.pickShelf || ""}
                          </span>
                        )}
                      </div>
                      <div className="text-xs" style={{ color: C.steel }}>₪{Number(p.price).toFixed(2)} · {p.quantity} {p.unit} · סף: {p.threshold}</div>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={() => toggleUnitVisible(p)}
                      title={openToUnits ? "הסתר מהיחידות" : "פתח להזמנת יחידות"}
                      className="text-xs px-2 py-1 rounded-2xl"
                      style={{ background: openToUnits ? C.sage : C.kraft, color: openToUnits ? "#fff" : C.steel }}
                    >
                      {openToUnits ? "👁️" : "🚫"}
                    </button>
                    <button onClick={() => startEdit(p)} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.kraft }}>ערוך</button>
                    <button onClick={() => remove(p.id)} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.stamp, color: "#fff" }}>מחק</button>
                  </div>
                </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function UsersAdmin({ users, updateUserProfile, deleteUserProfile, showToast, currentUser, settings, persistSettings, taskCategories }) {
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(null);
  const [copied, setCopied] = useState(false);
  const [invitePhone, setInvitePhone] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteChannel, setInviteChannel] = useState("whatsapp");
  const [apkUrl, setApkUrl] = useState(settings?.apkUrl || "");

  async function saveApkUrl() {
    await persistSettings({ ...settings, apkUrl: apkUrl.trim() });
    showToast("קישור ה-APK נשמר");
  }

  async function importInviteContact() {
    if (!("contacts" in navigator && "ContactsManager" in window)) {
      showToast("ייבוא מאנשי קשר זמין רק ב-Chrome באנדרואיד");
      return;
    }
    try {
      const contacts = await navigator.contacts.select(["name", "tel", "email"], { multiple: false });
      if (!contacts || contacts.length === 0) return;
      const c = contacts[0];
      let digits = String(c.tel?.[0] || "").replace(/\D/g, "");
      if (digits.startsWith("0")) digits = "972" + digits.slice(1);
      const mail = (c.email?.[0] || "").trim();

      if (digits) setInvitePhone(digits);
      if (mail) setInviteEmail(mail);

      // Land them on a channel we actually have a destination for.
      if (inviteChannel === "email" && !mail && digits) setInviteChannel("whatsapp");
      if (inviteChannel !== "email" && !digits && mail) setInviteChannel("email");

      if (!digits && !mail) {
        showToast("לאיש הקשר הזה אין טלפון או מייל שמורים");
        return;
      }
      showToast(`נטען: ${c.name?.[0] || "איש קשר"}`);
    } catch (e) {
      console.error("contact import failed", e);
      showToast("הייבוא בוטל או נכשל");
    }
  }

  function startEdit(u) {
    setForm({ contactEmail: "", ...u });
    setEditingId(u.id);
  }

  async function save() {
    await updateUserProfile(editingId, {
      display_name: form.name,
      phone: form.phone,
      contact_email: (form.contactEmail || "").trim(),
      role: form.role,
      permissions: form.permissions,
    });
    setEditingId(null);
    setForm(null);
    showToast("העובד עודכן");
  }

  async function remove(u) {
    if (u.id === currentUser.id) return showToast("אי אפשר למחוק את עצמך");
    if (!window.confirm(`למחוק את ${u.name} מהארגון? הוא לא יוכל יותר לגשת לנתונים.`)) return;
    try {
      await deleteUserProfile(u.id);
      showToast("העובד הוסר מהארגון");
    } catch (e) {
      showToast("שגיאה במחיקה: " + (e?.message || ""));
    }
  }

  function copyOrgId() {
    navigator.clipboard?.writeText(currentUser.orgId).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  function sendInvite() {
    const siteUrl = typeof window !== "undefined" ? window.location.origin : "";
    const apkUrl = (settings?.apkUrl || "").trim();
    // One tap: this link pre-fills the org code, so nobody has to copy anything.
    const joinUrl = `${siteUrl}/?join=${encodeURIComponent(currentUser.orgId)}`;

    const lines = [
      "שלום! מוזמן/ת להצטרף לאפליקציית ניהול המשימות והמלאי שלנו.",
      "",
      "👈 לחץ על הקישור והירשם - הכל כבר ממולא:",
      joinUrl,
    ];
    if (apkUrl) lines.push("", `📱 להורדת האפליקציה לאנדרואיד: ${apkUrl}`);
    lines.push(
      "",
      "──────────",
      "אם הקישור לא עובד, הירשם ידנית עם קוד הארגון הזה:",
      "",
      currentUser.orgId, // alone on its own line - one long-press selects just the code
      ""
    );

    const res = sendViaChannel(inviteChannel, {
      phone: invitePhone,
      email: inviteEmail,
      text: lines.join("\n"),
      subject: "הזמנה להצטרף לאפליקציית ניהול המשימות והמלאי",
    });
    if (!res.ok) showToast(res.error);
  }

  return (
    <div>
      <ShelfTag accent={C.accent} style={{ marginBottom: 16 }}>
        <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>הזמנת עובד חדש</div>
        <p className="text-xs mb-2" style={{ color: C.steel }}>
          עובדים לא נוצרים כאן ישירות - כל אחד נרשם בעצמו, אבל אפשר לשלוח לו הזמנה מוכנה בוואטסאפ עם כל ההוראות:
        </p>
        <div className="mb-2">
          <ChannelPicker value={inviteChannel} onChange={setInviteChannel} label="" />
        </div>
        <div className="flex gap-2 mb-2">
          {inviteChannel === "email" ? (
            <input
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              type="email"
              placeholder="worker@example.com"
              className="flex-1 p-2 rounded-xl border text-sm"
              style={{ borderColor: C.kraftDark, direction: "ltr" }}
            />
          ) : (
            <input
              value={invitePhone}
              onChange={(e) => setInvitePhone(e.target.value)}
              placeholder={inviteChannel === "sms" ? "972501234567" : "972501234567 (אופציונלי)"}
              className="flex-1 p-2 rounded-xl border text-sm"
              style={{ borderColor: C.kraftDark, direction: "ltr" }}
            />
          )}
          <button
            onClick={importInviteContact}
            title="ייבא מאנשי קשר"
            className="px-3 rounded-xl font-bold text-sm"
            style={{ background: C.kraft, color: C.ink, border: `1px solid ${C.kraftDark}` }}
          >
            📇
          </button>
          <button
            onClick={sendInvite}
            className="px-3 rounded-xl font-bold text-sm whitespace-nowrap"
            style={{ background: channelMeta(inviteChannel).color, color: "#fff" }}
          >
            שלח הזמנה
          </button>
        </div>
        <div className="p-2 rounded-xl text-xs mb-2" style={{ background: C.paper, color: C.steel, border: `1px solid ${C.kraftDark}` }}>
          ℹ️ עובד חדש שנרשם רואה <b>משימות בלבד</b> כברירת מחדל. פתח לו מסכים נוספים כאן למטה, בעריכת העובד.
        </div>
        <p className="text-xs mb-1" style={{ color: C.steel }}>או שתף ידנית את מזהה הארגון:</p>        <div className="p-2 rounded-xl text-xs mb-2" style={{ background: C.brand, color: "#fff", direction: "ltr", wordBreak: "break-all", fontFamily: "monospace" }}>
          {currentUser.orgId}
        </div>
        <button onClick={copyOrgId} className="w-full py-1.5 rounded-xl text-xs font-bold mb-2" style={{ background: C.paper, color: C.ink }}>
          {copied ? "הועתק ✓" : "העתק מזהה ארגון"}
        </button>
        <button
          onClick={async () => {
            const link = `${window.location.origin}/?join=${encodeURIComponent(currentUser.orgId)}`;
            try {
              await navigator.clipboard.writeText(link);
              showToast("קישור ההזמנה הועתק ✓");
            } catch (e) {
              showToast("לא ניתן להעתיק - העתק ידנית מהשדה למעלה");
            }
          }}
          className="w-full py-1.5 rounded-xl text-xs font-bold mb-3"
          style={{ background: C.accent, color: "#fff" }}
        >
          🔗 העתק קישור הזמנה (ממלא את הקוד לבד)
        </button>

        <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>
          קישור להורדת APK (אופציונלי - ייכנס להזמנה)
        </label>
        <div className="flex gap-2">
          <input
            value={apkUrl}
            onChange={(e) => setApkUrl(e.target.value)}
            placeholder="https://.../app.apk"
            className="flex-1 p-2 rounded-xl border text-sm"
            style={{ borderColor: C.kraftDark, direction: "ltr" }}
          />
          <button onClick={saveApkUrl} className="px-3 rounded-xl font-bold text-sm" style={{ background: C.brand, color: "#fff" }}>
            שמור
          </button>
        </div>
        <p className="text-xs mt-1" style={{ color: C.steel }}>
          אם ריק - ההזמנה תכיל רק את קישור האתר (שממנו אפשר להתקין כ-PWA).
        </p>
      </ShelfTag>

      {editingId && form && (
        <ShelfTag accent={C.mustard} style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="wh-display font-bold mb-1" style={{ color: C.ink }}>עריכת עובד</div>
          <div>
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>שם</label>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }} />
          </div>
          <div>
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>טלפון (לוואטסאפ / SMS)</label>
            <div className="flex gap-2">
              <input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="972501234567" className="flex-1 p-2 rounded-2xl border" style={{ borderColor: C.kraftDark, direction: "ltr" }} />
              <button
                onClick={async () => {
                  if (!("contacts" in navigator && "ContactsManager" in window)) {
                    showToast("ייבוא מאנשי קשר זמין רק ב-Chrome באנדרואיד");
                    return;
                  }
                  try {
                    const contacts = await navigator.contacts.select(["name", "tel", "email"], { multiple: false });
                    if (!contacts || contacts.length === 0) return;
                    const c = contacts[0];
                    let digits = String(c.tel?.[0] || "").replace(/\D/g, "");
                    if (digits.startsWith("0")) digits = "972" + digits.slice(1);
                    setForm({
                      ...form,
                      phone: digits || form.phone,
                      name: c.name?.[0] || form.name,
                      contactEmail: (c.email?.[0] || "").trim() || form.contactEmail || "",
                    });
                  } catch (e) {
                    console.error(e);
                    if (window.matchMedia("(display-mode: standalone)").matches) {
                      showToast("ייבוא מאנשי קשר לא עובד באפליקציה המותקנת - פתח את האתר בכרום רגיל ונסה שוב");
                    } else {
                      showToast("שגיאה בייבוא איש קשר: " + (e?.message || "לא ידועה"));
                    }
                  }
                }}
                className="px-3 rounded-2xl text-sm font-bold"
                style={{ background: C.accent, color: "#fff" }}
              >
                📇
              </button>
            </div>
          </div>
          <div>
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>מייל ליצירת קשר</label>
            <input
              value={form.contactEmail || ""}
              onChange={(e) => setForm({ ...form, contactEmail: e.target.value })}
              type="email"
              placeholder={form.loginEmail || "worker@example.com"}
              className="p-2 rounded-2xl border w-full"
              style={{ borderColor: C.kraftDark, direction: "ltr" }}
            />
            {form.loginEmail && (
              <p className="text-xs mt-1" style={{ color: C.steel }}>
                מייל ההתחברות שלו: <span style={{ direction: "ltr", display: "inline-block" }}>{form.loginEmail}</span> (לא ניתן לשינוי מכאן)
              </p>
            )}
          </div>
          <div>
            <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>תפקיד</label>
            <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })} className="p-2 rounded-2xl border w-full" style={{ borderColor: C.kraftDark }}>
              {ROLES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
            </select>
            <p className="text-xs mt-1" style={{ color: C.steel }}>
              {ROLES.find((r) => r.id === form.role)?.desc}
            </p>
          </div>

          {form.role !== "manager" && (() => {
            const perms = { ...DEFAULT_PERMISSIONS, ...(form.permissions || {}) };
            const adminPerms = perms.admin || {};
            const setPerm = (key, val) => setForm({ ...form, permissions: { ...perms, [key]: val } });
            const setAdminPerm = (key, val) =>
              setForm({ ...form, permissions: { ...perms, admin: { ...adminPerms, [key]: val } } });

            return (
              <>
                <div>
                  <label className="text-xs font-bold block mb-2" style={{ color: C.steel }}>מסכים ראשיים</label>
                  <div className="flex flex-col gap-2">
                    {[
                      ["inventory", "מלאי"],
                      ["order", "הזמנה"],
                      ["tasks", "משימות"],
                    ].map(([key, label]) => (
                      <label key={key} className="flex items-center gap-2 text-sm" style={{ color: C.ink }}>
                        <input
                          type="checkbox"
                          checked={perms[key] !== false}
                          onChange={(e) => setPerm(key, e.target.checked)}
                        />
                        {label}
                      </label>
                    ))}
                    <label className="flex items-start gap-2 text-sm" style={{ color: C.ink }}>
                      <input
                        type="checkbox"
                        checked={perms.unitRequest === true}
                        onChange={(e) => setPerm("unitRequest", e.target.checked)}
                        style={{ marginTop: 4 }}
                      />
                      <span>
                        בקשה מהמחסן
                        <span className="block text-xs" style={{ color: C.steel }}>
                          ליחידות כמו המעון - מזמינים מהמלאי שלך ואתה מנפיק. אם זו ההרשאה היחידה, הם יראו רק את המסך הזה.
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2 text-sm" style={{ color: C.ink }}>
                      <input
                        type="checkbox"
                        checked={perms.dorms === true}
                        onChange={(e) => setPerm("dorms", e.target.checked)}
                        style={{ marginTop: 4 }}
                      />
                      <span>
                        🛏️ ניהול חדרים
                        <span className="block text-xs" style={{ color: C.steel }}>
                          סידור הבחורים בחדרי הפנימייה - הוספה, העברה, מפת חדרים והדפסה.
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2 text-sm" style={{ color: C.ink }}>
                      <input
                        type="checkbox"
                        checked={perms.hideDashboard === true}
                        onChange={(e) => setPerm("hideDashboard", e.target.checked)}
                        style={{ marginTop: 4 }}
                      />
                      <span>
                        בלי מסך בית (דשבורד)
                        <span className="block text-xs" style={{ color: C.steel }}>
                          העובד ייכנס ישר למסך הראשון שלו ולא יראה את מסך הבית כלל - גם לא בתפריט.
                        </span>
                      </span>
                    </label>
                  </div>
                </div>

                {perms.tasks !== false && (
                  <div className="p-3 rounded-2xl" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>
                    <label className="text-xs font-bold block mb-2" style={{ color: C.steel }}>
                      אילו משימות הוא רואה?
                    </label>
                    <select
                      value={perms.taskScope || "own"}
                      onChange={(e) => setPerm("taskScope", e.target.value)}
                      className="p-2 rounded-2xl border w-full mb-2"
                      style={{ borderColor: C.kraftDark }}
                    >
                      <option value="own">רק משימות שמשויכות אליו</option>
                      <option value="categories">משימות שלו + קטגוריות שאבחר</option>
                      <option value="all">כל המשימות בארגון</option>
                    </select>

                    {(perms.taskScope || "own") === "categories" && (
                      <div>
                        <div className="text-xs font-bold mb-1" style={{ color: C.steel }}>
                          קטגוריות שהוא רשאי לראות (גם אם לא שויכו אליו):
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {(taskCategories || []).map((c) => {
                            const allowed = perms.visibleTaskCategories || [];
                            const on = allowed.includes(c.id);
                            const col = categoryColor(c.name);
                            return (
                              <button
                                key={c.id}
                                onClick={() =>
                                  setPerm(
                                    "visibleTaskCategories",
                                    on ? allowed.filter((x) => x !== c.id) : [...allowed, c.id]
                                  )
                                }
                                className="px-3 py-1.5 rounded-full text-xs font-bold"
                                style={{
                                  background: on ? col : C.kraft,
                                  color: on ? "#fff" : col,
                                  border: `1.5px solid ${col}`,
                                }}
                              >
                                {c.icon || "📋"} {c.name}
                              </button>
                            );
                          })}
                        </div>
                        {(taskCategories || []).length === 0 && (
                          <p className="text-xs" style={{ color: C.steel }}>
                            אין קטגוריות מוגדרות - הוסף בניהול ← קטגוריות משימות.
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {form.role === "supervisor" && (
                  <div className="p-3 rounded-2xl" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>
                    <label className="text-xs font-bold block mb-1" style={{ color: C.steel }}>
                      מסכי ניהול שמנהל המטבח יראה
                    </label>
                    <p className="text-xs mb-2" style={{ color: C.steel }}>
                      סמן רק את מה שאתה רוצה שיראה. אם לא תסמן כלום - הוא לא יראה את תפריט "ניהול" בכלל.
                    </p>
                    <div className="grid grid-cols-2 gap-1.5">
                      {ADMIN_SECTIONS.map((sec) => (
                        <label key={sec.id} className="flex items-center gap-2 text-sm" style={{ color: C.ink }}>
                          <input
                            type="checkbox"
                            checked={!!adminPerms[sec.id]}
                            onChange={(e) => setAdminPerm(sec.id, e.target.checked)}
                          />
                          {sec.label}
                        </label>
                      ))}
                    </div>
                    <p className="text-xs mt-2" style={{ color: C.accent }}>
                      ℹ️ מנהל מטבח לא יכול לשלוח הזמנה לספק בעצמו - הוא שולח בקשה שתגיע אליך לאישור.
                    </p>
                  </div>
                )}
              </>
            );
          })()}
          <div className="flex gap-2">
            <button onClick={save} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.brand, color: "#fff" }}>שמור שינויים</button>
            <button onClick={() => { setForm(null); setEditingId(null); }} className="flex-1 py-2 rounded-2xl font-bold" style={{ background: C.kraft, color: C.ink }}>ביטול</button>
          </div>
        </ShelfTag>
      )}

      <div className="flex flex-col gap-2">
        {users.map((u) => (
          <div key={u.id} className="flex justify-between items-center p-3 rounded-2xl" style={{ background: C.kraft, border: `1px solid ${C.kraftDark}` }}>
            <div>
              <div className="font-bold text-sm" style={{ color: C.ink }}>{u.name} {u.role === "manager" ? "👑" : u.role === "supervisor" ? "🧑\u200d🍳" : ""}</div>
              <div className="text-xs font-bold" style={{ color: C.accent }}>{roleLabel(u.role)}</div>
              <div className="text-xs" style={{ color: C.steel, direction: "ltr", textAlign: "right" }}>{u.phone || "ללא טלפון"}</div>
              <div className="text-xs" style={{ color: C.steel, direction: "ltr", textAlign: "right" }}>
                {u.contactEmail || u.loginEmail || "ללא מייל"}
              </div>
              <div className="text-xs" style={{ color: C.steel, direction: "ltr", textAlign: "right" }}>קוד מזהה: {u.id.slice(0, 8)}</div>
            </div>
            <div className="flex gap-2">
              <button onClick={() => startEdit(u)} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.kraft }}>ערוך</button>
              <button onClick={() => remove(u)} className="text-xs px-2 py-1 rounded-2xl" style={{ background: C.stamp, color: "#fff" }}>מחק</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
