import React, { useState, useEffect, useMemo, useRef } from "react";
import * as XLSX from "xlsx";
import AlfonView from "./Alfon";

/* ============================================================
   ניהול חדרים (פנימייה) - מודול עצמאי
   הנתונים נשמרים ב-kv_store דרך loadKey/saveKey של האפליקציה:
     dorm-rooms     - [{ id, num, wing, beds, notes, updatedAt }]
     dorm-students  - [{ id, name, room, shiur, phone, notes, updatedAt }]
     dorm-deletes   - [id, ...]  (רשימת מחיקות, כדי שפריט שנמחק לא "יחזור" ממכשיר אחר)
     dorm-ivr-auth  - [{ id, name, phone, code, active }]  אחראי חדרים בקו הטלפוני (קוד אישי)
     dorm-ivr-log   - [{ id, at, action, by, room, fromRoom, studentId, studentName, callerPhone }]  יומן פעולות מהטלפון
   בחור ששובץ/הועבר בטלפון מקבל שדה ivr: { by, at, action, fromRoom, nameCheck, seen } ומסומן ☎️ עד שמסמנים "נבדק".
   ============================================================ */

export const DORM_KEYS = {
  rooms: "dorm-rooms",
  students: "dorm-students",
  deletes: "dorm-deletes",
  ivrAuth: "dorm-ivr-auth",
  ivrLog: "dorm-ivr-log",
  maonPhones: "ivr-maon-phones",
};

const fmtWhen = (ts) => {
  if (!ts) return "";
  const d = new Date(ts);
  return d.toLocaleDateString("he-IL", { day: "numeric", month: "numeric" }) + " " + d.toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" });
};
const IVR_ACTION = { add: "נוסף ושובץ", assign: "שובץ", move: "הועבר" };
export const ivrText = (v) => {
  if (!v) return "";
  const what = v.action === "move" ? `הועבר${v.fromRoom ? ` מחדר ${v.fromRoom}` : ""}` : (IVR_ACTION[v.action] || "שובץ");
  return `${what} בטלפון ע"י ${v.by || "אחראי חדרים"} · ${fmtWhen(v.at)}`;
};
const ivrPending = (s) => !!(s && s.ivr && !s.ivr.seen);

const uid = () =>
  (typeof crypto !== "undefined" && crypto.randomUUID)
    ? crypto.randomUUID()
    : "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const cleanName = (s) => String(s == null ? "" : s).replace(/[\t ]/g, " ").replace(/\s+/g, " ").trim();

/* Key for spotting the same bochur twice: ignores spaces, quotes/geresh and dashes. */
export const nameKey = (s) => cleanName(s).replace(/["'\u05F3\u05F4\u2018\u2019\u201C\u201D.]/g, "").replace(/[-\u05BE\u2013\u2014]/g, " ").replace(/\s+/g, " ").trim();

const defaultWing = (num) => `קומה ${Math.floor(Number(num) / 100)}`;

const sortRooms = (a, b) => (Number(a.num) || 0) - (Number(b.num) || 0);

/* ---------- Parsing (Excel / Word) - pure functions ---------- */

const ROOM_RE = /חדר\s*-?\s*(\d+)/;
const CAP_RE = /\[\s*(\d+)\s*\]/;
const CAP_LINE_RE = /^\s*-?\s*\[\s*\d+\s*\]\s*-?\s*$/;

export function roomOf(text) {
  const m = ROOM_RE.exec(text || "");
  if (!m) return null;
  const c = CAP_RE.exec(text || "");
  return { num: Number(m[1]), beds: c ? Number(c[1]) : 0 };
}

function isSkipLine(line) {
  const t = cleanName(line);
  return !t || t === "*" || t === "-" || CAP_LINE_RE.test(t) || ROOM_RE.test(t);
}

/** Parse rows (array of arrays) from a sheet. Finds a header row with "שם" / "חדר". */
function parseStudentRows(rows) {
  const out = [];
  let nameCol = -1, roomCol = -1, shiurCol = -1, phoneCol = -1, notesCol = -1, start = 0;
  for (let r = 0; r < Math.min(5, rows.length); r++) {
    const row = rows[r] || [];
    let n = -1, rm = -1, sh = -1, ph = -1, no = -1;
    row.forEach((v, c) => {
      const t = String(v || "");
      if (n < 0 && t.includes("שם")) n = c;
      else if (rm < 0 && t.includes("חדר")) rm = c;
      else if (sh < 0 && (t.includes("שיעור") || t.includes("שנתון"))) sh = c;
      else if (ph < 0 && t.includes("טלפון")) ph = c;
      else if (no < 0 && t.includes("הערות")) no = c;
    });
    if (n >= 0) { nameCol = n; roomCol = rm; shiurCol = sh; phoneCol = ph; notesCol = no; start = r + 1; break; }
  }
  if (nameCol < 0) { nameCol = 0; roomCol = 1; start = 0; }
  for (let r = start; r < rows.length; r++) {
    const row = rows[r] || [];
    const name = cleanName(row[nameCol]);
    if (!name || name === "*") continue;
    const roomNum = roomCol >= 0 ? parseInt(String(row[roomCol] || "").replace(/[^\d]/g, ""), 10) : NaN;
    out.push({
      name,
      room: Number.isFinite(roomNum) && roomNum > 0 ? roomNum : null,
      shiur: shiurCol >= 0 ? cleanName(row[shiurCol]) : "",
      phone: phoneCol >= 0 ? cleanName(row[phoneCol]) : "",
      notes: notesCol >= 0 ? cleanName(row[notesCol]) : "",
    });
  }
  return out;
}

/** Rooms sheet: columns חדר / אגף / מיטות / הערות */
function parseRoomRows(rows) {
  const out = [];
  let numCol = -1, wingCol = -1, bedsCol = -1, notesCol = -1, start = 0;
  for (let r = 0; r < Math.min(5, rows.length); r++) {
    const row = rows[r] || [];
    let n = -1, w = -1, b = -1, no = -1;
    row.forEach((v, c) => {
      const t = String(v || "");
      if (n < 0 && t.trim() === "חדר") n = c;
      else if (w < 0 && (t.includes("אגף") || t.includes("קומה"))) w = c;
      else if (b < 0 && t.includes("מיטות")) b = c;
      else if (no < 0 && t.includes("הערות")) no = c;
    });
    if (n >= 0 && b >= 0) { numCol = n; wingCol = w; bedsCol = b; notesCol = no; start = r + 1; break; }
  }
  if (numCol < 0) return out;
  for (let r = start; r < rows.length; r++) {
    const row = rows[r] || [];
    const num = parseInt(String(row[numCol] || "").replace(/[^\d]/g, ""), 10);
    if (!Number.isFinite(num) || num <= 0) continue;
    const beds = parseInt(String(row[bedsCol] || ""), 10);
    out.push({
      num,
      beds: Number.isFinite(beds) ? beds : 0,
      wing: wingCol >= 0 ? cleanName(row[wingCol]) : "",
      notes: notesCol >= 0 ? cleanName(row[notesCol]) : "",
    });
  }
  return out;
}

export function parseWorkbook(buf) {
  const wb = XLSX.read(buf, { type: "array" });
  const names = wb.SheetNames || [];
  const studentSheet = names.find((n) => n.trim() === "בחורים") || names[0];
  const roomSheet = names.find((n) => n.trim() === "חדרים");
  const toRows = (n) => XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: "", raw: false });
  const students = studentSheet ? parseStudentRows(toRows(studentSheet)) : [];
  const rooms = roomSheet ? parseRoomRows(toRows(roomSheet)) : [];
  return { students, rooms };
}

/* Minimal .docx (zip) reader - uses the browser's built-in DecompressionStream */
async function unzipEntry(buf, wanted) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 66000); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder("utf-8");
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true);
    const elen = dv.getUint16(p + 30, true);
    const clen = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + elen + clen;
    if (name !== wanted) continue;
    const lnlen = dv.getUint16(lho + 26, true);
    const lelen = dv.getUint16(lho + 28, true);
    const start = lho + 30 + lnlen + lelen;
    const data = u8.subarray(start, start + csize);
    if (method === 0) return dec.decode(data);
    if (method !== 8) throw new Error("unsupported zip method");
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return await new Response(stream).text();
  }
  return null;
}

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const kids = (el, local) => Array.from(el.childNodes || []).filter((n) => n.nodeType === 1 && n.localName === local);
function wAttr(el, local) {
  if (!el) return null;
  return el.getAttributeNS(W_NS, local) || el.getAttribute("w:" + local);
}
function paraText(p) {
  let s = "";
  const walk = (n) => {
    Array.from(n.childNodes || []).forEach((c) => {
      if (c.nodeType !== 1) return;
      if (c.localName === "t") s += c.textContent;
      else if (c.localName === "tab") s += " ";
      else if (c.localName === "br" || c.localName === "cr") s += "\n";
      else if (c.localName !== "tbl") walk(c);
    });
  };
  walk(p);
  return s;
}
function cellText(tc) {
  return kids(tc, "p").map(paraText).join("\n");
}

/** Parse Word XML. Tables: a cell with "חדר N - [beds]" and the names either in the same
    cell or in the cell directly below it (same grid column). Otherwise: lines of text. */
export function parseDocXml(xml) {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const body = doc.getElementsByTagNameNS(W_NS, "body")[0] || doc.documentElement;
  const students = [];
  const rooms = new Map();
  const addRoom = (num, beds) => {
    const cur = rooms.get(num);
    if (!cur) rooms.set(num, { num, beds: beds || 0 });
    else if (beds) cur.beds = beds;
  };
  const addNames = (text, num) => {
    String(text).split("\n").forEach((line) => {
      if (isSkipLine(line)) return;
      students.push({ name: cleanName(line), room: num || null, shiur: "", phone: "", notes: "" });
    });
  };

  const tables = Array.from(doc.getElementsByTagNameNS(W_NS, "tbl"));
  if (tables.length) {
    tables.forEach((tbl) => {
      const pending = new Map(); // grid column -> room number waiting for its names cell
      kids(tbl, "tr").forEach((tr) => {
        let col = 0;
        kids(tr, "tc").forEach((tc) => {
          const pr = kids(tc, "tcPr")[0];
          const span = Number(wAttr(pr && kids(pr, "gridSpan")[0], "val")) || 1;
          const vm = pr && kids(pr, "vMerge")[0];
          const isContinuation = vm && wAttr(vm, "val") !== "restart";
          const key = col;
          col += span;
          if (isContinuation) return;
          const text = cellText(tc);
          const hdr = roomOf(text);
          if (hdr) {
            addRoom(hdr.num, hdr.beds);
            const before = students.length;
            addNames(text, hdr.num);
            if (students.length === before) pending.set(key, hdr.num);
            else pending.delete(key);
          } else if (pending.has(key)) {
            addNames(text, pending.get(key));
            pending.delete(key);
          }
        });
      });
    });
  } else {
    const lines = kids(body, "p").map(paraText).join("\n").split("\n");
    const hasHeaders = lines.some((l) => roomOf(l));
    let cur = null;
    lines.forEach((raw) => {
      const line = cleanName(raw);
      if (!line) return;
      const hdr = roomOf(line);
      if (hdr) { cur = hdr.num; addRoom(hdr.num, hdr.beds); return; }
      if (isSkipLine(line)) return;
      const m = /^(.*?)[\s\-,:]+(\d+)$/.exec(line);
      if (m && cleanName(m[1])) students.push({ name: cleanName(m[1]), room: Number(m[2]), shiur: "", phone: "", notes: "" });
      else if (cur || !hasHeaders) students.push({ name: line, room: cur, shiur: "", phone: "", notes: "" });
    });
  }
  return { students, rooms: [...rooms.values()].map((r) => ({ ...r, wing: "", notes: "" })) };
}

