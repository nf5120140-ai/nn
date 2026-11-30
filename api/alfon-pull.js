/* ============================================================
   ישיבוס ← האלפון: קריאה בלבד של רשימת הבחורים (שם, טלפון, חדר)
   נקרא רק מהמסך "ניהול חדרים ← 🔗 אלפון", אחרי שמנהל לחץ "אני מאשר".
   - הפונקציה לא כותבת כלום: לא באלפון ולא בישיבוס. ההשוואה והאישור נעשים במסך.
   - מפתח האלפון נשאר כאן בשרת ולא מגיע לדפדפן.
   - רק משתמש מחובר עם תפקיד "manager" באותו ארגון.

   משתני סביבה ב-Vercel:
     ALFON_API_KEY              המפתח שקיבלת ממנהל האלפון (מתחיל ב-alf_)
     YEMOT_ORG_ID               מזהה הארגון (כבר קיים בשביל הקו הטלפוני)
     SUPABASE_SERVICE_ROLE_KEY  (כבר קיים)
   ============================================================ */

const SB_URL = process.env.SUPABASE_URL || "https://axkgksyoaysvhthbxoee.supabase.co";
const cleanKey = (v) => String(v || "").trim().replace(/^["']|["']$/g, "").replace(/\s+/g, "");
const SB_KEYS = [...new Set([
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  ...Object.entries(process.env).filter(([k]) => /SUPABASE_(SERVICE_ROLE_KEY|SECRET_KEY)$/.test(k)).map(([, v]) => v),
].map(cleanKey).filter(Boolean))];
const ORG = process.env.YEMOT_ORG_ID || process.env.ORG_ID;
const ALFON_KEY = cleanKey(process.env.ALFON_API_KEY);
const ALFON_URL = "https://aivr-systems.netlify.app/api/alfon-list";

/** מוודא שהמבקש מחובר, מנהל, ומאותו ארגון. מחזיר שם להצגה או זורק שגיאה */
async function requireManager(token) {
  if (!token) throw Object.assign(new Error("יש להתחבר לאפליקציה"), { status: 401 });
  for (const k of SB_KEYS) {
    const u = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: k, Authorization: `Bearer ${token}` } });
    if (u.status === 401 || u.status === 403) {
      // אולי המפתח של השרת הוא זה שלא התקבל – ננסה את הבא; אם כולם נכשלו, ההתחברות לא בתוקף
      continue;
    }
    if (!u.ok) continue;
    const user = await u.json();
    const p = await fetch(`${SB_URL}/rest/v1/profiles?select=id,org_id,role,display_name&id=eq.${encodeURIComponent(user.id)}`,
      { headers: { apikey: k, Authorization: `Bearer ${k}` } });
    if (!p.ok) continue;
    const [prof] = await p.json();
    if (!prof || prof.org_id !== ORG || prof.role !== "manager") throw Object.assign(new Error("רק מנהל יכול לבדוק מול האלפון"), { status: 403 });
    return prof.display_name || "";
  }
  throw Object.assign(new Error("ההתחברות לא בתוקף, יש להתחבר מחדש"), { status: 401 });
}

const digits = (p) => {
  let d = String(p || "").replace(/\D/g, "");
  if (d.startsWith("972")) d = "0" + d.slice(3);
  return d;
};
const txt = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();

export default async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "שיטה לא נתמכת" });
  if (!ORG || !SB_KEYS.length) return res.status(500).json({ error: "השרת לא מוגדר (חסר YEMOT_ORG_ID או מפתח Supabase)" });
  if (!ALFON_KEY) return res.status(500).json({ error: "עדיין לא הוגדר מפתח האלפון. יש להוסיף ב-Vercel משתנה בשם ALFON_API_KEY ולפרסם מחדש." });

  try {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    await requireManager(token);

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25000);
    let r;
    try {
      // קריאה בלבד (GET). לא שולחים לאלפון שום מידע חוץ מהמפתח.
      r = await fetch(ALFON_URL, { method: "GET", headers: { "X-Api-Key": ALFON_KEY }, signal: ctrl.signal });
    } finally { clearTimeout(timer); }
    let body = null;
    try { body = await r.json(); } catch (e) {}
    if (!r.ok || !body || body.ok === false) {
      const msg = (body && body.error) || `האלפון החזיר שגיאה ${r.status}`;
      const hint = r.status === 403 ? " (המפתח שגוי או מושבת – לבדוק מול מנהל האלפון)"
        : r.status === 429 ? " (יותר מדי ניסיונות – לחכות רבע שעה)"
        : r.status === 502 ? " (שרת האלפון לא עונה – לנסות שוב בעוד כמה דקות)" : "";
      return res.status(502).json({ error: msg + hint });
    }

    // מעבירים הלאה רק שם, טלפון וחדר. גם אם המפתח מורשה ליותר (הערות, מיילים) – לא צריך את זה.
    const rows = (Array.isArray(body.rows) ? body.rows : []).map((b) => ({
      name: txt(b.name || [b.first, b.last].filter(Boolean).join(" ")),
      first: txt(b.first),
      last: txt(b.last),
      phone: digits(b.phone),
      room: txt(b.room),
    })).filter((b) => b.name || b.phone);

    return res.status(200).json({
      ok: true,
      fetchedAt: new Date().toISOString(),
      updated: body.updated || "",
      fields: (Array.isArray(body.fields) ? body.fields : []).filter((f) => ["name", "phone", "room"].includes(f)),
      count: rows.length,
      rows,
    });
  } catch (e) {
    if (e && e.name === "AbortError") return res.status(504).json({ error: "האלפון לא ענה בזמן, נסו שוב" });
    console.error("alfon-pull", e);
    return res.status(e.status || 500).json({ error: e.message || "שגיאה" });
  }
}
