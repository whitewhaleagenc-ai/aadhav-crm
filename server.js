// Aadhav Consultancy CRM – web server + API
const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const multer = require("multer");
const { db, ph10, insert, J, DEFAULT_SETTINGS } = require("./db");
const { buildState, context } = require("./state");
const { run, Fail } = require("./actions");
const meta = require("./meta");
const storage = require("./storage");

const PORT = +process.env.PORT || 3000;
const SESSION_DAYS = 30;
const UPLOADS = storage.UPLOADS;

if (!db.prepare("SELECT 1 FROM companies WHERE is_main=1").get()) {
  console.error("\nNo company found. Run first:  npm run setup\n"); process.exit(1);
}

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "6mb", verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use((req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "SAMEORIGIN" });
  next();
});
// The worker Android app calls the API from its own origin with a Bearer token (no cookies),
// so the API allows cross-origin requests. Cookies are never sent with these requests.
app.use("/api", (req, res, next) => {
  if (req.get("origin")) res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Max-Age": "86400", "Access-Control-Expose-Headers": "Content-Disposition" });
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// ---------- sessions ----------
const cookie = req => Object.fromEntries((req.headers.cookie || "").split(";").map(c => c.trim().split("=")).filter(p => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]));
function getSession(req) {
  const auth = req.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : cookie(req).sid;
  if (!token) return null;
  const s = db.prepare("SELECT * FROM sessions WHERE token=?").get(token);
  if (!s || Date.now() - s.last > SESSION_DAYS * 86400000) return null;
  if (Date.now() - s.last > 60000) db.prepare("UPDATE sessions SET last=? WHERE token=?").run(Date.now(), token);
  return s;
}
// Sessions opened from a secret tracker link can only use the tracker – never the CRM
const TRACKER_ACTS = { me: ["ptrackSave", "ptrackDel"], co: ["ptrackSave", "ptrackDel", "trackSave", "trackDel", "tlinkList", "tlinkReset"] };
function scopeOk(req, scope) {
  const kind = scope === "tracker-me" ? "me" : "co", p = req.path;
  if (p === "/api/me" || p === "/api/tracker/logout") return true;
  if (scope === "tracker-all" && (p === "/api/tracker/companies" || p === "/api/report/both" || p === "/api/report/both.xlsx")) return true;
  if (p === "/api/report" || p === "/api/report.xlsx") return kind === "co" || req.query.mode === "me";
  if (p === "/api/act") return TRACKER_ACTS[kind].includes((req.body || {}).action);
  return false;
}
function auth(req, res, next) {
  const sess = getSession(req);
  const ctx = sess && context(sess);
  if (!ctx) return res.status(401).json({ error: "Please log in" });
  if (sess.scope && !scopeOk(req, sess.scope)) return res.status(403).json({ error: "This link only opens the tracker" });
  // the owner link works in either company: act as that company's admin
  if (sess.scope === "tracker-all") {
    const want = String(req.query.co || (req.body || {}).co || "");
    if (want && want !== ctx.co.id) { const c2 = trackerCtx(want); if (!c2) return res.status(404).json({ error: "Company not found" }); req.ctx = c2; req.sess = sess; return next(); }
  }
  req.sess = sess; req.ctx = ctx; next();
}
const setCookie = (req, res, token, maxAge) => res.append("Set-Cookie",
  `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure || process.env.COOKIE_SECURE === "1" ? "; Secure" : ""}`);

// simple brute-force protection
const tries = new Map();
function tooMany(key) {
  const t = tries.get(key) || { n: 0, at: Date.now() };
  if (Date.now() - t.at > 15 * 60000) { t.n = 0; t.at = Date.now(); }
  t.n++; tries.set(key, t); return t.n > 10;
}

// ---------- API ----------
// Company names, logos and colours for the login page switch (no login needed)
app.get("/api/brands", (_req, res) => {
  const { brandOf } = require("./state");
  res.set("Cache-Control", "no-cache").json(db.prepare("SELECT * FROM companies ORDER BY is_main DESC, rowid").all()
    .map(c => { const b = brandOf(c); return { id: c.id, name: b.name, short: b.short, logo: b.logo, color: b.color, main: b.main }; }));
});

app.post("/api/login", (req, res) => {
  const login = String(req.body.login || "").trim().toLowerCase(), pass = String(req.body.password || "");
  if (tooMany(req.ip + "|" + login)) return res.status(429).json({ error: "Too many tries. Wait 15 minutes." });
  const p = ph10(login);
  const u = login.includes("@")
    ? db.prepare("SELECT * FROM users WHERE lower(email)=? AND active=1").get(login)
    : p.length === 10 ? db.prepare("SELECT * FROM users WHERE phone10=? AND active=1").get(p) : null;
  if (!u || !bcrypt.compareSync(pass, u.pass)) return res.status(401).json({ error: "Wrong phone/email or password" });
  // Login page switch: the person must log in on their own company's side
  if (req.body.co && req.body.co !== u.co) {
    const home = db.prepare("SELECT name FROM companies WHERE id=?").get(u.co);
    return res.status(401).json({ error: `This login belongs to ${home ? home.name : "another company"} – switch to ${home ? home.name : "it"} above`, wrongCo: u.co });
  }
  // Connected companies (e.g. Creacora) can require a company login PIN, set by their own admin
  const uco = db.prepare("SELECT * FROM companies WHERE id=?").get(u.co);
  const pinHash = uco && !uco.is_main && J(uco.meta, {}).pinHash;
  if (pinHash) {
    const pin = String(req.body.pin || "").trim();
    if (!pin) return res.status(401).json({ error: `Enter the ${uco.name} login PIN`, needPin: true, company: uco.name });
    if (!bcrypt.compareSync(pin, pinHash)) return res.status(401).json({ error: "Wrong login PIN", needPin: true, company: uco.name });
  }
  tries.delete(req.ip + "|" + login);
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO sessions (token,uid,co,created,last) VALUES (?,?,?,?,?)").run(token, u.id, u.co, Date.now(), Date.now());
  // The separate Tracker page logs in on its own: no attendance login, no "online" status, no CRM cookie
  if (req.body.app === "tracker") return res.json({ ok: true, token });
  db.prepare("INSERT INTO events (co,u,type,t) VALUES (?,?,?,?)").run(u.co, u.id, "login", Date.now());
  db.prepare("UPDATE users SET status='online', last_seen=? WHERE id=?").run(Date.now(), u.id);
  setCookie(req, res, token, SESSION_DAYS * 86400);
  res.json({ ok: true, token, state: buildState(db.prepare("SELECT * FROM sessions WHERE token=?").get(token)) });
});

// Public payment page sent to the candidate on WhatsApp: shows the UPI QR with the exact amount.
const QRCode = require("qrcode");
const escH = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
app.get("/pay/:token", async (req, res) => {
  const r = /^[a-f0-9]{24}$/.test(req.params.token) ? db.prepare("SELECT * FROM regs WHERE pay_token=?").get(req.params.token) : null;
  const c = r && db.prepare("SELECT * FROM companies WHERE id=?").get(r.co);
  const l = r && db.prepare("SELECT name FROM leads WHERE id=?").get(r.lead);
  const st = c ? { ...DEFAULT_SETTINGS, ...J(c.settings, {}) } : {};
  res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex");
  const shell = (body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Registration payment${c ? " – " + escH(c.name) : ""}</title><style>body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#eef1f7;color:#1b2440;display:flex;justify-content:center;padding:24px 14px}
.card{background:#fff;max-width:420px;width:100%;border-radius:22px;box-shadow:0 10px 30px #1b244022;padding:26px 22px;text-align:center}h1{font-size:20px;margin:6px 0 2px}.amt{font-size:38px;font-weight:800;margin:14px 0 4px;color:#13306b}
.mute{color:#66708a;font-size:14px;margin:4px 0}.qr{width:250px;height:250px;margin:16px auto 8px}.qr svg{width:100%;height:100%}a.btn{display:block;margin:16px 0 6px;padding:14px;border-radius:14px;background:#13306b;color:#fff;font-weight:700;text-decoration:none;font-size:16px}
.ok{font-size:54px;margin:8px 0}.small{font-size:12.5px;color:#8a92a8;margin-top:14px;line-height:1.5}img.logo{width:64px;height:64px;border-radius:16px}</style></head><body><div class="card">${body}</div></body></html>`;
  if (!r || !c || !l) return res.status(404).send(shell(`<h1>Link not valid</h1><p class="mute">This payment link is not valid. Please contact the office.</p>`));
  const logo = c.logo && c.logo.startsWith("data:image") ? `<img class="logo" src="${escH(c.logo)}" alt="">` : "";
  const head = `${logo}<h1>${escH(c.name)}</h1><p class="mute">Registration payment for <b>${escH(l.name)}</b>${r.job ? " · " + escH(r.job) : ""}</p>`;
  if (r.pay_status === "Paid") return res.send(shell(`${head}<div class="ok">✅</div><h1>Payment received</h1><p class="mute">₹${Number(r.amount).toLocaleString("en-IN")} received. Thank you!</p>`));
  if (!st.upi || !(r.amount > 0)) return res.send(shell(`${head}<p class="mute" style="margin-top:16px">Payment details are not ready yet. Please contact the office.</p>`));
  const upi = `upi://pay?pa=${encodeURIComponent(st.upi)}&pn=${encodeURIComponent(st.upiName || c.name)}&am=${r.amount}.00&cu=INR&tn=${encodeURIComponent("Registration " + r.id)}`;
  const svg = await QRCode.toString(upi, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
  res.send(shell(`${head}<div class="amt">₹${Number(r.amount).toLocaleString("en-IN")}</div><p class="mute">Pay to <b>${escH(st.upiName || c.name)}</b><br>UPI ID: ${escH(st.upi)}</p>
<div class="qr">${svg}</div><p class="mute">Scan with any UPI app – GPay, PhonePe, Paytm, BHIM</p>
<a class="btn" href="${escH(upi)}">Pay with UPI app</a><p class="small">After paying, send the payment screenshot to the office on WhatsApp.<br>Reference: ${escH(r.id)}</p>`));
});

// Project payment page (connected companies): the advance first, then the balance
app.get("/pp/:token", async (req, res) => {
  const p = /^[a-f0-9]{24}$/.test(req.params.token) ? db.prepare("SELECT * FROM projects WHERE pay_token=?").get(req.params.token) : null;
  const c = p && db.prepare("SELECT * FROM companies WHERE id=?").get(p.co);
  const l = p && db.prepare("SELECT name FROM leads WHERE id=?").get(p.lead);
  const st = c ? { ...DEFAULT_SETTINGS, ...J(c.settings, {}) } : {};
  res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex");
  const shell = (body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Payment${c ? " – " + escH(c.name) : ""}</title><style>body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f6f1e7;color:#2a2416;display:flex;justify-content:center;padding:24px 14px}
.card{background:#fff;max-width:420px;width:100%;border-radius:22px;box-shadow:0 10px 30px #2a241622;padding:26px 22px;text-align:center}h1{font-size:20px;margin:6px 0 2px}.amt{font-size:38px;font-weight:800;margin:14px 0 4px;color:#8a6420}
.mute{color:#6f6756;font-size:14px;margin:4px 0}.qr{width:250px;height:250px;margin:16px auto 8px}.qr svg{width:100%;height:100%}a.btn{display:block;margin:16px 0 6px;padding:14px;border-radius:14px;background:#8a6420;color:#fff;font-weight:700;text-decoration:none;font-size:16px}
.ok{font-size:54px;margin:8px 0}.small{font-size:12.5px;color:#8a8270;margin-top:14px;line-height:1.5}img.logo{width:64px;height:64px;border-radius:16px}</style></head><body><div class="card">${body}</div></body></html>`;
  if (!p || !c || !l) return res.status(404).send(shell(`<h1>Link not valid</h1><p class="mute">This payment link is not valid. Please contact us.</p>`));
  const logo = c.logo && c.logo.startsWith("data:image") ? `<img class="logo" src="${escH(c.logo)}" alt="">` : "";
  const head = `${logo}<h1>${escH(c.name)}</h1><p class="mute">Payment for <b>${escH(l.name)}</b></p>`;
  const paidAdv = !!p.adv_paid_at, part = !paidAdv && p.advance > 0 ? "Advance" : "Balance", amt = part === "Advance" ? p.advance : p.total - (paidAdv ? p.advance : 0);
  if (p.bal_paid_at || (p.total > 0 && amt <= 0)) return res.send(shell(`${head}<div class="ok">✅</div><h1>Fully paid</h1><p class="mute">${"₹" + Number(p.total).toLocaleString("en-IN")} received. Thank you!</p>`));
  if (!st.upi || !(amt > 0)) return res.send(shell(`${head}<p class="mute" style="margin-top:16px">Payment details are not ready yet. Please contact us.</p>`));
  const upi = `upi://pay?pa=${encodeURIComponent(st.upi)}&pn=${encodeURIComponent(st.upiName || c.name)}&am=${amt}.00&cu=INR&tn=${encodeURIComponent(part + " " + p.id)}`;
  const svg = await QRCode.toString(upi, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
  res.send(shell(`${head}<p class="mute"><b>${part} payment</b>${p.total ? " · Total ₹" + Number(p.total).toLocaleString("en-IN") : ""}</p><div class="amt">₹${Number(amt).toLocaleString("en-IN")}</div><p class="mute">Pay to <b>${escH(st.upiName || c.name)}</b><br>UPI ID: ${escH(st.upi)}</p>
<div class="qr">${svg}</div><p class="mute">Scan with any UPI app – GPay, PhonePe, Paytm, BHIM</p>
<a class="btn" href="${escH(upi)}">Pay with UPI app</a><p class="small">After paying, please send the payment screenshot on WhatsApp.<br>Reference: ${escH(p.id)}</p>`));
});

// Quotation PDF (link shared with the client on WhatsApp; the random token is the key)
const { quotePdf } = require("./quotepdf");
app.get("/quote/:token", (req, res) => {
  const tk = String(req.params.token).replace(/\.pdf$/i, "");
  const q = /^[a-f0-9]{24}$/.test(tk) ? db.prepare("SELECT * FROM quotes WHERE token=?").get(tk) : null;
  if (!q) return res.status(404).type("text").send("This quotation link is not valid.");
  const c = db.prepare("SELECT * FROM companies WHERE id=?").get(q.co) || {};
  const data = J(q.data, {});
  const fname = `${q.num} ${String(q.client || "").replace(/[^\w\- ]+/g, "").trim()}`.trim() + ".pdf";
  res.set("Content-Type", "application/pdf").set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex")
    .set("Content-Disposition", `${req.query.download ? "attachment" : "inline"}; filename="${fname}"`);
  quotePdf(data, { name: c.name, color: c.color, logo: c.logo }, q.num).pipe(res);
});

// Each browser tab gets its own session, so two tabs can stay in two different companies
app.post("/api/fork", (req, res) => {
  const s = getSession(req);
  if (!s) return res.json({ ok: false });
  const token = crypto.randomBytes(24).toString("hex");
  db.prepare("INSERT INTO sessions (token,uid,co,guest,created,last) VALUES (?,?,?,?,?,?)").run(token, s.uid, s.co, s.guest, Date.now(), Date.now());
  res.json({ ok: true, token });
});

// ---------- separate Tracker page (/tracker) ----------
for (const [url, file] of [["/tracker/aadhav", "Aadhav_Tracker.html"], ["/tracker/crescora", "Crescora_Tracker.html"], ["/tracker/personal", "Personal_Tracker.html"]])
  app.get(url, (_req, res) => res.set("Cache-Control", "no-cache").sendFile(path.join(__dirname, "tracker-files", file)));
function trackerCtx(coId) {
  const c = db.prepare("SELECT id FROM companies WHERE id=?").get(coId); if (!c) return null;
  const a = db.prepare("SELECT id FROM users WHERE co=? AND role='Admin' AND active=1 ORDER BY rowid LIMIT 1").get(coId); if (!a) return null;
  return context({ uid: a.id, co: coId });
}
app.get("/api/tracker/companies", auth, (req, res) => {
  if (req.sess.scope !== "tracker-all") return res.status(403).json({ error: "Not allowed" });
  const { brandOf } = require("./state");
  res.json(db.prepare("SELECT * FROM companies ORDER BY is_main DESC, rowid").all().filter(c => trackerCtx(c.id)).map(c => { const b = brandOf(c); return { id: c.id, name: b.name, logo: b.logo, color: b.color, main: !!c.is_main }; }));
});
function bothReport(q) {
  const R = require("./report"), cos = db.prepare("SELECT id FROM companies ORDER BY is_main DESC, rowid").all().map(c => trackerCtx(c.id)).filter(Boolean);
  const parts = cos.map(cx => ({ id: cx.co.id, ...R.build(cx, { from: q.from, to: q.to, mode: "co" }) }));
  const F = ["leads", "calls", "followups", "converted", "regs", "payments", "income", "expense"];
  const dates = [...new Set(parts.flatMap(p => p.rows.map(r => r.date)))].sort();
  const rows = dates.map(d => { const o = { date: d, by: {} }; F.forEach(k => o[k] = 0);
    parts.forEach(p => { const r = p.rows.find(x => x.date === d); if (r) { o.by[p.id] = r; F.forEach(k => o[k] += r[k]); } }); o.profit = o.income - o.expense; return o; });
  const totals = Object.fromEntries([...F, "profit"].map(k => [k, rows.reduce((a, r) => a + r[k], 0)]));
  return { mode: "both", from: parts[0] ? parts[0].from : q.from, to: parts[0] ? parts[0].to : q.to, companies: parts.map(p => ({ id: p.id, name: p.co, totals: p.totals, rows: p.rows })), rows, totals };
}
app.get("/api/report/both", auth, (req, res) => {
  if (req.sess.scope !== "tracker-all") return res.status(403).json({ error: "Not allowed" });
  res.set("Cache-Control", "no-store").json(bothReport(req.query));
});
app.get("/api/report/both.xlsx", auth, async (req, res) => {
  if (req.sess.scope !== "tracker-all") return res.status(403).json({ error: "Not allowed" });
  try {
    const rep = bothReport(req.query), buf = await require("./report").xlsxBoth(rep);
    res.set({ "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="Both-companies-tracker-${rep.from}-to-${rep.to}.xlsx"`, "Cache-Control": "no-store" }).send(Buffer.from(buf));
  } catch (e) { console.error("both.xlsx", e); res.status(500).json({ error: "Could not make the Excel file" }); }
});

// Secret tracker links: open straight away, no password. Each link is for one person and one tracker.
const TL_FILES = { co: null, me: "Personal_Tracker.html" };
app.get("/t/:key", (req, res) => {
  const l = /^[a-f0-9]{32}$/.test(req.params.key) ? db.prepare("SELECT * FROM tlinks WHERE key=?").get(req.params.key) : null;
  const u = l && db.prepare("SELECT * FROM users WHERE id=? AND active=1").get(l.u);
  if (!l || !u) return res.status(404).send('<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;padding:40px;text-align:center"><h2>Link not valid</h2><p>Ask your admin for a new tracker link.</p></body>');
  const c = db.prepare("SELECT is_main FROM companies WHERE id=?").get(l.co);
  const file = l.kind === "all" ? "All_Tracker.html" : l.kind === "me" ? "Personal_Tracker.html" : c && c.is_main ? "Aadhav_Tracker.html" : "Crescora_Tracker.html";
  let html = fs.readFileSync(path.join(__dirname, "tracker-files", file), "utf8");
  html = html.replace('"use strict";', `"use strict";\nwindow.TKEY=${JSON.stringify(l.key)};`);
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" }).send(html);
});
app.post("/api/tracker/key", (req, res) => {
  const key = String((req.body || {}).key || "");
  if (tooMany(req.ip + "|tkey")) return res.status(429).json({ error: "Too many tries. Wait 15 minutes." });
  const l = /^[a-f0-9]{32}$/.test(key) ? db.prepare("SELECT * FROM tlinks WHERE key=?").get(key) : null;
  const u = l && db.prepare("SELECT * FROM users WHERE id=? AND active=1").get(l.u);
  if (!l || !u) return res.status(401).json({ error: "Link not valid – ask your admin for a new one" });
  tries.delete(req.ip + "|tkey");
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO sessions (token,uid,co,created,last,scope) VALUES (?,?,?,?,?,?)").run(token, u.id, l.co, Date.now(), Date.now(), l.kind === "all" ? "tracker-all" : l.kind === "co" ? "tracker-co" : "tracker-me");
  res.json({ ok: true, token, kind: l.kind });
});

app.get("/tracker", (_req, res) => res.set("Cache-Control", "no-cache").sendFile(path.join(__dirname, "public", "tracker.html")));
app.get("/api/me", auth, (req, res) => {
  const { brandOf } = require("./state"); const b = brandOf(req.ctx.co);
  res.set("Cache-Control", "no-store").json({ name: req.ctx.user.name, role: req.ctx.role, id: req.ctx.user.id, co: { id: req.ctx.co.id, name: b.name, logo: b.logo, color: b.color, main: b.main } });
});
app.post("/api/tracker/logout", (req, res) => {
  const a = req.get("authorization") || ""; if (a.startsWith("Bearer ")) db.prepare("DELETE FROM sessions WHERE token=?").run(a.slice(7));
  res.json({ ok: true });
});

app.post("/api/logout", (req, res) => {
  const sess = getSession(req);
  if (sess) {
    const u = db.prepare("SELECT * FROM users WHERE id=?").get(sess.uid);
    if (u) {
      db.prepare("UPDATE events SET open=0, end_t=? WHERE u=? AND type='break' AND open=1").run(Date.now(), u.id);
      db.prepare("INSERT INTO events (co,u,type,t,reason) VALUES (?,?,?,?,?)").run(u.co, u.id, "logout", Date.now(), String(req.body.reason || "Manual logout").slice(0, 120));
      db.prepare("UPDATE users SET status='off' WHERE id=?").run(u.id);
      // Logout from the phone app: shown to admin and managers in "App logouts"
      if (req.body.app) insert("logouts", "LO", { co: u.co, u: u.id, reason: String(req.body.note || "").trim().slice(0, 200) || null, t: Date.now() });
    }
    db.prepare("DELETE FROM sessions WHERE token=?").run(sess.token);
  }
  setCookie(req, res, "", 0);
  res.json({ ok: true });
});

// The phone app asks every few seconds: "did I press Call on the website?"
app.get("/api/callreq", auth, (req, res) => {
  const u = req.ctx && req.ctx.user; if (!u) return res.json({ req: null });
  const r = db.prepare("SELECT r.id, r.lead, r.t, l.name, l.phone FROM callreq r JOIN leads l ON l.id=r.lead WHERE r.u=? AND r.status='Pending' AND r.t>=? ORDER BY r.t DESC LIMIT 1")
    .get(u.id, Date.now() - 3 * 60 * 1000);
  res.json({ req: r || null });
});
// The website asks: did my phone pick up the call I just sent?
app.get("/api/callreq/:id", auth, (req, res) => {
  const u = req.ctx && req.ctx.user; if (!u) return res.json({ status: null });
  const r = db.prepare("SELECT status, t, at FROM callreq WHERE id=? AND u=?").get(String(req.params.id).slice(0, 40), u.id);
  if (!r) return res.json({ status: null });
  res.json({ status: r.status === "Pending" && Date.now() - r.t > 3 * 60000 ? "Expired" : r.status, at: r.at || null });
});
app.get("/api/state", auth, (req, res) => {
  db.prepare("UPDATE users SET last_seen=? WHERE id=?").run(Date.now(), req.ctx.user.id);
  res.json(buildState(req.sess));
});

require("./finds").mount(app, auth);

app.post("/api/act", auth, (req, res) => {
  const { action: type, ...data } = req.body || {};
  try {
    const out = db.transaction(() => run(String(type || ""), req.ctx, data, req.sess))() || {};
    const sess = db.prepare("SELECT * FROM sessions WHERE token=?").get(req.sess.token);
    res.json({ ok: true, ...out, state: out.quiet || sess.scope ? undefined : buildState(sess) });
  } catch (e) {
    if (e instanceof Fail) return res.status(e.code).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

// ---------- call recordings ----------
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, _f, cb) => { const d = path.join(UPLOADS, req.ctx.co.id); fs.mkdirSync(d, { recursive: true }); cb(null, d); },
    filename: (req, f, cb) => cb(null, `${req.params.id}-${Date.now()}${(path.extname(f.originalname) || ".m4a").toLowerCase().replace(/[^.a-z0-9]/g, "")}`),
  }),
  limits: { fileSize: 60 * 1024 * 1024 },
  fileFilter: (_r, f, cb) => cb(null, /^audio\/|^video\/mp4|octet-stream/.test(f.mimetype) || /\.(m4a|mp3|amr|aac|wav|ogg|3gp|opus)$/i.test(f.originalname)),
});
function callFor(req) {
  const c = db.prepare("SELECT * FROM calls WHERE id=?").get(String(req.params.id));
  if (!c) return null;
  const ctx = req.ctx;
  if (ctx.guest) { const main = db.prepare("SELECT id FROM companies WHERE is_main=1").get(); return c.co === main.id ? c : null; }
  if (c.co !== ctx.co.id) return null;
  if (ctx.limited && ctx.rootAdmin && ctx.user.co !== ctx.co.id) return null; // connected company's calls are private
  if (ctx.role === "Sales Worker" && c.worker !== ctx.user.id) return null;
  return c;
}
app.post("/api/calls/:id/recording", auth, (req, res, next) => {
  const c = callFor(req);
  // the worker who made the call, or the admin / a manager of the same company, can upload its recording
  if (!c || req.ctx.guest || (c.worker !== req.ctx.user.id && !["Admin", "Sales Manager"].includes(req.ctx.role))) return res.status(404).json({ error: "Call not found" });
  upload.single("file")(req, res, err => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "File is larger than 60 MB" : "Upload failed" });
    if (!req.file) return res.status(400).json({ error: "Choose an audio file" });
    storage.keep(req.file.path, c.co, req.file.mimetype).then(name => {
      if (c.file) storage.remove(c.file);
      db.prepare("UPDATE calls SET rec=1, file=?, mime=? WHERE id=?").run(name, req.file.mimetype, c.id);
      res.json({ ok: true, msg: "Recording uploaded", state: buildState(req.sess) });
    }).catch(e => {
      console.error("Recording upload to storage failed", e.message);
      fs.rm(req.file.path, () => {});
      res.status(502).json({ error: "Could not save the recording – please try again" });
    });
  });
});
// ---------- file attachments on a lead (PDF, photos, Word, Excel…) ----------
const attachUpload = multer({
  storage: multer.diskStorage({
    destination: (req, _f, cb) => { const d = path.join(UPLOADS, req.ctx.co.id); fs.mkdirSync(d, { recursive: true }); cb(null, d); },
    filename: (req, f, cb) => cb(null, `F${req.params.id}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}${(path.extname(f.originalname) || "").toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 8)}`),
  }),
  limits: { fileSize: 25 * 1024 * 1024, files: 10 },
  fileFilter: (_r, f, cb) => cb(null, /\.(pdf|jpe?g|png|webp|gif|heic|docx?|xlsx?|csv|txt|pptx?|zip|m4a|mp3|amr|aac|wav|ogg|opus|mp4)$/i.test(f.originalname)),
});
function leadAccess(req) {
  const ctx = req.ctx, l = db.prepare("SELECT * FROM leads WHERE id=? AND co=?").get(String(req.params.id), ctx.co.id);
  if (!l || ctx.guest || (ctx.role === "Sales Worker" && l.assigned !== ctx.user.id) || (ctx.limited && ctx.rootAdmin && ctx.user.co !== ctx.co.id)) return null;
  return l;
}
app.post("/api/leads/:id/files", auth, (req, res) => {
  const l = leadAccess(req); if (!l) return res.status(404).json({ error: "Lead not found" });
  attachUpload.array("files", 10)(req, res, async err => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "A file is larger than 25 MB" : err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE" ? "Up to 10 files at a time" : "Upload failed" });
    const files = req.files || []; if (!files.length) return res.status(400).json({ error: "Choose files (PDF, photo, Word, Excel, audio…)" });
    let n = 0;
    try {
      for (const f of files) {
        const key = await storage.keep(f.path, req.ctx.co.id, f.mimetype || "application/octet-stream");
        db.prepare("INSERT INTO files (id,co,lead,name,mime,size,file,by_u,t) VALUES (?,?,?,?,?,?,?,?,?)").run("FL" + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString("hex"), req.ctx.co.id, l.id, String(f.originalname).slice(0, 150), f.mimetype || "application/octet-stream", f.size, key, req.ctx.user.id, Date.now());
        n++;
      }
      db.prepare("INSERT INTO notes (co,lead,by_u,text,t) VALUES (?,?,?,?,?)").run(req.ctx.co.id, l.id, req.ctx.user.id, `${n} file${n > 1 ? "s" : ""} attached: ` + files.map(f => f.originalname).join(", ").slice(0, 300), Date.now());
      res.json({ ok: true, msg: `${n} file${n > 1 ? "s" : ""} attached`, state: buildState(req.sess) });
    } catch (e) {
      console.error("lead files", e.message); files.slice(n).forEach(f => fs.rm(f.path, () => {}));
      res.status(502).json({ error: n ? `${n} saved, the rest failed – please try again` : "Could not save the file – please try again" });
    }
  });
});
function fileFor(req) {
  const f = db.prepare("SELECT * FROM files WHERE id=? AND co=?").get(String(req.params.fid), req.ctx.co.id); if (!f) return null;
  req.params.id = f.lead; return leadAccess(req) ? f : null;
}
app.get("/api/files/:fid", auth, (req, res) => {
  const f = fileFor(req); if (!f) return res.sendStatus(404);
  storage.send(res, f.file, f.mime, req.query.download ? f.name.replace(/[^\w.\- ]+/g, "_") : null).catch(e => { console.error(e); if (!res.headersSent) res.sendStatus(500); });
});
app.delete("/api/files/:fid", auth, (req, res) => {
  const f = fileFor(req); if (!f) return res.status(404).json({ error: "File not found" });
  if (!["Admin", "Sales Manager"].includes(req.ctx.role) && f.by_u !== req.ctx.user.id) return res.status(403).json({ error: "Only the admin, a manager or the person who added it can remove it" });
  storage.remove(f.file).catch(() => {}); db.prepare("DELETE FROM files WHERE id=?").run(f.id);
  db.prepare("INSERT INTO notes (co,lead,by_u,text,t) VALUES (?,?,?,?,?)").run(req.ctx.co.id, f.lead, req.ctx.user.id, "File removed: " + f.name, Date.now());
  res.json({ ok: true, msg: "File removed", state: buildState(req.sess) });
});

// Add one or more recordings to a lead (each becomes its own call entry with its date and time)
app.post("/api/leads/:id/recordings", auth, (req, res) => {
  const ctx = req.ctx, l = db.prepare("SELECT * FROM leads WHERE id=? AND co=?").get(String(req.params.id), ctx.co.id);
  if (!l || ctx.guest || (ctx.role === "Sales Worker" && l.assigned !== ctx.user.id) || (ctx.limited && ctx.rootAdmin && ctx.user.co !== ctx.co.id)) return res.status(404).json({ error: "Lead not found" });
  req.params.id = l.id;
  upload.array("files", 10)(req, res, async err => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "A file is larger than 60 MB" : err.code === "LIMIT_UNEXPECTED_FILE" ? "Up to 10 files at a time" : "Upload failed" });
    const files = req.files || []; if (!files.length) return res.status(400).json({ error: "Choose one or more audio files" });
    let t = +(req.body || {}).t || Date.now(); if (t > Date.now() + 5 * 60000 || t < Date.now() - 400 * 86400e3) t = Date.now();
    const worker = ctx.role === "Sales Worker" ? ctx.user.id : (l.assigned || ctx.user.id);
    let n = 0;
    try {
      for (const [i, f] of files.entries()) {
        const name = await storage.keep(f.path, ctx.co.id, f.mimetype);
        const id = "C" + Date.now().toString(36).toUpperCase() + i + crypto.randomBytes(2).toString("hex");
        db.prepare("INSERT INTO calls (id,co,lead,worker,t,dur,status,rec,file,mime) VALUES (?,?,?,?,?,?,?,?,?,?)").run(id, ctx.co.id, l.id, worker, t + i * 1000, 0, "Recording added", 1, name, f.mimetype);
        n++;
      }
      db.prepare("INSERT INTO notes (co,lead,by_u,text,t) VALUES (?,?,?,?,?)").run(ctx.co.id, l.id, ctx.user.id, `${n} recording${n > 1 ? "s" : ""} added`, Date.now());
      res.json({ ok: true, msg: `${n} recording${n > 1 ? "s" : ""} added`, state: buildState(req.sess) });
    } catch (e) {
      console.error("lead recordings", e.message); files.slice(n).forEach(f => fs.rm(f.path, () => {}));
      res.status(502).json({ error: n ? `${n} saved, the rest failed – please try again` : "Could not save the recording – please try again" });
    }
  });
});
// Play: anyone who may see the call. Download (?download=1): admins only.
// Tracker report (JSON for the page, Excel for download) – admin and managers, own company only
app.get("/api/report", auth, (req, res) => {
  const R = require("./report"); if (!R.canSee(req.ctx, req.query.mode === "me" ? "me" : "co")) return res.status(403).json({ error: "Not allowed" });
  res.set("Cache-Control", "no-store").json(R.build(req.ctx, req.query));
});
app.get("/api/report.xlsx", auth, async (req, res) => {
  const R = require("./report"); if (!R.canSee(req.ctx, req.query.mode === "me" ? "me" : "co")) return res.status(403).json({ error: "Not allowed" });
  try {
    const rep = R.build(req.ctx, req.query); if (rep.mode === "me") rep.who = req.ctx.user.name; const buf = await R.xlsx(rep);
    const name = `${req.ctx.co.name.replace(/[^A-Za-z0-9]+/g, "-")}-${rep.mode === "me" ? "my-tracker" : "tracker"}-${rep.from}${rep.to !== rep.from ? "-to-" + rep.to : ""}.xlsx`;
    res.set({ "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" }).send(Buffer.from(buf));
  } catch (e) { console.error("report.xlsx", e); res.status(500).json({ error: "Could not make the Excel file" }); }
});

// Daily update sheet as an Excel file (same rows the person sees on the page)
app.get("/api/daily.xlsx", auth, async (req, res) => {
  const c = req.ctx; if (!c.limited || c.guest || (req.sess && req.sess.scope)) return res.status(403).json({ error: "Not allowed" });
  try {
    const ok = v => /^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : "", from = ok(req.query.from), to = ok(req.query.to), u = String(req.query.u || "");
    const rows = require("./state").dailyRows(c.co.id, c).filter(x => (!from || x.d >= from) && (!to || x.d <= to) && (!u || x.u === u)).reverse();
    const ExcelJS = require("exceljs"), wb = new ExcelJS.Workbook(), ws = wb.addWorksheet("Daily update", { views: [{ state: "frozen", ySplit: 1 }] }), dm = d => d ? d.split("-").reverse().join("-") : "";
    ws.columns = [["No", 6], ["Date", 13], ["Name", 20], ["Client", 28], ["Phone", 18], ["Work", 13], ["Update", 60], ["Next date", 13]].map(([header, width]) => ({ header, width }));
    rows.forEach((x, i) => ws.addRow([i + 1, dm(x.d), x.name, x.client, x.phone, x.work, x.text, dm(x.next)]));
    ws.eachRow((r, n) => r.eachCell({ includeEmpty: true }, k => {
      k.font = { name: "Arial", size: 11, bold: n === 1, color: { argb: n === 1 ? "FFFFFFFF" : "FF1B1B20" } }; k.alignment = { vertical: "top", wrapText: true };
      if (n === 1) k.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF25262B" } };
      const b = { style: "thin", color: { argb: "FFC9CCD3" } }; k.border = { top: b, left: b, bottom: b, right: b };
    }));
    ws.autoFilter = "A1:H1";
    const buf = await wb.xlsx.writeBuffer();
    res.set({ "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="Daily-update${from ? "-" + from : ""}${to && to !== from ? "-to-" + to : ""}.xlsx"`, "Cache-Control": "no-store" }).send(Buffer.from(buf));
  } catch (e) { console.error("daily.xlsx", e); res.status(500).json({ error: "Could not make the Excel file" }); }
});

// The phone app plays recordings through a private link that works for 15 minutes (an audio player can't send the login)
const PLAY_KEY = crypto.randomBytes(32);
const playSig = (id, exp) => crypto.createHmac("sha256", PLAY_KEY).update(id + "." + exp).digest("hex");
app.get("/api/recordings/:id/link", auth, (req, res) => {
  const c = callFor(req); if (!c || !c.file) return res.status(404).json({ error: "Recording not found" });
  const exp = Date.now() + 15 * 60000;
  res.set("Cache-Control", "no-store").json({ url: `/api/play/${encodeURIComponent(c.id)}/${exp}/${playSig(c.id, exp)}` });
});
app.get("/api/play/:id/:exp/:sig", (req, res) => {
  const id = String(req.params.id), exp = +req.params.exp || 0, want = Buffer.from(playSig(id, req.params.exp)), got = Buffer.from(String(req.params.sig));
  if (exp < Date.now() || want.length !== got.length || !crypto.timingSafeEqual(want, got)) return res.sendStatus(403);
  const c = db.prepare("SELECT file,mime FROM calls WHERE id=?").get(id); if (!c || !c.file) return res.sendStatus(404);
  storage.send(res, c.file, c.mime).catch(e => { console.error(e); if (!res.headersSent) res.sendStatus(500); });
});
app.get("/api/recordings/:id", auth, (req, res) => {
  const c = callFor(req);
  if (!c || !c.file) return res.sendStatus(404);
  let download = null;
  if (req.query.download) {
    if (req.ctx.guest || req.ctx.role !== "Admin") return res.status(403).json({ error: "Only admins can download recordings" });
    const l = db.prepare("SELECT name FROM leads WHERE id=?").get(c.lead) || {};
    const d = new Date(c.t), pad = n => String(n).padStart(2, "0");
    const when = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
    const ext = (String(c.file).match(/\.[a-z0-9]{2,5}$/i) || [".m4a"])[0];
    download = `${c.id}_${String(l.name || "lead").replace(/[^A-Za-z0-9]+/g, "-")}_${when}${ext}`;
  }
  storage.send(res, c.file, c.mime, download).catch(e => { console.error(e); if (!res.headersSent) res.sendStatus(500); });
});

// ---------- Meta lead ads ----------
meta.mount(app);
setInterval(() => meta.syncAll().catch(e => console.error(e)), 60 * 60 * 1000);

// ---------- web dashboard ----------
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h", index: "index.html",
  // the page itself is always re-checked, so everyone gets new features at once
  setHeaders: (res, file) => { if (file.endsWith(".html")) res.setHeader("Cache-Control", "no-cache"); } }));
app.get(/^\/(?!api|meta).*/, (_req, res) => res.set("Cache-Control", "no-cache").sendFile(path.join(__dirname, "public", "index.html")));

app.listen(PORT, () => console.log(`Aadhav CRM running on http://localhost:${PORT}`));