export async function parseImportFile(file) {
  const buf = await file.arrayBuffer();
  const head = new Uint8Array(buf.slice(0, 4));
  const lower = (file.name || "").toLowerCase();
  if (lower.endsWith(".docx") || lower.endsWith(".doc")) {
    if (head[0] === 0xd0 && head[1] === 0xcf) {
      throw new Error("הקובץ מוגן בסיסמה או בפורמט וורד ישן. פתח אותו בוורד, הסר את הסיסמה ושמור כ-docx, ונסה שוב.");
    }
    const xml = await unzipEntry(buf, "word/document.xml");
    if (!xml) throw new Error("לא נמצא תוכן בקובץ הוורד");
    return parseDocXml(xml);
  }
  return parseWorkbook(buf);
}

/* ---------- Print (opens a print window) ---------- */

function openPrint(title, bodyHtml, extraCss = "") {
  const html = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="UTF-8" /><title>${esc(title)}</title>
  <style>
    @page { size: A4 landscape; margin: 8mm; }
    * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; box-sizing: border-box; }
    body { font-family: Arial, sans-serif; color: #111; margin: 0; padding: 6px; }
    h1 { text-align: center; font-size: 18px; margin: 0 0 6px; }
    h2 { font-size: 15px; margin: 10px 0 4px; }
    ${extraCss}
  </style></head><body>${bodyHtml}<script>window.onload = () => window.print();</script></body></html>`;
  const win = window.open("", "_blank");
  if (!win) return false;
  win.document.write(html);
  win.document.close();
  return true;
}

/* ============================================================
   Component
   ============================================================ */

export default function DormRoomsTab({ C, currentUser, showToast, loadKey, saveKey, loadListFresh, reloadSignal, canEdit = true }) {
  const [rooms, setRooms] = useState([]);
  const [students, setStudents] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [view, setView] = useState("home");
  const [busy, setBusy] = useState(false);
  const [editStudent, setEditStudent] = useState(null);
  const [importData, setImportData] = useState(null);
  const [ivrLog, setIvrLog] = useState([]);
  const isAdmin = currentUser?.role === "manager";

  const toast = (m) => (showToast ? showToast(m) : alert(m));

  /* ---------- load ---------- */
  async function loadAll() {
    try {
      const [r, s, d] = await Promise.all([
        loadKey(DORM_KEYS.rooms, []),
        loadKey(DORM_KEYS.students, []),
        loadKey(DORM_KEYS.deletes, []),
      ]);
      const del = new Set(Array.isArray(d) ? d : []);
      setRooms((Array.isArray(r) ? r : []).filter((x) => x && !del.has(x.id)));
      setStudents((Array.isArray(s) ? s : []).filter((x) => x && !del.has(x.id)));
    } catch (e) {
      console.error("dorm load failed", e);
    }
    try {
      const lg = await loadKey(DORM_KEYS.ivrLog, []);
      setIvrLog(Array.isArray(lg) ? lg.filter(Boolean) : []);
    } catch (e) { console.error("dorm ivr load failed", e); }
    setLoaded(true);
  }
  useEffect(() => { loadAll(); }, [reloadSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------- safe read-modify-write ---------- */
  async function freshList(key) {
    const list = (loadListFresh ? await loadListFresh(key) : await loadKey(key, [])) || [];
    let dels = [];
    try { dels = (await loadKey(DORM_KEYS.deletes, [])) || []; } catch (e) {}
    const del = new Set(dels);
    return list.filter((x) => x && !del.has(x.id));
  }
  async function addDeletes(ids) {
    if (!ids.length) return;
    let dels = [];
    try { dels = (await loadKey(DORM_KEYS.deletes, [])) || []; } catch (e) {}
    const set = new Set(dels);
    ids.forEach((id) => set.add(id));
    await saveKey(DORM_KEYS.deletes, [...set]);
  }
  async function mutateStudents(fn) {
    const cur = await freshList(DORM_KEYS.students);
    const curRooms = await freshList(DORM_KEYS.rooms);
    const next = fn(cur, curRooms);
    await saveKey(DORM_KEYS.students, next);
    setStudents(next);
    setRooms(curRooms);
    return next;
  }
  async function mutateRooms(fn) {
    const cur = await freshList(DORM_KEYS.rooms);
    const next = fn(cur);
    await saveKey(DORM_KEYS.rooms, next);
    setRooms(next);
    return next;
  }
  async function run(fn) {
    if (busy) return false;
    setBusy(true);
    try { await fn(); return true; }
    catch (e) { toast(e && e.message ? e.message : "שגיאה"); console.error(e); return false; }
    finally { setBusy(false); }
  }

  /* ---------- derived ---------- */
  const sortedRooms = useMemo(() => [...rooms].sort(sortRooms), [rooms]);
  const byRoom = useMemo(() => {
    const m = new Map();
    students.forEach((s) => {
      if (s.room == null || s.room === "") return;
      const k = Number(s.room);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(s);
    });
    m.forEach((list) => list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.name.localeCompare(b.name, "he")));
    return m;
  }, [students]);
  const roomInfo = (r) => {
    const taken = (byRoom.get(Number(r.num)) || []).length;
    const beds = Number(r.beds) || 0;
    return { taken, beds, free: beds - taken };
  };
  const wings = useMemo(() => {
    const order = [];
    sortedRooms.forEach((r) => { const w = r.wing || defaultWing(r.num); if (!order.includes(w)) order.push(w); });
    return order;
  }, [sortedRooms]);
  const roomByNum = useMemo(() => new Map(rooms.map((r) => [Number(r.num), r])), [rooms]);
  const wingOf = (num) => { const r = roomByNum.get(Number(num)); return r ? (r.wing || defaultWing(r.num)) : ""; };

  const stats = useMemo(() => {
    let beds = 0, taken = 0, over = 0, freeRooms = 0;
    sortedRooms.forEach((r) => {
      const i = roomInfo(r);
      beds += i.beds; taken += i.taken;
      if (i.free < 0) over++;
      if (i.free > 0) freeRooms++;
    });
    const unassigned = students.filter((s) => s.room == null || s.room === "" || !roomByNum.has(Number(s.room))).length;
    return { beds, taken, free: beds - taken, over, freeRooms, unassigned, total: students.length };
  }, [sortedRooms, students, byRoom]); // eslint-disable-line react-hooks/exhaustive-deps

  const freeRooms = sortedRooms.filter((r) => roomInfo(r).free > 0);

  // Same name registered more than once (usually = one bochur in two rooms).
  const duplicates = useMemo(() => {
    const m = new Map();
    students.forEach((s) => {
      const k = nameKey(s.name);
      if (!k) return;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(s);
    });
    return [...m.values()].filter((g) => g.length > 1)
      .map((g) => g.sort((a, b) => (Number(a.room) || 99999) - (Number(b.room) || 99999)));
  }, [students]);
  const dupIds = useMemo(() => new Set(duplicates.flat().map((s) => s.id)), [duplicates]);

  /* ---------- actions ---------- */
  function assertRoomHasSpace(roomNum, list, roomList, ignoreId) {
    const r = roomList.find((x) => Number(x.num) === Number(roomNum));
    if (!r) throw new Error(`חדר ${roomNum} לא קיים`);
    const taken = list.filter((s) => Number(s.room) === Number(roomNum) && s.id !== ignoreId).length;
    if (taken >= (Number(r.beds) || 0)) throw new Error(`חדר ${roomNum} מלא (${r.beds} מיטות). אי אפשר להוסיף אליו עוד בחור.`);
  }

  function addStudent(name, roomNum) {
    const n = cleanName(name);
    if (!n) { toast("יש לרשום את שם הבחור"); return Promise.resolve(false); }
    // Already registered? Don't create a second copy - offer to move him instead.
    const existing = students.find((s) => nameKey(s.name) === nameKey(n));
    if (existing) {
      const where = existing.room ? `בחדר ${existing.room}` : "ללא חדר";
      const target = roomNum != null && roomNum !== "" ? Number(roomNum) : null;
      if (target != null && Number(existing.room) !== target) {
        const move = window.confirm(`⚠️ ${existing.name} כבר רשום ${where}.\n\nלהעביר אותו לחדר ${target}?\n\nאישור = להעביר (בלי ליצור כפול)\nביטול = לא לשנות כלום\n\nאם זה בחור אחר עם אותו שם - יש להוסיף פרט מזהה לשם (למשל שם האב).`);
        if (!move) return Promise.resolve(false);
        let moved = false;
        return run(async () => {
          await mutateStudents((list, roomList) => {
            const cur = list.find((s) => s.id === existing.id);
            if (!cur) throw new Error("הבחור לא נמצא (אולי נמחק במכשיר אחר)");
            assertRoomHasSpace(target, list, roomList, cur.id);
            return list.map((s) => (s.id === cur.id ? { ...s, room: target, updatedAt: Date.now() } : s));
          });
          moved = true;
          toast(`${existing.name} הועבר לחדר ${target}`);
        }).then(() => moved);
      }
      toast(`⚠️ ${existing.name} כבר רשום ${where}. לא נוסף שוב.`);
      return Promise.resolve(false);
    }
    let ok = false;
    return run(async () => {
      await mutateStudents((list, roomList) => {
        // Re-check against the freshest list (another device may have just added him).
        const dup = list.find((s) => nameKey(s.name) === nameKey(n));
        if (dup) throw new Error(`${dup.name} כבר רשום ${dup.room ? `בחדר ${dup.room}` : "ללא חדר"}. לא נוסף שוב.`);
        if (roomNum != null && roomNum !== "") assertRoomHasSpace(roomNum, list, roomList);
        const now = Date.now();
        return [...list, { id: uid(), name: n, room: roomNum === "" || roomNum == null ? null : Number(roomNum), shiur: "", phone: "", notes: "", createdAt: now, updatedAt: now }];
      });
      ok = true;
      toast(roomNum ? `${n} נוסף לחדר ${roomNum}` : `${n} נוסף (ללא חדר)`);
    }).then(() => ok);
  }

  function updateStudent(id, patch) {
    return run(async () => {
      await mutateStudents((list, roomList) => {
        const cur = list.find((s) => s.id === id);
        if (!cur) throw new Error("הבחור לא נמצא (אולי נמחק במכשיר אחר)");
        if (patch.name != null && nameKey(patch.name) !== nameKey(cur.name)) {
          const dup = list.find((s) => s.id !== id && nameKey(s.name) === nameKey(patch.name));
          if (dup) throw new Error(`כבר יש בחור בשם ${dup.name} ${dup.room ? `בחדר ${dup.room}` : "ללא חדר"}. אם זה בחור אחר - יש להוסיף פרט מזהה לשם.`);
        }
        if (patch.room != null && patch.room !== "" && Number(patch.room) !== Number(cur.room)) {
          assertRoomHasSpace(patch.room, list, roomList, id);
        }
        return list.map((s) => (s.id === id ? { ...s, ...patch, room: patch.room === "" ? null : (patch.room !== undefined ? (patch.room == null ? null : Number(patch.room)) : s.room), updatedAt: Date.now() } : s));
      });
    });
  }

  function markSeen(ids) {
    const set = new Set(ids);
    if (!set.size) return Promise.resolve(false);
    return run(async () => {
      await mutateStudents((list) => list.map((s) => (set.has(s.id) && s.ivr ? { ...s, ivr: { ...s.ivr, seen: true, seenBy: currentUser?.name || currentUser?.display_name || "", seenAt: Date.now() } } : s)));
      toast(set.size === 1 ? "סומן כנבדק" : `${set.size} סומנו כנבדקו`);
    });
  }

  function deleteStudent(s) {
    if (!window.confirm(`למחוק את ${s.name}?`)) return;
    run(async () => {
      await addDeletes([s.id]);
      await mutateStudents((list) => list.filter((x) => x.id !== s.id));
      toast(`${s.name} נמחק`);
    });
  }

  function saveRoom(room) {
    return run(async () => {
      const num = parseInt(room.num, 10);
      if (!Number.isFinite(num) || num <= 0) throw new Error("מספר חדר לא תקין");
      await mutateRooms((list) => {
        if (list.some((r) => Number(r.num) === num && r.id !== room.id)) throw new Error(`חדר ${num} כבר קיים`);
        const clean = { num, wing: cleanName(room.wing) || defaultWing(num), beds: Math.max(0, parseInt(room.beds, 10) || 0), notes: cleanName(room.notes), updatedAt: Date.now() };
        if (room.id) return list.map((r) => (r.id === room.id ? { ...r, ...clean } : r));
        return [...list, { id: uid(), ...clean }];
      });
      // if the room number changed, move its students with it
      if (room.id && room.oldNum != null && Number(room.oldNum) !== num) {
        await mutateStudents((list) => list.map((s) => (Number(s.room) === Number(room.oldNum) ? { ...s, room: num, updatedAt: Date.now() } : s)));
      }
      toast("החדר נשמר");
    });
  }

  function deleteRoom(r) {
    const taken = (byRoom.get(Number(r.num)) || []).length;
    if (taken > 0) { toast(`בחדר ${r.num} יש ${taken} בחורים. קודם מעבירים אותם לחדר אחר.`); return; }
    if (!window.confirm(`למחוק את חדר ${r.num}?`)) return;
    run(async () => {
      await addDeletes([r.id]);
      await mutateRooms((list) => list.filter((x) => x.id !== r.id));
      toast(`חדר ${r.num} נמחק`);
    });
  }

  async function handleImportFile(file) {
    if (!file) return;
    setBusy(true);
    try {
      const data = await parseImportFile(file);
      if (!data.students.length && !data.rooms.length) { toast("לא נמצאו בחורים או חדרים בקובץ"); return; }
      setImportData({ ...data, fileName: file.name });
    } catch (e) {
      toast(e.message || "לא ניתן לקרוא את הקובץ");
    } finally {
      setBusy(false);
    }
  }

  function applyImport(mode) {
    const data = importData;
    setImportData(null);
    run(async () => {
      const now = Date.now();
      // rooms: from the file's rooms list + any room number a student points at
      const fileRooms = new Map();
      data.rooms.forEach((r) => fileRooms.set(r.num, r));
      const countInFile = new Map();
      data.students.forEach((s) => { if (s.room) countInFile.set(s.room, (countInFile.get(s.room) || 0) + 1); });
      countInFile.forEach((_, num) => { if (!fileRooms.has(num)) fileRooms.set(num, { num, beds: 0, wing: "", notes: "" }); });

      await mutateRooms((list) => {
        const next = list.map((r) => {
          const f = fileRooms.get(Number(r.num));
          if (!f) return r;
          return { ...r, beds: f.beds || r.beds, wing: f.wing || r.wing, notes: f.notes || r.notes, updatedAt: now };
        });
        fileRooms.forEach((f, num) => {
          if (next.some((r) => Number(r.num) === num)) return;
          next.push({ id: uid(), num, wing: f.wing || defaultWing(num), beds: f.beds || countInFile.get(num) || 1, notes: f.notes || "", updatedAt: now });
        });
        return next;
      });

      let added = 0, skipped = 0;
      if (mode === "replace") {
        const cur = await freshList(DORM_KEYS.students);
        await addDeletes(cur.map((s) => s.id));
        const next = data.students.map((s, i) => ({ id: uid(), ...s, createdAt: now + i, updatedAt: now }));
        await saveKey(DORM_KEYS.students, next);
        setStudents(next);
        added = next.length;
      } else {
        await mutateStudents((list) => {
          const names = new Set(list.map((s) => nameKey(s.name)));
          const extra = [];
          data.students.forEach((s, i) => {
            const k = nameKey(s.name);
            if (names.has(k)) { skipped++; return; }
            names.add(k);
            extra.push({ id: uid(), ...s, createdAt: now + i, updatedAt: now });
          });
          added = extra.length;
          return [...list, ...extra];
        });
      }
      let fileDups = 0;
      if (mode === "replace") {
        const seen = new Set();
        data.students.forEach((s) => { const k = nameKey(s.name); if (seen.has(k)) fileDups++; else seen.add(k); });
      }
      toast(`הייבוא הסתיים: נוספו ${added} בחורים${skipped ? `, ${skipped} דולגו כי כבר קיימים` : ""}${fileDups ? ` · ⚠️ בקובץ יש ${fileDups} שמות כפולים - הם מסומנים במסך הראשי` : ""}`);
    });
  }

  function exportExcel() {
    const sRows = [...students]
      .sort((a, b) => (Number(a.room) || 99999) - (Number(b.room) || 99999) || a.name.localeCompare(b.name, "he"))
      .map((s) => ({ "שם הבחור": s.name, "חדר": s.room || "", "אגף / קומה": s.room ? wingOf(s.room) : "", "שיעור / שנתון": s.shiur || "", "טלפון": s.phone || "", "הערות": s.notes || "", "חתן": s.chatan ? "חתן" : "", "שובץ בטלפון": s.ivr ? ivrText(s.ivr) : "" }));
    const rRows = sortedRooms.map((r) => { const i = roomInfo(r); return { "חדר": r.num, "אגף / קומה": r.wing || defaultWing(r.num), "מיטות": i.beds, "תפוסים": i.taken, "פנויים": i.free, "הערות": r.notes || "" }; });
    const wb = XLSX.utils.book_new();
    const s1 = XLSX.utils.json_to_sheet(sRows.length ? sRows : [{ "שם הבחור": "", "חדר": "" }]);
    s1["!cols"] = [{ wch: 24 }, { wch: 8 }, { wch: 18 }, { wch: 16 }, { wch: 14 }, { wch: 30 }, { wch: 8 }, { wch: 34 }];
    const s2 = XLSX.utils.json_to_sheet(rRows.length ? rRows : [{ "חדר": "", "מיטות": "" }]);
    s2["!cols"] = [{ wch: 8 }, { wch: 18 }, { wch: 8 }, { wch: 8 }, { wch: 8 }, { wch: 20 }];
    if (!wb.Workbook) wb.Workbook = {};
    wb.Workbook.Views = [{ RTL: true }];
    XLSX.utils.book_append_sheet(wb, s1, "בחורים");
    XLSX.utils.book_append_sheet(wb, s2, "חדרים");
    XLSX.writeFile(wb, `סידור חדרים ${new Date().toLocaleDateString("he-IL").replace(/\./g, "-")}.xlsx`);
    toast("הקובץ יורד עכשיו");
  }

  /* ---------- printing ---------- */
  const today = new Date().toLocaleDateString("he-IL");

  function printMap(onlyWing) {
    const parts = wings.filter((w) => !onlyWing || w === onlyWing).map((w) => {
      const boxes = sortedRooms.filter((r) => (r.wing || defaultWing(r.num)) === w).map((r) => {
        const list = byRoom.get(Number(r.num)) || [];
        const beds = Number(r.beds) || 0;
        const n = Math.max(beds, list.length, 1);
        let rows = "";
        for (let i = 0; i < n; i++) {
          const over = i >= beds;
          const st = list[i];
          rows += `<tr><td class="no${over ? " over" : ""}">${i < Math.max(beds, list.length) ? i + 1 : ""}</td><td${st && st.chatan ? ' class="chatan"' : ""}>${st ? esc(st.name) + (st.chatan ? " 💍 חתן" : "") : ""}</td></tr>`;
        }
        return `<div class="room"><div class="rh">חדר ${esc(r.num)}</div><table>${rows}</table></div>`;
      }).join("");
      return `<h2>${esc(w)}</h2><div class="grid">${boxes}</div>`;
    }).join("");
    const ok = openPrint("מפת חדרים", `<h1>מפת חדרים - ${esc(today)}</h1>${parts}`, `
      .grid { display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px; }
      .room { border: 1.5px solid #333; page-break-inside: avoid; break-inside: avoid; }
      .rh { background: #d9d9d9; font-weight: bold; text-align: center; font-size: 14px; padding: 3px; border-bottom: 1.5px solid #333; }
      table { width: 100%; border-collapse: collapse; }
      td { border-top: 1px solid #999; font-size: 12px; padding: 2px 4px; height: 19px; text-align: center; }
      td.no { width: 20px; background: #eee; border-left: 1px solid #999; font-weight: bold; }
      td.over { background: #f8c8c8; }
      td.chatan { background: #FFE58F; font-weight: bold; }
      h2 { page-break-after: avoid; break-after: avoid; }`);
    if (!ok) toast("הדפדפן חסם את חלון ההדפסה - יש לאפשר חלונות קופצים");
  }

  function printByRooms() {
    const parts = wings.map((w) => {
      const list = sortedRooms.filter((r) => (r.wing || defaultWing(r.num)) === w);
      let rowsHtml = "";
      for (let i = 0; i < list.length; i += 6) {
        const cells = list.slice(i, i + 6).map((r) => {
          const st = byRoom.get(Number(r.num)) || [];
          const beds = Number(r.beds) || 0;
          const stars = Math.max(0, beds - st.length);
          return `<td><b>חדר ${esc(r.num)} - [${beds}]</b>${st.map((s) => (s.chatan ? `<div style="background:#FFE58F;font-weight:bold">${esc(s.name)} 💍 חתן</div>` : `<div>${esc(s.name)}</div>`)).join("")}${"<div>*</div>".repeat(stars)}</td>`;
        });
        while (cells.length < 6) cells.push("<td></td>");
        rowsHtml += `<tr>${cells.join("")}</tr>`;
      }
      return `<h2>${esc(w)}</h2><table>${rowsHtml}</table>`;
    }).join("");
    const ok = openPrint("סידור חדרים", `<h1>סידור חדרים - ${esc(today)}</h1>${parts}`, `
      table { width: 100%; border-collapse: collapse; table-layout: fixed; }
      tr { page-break-inside: avoid; break-inside: avoid; }
      td { border: 1px solid #333; vertical-align: top; text-align: center; font-size: 12px; padding: 3px; }
      td b { display: block; background: #e6e6e6; margin: -3px -3px 3px; padding: 2px; font-size: 13px; }`);
    if (!ok) toast("הדפדפן חסם את חלון ההדפסה - יש לאפשר חלונות קופצים");
  }

  /* ---------- UI helpers ---------- */
  const card = { background: C.kraft, border: `1px solid ${C.kraftDark}`, borderRadius: 20 };
  const input = { background: C.paper, color: C.ink, border: `1px solid ${C.kraftDark}`, borderRadius: 12 };
  const btn = (primary) => ({ background: primary ? C.brand : C.paper, color: primary ? "#fff" : C.ink, border: `1px solid ${primary ? C.brand : C.kraftDark}`, borderRadius: 14 });

  const roomLabel = (r) => {
    const i = roomInfo(r);
    return `${r.num} · ${r.wing || defaultWing(r.num)} · ${i.free > 0 ? `${i.free} פנויות` : i.free === 0 ? "מלא" : "חריגה"}`;
  };

  if (!loaded) {
    return <div className="p-6 text-center wh-body" style={{ color: C.steel }}>טוען...</div>;
  }

  const TABS = [
    ["home", "ראשי"],
    ["map", "מפת חדרים"],
    ["list", "רשימת בחורים"],
    ["rooms", "חדרים וקבצים"],
    ["phone", `☎️ טלפון${students.some(ivrPending) ? ` (${students.filter(ivrPending).length})` : ""}`],
    ...(isAdmin ? [["alfon", "🔗 אלפון"]] : []),
  ];

  return (
    <div className="wh-body pb-24" dir="rtl" style={{ color: C.ink }}>
      <div className="flex items-center justify-between mb-3">
        <div className="wh-display font-black text-xl">🛏️ ניהול חדרים</div>
        {busy && <div className="text-xs" style={{ color: C.steel }}>שומר...</div>}
      </div>

      <div className="flex gap-2 mb-4 overflow-x-auto pb-1">
        {TABS.map(([k, l]) => (
          <button key={k} onClick={() => setView(k)} className="px-4 py-2 text-sm font-bold whitespace-nowrap"
            style={{ ...btn(view === k), borderRadius: 999 }}>{l}</button>
        ))}
      </div>

      {rooms.length === 0 && view !== "rooms" && (
        <div className="p-4 mb-4 text-sm" style={card}>
          עדיין אין חדרים. אפשר להוסיף חדרים במסך <b>"חדרים וקבצים"</b>, או לייבא קובץ אקסל / וורד עם הרשימה הקיימת.
          <div className="mt-3"><button className="px-4 py-2 text-sm font-bold" style={btn(true)} onClick={() => setView("rooms")}>למסך חדרים וקבצים</button></div>
        </div>
      )}

      {duplicates.length > 0 && view !== "home" && (
        <button onClick={() => setView("home")} className="w-full p-3 mb-3 text-sm font-bold text-right"
          style={{ ...card, background: "#FDECEC", border: "1.5px solid #F5B5B5", color: "#9C0006" }}>
          ⚠️ יש {duplicates.length} בחורים שרשומים פעמיים - לחץ לטיפול
        </button>
      )}

      {students.some(ivrPending) && view !== "phone" && (
        <button onClick={() => setView("phone")} className="w-full p-3 mb-3 text-sm font-bold text-right"
          style={{ ...card, background: "#E8F1FB", border: "1.5px solid #A9C8EC", color: "#1F4E8C" }}>
          ☎️ {students.filter(ivrPending).length} שיבוצים חדשים מהקו הטלפוני ממתינים לבדיקה - לחץ לצפייה
        </button>
      )}

      {view === "home" && (
        <HomeView {...{ C, card, input, btn, stats, wings, sortedRooms, roomInfo, freeRooms, roomLabel, students, wingOf, addStudent, updateStudent, deleteStudent, setEditStudent, canEdit, busy, roomByNum, duplicates }} />
      )}
      {view === "map" && (
        <MapView {...{ C, card, btn, wings, sortedRooms, byRoom, roomInfo, addStudent, setEditStudent, printMap, canEdit, dupIds }} />
      )}
      {view === "list" && (
        <ListView {...{ C, card, input, btn, students, sortedRooms, roomByNum, wingOf, roomInfo, wings, setEditStudent, updateStudent, canEdit, dupIds }} />
      )}
      {view === "phone" && (
        <PhoneView {...{ C, card, input, btn, students, ivrLog, isAdmin, canEdit, busy, markSeen, setEditStudent }} />
      )}
      {view === "alfon" && isAdmin && (
        <AlfonView {...{ C, card, input, btn, students, rooms, currentUser, loadKey, saveKey, mutateStudents, run, busy, toast }} />
      )}
      {view === "rooms" && (
        <RoomsView {...{ C, card, input, btn, sortedRooms, roomInfo, saveRoom, deleteRoom, canEdit, handleImportFile, exportExcel, printByRooms, printMap, busy }} />
      )}

      {editStudent && (
        <StudentDialog key={editStudent.id} {...{ C, card, input, btn, student: editStudent, sortedRooms, roomInfo, roomLabel, canEdit, wingOf,
          others: students.filter((x) => x.id !== editStudent.id && nameKey(x.name) === nameKey(editStudent.name)),
          onOpenOther: (o) => setEditStudent(o),
          onMarkSeen: async () => { if (await markSeen([editStudent.id])) setEditStudent(null); },
          onClose: () => setEditStudent(null),
          onSave: async (patch) => { if (await updateStudent(editStudent.id, patch)) setEditStudent(null); },
          onDelete: () => { const s = editStudent; setEditStudent(null); deleteStudent(s); } }} />
      )}

      {importData && (
        <Modal C={C} card={card} onClose={() => setImportData(null)}>
          <div className="wh-display font-black text-lg mb-2">ייבוא מ"{importData.fileName}"</div>
          <div className="text-sm mb-1">נמצאו <b>{importData.students.length}</b> בחורים ו-<b>{importData.rooms.length}</b> חדרים.</div>
          <div className="text-xs mb-4" style={{ color: C.steel }}>
            חדרים שלא קיימים ייווצרו. אם בקובץ מופיע מספר מיטות - הוא יעודכן.
          </div>
          <div className="flex flex-col gap-2">
            <button className="py-3 font-bold text-sm" style={btn(true)} onClick={() => applyImport("replace")}>להחליף את כל רשימת הבחורים</button>
            <button className="py-3 font-bold text-sm" style={btn(false)} onClick={() => applyImport("add")}>להוסיף לרשימה הקיימת (בלי כפולים)</button>
            <button className="py-2 text-sm" style={{ color: C.steel }} onClick={() => setImportData(null)}>ביטול</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ============================================================
   Sub views
   ============================================================ */

function Stat({ C, label, value, warn }) {
  return (
    <div className="p-3 text-center" style={{ background: warn ? "#FDECEC" : C.kraft, border: `1px solid ${warn ? "#F5B5B5" : C.kraftDark}`, borderRadius: 16 }}>
      <div className="text-xs" style={{ color: warn ? "#9C0006" : C.steel }}>{label}</div>
      <div className="wh-display font-black text-2xl" style={{ color: warn ? "#9C0006" : C.ink }}>{value}</div>
    </div>
  );
}

function HomeView({ C, card, input, btn, stats, wings, sortedRooms, roomInfo, freeRooms, roomLabel, students, wingOf, addStudent, setEditStudent, canEdit, busy, roomByNum, duplicates = [] }) {
  const [name, setName] = useState("");
  const [room, setRoom] = useState("");
  const [q, setQ] = useState("");
  const nameRef = useRef(null);

  const results = useMemo(() => {
    const t = q.trim();
    if (!t) return [];
    return students
      .filter((s) => s.name.includes(t) || String(s.room || "") === t)
      .sort((a, b) => (Number(a.room) || 99999) - (Number(b.room) || 99999) || a.name.localeCompare(b.name, "he"));
  }, [q, students]);

  const unassigned = students.filter((s) => s.room == null || s.room === "" || !roomByNum.has(Number(s.room)));

  async function submit(e) {
    e && e.preventDefault();
    const ok = await addStudent(name, room === "" ? null : Number(room));
    if (ok) { setName(""); setRoom(""); nameRef.current && nameRef.current.focus(); }
  }

  return (
    <div className="flex flex-col gap-4">
      {duplicates.length > 0 && (
        <div className="p-4" style={{ ...card, background: "#FDECEC", border: "1.5px solid #F5B5B5" }}>
          <div className="wh-display font-black mb-1" style={{ color: "#9C0006" }}>⚠️ בחורים שרשומים פעמיים ({duplicates.length})</div>
          <div className="text-xs mb-3" style={{ color: "#9C0006" }}>
            כל בחור צריך להיות רשום פעם אחת. לחץ על הרישום הלא נכון ומחק אותו, או שנה את השם אם זה בחור אחר.
          </div>
          <div className="flex flex-col gap-2">
            {duplicates.map((g) => (
              <div key={g[0].id} className="flex flex-wrap items-center gap-1.5">
                <span className="font-bold text-sm ml-1">{g[0].name}:</span>
                {g.map((s) => (
                  <button key={s.id} onClick={() => setEditStudent(s)} className="px-3 py-1 text-xs font-bold"
                    style={{ borderRadius: 999, background: "#fff", color: "#9C0006", border: "1px solid #F5B5B5" }}>
                    {s.room ? `חדר ${s.room}` : "ללא חדר"}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(105px, 1fr))", gap: 8 }}>
        <Stat C={C} label="מיטות" value={stats.beds} />
        <Stat C={C} label="משובצים" value={stats.taken} />
        <Stat C={C} label="מיטות פנויות" value={stats.free} />
        <Stat C={C} label="תפוסה" value={stats.beds ? Math.round((stats.taken / stats.beds) * 100) + "%" : "-"} />
        <Stat C={C} label="ללא חדר" value={stats.unassigned} warn={stats.unassigned > 0} />
        <Stat C={C} label="חדרים בחריגה" value={stats.over} warn={stats.over > 0} />
      </div>

      {canEdit && (
        <form onSubmit={submit} className="p-4" style={card}>
          <div className="wh-display font-black mb-3">➕ הוספת בחור חדש</div>
          <div className="flex flex-wrap gap-2">
            <input ref={nameRef} value={name} onChange={(e) => setName(e.target.value)} placeholder="שם הבחור"
              className="flex-1 px-3 py-2 text-sm" style={{ ...input, minWidth: 180 }} />
            <select value={room} onChange={(e) => setRoom(e.target.value)} className="px-3 py-2 text-sm" style={{ ...input, minWidth: 220, flex: "1 1 220px" }}>
              <option value="">בחר חדר פנוי...</option>
              {freeRooms.map((r) => <option key={r.id} value={r.num}>{roomLabel(r)}</option>)}
            </select>
            <button type="submit" disabled={busy} className="px-5 py-2 text-sm font-bold" style={btn(true)}>הוסף</button>
          </div>
          {freeRooms.length > 0 ? (
            <div className="mt-3">
              <div className="text-xs mb-1" style={{ color: C.steel }}>חדרים עם מקום פנוי (לחיצה בוחרת):</div>
              <div className="flex flex-wrap gap-1.5">
                {freeRooms.map((r) => {
                  const i = roomInfo(r);
                  const sel = String(room) === String(r.num);
                  return (
                    <button type="button" key={r.id} onClick={() => setRoom(String(r.num))}
                      className="px-2.5 py-1 text-xs font-bold"
                      style={{ borderRadius: 999, background: sel ? C.sage : "#E6F4E2", color: sel ? "#fff" : "#2F6B2A", border: "1px solid #BFE0B8" }}>
                      {r.num} · {i.free}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="mt-3 text-xs" style={{ color: "#9C0006" }}>אין כרגע חדרים עם מקום פנוי.</div>
          )}
        </form>
      )}

      <div className="p-4" style={card}>
        <div className="wh-display font-black mb-3">🔍 חיפוש בחור</div>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="שם או חלק משם (למשל: כהן), או מספר חדר"
          className="w-full px-3 py-2 text-sm" style={input} />
        {q.trim() && (
          <div className="mt-3">
            <div className="text-xs mb-2" style={{ color: C.steel }}>{results.length ? `נמצאו ${results.length}` : "לא נמצא אף בחור"}</div>
            <div className="flex flex-col gap-1">
              {results.map((s) => (
                <button key={s.id} onClick={() => setEditStudent(s)} className="flex items-center justify-between px-3 py-2 text-sm text-right"
                  style={{ background: C.paper, borderRadius: 12 }}>
                  <span className="font-bold">{s.name}{s.chatan && <ChatanBadge />}<PhoneBadge s={s} /></span>
                  <span style={{ color: C.steel }}>{s.room ? `חדר ${s.room} · ${wingOf(s.room)}` : "ללא חדר"}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="p-4" style={card}>
        <div className="wh-display font-black mb-2">לפי אגף / קומה</div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm" style={{ borderCollapse: "collapse" }}>
            <thead><tr style={{ color: C.steel }}>
              <th className="text-right py-1">אגף / קומה</th><th>חדרים</th><th>מיטות</th><th>תפוסים</th><th>פנויות</th>
            </tr></thead>
            <tbody>
              {wings.map((w) => {
                const rs = sortedRooms.filter((r) => (r.wing || defaultWing(r.num)) === w);
                let beds = 0, taken = 0;
                rs.forEach((r) => { const i = roomInfo(r); beds += i.beds; taken += i.taken; });
                return (
                  <tr key={w} style={{ borderTop: `1px solid ${C.kraftDark}` }}>
                    <td className="py-1.5 font-bold">{w}</td>
                    <td className="text-center">{rs.length}</td>
                    <td className="text-center">{beds}</td>
                    <td className="text-center">{taken}</td>
                    <td className="text-center font-bold" style={{ color: beds - taken < 0 ? "#9C0006" : beds - taken > 0 ? "#2F6B2A" : C.ink }}>{beds - taken}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {students.some((s) => s.chatan) && (
        <div className="p-4" style={{ ...card, border: "1.5px solid #E8C547", background: "#FFFBEA" }}>
          <div className="wh-display font-black mb-2">💍 חתנים ({students.filter((s) => s.chatan).length})</div>
          <div className="flex flex-wrap gap-1.5">
            {students.filter((s) => s.chatan).sort((a, b) => (Number(a.room) || 99999) - (Number(b.room) || 99999)).map((s) => (
              <button key={s.id} onClick={() => setEditStudent(s)} className="px-3 py-1 text-xs font-bold"
                style={{ borderRadius: 999, background: "#FFE58F", color: "#6B4E00" }}>{s.name}{s.room ? ` · חדר ${s.room}` : ""}</button>
            ))}
          </div>
        </div>
      )}

      {unassigned.length > 0 && (
        <div className="p-4" style={{ ...card, border: "1px solid #F5C9A0" }}>
          <div className="wh-display font-black mb-2">בחורים ללא חדר ({unassigned.length})</div>
          <div className="flex flex-wrap gap-1.5">
            {unassigned.map((s) => (
              <button key={s.id} onClick={() => setEditStudent(s)} className="px-3 py-1 text-xs font-bold"
                style={{ borderRadius: 999, background: s.chatan ? "#FFE58F" : "#FCE4D6", color: "#8A4B12" }}>{s.name}{s.chatan ? " 💍" : ""}{ivrPending(s) ? " ☎️" : ""}</button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function MapView({ C, card, btn, wings, sortedRooms, byRoom, roomInfo, addStudent, setEditStudent, printMap, canEdit, dupIds = new Set() }) {
  const [wing, setWing] = useState("");
  const [adding, setAdding] = useState(null); // room num
  const [newName, setNewName] = useState("");
  const shownWings = wing ? [wing] : wings;

  async function saveNew(num) {
    const ok = await addStudent(newName, num);
    if (ok) { setNewName(""); setAdding(null); }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={() => setWing("")} className="px-3 py-1.5 text-xs font-bold" style={{ ...btn(!wing), borderRadius: 999 }}>הכל</button>
        {wings.map((w) => (
          <button key={w} onClick={() => setWing(w)} className="px-3 py-1.5 text-xs font-bold" style={{ ...btn(wing === w), borderRadius: 999 }}>{w}</button>
        ))}
        <button onClick={() => printMap(wing)} className="px-3 py-1.5 text-xs font-bold mr-auto" style={{ ...btn(false), borderRadius: 999 }}>🖨️ הדפסת המפה</button>
      </div>

      {shownWings.map((w) => (
        <div key={w}>
          <div className="wh-display font-black mb-2">{w}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(165px, 1fr))", gap: 8 }}>
            {sortedRooms.filter((r) => (r.wing || defaultWing(r.num)) === w).map((r) => {
              const list = byRoom.get(Number(r.num)) || [];
              const i = roomInfo(r);
              const n = Math.max(i.beds, list.length, 1);
              const headBg = i.free < 0 ? "#C0392B" : i.free === 0 ? "#5B6B85" : "#2E7D32";
              return (
                <div key={r.id} style={{ ...card, borderRadius: 14, overflow: "hidden" }}>
                  <div className="flex items-center justify-between px-2 py-1.5" style={{ background: headBg, color: "#fff" }}>
                    <span className="wh-display font-black text-base">חדר {r.num}{list.some((x) => x.chatan) && <span title="יש חתן בחדר"> 💍</span>}{list.some((x) => dupIds.has(x.id)) && <span title="יש בחדר בחור שרשום גם בחדר אחר"> ⚠️</span>}</span>
                    <span className="text-[11px] font-bold">{i.taken}/{i.beds}</span>
                  </div>
                  <table className="w-full text-xs" style={{ borderCollapse: "collapse" }}>
                    <tbody>
                      {Array.from({ length: n }).map((_, idx) => {
                        const s = list[idx];
                        const over = idx >= i.beds;
                        const isEmptyBed = !s && idx < i.beds;
                        return (
                          <tr key={idx} style={{ borderTop: `1px solid ${C.kraftDark}` }}>
                            <td className="text-center font-bold" style={{ width: 22, background: over ? "#F8C8C8" : C.paper, color: C.steel, borderLeft: `1px solid ${C.kraftDark}` }}>
                              {idx < Math.max(i.beds, list.length) ? idx + 1 : ""}
                            </td>
                            <td className="px-1.5 py-1" style={s && dupIds.has(s.id) ? { background: "#FDECEC", boxShadow: "inset 0 0 0 1.5px #E74C3C" } : s && s.chatan ? { background: "#FFE58F" } : ivrPending(s) ? { background: "#E8F1FB" } : undefined}>
                              {s ? (
                                <button onClick={() => setEditStudent(s)} className="w-full text-right" title={dupIds.has(s.id) ? "רשום יותר מפעם אחת - לחץ לפרטים" : undefined}
                                  style={{ color: dupIds.has(s.id) ? "#C0392B" : C.ink, fontWeight: dupIds.has(s.id) || s.chatan ? 800 : undefined }}>
                                  {dupIds.has(s.id) && <span title="רשום פעמיים" style={{ color: "#C0392B" }}>⚠️ </span>}{s.name}{s.chatan && <span title="חתן"> 💍</span>}<PhoneBadge s={s} />
                                </button>
                              ) : isEmptyBed && canEdit ? (
                                adding === r.num && newName !== null ? (
                                  idx === list.length ? (
                                    <form onSubmit={(e) => { e.preventDefault(); saveNew(r.num); }} className="flex gap-1">
                                      <input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="שם"
                                        className="w-full px-1 py-0.5 text-xs" style={{ border: `1px solid ${C.kraftDark}`, borderRadius: 6, background: C.paper, color: C.ink }}
                                        onKeyDown={(e) => { if (e.key === "Escape") { setAdding(null); setNewName(""); } }} />
                                      <button type="submit" className="px-1.5 text-xs font-bold" style={{ color: C.sage }}>✓</button>
                                    </form>
                                  ) : <span style={{ color: C.kraftDark }}>—</span>
                                ) : (
                                  <button onClick={() => { setAdding(r.num); setNewName(""); }} className="w-full text-right" style={{ color: "#7FB77A" }}>+ פנוי</button>
                                )
                              ) : (
                                <span style={{ color: C.kraftDark }}>—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function ListView({ C, card, input, btn, students, sortedRooms, roomByNum, wingOf, roomInfo, wings, setEditStudent, updateStudent, canEdit, dupIds = new Set() }) {
  const [q, setQ] = useState("");
  const [wing, setWing] = useState("");
  const [onlyNoRoom, setOnlyNoRoom] = useState(false);
  const [onlyChatan, setOnlyChatan] = useState(false);
  const [onlyDup, setOnlyDup] = useState(false);
  const [onlyPhone, setOnlyPhone] = useState(false);

  const rows = useMemo(() => {
    const t = q.trim();
    return students
      .filter((s) => !t || s.name.includes(t) || (s.shiur || "").includes(t) || String(s.room || "") === t)
      .filter((s) => !wing || (s.room && wingOf(s.room) === wing))
      .filter((s) => !onlyNoRoom || !s.room || !roomByNum.has(Number(s.room)))
      .filter((s) => !onlyChatan || s.chatan)
      .filter((s) => !onlyDup || dupIds.has(s.id))
      .filter((s) => !onlyPhone || !!s.ivr)
      .sort((a, b) => (onlyDup ? a.name.localeCompare(b.name, "he") : 0) || (Number(a.room) || 99999) - (Number(b.room) || 99999) || a.name.localeCompare(b.name, "he"));
  }, [q, wing, onlyNoRoom, onlyChatan, onlyDup, onlyPhone, students, roomByNum, dupIds]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="סינון לפי שם / שיעור / חדר" className="flex-1 px-3 py-2 text-sm" style={{ ...input, minWidth: 200 }} />
        <select value={wing} onChange={(e) => setWing(e.target.value)} className="px-3 py-2 text-sm" style={input}>
          <option value="">כל האגפים</option>
          {wings.map((w) => <option key={w} value={w}>{w}</option>)}
        </select>
        <label className="flex items-center gap-2 text-sm px-2">
          <input type="checkbox" checked={onlyNoRoom} onChange={(e) => setOnlyNoRoom(e.target.checked)} /> רק ללא חדר
        </label>
        <label className="flex items-center gap-2 text-sm px-2">
          <input type="checkbox" checked={onlyChatan} onChange={(e) => setOnlyChatan(e.target.checked)} /> רק חתנים 💍
        </label>
        {students.some((s) => s.ivr) && (
          <label className="flex items-center gap-2 text-sm px-2">
            <input type="checkbox" checked={onlyPhone} onChange={(e) => setOnlyPhone(e.target.checked)} /> רק ששובצו בטלפון ☎️
          </label>
        )}
        {dupIds.size > 0 && (
          <label className="flex items-center gap-2 text-sm px-2 font-bold" style={{ color: "#C0392B" }}>
            <input type="checkbox" checked={onlyDup} onChange={(e) => setOnlyDup(e.target.checked)} /> רק רשומים כפול ⚠️
          </label>
        )}
      </div>
      <div className="text-xs" style={{ color: C.steel }}>{rows.length} בחורים</div>
      <div className="overflow-x-auto" style={card}>
        <table className="w-full text-sm" style={{ borderCollapse: "collapse", minWidth: 560 }}>
          <thead>
            <tr style={{ background: C.paper, color: C.steel }}>
              <th className="text-right px-3 py-2">שם הבחור</th>
              <th className="px-2">חדר</th>
              <th className="text-right px-2">שיעור / שנתון</th>
              <th className="text-right px-2">טלפון</th>
              <th className="text-right px-2">הערות</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id} style={{ borderTop: `1px solid ${C.kraftDark}`, background: dupIds.has(s.id) ? "#FDECEC" : s.chatan ? "#FFF6D1" : ivrPending(s) ? "#E8F1FB" : undefined }}>
                <td className="px-3 py-1.5">
                  <button onClick={() => setEditStudent(s)} className="font-bold text-right" title={dupIds.has(s.id) ? "רשום יותר מפעם אחת - לחץ לפרטים" : undefined} style={{ color: dupIds.has(s.id) ? "#C0392B" : C.ink }}>{dupIds.has(s.id) && <span title="רשום פעמיים">⚠️ </span>}{s.name}</button>
                  {s.chatan && <ChatanBadge />}
                  <PhoneBadge s={s} />
                  {canEdit && (
                    <button onClick={() => updateStudent(s.id, { chatan: !s.chatan })} title={s.chatan ? "בטל סימון חתן" : "סמן כחתן"}
                      className="mr-1 px-1.5 text-xs" style={{ opacity: s.chatan ? 1 : 0.35 }}>💍</button>
                  )}
                </td>
                <td className="px-2 text-center">
                  {canEdit ? (
                    <select value={s.room || ""} onChange={(e) => updateStudent(s.id, { room: e.target.value === "" ? null : Number(e.target.value) })}
                      className="px-1 py-1 text-xs" style={input}>
                      <option value="">—</option>
                      {sortedRooms.map((r) => {
                        const i = roomInfo(r);
                        const full = i.free <= 0 && Number(s.room) !== Number(r.num);
                        return <option key={r.id} value={r.num} disabled={full}>{r.num}{full ? " (מלא)" : ""}</option>;
                      })}
                    </select>
                  ) : (s.room || "—")}
                </td>
                <td className="px-2">{s.shiur}</td>
                <td className="px-2" dir="ltr" style={{ textAlign: "right" }}>{s.phone}</td>
                <td className="px-2 text-xs" style={{ color: C.steel }}>{s.notes}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RoomsView({ C, card, input, btn, sortedRooms, roomInfo, saveRoom, deleteRoom, canEdit, handleImportFile, exportExcel, printByRooms, printMap, busy }) {
  const [edit, setEdit] = useState(null);
  const fileRef = useRef(null);

  return (
    <div className="flex flex-col gap-4">
      <div className="p-4" style={card}>
        <div className="wh-display font-black mb-3">📄 קבצים והדפסה</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8 }}>
          <button className="py-3 text-sm font-bold" style={btn(true)} onClick={() => printMap("")}>🖨️ מפת חדרים</button>
          <button className="py-3 text-sm font-bold" style={btn(false)} onClick={printByRooms}>🖨️ סידור לפי חדרים</button>
          <button className="py-3 text-sm font-bold" style={btn(false)} onClick={exportExcel}>⬇️ ייצוא לאקסל</button>
          {canEdit && (
            <button className="py-3 text-sm font-bold" style={btn(false)} disabled={busy} onClick={() => fileRef.current && fileRef.current.click()}>⬆️ ייבוא אקסל / וורד</button>
          )}
        </div>
        <input ref={fileRef} type="file" accept=".xlsx,.xls,.xlsm,.csv,.docx" style={{ display: "none" }}
          onChange={(e) => { const f = e.target.files && e.target.files[0]; e.target.value = ""; handleImportFile(f); }} />
        <div className="text-xs mt-3" style={{ color: C.steel }}>
          ייבוא: אקסל עם עמודות "שם" ו"חדר" (וגם גיליון "חדרים" עם מספר מיטות), או וורד בפורמט "חדר 101 - [6]" עם השמות מתחת.
          קובץ וורד עם סיסמה צריך קודם לפתוח בוורד ולהסיר את הסיסמה.
        </div>
      </div>

      <div className="p-4" style={card}>
        <div className="flex items-center justify-between mb-3">
          <div className="wh-display font-black">חדרים ({sortedRooms.length})</div>
          {canEdit && <button className="px-4 py-2 text-sm font-bold" style={btn(true)} onClick={() => setEdit({ num: "", wing: "", beds: 6, notes: "" })}>+ חדר חדש</button>}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm" style={{ borderCollapse: "collapse", minWidth: 480 }}>
            <thead><tr style={{ color: C.steel }}>
              <th className="text-right py-1">חדר</th><th className="text-right">אגף / קומה</th><th>מיטות</th><th>תפוסים</th><th>מצב</th><th className="text-right">הערות</th><th></th>
            </tr></thead>
            <tbody>
              {sortedRooms.map((r) => {
                const i = roomInfo(r);
                const st = i.free < 0 ? ["חריגה!", "#9C0006", "#FDECEC"] : i.free === 0 ? ["מלא", C.steel, C.paper] : i.taken === 0 ? ["ריק", "#2F6B2A", "#E6F4E2"] : ["יש מקום", "#2F6B2A", "#E6F4E2"];
                return (
                  <tr key={r.id} style={{ borderTop: `1px solid ${C.kraftDark}` }}>
                    <td className="py-1.5 font-black">{r.num}</td>
                    <td>{r.wing || defaultWing(r.num)}</td>
                    <td className="text-center">{i.beds}</td>
                    <td className="text-center">{i.taken}</td>
                    <td className="text-center"><span className="px-2 py-0.5 text-xs font-bold" style={{ borderRadius: 999, color: st[1], background: st[2] }}>{st[0]}</span></td>
                    <td className="text-xs" style={{ color: C.steel }}>{r.notes}</td>
                    <td className="text-left whitespace-nowrap">
                      {canEdit && <>
                        <button className="px-2 text-xs" onClick={() => setEdit({ ...r, oldNum: r.num })}>✏️</button>
                        <button className="px-2 text-xs" onClick={() => deleteRoom(r)}>🗑️</button>
                      </>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {edit && (
        <Modal C={C} card={card} onClose={() => setEdit(null)}>
          <div className="wh-display font-black text-lg mb-3">{edit.id ? `עריכת חדר ${edit.oldNum}` : "חדר חדש"}</div>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs" style={{ color: C.steel }}>מספר חדר
              <input type="number" value={edit.num} onChange={(e) => setEdit({ ...edit, num: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input} />
            </label>
            <label className="text-xs" style={{ color: C.steel }}>מיטות
              <input type="number" min="0" value={edit.beds} onChange={(e) => setEdit({ ...edit, beds: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input} />
            </label>
            <label className="text-xs col-span-2" style={{ color: C.steel }}>אגף / קומה
              <input value={edit.wing} onChange={(e) => setEdit({ ...edit, wing: e.target.value })} placeholder={edit.num ? defaultWing(edit.num) : "קומה 1"} className="w-full px-3 py-2 text-sm mt-1" style={input} />
            </label>
            <label className="text-xs col-span-2" style={{ color: C.steel }}>הערות
              <input value={edit.notes || ""} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input} />
            </label>
          </div>
          <div className="flex gap-2 mt-4">
            <button className="flex-1 py-2.5 text-sm font-bold" style={btn(true)} onClick={async () => { if (await saveRoom(edit)) setEdit(null); }}>שמירה</button>
            <button className="px-4 py-2.5 text-sm" style={btn(false)} onClick={() => setEdit(null)}>ביטול</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function StudentDialog({ C, card, input, btn, student, sortedRooms, roomInfo, canEdit, onClose, onSave, onDelete, others = [], onOpenOther, wingOf, onMarkSeen }) {
  const [f, setF] = useState({
    name: student.name || "",
    room: student.room == null ? "" : String(student.room),
    shiur: student.shiur || "",
    phone: student.phone || "",
    notes: student.notes || "",
    chatan: !!student.chatan,
  });
  return (
    <Modal C={C} card={card} onClose={onClose}>
      <div className="wh-display font-black text-lg mb-3" style={{ color: others.length ? "#C0392B" : undefined }}>{student.name}{student.chatan && <ChatanBadge />}</div>
      {others.length > 0 && (
        <div className="p-3 mb-3 text-sm" style={{ background: "#FDECEC", border: "1.5px solid #F5B5B5", borderRadius: 12, color: "#9C0006" }}>
          <div className="font-black mb-1">⚠️ הבחור הזה רשום עוד {others.length === 1 ? "פעם" : `${others.length} פעמים`}:</div>
          <div className="text-xs mb-2">כרטיס זה: {student.room ? `חדר ${student.room}${wingOf ? ` · ${wingOf(student.room)}` : ""}` : "ללא חדר"}</div>
          <div className="flex flex-col gap-1.5">
            {others.map((o) => (
              <button key={o.id} onClick={() => onOpenOther && onOpenOther(o)} className="flex items-center justify-between px-3 py-2 text-xs font-bold text-right"
                style={{ background: "#fff", border: "1px solid #F5B5B5", borderRadius: 10, color: "#9C0006" }}>
                <span>{o.room ? `חדר ${o.room}${wingOf ? ` · ${wingOf(o.room)}` : ""}` : "ללא חדר"}{o.shiur ? ` · ${o.shiur}` : ""}</span>
                <span>פתח ←</span>
              </button>
            ))}
          </div>
          <div className="text-xs mt-2">מוחקים את הרישום המיותר, או משנים את השם אם זה בחור אחר.</div>
        </div>
      )}
      {student.ivr && (
        <div className="p-3 mb-3 text-sm" style={{ background: "#E8F1FB", border: "1.5px solid #A9C8EC", borderRadius: 12, color: "#1F4E8C" }}>
          <div className="font-bold">☎️ {ivrText(student.ivr)}</div>
          {student.ivr.action === "add" && !student.ivr.seen && <div className="text-xs mt-1">השם נקלט מהקלטה קולית - כדאי לבדוק את האיות ולתקן אם צריך.</div>}
          {student.ivr.seen
            ? <div className="text-xs mt-1">✓ נבדק{student.ivr.seenBy ? ` ע"י ${student.ivr.seenBy}` : ""}{student.ivr.seenAt ? ` · ${fmtWhen(student.ivr.seenAt)}` : ""}</div>
            : canEdit && onMarkSeen && <button className="mt-2 px-3 py-1.5 text-xs font-bold" style={btn(true)} onClick={onMarkSeen}>✓ סמן כנבדק</button>}
        </div>
      )}
      <div className="flex flex-col gap-2">
        <label className="text-xs" style={{ color: C.steel }}>שם
          <input disabled={!canEdit} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input} />
        </label>
        <label className="text-xs" style={{ color: C.steel }}>חדר
          <select disabled={!canEdit} value={f.room} onChange={(e) => setF({ ...f, room: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input}>
            <option value="">ללא חדר</option>
            {sortedRooms.map((r) => {
              const i = roomInfo(r);
              const mine = String(student.room) === String(r.num);
              const full = i.free <= 0 && !mine;
              return <option key={r.id} value={r.num} disabled={full}>
                {r.num} · {r.wing || defaultWing(r.num)} · {mine ? "החדר הנוכחי" : full ? "מלא" : `${i.free} פנויות`}
              </option>;
            })}
          </select>
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs" style={{ color: C.steel }}>שיעור / שנתון
            <input disabled={!canEdit} value={f.shiur} onChange={(e) => setF({ ...f, shiur: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input} />
          </label>
          <label className="text-xs" style={{ color: C.steel }}>טלפון
            <input disabled={!canEdit} dir="ltr" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input} />
          </label>
        </div>
        <label className="text-xs" style={{ color: C.steel }}>הערות
          <input disabled={!canEdit} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input} />
        </label>
        <label className="flex items-center gap-2 text-sm font-bold px-3 py-2" style={{ borderRadius: 12, background: f.chatan ? "#FFE58F" : C.paper, color: C.ink, cursor: canEdit ? "pointer" : "default" }}>
          <input type="checkbox" disabled={!canEdit} checked={f.chatan} onChange={(e) => setF({ ...f, chatan: e.target.checked })} />
          💍 חתן (יודגש במפת החדרים ובהדפסות)
        </label>
      </div>
      <div className="flex gap-2 mt-4">
        {canEdit && <button className="flex-1 py-2.5 text-sm font-bold" style={btn(true)}
          onClick={() => {
            const name = cleanName(f.name);
            if (!name) return;
            onSave({ name, room: f.room === "" ? null : Number(f.room), shiur: cleanName(f.shiur), phone: cleanName(f.phone), notes: cleanName(f.notes), chatan: !!f.chatan });
          }}>שמירה</button>}
        <button className="px-4 py-2.5 text-sm" style={btn(false)} onClick={onClose}>סגירה</button>
        {canEdit && <button className="px-4 py-2.5 text-sm font-bold" style={{ ...btn(false), color: "#9C0006" }} onClick={onDelete}>מחיקה</button>}
      </div>
    </Modal>
  );
}

function PhoneBadge({ s }) {
  if (!ivrPending(s)) return null;
  return (
    <span title={ivrText(s.ivr)} className="mr-1.5 px-1.5 py-0.5 text-[11px] font-black align-middle"
      style={{ borderRadius: 999, background: "#D6E6F8", color: "#1F4E8C", border: "1px solid #A9C8EC", whiteSpace: "nowrap" }}>
      ☎️{s.ivr.action === "add" ? " לבדיקה" : ""}
    </span>
  );
}

const randomCode = (taken) => {
  for (let i = 0; i < 50; i++) {
    const c = String(Math.floor(1000 + Math.random() * 9000));
    if (!taken.has(c) && !/^(\d)\1+$/.test(c) && !"0123456789".includes(c) && !"9876543210".includes(c)) return c;
  }
  return String(Math.floor(100000 + Math.random() * 900000));
};

function PhoneView({ C, card, input, btn, students, ivrLog, isAdmin, canEdit, busy, markSeen, setEditStudent }) {
  const pending = students.filter(ivrPending).sort((a, b) => (b.ivr.at || 0) - (a.ivr.at || 0));
  const [logLimit, setLogLimit] = useState(40);
  const byId = useMemo(() => new Map(students.map((s) => [s.id, s])), [students]);
  const log = useMemo(() => [...ivrLog].sort((a, b) => (b.at || 0) - (a.at || 0)), [ivrLog]);

  const logLine = (e) => {
    if (e.action === "badcode") return { icon: "🔒", text: `קוד שגוי${e.callerPhone ? ` מהמספר ${e.callerPhone}` : " ממספר חסוי"}`, warn: true };
    const what = e.action === "move" ? `הועבר מחדר ${e.fromRoom} לחדר ${e.room}` : e.action === "add" ? `נוסף חדש ושובץ בחדר ${e.room}` : `שובץ בחדר ${e.room}`;
    return { icon: "🛏️", text: `${e.studentName || "בחור"} ${what}`, by: e.by };
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="p-4" style={{ ...card, border: pending.length ? "1.5px solid #A9C8EC" : card.border }}>
        <div className="flex items-center justify-between mb-2">
          <div className="wh-display font-black">☎️ שיבוצים מהטלפון לבדיקה ({pending.length})</div>
          {canEdit && pending.length > 1 && (
            <button className="px-3 py-1.5 text-xs font-bold" style={btn(false)} disabled={busy} onClick={() => markSeen(pending.map((s) => s.id))}>✓ סמן הכל כנבדק</button>
          )}
        </div>
        {!pending.length ? (
          <div className="text-sm" style={{ color: C.steel }}>אין שיבוצים חדשים שממתינים לבדיקה.</div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {pending.map((s) => (
              <div key={s.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm" style={{ background: C.paper, borderRadius: 12 }}>
                <button onClick={() => setEditStudent(s)} className="font-bold text-right" style={{ color: C.ink }}>{s.name}</button>
                {s.ivr.action === "add" && <span className="text-[11px] font-bold px-1.5 py-0.5" style={{ borderRadius: 999, background: "#FFF1C2", color: "#7A5A00" }}>לבדוק איות</span>}
                <span className="text-xs" style={{ color: C.steel }}>{s.room ? `חדר ${s.room}` : "ללא חדר"} · {ivrText(s.ivr)}</span>
                <span className="mr-auto flex gap-1">
                  <button className="px-2.5 py-1 text-xs font-bold" style={btn(false)} onClick={() => setEditStudent(s)}>פתח / תקן</button>
                  {canEdit && <button className="px-2.5 py-1 text-xs font-bold" style={btn(true)} disabled={busy} onClick={() => markSeen([s.id])}>✓ נבדק</button>}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="p-4" style={card}>
        <div className="wh-display font-black mb-2">📒 יומן פעולות מהקו הטלפוני</div>
        {!log.length ? (
          <div className="text-sm" style={{ color: C.steel }}>עדיין לא בוצעו פעולות מהטלפון.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm" style={{ borderCollapse: "collapse", minWidth: 420 }}>
              <thead><tr style={{ color: C.steel }}>
                <th className="text-right py-1 px-1">מתי</th><th className="text-right px-1">פעולה</th><th className="text-right px-1">ע"י</th>
              </tr></thead>
              <tbody>
                {log.slice(0, logLimit).map((e) => {
                  const l = logLine(e);
                  const st = e.studentId && byId.get(e.studentId);
                  return (
                    <tr key={e.id} style={{ borderTop: `1px solid ${C.kraftDark}`, color: l.warn ? "#9C0006" : C.ink }}>
                      <td className="py-1.5 px-1 text-xs whitespace-nowrap" style={{ color: C.steel }}>{fmtWhen(e.at)}</td>
                      <td className="px-1">
                        {l.icon} {st ? <button className="font-bold underline" onClick={() => setEditStudent(st)}>{l.text}</button> : l.text}
                      </td>
                      <td className="px-1 text-xs">{l.by || ""}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {log.length > logLimit && (
              <button className="mt-2 px-3 py-1.5 text-xs font-bold" style={btn(false)} onClick={() => setLogLimit(logLimit + 100)}>הצג עוד</button>
            )}
          </div>
        )}
      </div>

      {isAdmin && (
        <div className="text-xs px-1" style={{ color: C.steel }}>
          קודי אחראי החדרים ומספרי המעון נמצאים בתפריט ניהול ← "☎️ קו טלפוני".
        </div>
      )}
    </div>
  );
}

/* ---------- ניהול הקו הטלפוני (במסך "ניהול" של האפליקציה, רק למנהל) ----------
   אחראי חדרים עם קוד אישי, ומספרי המעון. נשמר ב-kv_store באותם מפתחות שהקו (api/yemot.js) קורא. */
export function PhoneAdmin({ C, currentUser, showToast, loadKey, saveKey }) {
  const card = { background: C.kraft, border: `1px solid ${C.kraftDark}`, borderRadius: 20 };
  const input = { background: C.paper, color: C.ink, border: `1px solid ${C.kraftDark}`, borderRadius: 12 };
  const btn = (primary) => ({ background: primary ? C.brand : C.paper, color: primary ? "#fff" : C.ink, border: `1px solid ${primary ? C.brand : C.kraftDark}`, borderRadius: 14 });
  const toast = (m) => showToast && showToast(m);
  const isAdmin = currentUser?.role === "manager";
  const [ivrAuth, setIvrAuth] = useState([]);
  const [maonPhones, setMaonPhones] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [au, mp] = await Promise.all([loadKey(DORM_KEYS.ivrAuth, []), loadKey(DORM_KEYS.maonPhones, [])]);
        if (!alive) return;
        setIvrAuth(Array.isArray(au) ? au.filter(Boolean) : []);
        setMaonPhones(Array.isArray(mp) ? mp.filter(Boolean) : []);
      } catch (e) { console.error("phone admin load", e); }
      if (alive) setLoaded(true);
    })();
    return () => { alive = false; };
  }, []);
  async function save(key, next, setter) {
    if (busy) return false;
    setBusy(true);
    try { await saveKey(key, next); setter(next); toast("נשמר"); return true; }
    catch (e) { console.error(e); toast("השמירה נכשלה"); return false; }
    finally { setBusy(false); }
  }
  const saveIvrAuth = (next) => save(DORM_KEYS.ivrAuth, next, setIvrAuth);
  const saveMaonPhones = (next) => save(DORM_KEYS.maonPhones, next, setMaonPhones);
  const [edit, setEdit] = useState(null);
  const [showCodes, setShowCodes] = useState(false);
  const [maonEdit, setMaonEdit] = useState(null);
  function saveMaon() {
    const name = cleanName(maonEdit.name);
    const phone = String(maonEdit.phone || "").replace(/[^\d+]/g, "");
    if (phone.replace(/\D/g, "").length < 9) { toast("יש לרשום מספר טלפון מלא"); return; }
    const norm = (p) => { let d = String(p || "").replace(/\D/g, ""); if (d.startsWith("972")) d = "0" + d.slice(3); return d; };
    if (maonPhones.some((m) => m.id !== maonEdit.id && norm(m.phone) === norm(phone))) { toast("המספר הזה כבר ברשימה"); return; }
    const row = { id: maonEdit.id || uid(), name, phone, active: maonEdit.active !== false, updatedAt: Date.now() };
    const next = maonEdit.id ? maonPhones.map((m) => (m.id === maonEdit.id ? { ...m, ...row } : m)) : [...maonPhones, { ...row, createdAt: Date.now() }];
    saveMaonPhones(next).then((ok) => ok && setMaonEdit(null));
  }
  function saveEdit() {
    const name = cleanName(edit.name);
    const code = String(edit.code || "").replace(/\D/g, "");
    const phone = String(edit.phone || "").replace(/[^\d+]/g, "");
    if (!name) { toast("יש לרשום שם"); return; }
    if (code.length < 4 || code.length > 6) { toast("הקוד צריך להיות 4 עד 6 ספרות"); return; }
    if (ivrAuth.some((a) => a.id !== edit.id && String(a.code) === code)) { toast("הקוד הזה כבר שייך למישהו אחר - בחר קוד אחר"); return; }
    const row = { id: edit.id || uid(), name, phone, code, active: edit.active !== false, updatedAt: Date.now() };
    const next = edit.id ? ivrAuth.map((a) => (a.id === edit.id ? { ...a, ...row } : a)) : [...ivrAuth, { ...row, createdAt: Date.now() }];
    saveIvrAuth(next).then((ok) => ok && setEdit(null));
  }

  if (!isAdmin) return <p className="text-sm text-center py-8" style={{ color: C.steel }}>רק מנהל יכול לנהל את הקו הטלפוני.</p>;
  if (!loaded) return <p className="text-sm text-center py-8" style={{ color: C.steel }}>טוען...</p>;
  return (
    <div className="flex flex-col gap-4" dir="rtl">
      {isAdmin && (
        <div className="p-4" style={card}>
          <div className="flex items-center justify-between mb-2">
            <div className="wh-display font-black">🔑 אחראי חדרים בקו הטלפוני</div>
            <button className="px-4 py-2 text-sm font-bold" style={btn(true)}
              onClick={() => setEdit({ name: "", phone: "", code: randomCode(new Set(ivrAuth.map((a) => String(a.code)))), active: true })}>+ הוספה</button>
          </div>
          <div className="text-xs mb-3" style={{ color: C.steel }}>
            רק מי שרשום כאן ייכנס לתפריט החדרים בטלפון. מי שמתקשר מהמספר הרשום כאן מגיע ישר לתפריט החדרים ומקיש את הקוד שלו.
            בפנים: 1 חדרים פנויים, 2 שיבוץ בחור במיטה פנויה (לפי הטלפון של הבחור, או אמירת השם בקול), 3 דיווח תקלה.
            כל שיבוץ נרשם ביומן ומסומן ☎️ בטבלאות עד שמסמנים "נבדק". בחורים יכולים רק לדווח על תקלות - תקלה אחת בשבוע לכל מספר טלפון.
          </div>
          {!ivrAuth.length ? (
            <div className="text-sm" style={{ color: "#9C0006" }}>עדיין אין אף אחראי - תפריט החדרים בטלפון סגור לכולם.</div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm" style={{ borderCollapse: "collapse", minWidth: 380 }}>
                  <thead><tr style={{ color: C.steel }}>
                    <th className="text-right py-1">שם</th><th className="text-right">טלפון</th><th>קוד</th><th>פעיל</th><th></th>
                  </tr></thead>
                  <tbody>
                    {ivrAuth.map((a) => (
                      <tr key={a.id} style={{ borderTop: `1px solid ${C.kraftDark}`, opacity: a.active === false ? 0.5 : 1 }}>
                        <td className="py-1.5 font-bold">{a.name}</td>
                        <td dir="ltr" style={{ textAlign: "right" }}>{a.phone}</td>
                        <td className="text-center font-mono">{showCodes ? a.code : "••••"}</td>
                        <td className="text-center">
                          <input type="checkbox" checked={a.active !== false} disabled={busy}
                            onChange={(e) => saveIvrAuth(ivrAuth.map((x) => (x.id === a.id ? { ...x, active: e.target.checked, updatedAt: Date.now() } : x)))} />
                        </td>
                        <td className="text-left whitespace-nowrap">
                          <button className="px-2 text-xs" onClick={() => setEdit({ ...a })}>✏️</button>
                          <button className="px-2 text-xs" onClick={() => { if (window.confirm(`להסיר את ${a.name} מאחראי החדרים?`)) saveIvrAuth(ivrAuth.filter((x) => x.id !== a.id)); }}>🗑️</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <button className="mt-2 text-xs underline" style={{ color: C.steel }} onClick={() => setShowCodes(!showCodes)}>{showCodes ? "הסתר קודים" : "הצג קודים"}</button>
            </>
          )}
        </div>
      )}

      {isAdmin && (
        <div className="p-4" style={card}>
          <div className="flex items-center justify-between mb-2">
            <div className="wh-display font-black">🏠 מספרי המעון</div>
            <button className="px-4 py-2 text-sm font-bold" style={btn(true)} onClick={() => setMaonEdit({ name: "", phone: "", active: true })}>+ הוספה</button>
          </div>
          <div className="text-xs mb-3" style={{ color: C.steel }}>
            מי שמתקשר לקו מאחד המספרים האלה מגיע ישר לדיווח תקלה במעון, בלי התפריט של הישיבה ובלי הגבלה שבועית.
            קודם בוחרים כיתה - לפי המיקומים בקבוצת "מעון" (בהגדרות המיקומים באפליקציה), או 0 למקום אחר - ואז מקליטים.
            המשימה נפתחת ברשימת המשימות הרגילה, עם הכיתה כמיקום.
          </div>
          {!maonPhones.length ? (
            <div className="text-sm" style={{ color: C.steel }}>עדיין לא נוספו מספרים של המעון.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm" style={{ borderCollapse: "collapse", minWidth: 320 }}>
                <thead><tr style={{ color: C.steel }}><th className="text-right py-1">שם</th><th className="text-right">טלפון</th><th>פעיל</th><th></th></tr></thead>
                <tbody>
                  {maonPhones.map((m) => (
                    <tr key={m.id} style={{ borderTop: `1px solid ${C.kraftDark}`, opacity: m.active === false ? 0.5 : 1 }}>
                      <td className="py-1.5 font-bold">{m.name || "—"}</td>
                      <td dir="ltr" style={{ textAlign: "right" }}>{m.phone}</td>
                      <td className="text-center">
                        <input type="checkbox" checked={m.active !== false} disabled={busy}
                          onChange={(e) => saveMaonPhones(maonPhones.map((x) => (x.id === m.id ? { ...x, active: e.target.checked, updatedAt: Date.now() } : x)))} />
                      </td>
                      <td className="text-left whitespace-nowrap">
                        <button className="px-2 text-xs" onClick={() => setMaonEdit({ ...m })}>✏️</button>
                        <button className="px-2 text-xs" onClick={() => { if (window.confirm(`להסיר את ${m.name || m.phone} ממספרי המעון?`)) saveMaonPhones(maonPhones.filter((x) => x.id !== m.id)); }}>🗑️</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {maonEdit && (
        <Modal C={C} card={card} onClose={() => setMaonEdit(null)}>
          <div className="wh-display font-black text-lg mb-3">{maonEdit.id ? "עריכת מספר מעון" : "מספר מעון חדש"}</div>
          <div className="flex flex-col gap-2">
            <label className="text-xs" style={{ color: C.steel }}>שם (יוקרא בטלפון וייכתב במשימה)
              <input value={maonEdit.name} onChange={(e) => setMaonEdit({ ...maonEdit, name: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input} />
            </label>
            <label className="text-xs" style={{ color: C.steel }}>טלפון
              <input dir="ltr" inputMode="tel" value={maonEdit.phone} onChange={(e) => setMaonEdit({ ...maonEdit, phone: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input} />
            </label>
          </div>
          <div className="flex gap-2 mt-4">
            <button className="flex-1 py-2.5 text-sm font-bold" style={btn(true)} disabled={busy} onClick={saveMaon}>שמירה</button>
            <button className="px-4 py-2.5 text-sm" style={btn(false)} onClick={() => setMaonEdit(null)}>ביטול</button>
          </div>
        </Modal>
      )}

      {edit && (
        <Modal C={C} card={card} onClose={() => setEdit(null)}>
          <div className="wh-display font-black text-lg mb-3">{edit.id ? `עריכת ${edit.name}` : "אחראי חדרים חדש"}</div>
          <div className="flex flex-col gap-2">
            <label className="text-xs" style={{ color: C.steel }}>שם (יוקרא בטלפון וייכתב ביומן)
              <input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input} />
            </label>
            <label className="text-xs" style={{ color: C.steel }}>טלפון (מהמספר הזה הוא יגיע ישר לתפריט החדרים)
              <input dir="ltr" value={edit.phone} onChange={(e) => setEdit({ ...edit, phone: e.target.value })} className="w-full px-3 py-2 text-sm mt-1" style={input} />
            </label>
            <label className="text-xs" style={{ color: C.steel }}>קוד אישי (4-6 ספרות)
              <div className="flex gap-2 mt-1">
                <input dir="ltr" inputMode="numeric" value={edit.code} onChange={(e) => setEdit({ ...edit, code: e.target.value.replace(/\D/g, "").slice(0, 6) })}
                  className="flex-1 px-3 py-2 text-sm font-mono" style={input} />
                <button type="button" className="px-3 text-xs font-bold" style={btn(false)}
                  onClick={() => setEdit({ ...edit, code: randomCode(new Set(ivrAuth.filter((a) => a.id !== edit.id).map((a) => String(a.code)))) })}>🎲 קוד חדש</button>
              </div>
            </label>
          </div>
          <div className="flex gap-2 mt-4">
            <button className="flex-1 py-2.5 text-sm font-bold" style={btn(true)} disabled={busy} onClick={saveEdit}>שמירה</button>
            <button className="px-4 py-2.5 text-sm" style={btn(false)} onClick={() => setEdit(null)}>ביטול</button>
          </div>
        </Modal>
      )}
    </div>
  );
}


function ChatanBadge() {
  return (
    <span className="mr-1.5 px-2 py-0.5 text-[11px] font-black align-middle" style={{ borderRadius: 999, background: "#FFE58F", color: "#6B4E00", border: "1px solid #E8C547" }}>
      💍 חתן
    </span>
  );
}

function Modal({ C, card, onClose, children }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3" style={{ background: "rgba(10,15,30,0.45)" }} onClick={onClose}>
      <div className="w-full max-w-md p-5 wh-body" dir="rtl" style={{ ...card, color: C.ink, maxHeight: "90vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}
