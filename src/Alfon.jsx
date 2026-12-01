import React, { useState, useEffect, useMemo } from "react";
import * as XLSX from "xlsx";

/* ============================================================
   ניהול חדרים ← 🔗 אלפון (למנהלים בלבד)
   א. בדיקה מול האלפון: קריאה בלבד, רק אחרי "אני מאשר". שום דבר לא נשמר עד שמאשרים כל שינוי.
   ב. API לאלפון (/api/rooms): כבוי כברירת מחדל, בוחרים אילו שדות נחשפים, ויומן קריאות.
   מפתחות שמורים:
     alfon-api-settings  { enabled, extra: { wing, shiur, chatan, notes, rooms }, changedAt, changedBy }
     alfon-api-log       יומן הקריאות ל-API (נכתב בשרת)
     alfon-sync-log      [{ at, by, fetched, applied }]  יומן הבדיקות מול האלפון
   ============================================================ */

const SETTINGS_KEY = "alfon-api-settings";
const API_LOG_KEY = "alfon-api-log";
const SYNC_LOG_KEY = "alfon-sync-log";
const PREFS_KEY = "alfon-sync-prefs";   // { ignoreRooms } – ברירת מחדל: לא לוקחים חדרים מהאלפון

const digits = (p) => {
  let d = String(p || "").replace(/\D/g, "");
  if (d.startsWith("972")) d = "0" + d.slice(3);
  return d;
};
const phoneOk = (p) => /^0(5\d{8}|[2-489]\d{7}|7\d{8})$/.test(digits(p));
const nk = (s) => String(s || "").replace(/["'׳״‘’“”.]/g, "").replace(/[-־–—]/g, " ").replace(/\s+/g, " ").trim();
const fmt = (ts) => {
  if (!ts) return "";
  const d = new Date(ts);
  return d.toLocaleDateString("he-IL", { day: "numeric", month: "numeric" }) + " " + d.toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" });
};

/** דמיון בין שמות (0..1): זוגות אותיות + בונוס לשם משפחה זהה */
function similarity(a, b) {
  const x = nk(a).replace(/ /g, ""), y = nk(b).replace(/ /g, "");
  if (!x || !y) return 0;
  const grams = (s) => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const gx = grams(x), gy = grams(y);
  let inter = 0;
  gx.forEach((n, g) => { inter += Math.min(n, gy.get(g) || 0); });
  const dice = (2 * inter) / Math.max(1, x.length - 1 + y.length - 1);
  const lastA = nk(a).split(" ").pop(), lastB = nk(b).split(" ").pop();
  return Math.min(1, dice + (lastA && lastA === lastB ? 0.25 : 0));
}

/** להמלצה אוטומטית: גם השם הפרטי וגם שם המשפחה צריכים להיות כמעט זהים (שמואל/שמעון לא עובר) */
function safeSameName(a, b) {
  const ta = nk(a).split(" "), tb = nk(b).split(" ");
  if (ta.length < 2 || tb.length < 2) return false;
  // דמיון "נקי" של מילה מול מילה (בלי הבונוס של שם משפחה זהה)
  const plain = (x, y) => (x === y ? 1 : Math.max(0, similarity(x, y) - (x.split(" ").pop() === y.split(" ").pop() ? 0.25 : 0)));
  return plain(ta[0], tb[0]) >= 0.6 && plain(ta.slice(1).join(" "), tb.slice(1).join(" ")) >= 0.7;
}

const EXTRA = [
  ["wing", "אגף / קומה", "לפי החדר"],
  ["shiur", "שיעור / שנתון", ""],
  ["chatan", "חתן", "כן / לא"],
  ["notes", "הערות", "ההערות הפנימיות שלך על הבחור ועל החדר"],
  ["rooms", "רשימת חדרים", "מיטות, תפוסות ופנויות בכל חדר"],
];

export default function AlfonView({ C, card, input, btn, students, rooms, currentUser, loadKey, saveKey, mutateStudents, run, busy, toast }) {
  const [part, setPart] = useState("pull");
  return (
    <div>
      <div className="flex gap-2 mb-3">
        <button className="flex-1 py-2 text-sm font-bold" style={btn(part === "pull")} onClick={() => setPart("pull")}>⬇️ בדיקה מול האלפון</button>
        <button className="flex-1 py-2 text-sm font-bold" style={btn(part === "api")} onClick={() => setPart("api")}>⬆️ גישה של האלפון אלינו</button>
      </div>
      {part === "pull"
        ? <PullPart {...{ C, card, btn, students, rooms, currentUser, loadKey, saveKey, mutateStudents, run, busy, toast }} />
        : <ApiPart {...{ C, card, input, btn, students, rooms, currentUser, loadKey, saveKey, toast }} />}
    </div>
  );
}

/* ============================================================
   ייבוא טלפונים מקובץ (שם בישיבוס + חדר + טלפון)
   מעדכן רק את שדה הטלפון, ורק לבחורים שאין להם טלפון. שמות וחדרים לא משתנים.
   ============================================================ */
function PhoneImport({ C, card, btn, students, currentUser, loadKey, saveKey, mutateStudents, run, busy, toast }) {
  const [plan, setPlan] = useState(null);
  async function onFile(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const rows = [];
      wb.SheetNames.forEach((sn) => {
        const data = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: false });
        const h = (data[0] || []).map((x) => String(x || ""));
        const ni = h.findIndex((x) => x.includes("שם") && x.includes("ישיבוס")) >= 0 ? h.findIndex((x) => x.includes("שם") && x.includes("ישיבוס")) : h.findIndex((x) => x.includes("שם"));
        const ri = h.findIndex((x) => x.includes("חדר") && x.includes("ישיבוס")) >= 0 ? h.findIndex((x) => x.includes("חדר") && x.includes("ישיבוס")) : h.findIndex((x) => x.includes("חדר"));
        const pi = h.findIndex((x) => x.includes("טלפון"));
        if (ni < 0 || pi < 0) return;
        data.slice(1).forEach((r) => { const name = String(r[ni] || "").trim(); const phone = digits(r[pi]); if (name && phone) rows.push({ name, room: ri >= 0 ? String(r[ri] || "").replace(/\D/g, "") : "", phone }); });
      });
      if (!rows.length) { toast("לא נמצאו בקובץ עמודות שם וטלפון"); return; }
      const upd = [], has = [], miss = [], amb = [];
      const seen = new Set();
      rows.forEach((r) => {
        let c = students.filter((s) => nk(s.name) === nk(r.name));
        if (c.length > 1 && r.room) c = c.filter((s) => String(Number(s.room) || "") === r.room);
        if (c.length !== 1) { (c.length ? amb : miss).push(r); return; }
        const s = c[0];
        if (seen.has(s.id)) { amb.push(r); return; }
        seen.add(s.id);
        if (digits(s.phone).length >= 9) has.push(r); else upd.push({ id: s.id, phone: r.phone, name: s.name });
      });
      setPlan({ file: file.name, total: rows.length, upd, has, miss, amb });
    } catch (err) { toast("לא ניתן לקרוא את הקובץ"); }
  }
  function apply() {
    const p = plan; setPlan(null);
    run(async () => {
      const now = Date.now();
      const by = currentUser?.name || currentUser?.display_name || "מנהל";
      const map = new Map(p.upd.map((u) => [u.id, u.phone]));
      let n = 0;
      await mutateStudents((list) => list.map((s) => {
        if (!map.has(s.id) || digits(s.phone).length >= 9) return s;
        n++;
        return { ...s, phone: map.get(s.id), updatedAt: now, alfon: { at: now, by, fields: ["phone"] } };
      }));
      try { const l = (await loadKey(SYNC_LOG_KEY, [])) || []; await saveKey(SYNC_LOG_KEY, [{ at: now, by, fetched: p.total, applied: { names: 0, phones: n, rooms: 0, added: 0 }, file: p.file }, ...l].slice(0, 50)); } catch (e) {}
      toast(`נוספו ${n} טלפונים`);
    });
  }
  return (
    <div className="p-4 mb-3" style={card}>
      <div className="font-black mb-1">📞 ייבוא טלפונים מקובץ</div>
      <div className="text-xs mb-2" style={{ color: C.steel }}>קובץ אקסל עם עמודות "שם בישיבוס", "חדר בישיבוס" ו"טלפון". רק בחורים בלי טלפון יקבלו טלפון. שמות וחדרים לא משתנים.</div>
      <label className="block w-full py-2 text-sm font-bold text-center cursor-pointer" style={btn(false)}>
        בחר קובץ<input type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={onFile} disabled={busy} />
      </label>
      {plan && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3" style={{ background: "rgba(10,15,30,0.45)" }} onClick={() => setPlan(null)}>
          <div className="w-full max-w-md p-5 wh-body" dir="rtl" style={{ ...card, color: C.ink, maxHeight: "90vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div className="wh-display font-black text-lg mb-2">ייבוא טלפונים מ"{plan.file}"</div>
            <ul className="text-sm mb-3 pr-4" style={{ listStyle: "disc" }}>
              <li><b>{plan.upd.length}</b> בחורים יקבלו טלפון</li>
              {plan.has.length > 0 && <li>{plan.has.length} כבר יש להם טלפון – לא ישתנו</li>}
              {plan.miss.length > 0 && <li>{plan.miss.length} לא נמצאו בישיבוס – ידולגו</li>}
              {plan.amb.length > 0 && <li>{plan.amb.length} לא חד-משמעיים – ידולגו</li>}
            </ul>
            {(plan.miss.length + plan.amb.length) > 0 && (
              <details className="text-xs mb-3"><summary className="cursor-pointer font-bold">מי ידולג</summary>
                {[...plan.miss, ...plan.amb].map((r, i) => <div key={i}>{r.name}{r.room ? ` (${r.room})` : ""}</div>)}
              </details>
            )}
            <div className="flex gap-2">
              <button className="flex-1 py-3 font-bold" style={btn(false)} onClick={() => setPlan(null)}>ביטול</button>
              <button className="flex-1 py-3 font-bold" style={btn(true)} disabled={!plan.upd.length} onClick={apply}>כן, להוסיף {plan.upd.length} טלפונים</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ============================================================
   א. בדיקה מול האלפון
   ============================================================ */
function PullPart({ C, card, btn, students, rooms, currentUser, loadKey, saveKey, mutateStudents, run, busy, toast }) {
  const [step, setStep] = useState("consent"); // consent | loading | review
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [pick, setPick] = useState({});      // itemId -> true (לבצע)
  const [links, setLinks] = useState({});    // alfon index -> student id | "new" | ""
  const [confirm, setConfirm] = useState(false);
  const [syncLog, setSyncLog] = useState([]);
  const [ignoreRooms, setIgnoreRooms] = useState(true);

  useEffect(() => { (async () => {
    try { const l = await loadKey(SYNC_LOG_KEY, []); setSyncLog(Array.isArray(l) ? l : []); } catch (e) {}
    try { const pr = await loadKey(PREFS_KEY, {}); if (pr && pr.ignoreRooms === false) setIgnoreRooms(false); } catch (e) {}
  })(); }, []); // eslint-disable-line
  async function toggleIgnoreRooms(v) {
    setIgnoreRooms(v);
    if (v) setPick((p) => { const n = { ...p }; Object.keys(n).forEach((k) => { if (k.startsWith("r:")) delete n[k]; }); return n; });
    try { await saveKey(PREFS_KEY, { ignoreRooms: v }); } catch (e) {}
  }

  async function fetchAlfon() {
    setErr(""); setStep("loading");
    try {
      const sess = await window.auth?.getSession?.();
      const token = sess?.access_token;
      if (!token) throw new Error("יש להתחבר מחדש לאפליקציה");
      const r = await fetch("/api/alfon-pull", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
      let j = null; try { j = await r.json(); } catch (e) {}
      if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || `שגיאה ${r.status}`);
      setData(j); setPick({}); setLinks({}); setStep("review");
    } catch (e) {
      setErr(e.message || "שגיאה"); setStep("consent");
    }
  }

  const roomNums = useMemo(() => new Set(rooms.map((r) => String(Number(r.num)))), [rooms]);

  /* ---------- השוואה ---------- */
  const cmp = useMemo(() => {
    if (!data) return null;
    const A = data.rows.map((a, i) => ({ ...a, i }));
    const used = new Set();
    const byPhone = new Map();
    students.forEach((s) => { const p = digits(s.phone); if (p.length >= 9 && !byPhone.has(p)) byPhone.set(p, s); });
    const pairs = [];     // { a, s, how }
    const lonely = [];    // alfon rows with no match
    A.forEach((a) => {
      const s = a.phone.length >= 9 ? byPhone.get(a.phone) : null;
      if (s && !used.has(s.id)) { used.add(s.id); pairs.push({ a, s, how: "phone" }); } else lonely.push(a);
    });
    const unmatched = [];
    lonely.forEach((a) => {
      const same = students.filter((s) => !used.has(s.id) && nk(s.name) && nk(s.name) === nk(a.name));
      if (same.length === 1) { used.add(same[0].id); pairs.push({ a, s: same[0], how: "name" }); } else unmatched.push(a);
    });
    // הצעות לבחורים שלא הותאמו (כתיב שונה, כינויים)
    const freeS = students.filter((s) => !used.has(s.id));
    unmatched.forEach((a) => {
      a.suggest = freeS.map((s) => ({ s, sc: similarity(a.name, s.name) })).filter((x) => x.sc >= 0.45).sort((x, y) => y.sc - x.sc).slice(0, 3);
      // המלצה: הצעה אחת חזקה וברורה (ושלבחור בישיבוס אין כבר טלפון תקין אחר)
      const [b1, b2] = a.suggest;
      a.rec = b1 && b1.sc >= 0.8 && safeSameName(a.name, b1.s.name) && (!b2 || b2.sc <= b1.sc - 0.15) && phoneOk(a.phone) && !phoneOk(b1.s.phone) ? b1.s.id : "";
    });
    // אותו בחור בישיבוס לא יומלץ לשני בחורים שונים מהאלפון
    const recCount = new Map();
    unmatched.forEach((a) => { if (a.rec) recCount.set(a.rec, (recCount.get(a.rec) || 0) + 1); });
    unmatched.forEach((a) => { if (a.rec && recCount.get(a.rec) > 1) a.rec = ""; });

    const items = []; // { id, kind, s, a, label, from, to, patch }
    pairs.forEach(({ a, s, how }) => {
      if (a.name && nk(a.name) !== nk(s.name)) items.push({ id: `n:${s.id}`, kind: "name", s, a, from: s.name, to: a.name, patch: { name: a.name } });
      if (how === "name" && a.phone && digits(s.phone) !== a.phone) {
        const kind = !s.phone ? "phoneAdd" : "phone";
        // המלצה: להוסיף טלפון תקין כשאין, או להחליף טלפון שגוי בתקין
        const rec = phoneOk(a.phone) && (!s.phone || !phoneOk(s.phone));
        items.push({ id: `p:${s.id}`, kind, s, a, from: s.phone || "", to: a.phone, patch: { phone: a.phone }, warn: !phoneOk(a.phone), rec });
      }
      const myRoom = s.room != null && s.room !== "" ? String(Number(s.room)) : "";
      if (!ignoreRooms && a.room !== myRoom && (a.room || myRoom)) {
        const can = !a.room || roomNums.has(a.room);
        items.push({ id: `r:${s.id}`, kind: "room", s, a, from: myRoom, to: a.room, patch: can ? { room: a.room ? Number(a.room) : null } : null });
      }
    });
    const missing = students.filter((s) => !used.has(s.id));
    const badPhones = students.filter((s) => s.phone && !phoneOk(s.phone));
    return { pairs, items, unmatched, missing, badPhones };
  }, [data, students, roomNums, ignoreRooms]);

  const groups = cmp ? [
    ["name", "✏️ השם כתוב אחרת", "הבחור זוהה לפי הטלפון, אבל השם שונה. איזה כתיב נכון?"],
    ["phoneAdd", "📞 חסר טלפון בישיבוס", "הבחור זוהה לפי השם, ובאלפון יש לו טלפון"],
    ["phone", "📞 טלפון שונה", "הבחור זוהה לפי השם, אבל הטלפון שונה"],
    ["room", "🛏️ חדר שונה", "ההמלצה: להשאיר כמו בישיבוס (הוא המעודכן). שנה רק אם אתה בטוח"],
  ].map(([k, t, d]) => ({ k, t, d, list: cmp.items.filter((x) => x.kind === k) })).filter((g) => g.list.length) : [];

  const chosen = cmp ? cmp.items.filter((x) => pick[x.id] && x.patch) : [];
  const recItems = cmp ? cmp.items.filter((x) => x.rec && x.patch) : [];
  const recLinks = cmp ? cmp.unmatched.filter((a) => a.rec) : [];
  const recTotal = recItems.length + recLinks.length;
  const decide = cmp ? cmp.items.filter((x) => !x.rec && x.patch && x.kind !== "room").length + cmp.unmatched.filter((a) => !a.rec).length : 0;
  const [onlyDecide, setOnlyDecide] = useState(true);
  function acceptRecs() {
    setPick((p) => { const n = { ...p }; recItems.forEach((x) => { n[x.id] = true; }); return n; });
    setLinks((l) => { const n = { ...l }; recLinks.forEach((a) => { n[a.i] = a.rec; }); return n; });
    toast(`סומנו ${recTotal} המלצות – עדיין לא נשמר. בדוק ולחץ "שמור"`);
  }
  const linkCount = Object.values(links).filter((v) => v && v !== "new").length;
  const newCount = Object.values(links).filter((v) => v === "new").length;
  const total = chosen.length + linkCount + newCount;

  function apply() {
    setConfirm(false);
    run(async () => {
      const now = Date.now();
      const by = currentUser?.name || currentUser?.display_name || "מנהל";
      const patches = new Map();
      const add = (id, p) => patches.set(id, { ...(patches.get(id) || {}), ...p });
      chosen.forEach((x) => add(x.s.id, x.patch));
      const newOnes = [];
      Object.entries(links).forEach(([i, v]) => {
        const a = data.rows[Number(i)];
        if (!a || !v) return;
        if (v === "new") newOnes.push(a);
        else add(v, { phone: a.phone });
      });
      let skippedRooms = 0;
      await mutateStudents((list, roomList) => {
        const cap = new Map(roomList.map((r) => [Number(r.num), Number(r.beds) || 0]));
        const taken = new Map();
        list.forEach((s) => { if (s.room != null && s.room !== "") taken.set(Number(s.room), (taken.get(Number(s.room)) || 0) + 1); });
        const next = list.map((s) => {
          const p = patches.get(s.id);
          if (!p) return s;
          const q = { ...p };
          if ("room" in q && q.room != null) {
            const t = Number(q.room);
            if (!cap.has(t) || (taken.get(t) || 0) >= cap.get(t)) { delete q.room; skippedRooms++; }
            else { taken.set(t, (taken.get(t) || 0) + 1); if (s.room) taken.set(Number(s.room), (taken.get(Number(s.room)) || 1) - 1); }
          }
          if (!Object.keys(q).length) return s;
          return { ...s, ...q, updatedAt: now, alfon: { at: now, by, fields: Object.keys(q) } };
        });
        newOnes.forEach((a, k) => {
          next.push({ id: (crypto.randomUUID ? crypto.randomUUID() : "a" + now.toString(36) + k), name: a.name, room: null, shiur: "", phone: a.phone, notes: "",
            createdAt: now + k, updatedAt: now, alfon: { at: now, by, fields: ["new"], alfonRoom: a.room || "" } });
        });
        return next;
      });
      const entry = { at: now, by, fetched: data.count, applied: { names: chosen.filter((x) => x.kind === "name").length, phones: chosen.filter((x) => x.kind.startsWith("phone")).length + linkCount, rooms: chosen.filter((x) => x.kind === "room").length - skippedRooms, added: newCount } };
      try { const l = (await loadKey(SYNC_LOG_KEY, [])) || []; const nl = [entry, ...l].slice(0, 50); await saveKey(SYNC_LOG_KEY, nl); setSyncLog(nl); } catch (e) {}
      toast(`עודכנו ${total - skippedRooms} פריטים${skippedRooms ? ` · ${skippedRooms} שינויי חדר דולגו כי החדר מלא` : ""}`);
      setData(null); setStep("consent");
    });
  }

  /* ---------- מסך ההסכמה ---------- */
  if (step !== "review") {
    return (
      <div>
      <PhoneImport {...{ C, card, btn, students, currentUser, loadKey, saveKey, mutateStudents, run, busy, toast }} />
      <div className="p-4" style={card}>
        <div className="wh-display font-black text-lg mb-2">בדיקה מול האלפון</div>
        <div className="text-sm mb-1 font-bold">מה יקרה כשתלחץ "אני מאשר":</div>
        <ul className="text-sm mb-3 pr-4" style={{ listStyle: "disc" }}>
          <li>השרת של ישיבוס יקרא <b>פעם אחת</b> את רשימת הבחורים מהאלפון (AiVR).</li>
          <li>יילקחו רק: <b>שם, טלפון{ignoreRooms ? "" : " ומספר חדר"}</b>. גם אם המפתח מורשה ליותר – זה לא נלקח.</li>
          <li>אל האלפון לא נשלח שום מידע מישיבוס, ושום דבר לא משתנה אצלם.</li>
          <li><b>שום דבר לא נשמר אצלך</b> עד שתבחר שינוי ותאשר אותו. אפשר גם לסגור בלי לשנות כלום.</li>
        </ul>
        <label className="flex items-center gap-2 mb-3 text-sm font-bold">
          <input type="checkbox" checked={ignoreRooms} onChange={(e) => toggleIgnoreRooms(e.target.checked)} />
          לא לקחת מספרי חדרים מהאלפון (החדרים נקבעים רק בישיבוס)
        </label>
        {err && <div className="p-3 mb-3 text-sm font-bold" style={{ borderRadius: 12, background: "#FDECEC", color: "#9C0006" }}>{err}</div>}
        <button className="w-full py-3 font-bold" style={btn(true)} disabled={step === "loading"} onClick={fetchAlfon}>
          {step === "loading" ? "קורא מהאלפון..." : "אני מאשר – בדוק מול האלפון"}
        </button>
        {syncLog.length > 0 && (
          <div className="mt-4 text-xs" style={{ color: C.steel }}>
            <div className="font-bold mb-1">בדיקות קודמות</div>
            {syncLog.slice(0, 8).map((e, i) => (
              <div key={i}>{fmt(e.at)} · {e.by} · נקראו {e.fetched} · עודכנו: שמות {e.applied?.names || 0}, טלפונים {e.applied?.phones || 0}, חדרים {e.applied?.rooms || 0}, חדשים {e.applied?.added || 0}</div>
            ))}
          </div>
        )}
      </div>
      </div>
    );
  }

  /* ---------- מסך ההשוואה ---------- */
  // Rendered as a plain function (not <Row/>): a component defined inside this one is a
  // NEW type on every render, so React rebuilt every row on each tap and the page jumped.
  const renderRow = (x) => (
    <div key={x.id} className="p-3 mb-2" style={{ borderRadius: 14, background: C.paper, border: `1px solid ${pick[x.id] ? C.brand : C.kraftDark}` }}>
      <div className="text-sm font-bold mb-1">{x.s.name}{x.s.room ? ` · חדר ${x.s.room}` : ""}</div>
      <div className="text-sm mb-2">
        בישיבוס: <b>{x.from || "ריק"}</b> · באלפון: <b>{x.to || "ריק"}</b>
        {x.warn && <span style={{ color: "#9C0006" }}> (המספר באלפון נראה לא תקין)</span>}
        {x.kind === "room" && !x.patch && <span style={{ color: C.steel }}> (חדר {x.to} לא קיים בישיבוס – אי אפשר להעביר)</span>}
      </div>
      {x.patch && (
        <div className="flex gap-2">
          <button type="button" className="flex-1 py-1.5 text-xs font-bold" style={btn(!pick[x.id])} onClick={() => setPick((p) => ({ ...p, [x.id]: false }))}>השאר כמו בישיבוס</button>
          <button type="button" className="flex-1 py-1.5 text-xs font-bold" style={btn(!!pick[x.id])} onClick={() => setPick((p) => ({ ...p, [x.id]: true }))}>שנה ל"{x.to || "ללא חדר"}"</button>
        </div>
      )}
    </div>
  );

  return (
    <div>
      <div className="p-4 mb-3" style={card}>
        <div className="wh-display font-black text-lg">תוצאות הבדיקה</div>
        <div className="text-sm">נקראו <b>{data.count}</b> בחורים מהאלפון{data.updated ? ` (עודכן אצלם ${fmt(data.updated)})` : ""}.
          {" "}הותאמו <b>{cmp.pairs.length}</b>: {cmp.pairs.filter((p) => p.how === "phone").length} לפי טלפון, {cmp.pairs.filter((p) => p.how === "name").length} לפי שם.</div>
        {!cmp.items.length && !cmp.unmatched.length && <div className="text-sm mt-2 font-bold">✅ אין הבדלים שדורשים החלטה.</div>}
        <div className="text-xs mt-2" style={{ color: C.steel }}>כל ההחלטות מתחילות ב"השאר". רק מה שתסמן ישתנה, ורק בישיבוס.</div>
        {recTotal > 0 && (
          <div className="mt-3 p-3" style={{ borderRadius: 14, background: "#E8F1FB", border: "1px solid #A9C8EC" }}>
            <div className="text-sm font-bold mb-1">💡 {recTotal} שינויים בטוחים</div>
            <div className="text-xs mb-2">
              {recItems.filter((x) => x.kind === "phoneAdd").length > 0 && <>הוספת טלפון לבחורים שאין להם ({recItems.filter((x) => x.kind === "phoneAdd").length}). </>}
              {recItems.filter((x) => x.kind === "phone").length > 0 && <>החלפת טלפון שגוי בתקין ({recItems.filter((x) => x.kind === "phone").length}). </>}
              {recLinks.length > 0 && <>חיבור בחורים עם שם כמעט זהה ({recLinks.length}). </>}
              שמות וחדרים לא משתנים בהמלצות.
            </div>
            <button className="w-full py-2 text-sm font-bold" style={btn(true)} onClick={acceptRecs}>סמן את כל ההמלצות</button>
          </div>
        )}
        <label className="flex items-center gap-2 mt-3 text-sm font-bold">
          <input type="checkbox" checked={ignoreRooms} onChange={(e) => toggleIgnoreRooms(e.target.checked)} />
          לא לקחת מספרי חדרים מהאלפון
        </label>
        <label className="flex items-center gap-2 mt-2 text-sm font-bold">
          <input type="checkbox" checked={onlyDecide} onChange={(e) => setOnlyDecide(e.target.checked)} />
          הצג רק מה שצריך את ההחלטה שלך ({decide})
        </label>
      </div>

      {groups.map((g) => ({ ...g, list: onlyDecide ? g.list.filter((x) => !x.rec && x.patch && g.k !== "room") : g.list })).filter((g) => g.list.length).map((g) => (
        <div key={g.k} className="p-4 mb-3" style={card}>
          <div className="flex items-center justify-between">
            <div className="font-black">{g.t} ({g.list.length})</div>
            {g.list.some((x) => x.patch) && (
              <button className="text-xs font-bold px-2 py-1" style={btn(false)}
                onClick={() => setPick((p) => { const n = { ...p }; const all = g.list.filter((x) => x.patch).every((x) => p[x.id]); g.list.forEach((x) => { if (x.patch) n[x.id] = !all; }); return n; })}>
                סמן / בטל הכל
              </button>
            )}
          </div>
          <div className="text-xs mb-2" style={{ color: C.steel }}>{g.d}</div>
          {g.list.map((x) => renderRow(x))}
        </div>
      ))}

      {(onlyDecide ? cmp.unmatched.filter((a) => !a.rec) : cmp.unmatched).length > 0 && (
        <div className="p-4 mb-3" style={card}>
          <div className="font-black">❓ באלפון ולא נמצאו בישיבוס ({(onlyDecide ? cmp.unmatched.filter((a) => !a.rec) : cmp.unmatched).length})</div>
          <div className="text-xs mb-2" style={{ color: C.steel }}>אולי כתיב שונה או כינוי. אם זה בחור שכבר קיים – בחר אותו, והטלפון יתווסף לו. אחרת אפשר להוסיף כבחור חדש (בלי חדר) או לדלג.</div>
          {(onlyDecide ? cmp.unmatched.filter((a) => !a.rec) : cmp.unmatched).map((a) => {
            const v = links[a.i] || "";
            return (
              <div key={a.i} className="p-3 mb-2" style={{ borderRadius: 14, background: C.paper, border: `1px solid ${v ? C.brand : C.kraftDark}` }}>
                <div className="text-sm font-bold">{a.name || "(בלי שם)"} · {a.phone || "בלי טלפון"}{a.room ? ` · באלפון חדר ${a.room}` : ""}</div>
                <div className="flex flex-wrap gap-2 mt-2">
                  {a.suggest.map(({ s }) => (
                    <button key={s.id} className="px-2 py-1 text-xs font-bold" style={btn(v === s.id)} onClick={() => setLinks((l) => ({ ...l, [a.i]: v === s.id ? "" : s.id }))}>
                      {a.rec === s.id ? "💡 " : ""}זה {s.name}{s.room ? ` (${s.room})` : ""}
                    </button>
                  ))}
                  <button className="px-2 py-1 text-xs font-bold" style={btn(v === "new")} onClick={() => setLinks((l) => ({ ...l, [a.i]: v === "new" ? "" : "new" }))}>הוסף כבחור חדש</button>
                  <button className="px-2 py-1 text-xs" style={btn(!v)} onClick={() => setLinks((l) => ({ ...l, [a.i]: "" }))}>דלג</button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {cmp.missing.length > 0 && (
        <details className="p-4 mb-3" style={card}>
          <summary className="font-black cursor-pointer">📋 בישיבוס ולא באלפון ({cmp.missing.length}) – לבדיקה בלבד</summary>
          <div className="text-xs my-2" style={{ color: C.steel }}>לא נמחק כלום. ייתכן שהבחור חסום באלפון, שהמספר סומן שם כשגוי, או שהשם כתוב אחרת.</div>
          {cmp.missing.map((s) => <div key={s.id} className="text-sm">{s.name}{s.room ? ` · חדר ${s.room}` : ""}{s.phone ? ` · ${s.phone}` : ""}</div>)}
        </details>
      )}

      {cmp.badPhones.length > 0 && (
        <details className="p-4 mb-3" style={card}>
          <summary className="font-black cursor-pointer">⚠️ טלפון לא תקין בישיבוס ({cmp.badPhones.length})</summary>
          {cmp.badPhones.map((s) => <div key={s.id} className="text-sm mt-1">{s.name} · "{s.phone}"</div>)}
          <div className="text-xs mt-2" style={{ color: C.steel }}>אפשר לתקן ברשימת הבחורים.</div>
        </details>
      )}

      <div className="sticky bottom-20 flex gap-2">
        <button className="flex-1 py-3 font-bold" style={btn(false)} onClick={() => { setData(null); setStep("consent"); }}>סגור בלי לשנות</button>
        <button className="flex-1 py-3 font-bold" style={btn(true)} disabled={!total || busy} onClick={() => setConfirm(true)}>שמור {total} שינויים</button>
      </div>

      {confirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3" style={{ background: "rgba(10,15,30,0.45)" }} onClick={() => setConfirm(false)}>
          <div className="w-full max-w-md p-5 wh-body" dir="rtl" style={{ ...card, color: C.ink }} onClick={(e) => e.stopPropagation()}>
            <div className="wh-display font-black text-lg mb-2">לשמור את השינויים בישיבוס?</div>
            <ul className="text-sm mb-4 pr-4" style={{ listStyle: "disc" }}>
              {chosen.filter((x) => x.kind === "name").length > 0 && <li>תיקון שם: {chosen.filter((x) => x.kind === "name").length}</li>}
              {(chosen.filter((x) => x.kind.startsWith("phone")).length + linkCount) > 0 && <li>טלפון: {chosen.filter((x) => x.kind.startsWith("phone")).length + linkCount}</li>}
              {chosen.filter((x) => x.kind === "room").length > 0 && <li>העברת חדר: {chosen.filter((x) => x.kind === "room").length}</li>}
              {newCount > 0 && <li>בחורים חדשים (בלי חדר): {newCount}</li>}
            </ul>
            <div className="text-xs mb-3" style={{ color: C.steel }}>השינויים נשמרים רק בישיבוס. האלפון לא משתנה.</div>
            <div className="flex gap-2">
              <button className="flex-1 py-3 font-bold" style={btn(false)} onClick={() => setConfirm(false)}>חזרה</button>
              <button className="flex-1 py-3 font-bold" style={btn(true)} onClick={apply}>כן, לשמור</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ============================================================
   ב. גישה של האלפון אלינו (/api/rooms)
   ============================================================ */
function ApiPart({ C, card, input, btn, students, rooms, currentUser, loadKey, saveKey, toast }) {
  const [settings, setSettings] = useState(null);
  const [log, setLog] = useState([]);
  const [status, setStatus] = useState(null);
  const [newKey, setNewKey] = useState("");
  const [ask, setAsk] = useState(false);
  const url = (typeof window !== "undefined" ? window.location.origin : "") + "/api/rooms";

  async function load() {
    try { const s = await loadKey(SETTINGS_KEY, {}); setSettings({ enabled: false, extra: {}, ...(s || {}) }); } catch (e) { setSettings({ enabled: false, extra: {} }); }
    try { const l = await loadKey(API_LOG_KEY, []); setLog(Array.isArray(l) ? l : []); } catch (e) {}
    try { const r = await fetch("/api/rooms?status=1"); setStatus(await r.json()); } catch (e) { setStatus({ error: true }); }
  }
  useEffect(() => { load(); }, []); // eslint-disable-line

  async function save(next) {
    const by = currentUser?.name || currentUser?.display_name || "מנהל";
    const v = { ...next, changedAt: Date.now(), changedBy: by };
    try { await saveKey(SETTINGS_KEY, v); setSettings(v); toast("נשמר"); } catch (e) { toast("השמירה נכשלה"); }
  }

  function genKey() {
    const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    const a = new Uint32Array(44);
    crypto.getRandomValues(a);
    setNewKey("yshv_" + Array.from(a, (n) => abc[n % abc.length]).join(""));
  }

  const preview = useMemo(() => {
    if (!settings) return "";
    const ex = settings.extra || {};
    const byNum = new Map(rooms.map((r) => [Number(r.num), r]));
    const sample = students.filter((s) => s.room).slice(0, 2).concat(students.filter((s) => !s.room).slice(0, 1));
    const st = sample.map((s) => {
      const room = s.room && byNum.has(Number(s.room)) ? String(Number(s.room)) : "";
      const row = { id: s.id, name: s.name, first: "", last: "", phone: digits(s.phone), room, updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : "" };
      if (ex.wing) row.wing = room ? (byNum.get(Number(room)).wing || `קומה ${Math.floor(Number(room) / 100)}`) : "";
      if (ex.shiur) row.shiur = s.shiur || "";
      if (ex.chatan) row.chatan = !!s.chatan;
      if (ex.notes) row.notes = s.notes || "";
      return row;
    });
    const out = { ok: true, count: students.length };
    if (ex.rooms) out.rooms = ["... " + rooms.length + " חדרים עם מיטות/תפוסות/פנויות"];
    out.students = st;
    return JSON.stringify(out, null, 1);
  }, [settings, students, rooms]);

  if (!settings) return <div className="p-4" style={card}>טוען...</div>;
  const ex = settings.extra || {};
  const exposed = ["שם", "טלפון", "חדר", "מזהה קבוע"].concat(EXTRA.filter(([k]) => ex[k]).map(([, l]) => l));

  return (
    <div>
      <div className="p-4 mb-3" style={card}>
        <div className="flex items-center justify-between mb-2">
          <div className="wh-display font-black text-lg">גישה של האלפון אלינו</div>
          <span className="px-3 py-1 text-xs font-black" style={{ borderRadius: 999, background: settings.enabled ? "#DFF3E4" : "#EEE", color: settings.enabled ? "#1E6B34" : "#555" }}>
            {settings.enabled ? "פעיל" : "כבוי"}
          </span>
        </div>
        <div className="text-sm mb-2">מי שמחזיק במפתח יוכל <b>לקרוא בלבד</b>: {exposed.join(", ")}. אין שום אפשרות לשנות דרך הכתובת הזו.</div>
        {status && !status.error && !status.configured && (
          <div className="p-2 mb-2 text-xs font-bold" style={{ borderRadius: 10, background: "#FFF4D6", color: "#6B4E00" }}>עדיין לא הוגדר מפתח ב-Vercel (ROOMS_API_KEY). עד אז הכתובת דוחה כל בקשה.</div>
        )}
        <button className="w-full py-3 font-bold" style={btn(!settings.enabled)}
          onClick={() => (settings.enabled ? save({ ...settings, enabled: false }) : setAsk(true))}>
          {settings.enabled ? "כבה את הגישה עכשיו" : "הפעל גישה"}
        </button>
        {settings.changedAt && <div className="text-xs mt-2" style={{ color: C.steel }}>שונה לאחרונה {fmt(settings.changedAt)} ע"י {settings.changedBy}</div>}
      </div>

      <div className="p-4 mb-3" style={card}>
        <div className="font-black mb-1">שדות נוספים (כבויים כברירת מחדל)</div>
        <div className="text-xs mb-2" style={{ color: C.steel }}>לאלפון מספיקים שם, טלפון וחדר. סמן כאן רק אם החלטת לתת להם יותר.</div>
        {EXTRA.map(([k, l, d]) => (
          <label key={k} className="flex items-center gap-2 py-1 text-sm">
            <input type="checkbox" checked={!!ex[k]} onChange={(e) => save({ ...settings, extra: { ...ex, [k]: e.target.checked } })} />
            <span className="font-bold">{l}</span>{d && <span className="text-xs" style={{ color: C.steel }}>· {d}</span>}
          </label>
        ))}
      </div>

      <div className="p-4 mb-3" style={card}>
        <div className="font-black mb-1">כתובת ומפתח</div>
        <div className="text-sm mb-2">כתובת: <code dir="ltr" style={{ userSelect: "all" }}>{url}</code></div>
        <div className="text-xs mb-2" style={{ color: C.steel }}>
          המפתח לא נשמר באפליקציה. יוצרים כאן מפתח, מעתיקים אותו ל-Vercel (Settings ← Environment Variables) בשם <b dir="ltr">ROOMS_API_KEY</b>, ומפרסמים מחדש (Redeploy).
          את המפתח מוסרים רק למנהל האלפון, בערוץ פרטי. כדי לבטל מפתח – יוצרים חדש ומחליפים ב-Vercel.
        </div>
        <button className="px-4 py-2 text-sm font-bold" style={btn(false)} onClick={genKey}>צור מפתח חדש</button>
        {newKey && (
          <div className="mt-2 p-2 text-xs" style={{ ...input, wordBreak: "break-all" }}>
            <code dir="ltr" style={{ userSelect: "all" }}>{newKey}</code>
            <button className="mr-2 px-2 py-1 font-bold" style={btn(true)} onClick={() => { navigator.clipboard?.writeText(newKey).then(() => toast("הועתק"), () => toast("לא הועתק – סמן והעתק ידנית")); }}>העתק</button>
          </div>
        )}
      </div>

      <details className="p-4 mb-3" style={card}>
        <summary className="font-black cursor-pointer">👁️ כך תיראה התשובה שהם יקבלו (דוגמה)</summary>
        <pre dir="ltr" className="text-xs mt-2 p-2 overflow-x-auto" style={{ ...input, whiteSpace: "pre-wrap" }}>{preview}</pre>
      </details>

      <div className="p-4 mb-3" style={card}>
        <div className="flex items-center justify-between mb-1">
          <div className="font-black">יומן קריאות ({log.length})</div>
          <button className="text-xs font-bold px-2 py-1" style={btn(false)} onClick={load}>רענן</button>
        </div>
        {!log.length && <div className="text-sm" style={{ color: C.steel }}>עדיין לא היו קריאות.</div>}
        {log.slice(0, 40).map((e) => (
          <div key={e.id} className="text-xs py-1" style={{ borderBottom: `1px solid ${C.kraftDark}` }}>
            {e.ok ? "✅" : "⛔"} {fmt(e.at)} · {e.ok ? `נמסרו ${e.count} בחורים` : e.reason === "off" ? "נדחה – הגישה כבויה" : e.status === 429 ? "נחסם – יותר מדי ניסיונות" : "נדחה – מפתח שגוי"}
            {e.query ? ` · ${e.query}` : ""} <span style={{ color: C.steel }} dir="ltr">{e.ip}</span>
          </div>
        ))}
      </div>

      {ask && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3" style={{ background: "rgba(10,15,30,0.45)" }} onClick={() => setAsk(false)}>
          <div className="w-full max-w-md p-5 wh-body" dir="rtl" style={{ ...card, color: C.ink }} onClick={(e) => e.stopPropagation()}>
            <div className="wh-display font-black text-lg mb-2">להפעיל גישה לאלפון?</div>
            <div className="text-sm mb-2">מרגע זה, מי שמחזיק במפתח יוכל לקרוא את: <b>{exposed.join(", ")}</b> של כל {students.length} הבחורים.</div>
            <div className="text-xs mb-4" style={{ color: C.steel }}>קריאה בלבד. כל קריאה נרשמת ביומן, ואפשר לכבות בכל רגע.</div>
            <div className="flex gap-2">
              <button className="flex-1 py-3 font-bold" style={btn(false)} onClick={() => setAsk(false)}>ביטול</button>
              <button className="flex-1 py-3 font-bold" style={btn(true)} onClick={() => { setAsk(false); save({ ...settings, enabled: true }); }}>כן, להפעיל</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
