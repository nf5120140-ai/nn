/* ============================================================
   ישיבוס → דף ליקוט לעובד שלא קורא עברית
     GET  /api/pick?o=<org>&t=<token>          דף HTML (אנגלית / ערבית), בלי התחברות
     POST /api/pick  {o, t, status:{k:"ok"|"miss"}, done?:true}

   הרשימה נשמרת באפליקציה (מסך "בקשות מהמחסן" ← 🌍) כשורה pick-<token>.
   הטוקן אקראי (22 תווים) ותקף 7 ימים. הדף יכול רק לסמן פריטים ולסיים –
   אין גישה לשום מידע אחר. בסיום: הבקשה מתעדכנת (מה חסר) והמנהלים מקבלים התראה.

   משתני סביבה ב-Vercel (כבר קיימים): SUPABASE_SERVICE_ROLE_KEY
   ============================================================ */

const SB_URL = process.env.SUPABASE_URL || "https://axkgksyoaysvhthbxoee.supabase.co";
const cleanKey = (v) => String(v || "").trim().replace(/^["']|["']$/g, "").replace(/\s+/g, "");
const SB_KEYS = [...new Set([
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  ...Object.entries(process.env).filter(([k]) => /SUPABASE_(SERVICE_ROLE_KEY|SECRET_KEY)$/.test(k)).map(([, v]) => v),
].map(cleanKey).filter(Boolean))];
let SB_KEY = SB_KEYS[0];
let keyChecked = false;
const TTL = 7 * 24 * 3600 * 1000;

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
const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

async function loadKey(org, base, fallback) {
  const key = `${org}::${base}`;
  const r = await fetch(`${SB_URL}/rest/v1/kv_store?select=value&org_id=eq.${org}&shared=eq.true&key=eq.${encodeURIComponent(key)}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error(`load ${base} ${r.status}`);
  const rows = await r.json();
  return rows.length ? rows[0].value : fallback;
}
async function saveKey(org, base, value) {
  const r = await fetch(`${SB_URL}/rest/v1/kv_store?on_conflict=org_id,key,shared`, {
    method: "POST",
    headers: { ...sbHeaders(), Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ org_id: org, key: `${org}::${base}`, shared: true, value, updated_at: new Date().toISOString() }),
  });
  if (!r.ok) throw new Error(`save ${base} ${r.status}`);
}

async function notifyManagers(org, message, link) {
  try {
    const r = await fetch(`${SB_URL}/rest/v1/profiles?select=id,role&org_id=eq.${org}`, { headers: sbHeaders() });
    const managers = (r.ok ? await r.json() : []).filter((p) => p.role === "manager");
    if (!managers.length) return;
    const list = (await loadKey(org, "kitchen-notifications", [])) || [];
    await saveKey(org, "kitchen-notifications", [...list, ...managers.map((m) => ({ id: genId(), userId: m.id, message, link, read: false, createdAt: Date.now() }))]);
    try {
      await fetch(`${SB_URL}/functions/v1/send-push`, {
        method: "POST",
        headers: sbHeaders(),
        body: JSON.stringify({ userIds: managers.map((m) => m.id), title: "ישיבוס", body: message, url: `/?tab=admin&section=unitrequests&requestId=${link.requestId || ""}&org=${org}` }),
      });
    } catch (e) { console.error("push", e); }
  } catch (e) { console.error("notify", e); }
}

const validOrg = (o) => /^[0-9a-zA-Z_-]{8,64}$/.test(String(o || ""));
const validTok = (t) => /^[A-Za-z0-9]{16,40}$/.test(String(t || ""));

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") { try { return JSON.parse(req.body); } catch (e) { return {}; } }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch (e) { return {}; }
}

/* Update the request in the app with the worker's progress / result. */
async function patchRequest(org, list, patch) {
  if (!list.requestId) return null;
  const reqs = (await loadKey(org, "kitchen-unit-requests", [])) || [];
  let found = null;
  const next = reqs.map((r) => {
    if (r.id !== list.requestId) return r;
    if (r.pick && r.pick.token && r.pick.token !== list.token) return r; // a newer link replaced this one
    found = r;
    return { ...r, pick: { ...(r.pick || {}), token: list.token, ...patch } };
  });
  if (found) await saveKey(org, "kitchen-unit-requests", next);
  return found;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    await pickKey();
    if (req.method === "POST") {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      const b = await readBody(req);
      if (!validOrg(b.o) || !validTok(b.t)) return res.status(400).json({ ok: false });
      const base = `pick-${b.t}`;
      const list = await loadKey(b.o, base, null);
      if (!list || Date.now() - (list.createdAt || 0) > TTL) return res.status(404).json({ ok: false, expired: true });
      const keys = new Set((list.items || []).map((i) => i.k));
      const status = {};
      Object.entries(b.status || {}).forEach(([k, v]) => { if (keys.has(k) && (v === "ok" || v === "miss")) status[k] = v; });
      list.status = status;
      const missItems = (list.items || []).filter((i) => status[i.k] === "miss");
      if (b.done && !list.doneAt) list.doneAt = Date.now();
      await saveKey(b.o, base, list);

      if (b.done) {
        const missing = missItems.map((i) => i.he);
        const r = await patchRequest(b.o, list, { doneAt: list.doneAt, missing, missingKeys: missItems.map((i) => i.k) });
        const who = list.unitName || (r && r.unitName) || "";
        await notifyManagers(b.o,
          missing.length ? `🌍 הליקוט${who ? ` ל${who}` : ""} הסתיים · לא נמצאו: ${missing.join(", ")}` : `🌍 הליקוט${who ? ` ל${who}` : ""} הסתיים · הכל נמצא ✓`,
          { tab: "admin", section: "unitrequests", requestId: list.requestId || "" });
      }
      return res.status(200).json({ ok: true });
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const o = req.query.o, t = req.query.t;
    if (!validOrg(o) || !validTok(t)) return res.status(400).send(msgPage("Invalid link", "الرابط غير صحيح"));
    const list = await loadKey(o, `pick-${t}`, null);
    if (!list) return res.status(404).send(msgPage("Link not found", "الرابط غير موجود"));
    if (Date.now() - (list.createdAt || 0) > TTL) return res.status(410).send(msgPage("This link expired", "انتهت صلاحية الرابط"));
    return res.status(200).send(page({ o, t, items: list.items || [], status: list.status || {}, doneAt: list.doneAt || null, unitName: list.unitName || "" }));
  } catch (e) {
    console.error("pick", e);
    if (req.method === "POST") return res.status(500).json({ ok: false });
    return res.status(500).send(msgPage("Error, try again", "حصل خطأ، حاول تاني"));
  }
}

function msgPage(en, ar) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Picking</title></head>
<body style="font-family:system-ui,Arial;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f4efe6;text-align:center">
<div><div style="font-size:64px">⚠️</div><h2>${en}</h2><h2 dir="rtl">${ar}</h2></div></body></html>`;
}

function page(data) {
  const json = JSON.stringify(data).replace(/</g, "\\u003c").replace(/[\u2028\u2029]/g, "");
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Picking list</title>
<style>
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Arial,sans-serif;background:#f4efe6;color:#1d1d1d;padding-bottom:110px}
header{position:sticky;top:0;z-index:5;background:#1f3a5f;color:#fff;padding:10px 12px 8px;box-shadow:0 2px 8px rgba(0,0,0,.25)}
.top{display:flex;align-items:center;gap:8px}
.lang{display:flex;gap:6px;margin-inline-start:auto}
.lang button{border:2px solid #fff;background:transparent;color:#fff;border-radius:12px;padding:6px 12px;font-size:16px;font-weight:700}
.lang button.on{background:#fff;color:#1f3a5f}
.prog{height:10px;background:rgba(255,255,255,.25);border-radius:6px;margin-top:8px;overflow:hidden}
.prog i{display:block;height:100%;background:#4caf50;width:0;transition:width .3s}
.count{font-size:22px;font-weight:800}
.unit{font-size:12px;opacity:.8}
.area{margin:16px 12px 6px;font-size:22px;font-weight:800;display:flex;align-items:center;gap:8px}
.card{background:#fff;margin:10px 12px;border-radius:20px;padding:12px;box-shadow:0 2px 10px rgba(0,0,0,.08);display:flex;gap:12px;align-items:stretch;border:3px solid transparent}
.card.ok{opacity:.55;border-color:#4caf50}
.card.miss{opacity:.7;border-color:#e53935}
.img{width:104px;min-width:104px;height:104px;border-radius:14px;background:#eee center/cover no-repeat;display:flex;align-items:center;justify-content:center;font-size:48px}
.body{flex:1;min-width:0;display:flex;flex-direction:column;gap:6px}
.name{font-size:21px;font-weight:800;line-height:1.2}
.he{font-size:14px;color:#777;direction:rtl}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.qty{font-size:34px;font-weight:900;color:#1f3a5f;line-height:1}
.qu{font-size:16px;font-weight:700;color:#555}
.loc{display:inline-flex;align-items:center;gap:6px;background:#f1f1f1;border-radius:12px;padding:4px 10px;font-size:20px;font-weight:800}
.sq{width:26px;height:26px;border-radius:6px;display:inline-block;border:2px solid rgba(0,0,0,.15)}
.dots{display:flex;flex-wrap:wrap;gap:4px}
.dots b{width:14px;height:14px;border-radius:4px;background:#1f3a5f;display:inline-block}
.btns{display:flex;gap:8px;margin-top:4px}
.btns button{flex:1;border:none;border-radius:14px;padding:12px 6px;font-size:18px;font-weight:800;color:#fff}
.b-ok{background:#43a047}.b-miss{background:#e53935}.b-say{flex:0 0 52px!important;background:#607d8b}
.card.ok .b-ok,.card.miss .b-miss{outline:4px solid #1d1d1d}
footer{position:fixed;bottom:0;left:0;right:0;padding:12px;background:linear-gradient(transparent,#f4efe6 30%)}
footer button{width:100%;border:none;border-radius:18px;padding:18px;font-size:22px;font-weight:900;background:#1f3a5f;color:#fff}
.done{position:fixed;inset:0;background:#43a047;color:#fff;display:none;align-items:center;justify-content:center;flex-direction:column;text-align:center;z-index:9;font-size:28px;font-weight:900}
.done div{font-size:110px}
</style></head>
<body>
<header>
  <div class="top"><span class="count" id="count"></span><span class="unit" id="unit"></span>
    <div class="lang"><button id="l-en">English</button><button id="l-ar">عربي</button></div></div>
  <div class="prog"><i id="bar"></i></div>
</header>
<main id="list"></main>
<footer><button id="finish"></button></footer>
<div class="done" id="done"><div>✅</div><span id="thanks"></span></div>
<script>
var D=${json};
var T={en:{warehouse:"Warehouse",fridge:"Fridge",freezer:"Freezer",other:"Other",shelf:"Shelf",ok:"✔ Got it",miss:"✖ Not found",finish:"Finish ✔",thanks:"Thank you!",left:"Some items are not marked. Finish anyway?",err:"No internet – will retry"},
       ar:{warehouse:"المخزن",fridge:"التلاجة",freezer:"الفريزر",other:"أخرى",shelf:"رف",ok:"✔ تمام",miss:"✖ مافي",finish:"خلصت ✔",thanks:"شكراً!",left:"في حاجات ما علّمتها. تخلص كدا؟",err:"ما في نت – بنحاول تاني"}};
var AREA={warehouse:"📦",fridge:"❄️",freezer:"🧊",other:"📍"};
var ORDER=["warehouse","fridge","freezer","other"];
var COLORS={red:"#E53935",blue:"#1E88E5",green:"#43A047",yellow:"#FDD835",orange:"#FB8C00",purple:"#8E24AA"};
var lang="en";try{lang=localStorage.getItem("pick-lang")||(navigator.language||"").slice(0,2)==="ar"&&"ar"||"en"}catch(e){}
var st=D.status||{};
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function nm(i){return (lang==="ar"?i.ar:i.en)||i.en||i.ar||i.he}
function un(i){return (lang==="ar"?i.unitAr:i.unitEn)||""}
function nat(a,b){return String(a).localeCompare(String(b),undefined,{numeric:true})}
var items=D.items.slice().sort(function(a,b){var x=ORDER.indexOf(a.area||"other"),y=ORDER.indexOf(b.area||"other");return x-y||nat(a.shelf||"zz",b.shelf||"zz")||nat(a.color,b.color)});
function render(){
  var t=T[lang];document.documentElement.dir=lang==="ar"?"rtl":"ltr";document.documentElement.lang=lang;
  document.getElementById("l-en").className=lang==="en"?"on":"";document.getElementById("l-ar").className=lang==="ar"?"on":"";
  document.getElementById("finish").textContent=t.finish;document.getElementById("thanks").textContent=t.thanks;
  document.getElementById("unit").textContent=D.unitName||"";
  var h="",cur=null;
  items.forEach(function(i){
    var a=i.area||"other";
    if(a!==cur){cur=a;h+='<div class="area">'+AREA[a]+" "+esc(t[a])+"</div>"}
    var s=st[i.k]||"";
    var loc="";
    if(i.shelf||i.color){loc='<span class="loc">'+(i.color?'<span class="sq" style="background:'+(COLORS[i.color]||"#999")+'"></span>':"")+(i.shelf?esc(i.shelf):"")+"</span>"}
    var dots="";var q=Number(i.qty)||0;if(q>1&&q<=12&&q===Math.round(q)){dots='<div class="dots">';for(var n=0;n<q;n++)dots+="<b></b>";dots+="</div>"}
    h+='<div class="card '+s+'" data-k="'+esc(i.k)+'">'+
      '<div class="img" style="'+(i.img?"background-image:url(&quot;"+esc(i.img)+"&quot;)":"")+'">'+(i.img?"":AREA[a])+"</div>"+
      '<div class="body"><div class="name">'+esc(nm(i))+'</div><div class="he">'+esc(i.he)+"</div>"+
      '<div class="row"><span class="qty">×'+esc(i.qty)+'</span><span class="qu">'+esc(un(i))+"</span>"+loc+"</div>"+dots+
      '<div class="btns"><button class="b-ok" data-a="ok">'+t.ok+'</button><button class="b-miss" data-a="miss">'+t.miss+'</button><button class="b-say" data-a="say">🔊</button></div>'+
      "</div></div>";
  });
  document.getElementById("list").innerHTML=h;progress();
}
function progress(){var n=0;items.forEach(function(i){if(st[i.k])n++});document.getElementById("count").textContent=n+" / "+items.length;document.getElementById("bar").style.width=(items.length?n*100/items.length:0)+"%"}
var timer=null,sending=false,again=false;
function save(done,cb){
  clearTimeout(timer);
  if(sending&&!done){again=true;return}
  sending=true;
  fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({o:D.o,t:D.t,status:st,done:!!done})})
    .then(function(r){if(!r.ok)throw 0;sending=false;if(again){again=false;save()}cb&&cb(true)})
    .catch(function(){sending=false;if(done){alert(T[lang].err);cb&&cb(false)}else{timer=setTimeout(save,4000)}});
}
function say(i){try{var u=new SpeechSynthesisUtterance(nm(i)+". "+i.qty+" "+un(i));u.lang=lang==="ar"?"ar-SA":"en-US";speechSynthesis.cancel();speechSynthesis.speak(u)}catch(e){}}
document.getElementById("list").addEventListener("click",function(e){
  var b=e.target.closest("button");if(!b)return;var c=b.closest(".card");var k=c.getAttribute("data-k");var a=b.getAttribute("data-a");
  var it=items.filter(function(x){return x.k===k})[0];
  if(a==="say")return say(it);
  st[k]=st[k]===a?"":a;if(!st[k])delete st[k];
  c.className="card "+(st[k]||"");progress();
  if(navigator.vibrate)try{navigator.vibrate(30)}catch(e){}
  clearTimeout(timer);timer=setTimeout(save,700);
});
function setLang(l){lang=l;try{localStorage.setItem("pick-lang",l)}catch(e){}render()}
document.getElementById("l-en").onclick=function(){setLang("en")};
document.getElementById("l-ar").onclick=function(){setLang("ar")};
document.getElementById("finish").onclick=function(){
  var left=items.filter(function(i){return !st[i.k]}).length;
  if(left&&!confirm(T[lang].left))return;
  save(true,function(ok){if(ok)document.getElementById("done").style.display="flex"});
};
render();
if(D.doneAt)document.getElementById("done").style.display="flex";
</script>
</body></html>`;
}
