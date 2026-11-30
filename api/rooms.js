/* ============================================================
   ישיבוס → האלפון: API לקריאה בלבד של נתוני החדרים
     GET /api/rooms            X-Api-Key: <מפתח>   (או Authorization: Bearer <מפתח>)
     פרמטרים: ?room=101  ?since=<ISO>  ?format=csv
     GET /api/rooms?status=1   בלי מפתח – רק האם השירות מוגדר ופועל (בלי נתונים)

   מה נחשף נקבע באפליקציה: ניהול חדרים ← 🔗 אלפון.
     - כבוי כברירת מחדל. כשהוא כבוי – כל בקשה נדחית.
     - תמיד: id, name, phone, room (first/last ריקים – השם שמור אצלנו בשדה אחד).
     - רק אם סימנת: wing, shiur, chatan, notes, ורשימת חדרים עם מיטות פנויות.
   אין כאן שום פעולה שמשנה בחורים או חדרים. הדבר היחיד שנכתב הוא יומן הקריאות (alfon-api-log).

   משתני סביבה ב-Vercel:
     ROOMS_API_KEY              המפתח שתמסור למנהל האלפון (לפחות 32 תווים; אפשר ליצור במסך האלפון באפליקציה)
     YEMOT_ORG_ID               מזהה הארגון (כבר קיים)
     SUPABASE_SERVICE_ROLE_KEY  (כבר קיים)
   ============================================================ */
import crypto from "node:crypto";

const SB_URL = process.env.SUPABASE_URL || "https://axkgksyoaysvhthbxoee.supabase.co";
const cleanKey = (v) => String(v || "").trim().replace(/^["']|["']$/g, "").replace(/\s+/g, "");
const SB_KEYS = [...new Set([
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  ...Object.entries(process.env).filter(([k]) => /SUPABASE_(SERVICE_ROLE_KEY|SECRET_KEY)$/.test(k)).map(([, v]) => v),
].map(cleanKey).filter(Boolean))];
let SB_KEY = SB_KEYS[0];
let keyChecked = false;
const ORG = process.env.YEMOT_ORG_ID || process.env.ORG_ID;
const API_KEY = cleanKey(process.env.ROOMS_API_KEY);

const K = {
  rooms: "dorm-rooms",
  students: "dorm-students",
  deletes: "dorm-deletes",
  settings: "alfon-api-settings",
  log: "alfon-api-log",
};

async function pickKey() {
  if (keyChecked) return;
  for (const k of SB_KEYS) {
    try {
      const r = await fetch(`${SB_URL}/rest/v1/kv_store?select=key&limit=1`, { headers: { apikey: k, Authorization: `Bearer ${k}` } });
      if (r.ok) { SB_KEY = k; keyChecked = true; return; }
    } catch (e) {}
  }
  throw new Error("no working Supabase key");
}
const sbHeaders = () => ({ apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" });
const nsKey = (k) => `${ORG}::${k}`;
async function loadKey(base, fallback) {
  const r = await fetch(`${SB_URL}/rest/v1/kv_store?select=value&org_id=eq.${ORG}&shared=eq.true&key=eq.${encodeURIComponent(nsKey(base))}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error(`load ${base} ${r.status}`);
  const rows = await r.json();
  return rows.length ? rows[0].value : fallback;
}
async function saveKey(base, value) {
  const r = await fetch(`${SB_URL}/rest/v1/kv_store?on_conflict=org_id,key,shared`, {
    method: "POST",
    headers: { ...sbHeaders(), Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ org_id: ORG, key: nsKey(base), shared: true, value, updated_at: new Date().toISOString() }),
  });
  if (!r.ok) throw new Error(`save ${base} ${r.status}`);
}

/* ---------- עזרים ---------- */
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();
const sameKey = (a, b) => !!a && !!b && crypto.timingSafeEqual(sha(a), sha(b));
const digits = (p) => {
  let d = String(p || "").replace(/\D/g, "");
  if (d.startsWith("972")) d = "0" + d.slice(3);
  return d;
};
const iso = (ts) => (ts ? new Date(ts).toISOString() : "");
const str = (v) => (v == null ? "" : String(v));
const defaultWing = (num) => `קומה ${Math.floor(Number(num) / 100)}`;
const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/** אותה לוגיקה כמו "תצוגה מקדימה" במסך האלפון באפליקציה */
export function buildPayload({ rooms, students, settings, roomFilter, since }) {
  const ex = (settings && settings.extra) || {};
  const roomByNum = new Map(rooms.map((r) => [Number(r.num), r]));
  const wingOf = (num) => { const r = roomByNum.get(Number(num)); return r ? (r.wing || defaultWing(r.num)) : ""; };
  const fields = ["id", "name", "first", "last", "phone", "room", "updatedAt"];
  if (ex.wing) fields.push("wing");
  if (ex.shiur) fields.push("shiur");
  if (ex.chatan) fields.push("chatan");
  if (ex.notes) fields.push("notes");

  let list = students;
  if (roomFilter) list = list.filter((s) => str(s.room) === roomFilter);
  if (since) list = list.filter((s) => !s.updatedAt || s.updatedAt >= since);

  const out = list.map((s) => {
    const room = s.room != null && s.room !== "" && roomByNum.has(Number(s.room)) ? String(Number(s.room)) : "";
    const row = { id: str(s.id), name: str(s.name).trim(), first: "", last: "", phone: digits(s.phone), room, updatedAt: iso(s.updatedAt) };
    if (ex.wing) row.wing = room ? wingOf(room) : "";
    if (ex.shiur) row.shiur = str(s.shiur);
    if (ex.chatan) row.chatan = !!s.chatan;
    if (ex.notes) row.notes = str(s.notes);
    return row;
  }).sort((a, b) => (Number(a.room) || 99999) - (Number(b.room) || 99999) || a.name.localeCompare(b.name, "he"));

  const payload = { ok: true, updated: "", fields, count: out.length };
  const stamps = [...students, ...rooms].map((x) => Number(x.updatedAt) || 0);
  payload.updated = iso(Math.max(0, ...stamps)) || new Date().toISOString();

  if (ex.rooms) {
    const count = new Map();
    students.forEach((s) => { if (s.room != null && s.room !== "") count.set(Number(s.room), (count.get(Number(s.room)) || 0) + 1); });
    payload.rooms = [...rooms]
      .filter((r) => !roomFilter || String(Number(r.num)) === roomFilter)
      .sort((a, b) => Number(a.num) - Number(b.num))
      .map((r) => {
        const beds = Number(r.beds) || 0, occupied = count.get(Number(r.num)) || 0;
        const row = { room: String(Number(r.num)), wing: r.wing || defaultWing(r.num), beds, occupied, free: Math.max(0, beds - occupied) };
        if (ex.notes) row.notes = str(r.notes);
        return row;
      });
  }
  payload.students = out;
  return payload;
}

function toCsv(rows, fields) {
  const cell = (v) => { const s = typeof v === "boolean" ? (v ? "כן" : "") : str(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return "﻿" + [fields.join(","), ...rows.map((r) => fields.map((f) => cell(r[f])).join(","))].join("\r\n");
}

async function writeLog(entry) {
  try {
    const list = (await loadKey(K.log, [])) || [];
    await saveKey(K.log, [{ id: genId(), at: Date.now(), ...entry }, ...list].slice(0, 300));
  } catch (e) { console.error("rooms api log", e); }
}

export default async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "X-Api-Key, Authorization");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET" && req.method !== "HEAD") return res.status(405).json({ error: "קריאה בלבד – רק GET" });

  const q = req.query || {};
  if (!ORG || !SB_KEYS.length) return res.status(503).json({ error: "השירות לא מוגדר" });

  // בדיקת מצב בלי נתונים (משמשת את המסך באפליקציה)
  if (q.status) {
    try {
      await pickKey();
      const settings = (await loadKey(K.settings, {})) || {};
      return res.status(200).json({ ok: true, configured: API_KEY.length >= 32, enabled: !!settings.enabled });
    } catch (e) { return res.status(500).json({ error: "שגיאה" }); }
  }

  if (API_KEY.length < 32) return res.status(503).json({ error: "השירות עדיין לא הופעל" });

  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const ua = String(req.headers["user-agent"] || "").slice(0, 80);
  const given = cleanKey(req.headers["x-api-key"] || String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
  const query = Object.keys(q).filter((k) => ["room", "since", "format"].includes(k)).map((k) => `${k}=${str(q[k]).slice(0, 40)}`).join("&");

  try {
    await pickKey();
    const settings = (await loadKey(K.settings, {})) || {};

    if (!sameKey(given, API_KEY)) {
      // הגנה מניחוש: 10 ניסיונות שגויים מאותה כתובת ברבע שעה → חסימה זמנית
      const log = (await loadKey(K.log, [])) || [];
      const bad = log.filter((e) => e && !e.ok && e.reason === "key" && e.ip === ip && Date.now() - e.at < 15 * 60000).length;
      await writeLog({ ok: false, reason: "key", status: bad >= 10 ? 429 : 403, ip, ua, query });
      if (bad >= 10) return res.status(429).json({ error: "יותר מדי ניסיונות עם מפתח שגוי. נסו שוב בעוד רבע שעה" });
      return res.status(given ? 403 : 401).json({ error: given ? "מפתח שגוי" : "חסר מפתח (X-Api-Key)" });
    }
    if (!settings.enabled) {
      await writeLog({ ok: false, reason: "off", status: 403, ip, ua, query });
      return res.status(403).json({ error: "הגישה כבויה כרגע אצל מנהל ישיבוס" });
    }

    const [rooms, students, dels] = await Promise.all([loadKey(K.rooms, []), loadKey(K.students, []), loadKey(K.deletes, [])]);
    const gone = new Set(dels || []);
    const liveRooms = (rooms || []).filter((r) => r && !gone.has(r.id));
    const liveStudents = (students || []).filter((s) => s && !gone.has(s.id));

    const roomFilter = q.room ? String(Number(String(q.room).replace(/\D/g, "")) || "") : "";
    let since = 0;
    if (q.since) {
      since = Date.parse(String(q.since));
      if (!Number.isFinite(since)) return res.status(400).json({ error: "since לא תקין (צריך תאריך ISO)" });
    }
    const payload = buildPayload({ rooms: liveRooms, students: liveStudents, settings, roomFilter, since });
    await writeLog({ ok: true, status: 200, count: payload.count, ip, ua, query });

    if (String(q.format || "").toLowerCase() === "csv") {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="rooms.csv"');
      return res.status(200).send(toCsv(payload.students, payload.fields));
    }
    return res.status(200).json(payload);
  } catch (e) {
    console.error("rooms api", e);
    return res.status(500).json({ error: "שגיאה בשרת, נסו שוב מאוחר יותר" });
  }
}
