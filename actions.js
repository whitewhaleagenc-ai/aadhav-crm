// Every change from the dashboard or the worker app comes through here.
// Each action checks who is asking and whether they are allowed.
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");
const { db, J, ph10, insert, DEFAULT_SETTINGS } = require("./db");
const { company } = require("./state");

const STATUSES = ["New", "Interested", "Follow-up", "Call back", "RNR", "Busy", "Switched off", "Not reachable", "Temporarily out of service", "Incoming calls not received", "Call declined", "Invalid number", "Not enquired", "Age not valid", "Interview scheduled", "Not interested", "Converted"];
const SOURCES = ["Manual", "Apna", "Naukri", "WorkIndia", "Indeed", "Foundit", "Apify", "LinkedIn", "Open source", "Google",
  "WhatsApp", "Facebook", "Instagram", "Walk-in", "Phone call", "Referral", "Website"];
const ROLES = ["Admin", "Sales Manager", "Sales Worker"];
const LEAVE_TYPES = ["Casual leave", "Sick leave", "Half day", "Emergency leave"];

class Fail extends Error { constructor(msg, code = 400) { super(msg); this.code = code; } }
const need = (cond, msg, code) => { if (!cond) throw new Fail(msg, code); };
const str = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const now = () => Date.now();
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s);
const isEmail = s => /^\S+@\S+\.\S+$/.test(s);
// Indian mobile: exactly 10 digits starting 6-9 (a leading +91 / 91 / 0 is allowed and removed). Returns "+91 98765 43210" or "".
function mobile(p) {
  let d = String(p ?? "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2); else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? `+91 ${d.slice(0, 5)} ${d.slice(5)}` : "";
}
const PHONE_MSG = "Enter a valid 10-digit mobile number (numbers only, starting with 6, 7, 8 or 9)";
// Lead phone with a country code. "+91 …" or no "+" → Indian 10-digit mobile (as before).
// Other countries come as "+<code> <number>" (spaces/dashes ignored) → "+971 501234567".
function leadPhone(p) {
  const raw = String(p ?? "").trim();
  if (!raw.startsWith("+") || raw.replace(/[\s-]/g, "").startsWith("+91")) return mobile(raw);
  const m = raw.match(/^\+(\d{1,4})[\s-]+([\d\s-]+)$/);
  if (m) { const num = m[2].replace(/\D/g, "").replace(/^0+/, ""); return num.length >= 6 && num.length <= 12 && (m[1] + num).length <= 15 ? `+${m[1]} ${num}` : ""; }
  const d = raw.replace(/\D/g, ""); return d.length >= 8 && d.length <= 15 ? "+" + d : "";
}
const LEAD_PHONE_MSG = "Enter a valid mobile number – 10 digits for India (starting 6-9), or pick the country code and type the number";
// Follow-up is needed for every status except a closed lead
const CR_STATUSES = ["New", "Call back", "Interested", "Follow-up", "Not reachable", "Junk", "Discussion scheduled", "Discussion done", "Converted", "Drop"];
// Rename values in a column in two steps, so swapping two names (A->B, B->A) never merges them
function renameAll(coId, table, col, pairs) {
  pairs.forEach(([from], i) => db.prepare(`UPDATE ${table} SET ${col}=? WHERE co=? AND ${col}=?`).run("\u0001" + i, coId, from));
  pairs.forEach(([, to], i) => db.prepare(`UPDATE ${table} SET ${col}=? WHERE co=? AND ${col}=?`).run(to, coId, "\u0001" + i));
}
// Each company keeps its own editable status list in settings.statuses = [{n, fu}] (fu = asks for a follow-up date).
// "New" and "Converted" are fixed. With no saved list, the built-in list for that company is used.
function statusesOf(coId) {
  const c = company(coId), s = J(c.settings, {});
  const list = Array.isArray(s.statuses) && s.statuses.length ? s.statuses
    : (c.is_main ? STATUSES : CR_STATUSES).filter(x => x !== "New").map(n => ({ n, fu: !CLOSED.includes(n) }));
  return list.some(x => x.n === "Converted") ? list : [...list, { n: "Converted", fu: false }];
}
const okStatus = (ctx, st) => st === "New" || statusesOf(ctx.co.id).some(x => x.n === st);
const isClosed = (ctx, st) => { if (st === "Converted") return true; const x = ctx && statusesOf(ctx.co.id).find(y => y.n === st); return x ? !x.fu : CLOSED.includes(st); };
const CLOSED = ["Converted", "Not interested", "Invalid number", "Not enquired", "Age not valid", "Junk", "Drop"];
function followFor(status, f, ctx) {
  if (isClosed(ctx, status)) return null;
  const fu = +f || 0;
  need(fu, "Pick the next follow-up date and time");
  need(fu > Date.now() - 5 * 60000, "The next follow-up must be in the future");
  return fu;
}

function settingsOf(coId) { return { ...DEFAULT_SETTINGS, ...J(company(coId).settings, {}) }; }
// Dropdown lists on a lead (per company; Aadhav starts with these, other companies start empty)
const LISTS = {
  agencies: { col: "agency", title: "Agency / Employer", def: ["Rowther", "Himalaya", "Pugal"] },
  ivs: { col: "iv", title: "Interview", def: ["Attend", "Postponed", "Hold (Employer)", "Hold (Client)", "Completed", "Rejected"] },
  cvs: { col: "cv", title: "CV status", def: ["Collected", "Shared", "Selected", "Rejected", "Hold"] },
};
function listsOf(coId) {
  const c = company(coId), s = J(c.settings, {}), o = {};
  for (const k in LISTS) o[k] = Array.isArray(s[k]) ? s[k] : c.is_main ? LISTS[k].def : [];
  return o;
}
function agenciesOf(coId) { return listsOf(coId).agencies; }
function role(ctx, ...roles) { need(roles.includes(ctx.role), "You don't have permission for this", 403); }
function mainOnly(ctx) { need(!ctx.limited, "Not available in this workspace", 403); }
function leadFor(ctx, id) {
  const l = db.prepare("SELECT * FROM leads WHERE id=? AND co=?").get(str(id, 40), ctx.co.id);
  need(l, "Lead not found", 404);
  if (ctx.role === "Sales Worker") need(l.assigned === ctx.user.id, "This lead is not assigned to you", 403);
  return l;
}
function workerIn(coId, id) {
  const w = db.prepare("SELECT * FROM users WHERE id=? AND co=? AND role='Sales Worker' AND active=1").get(str(id, 40), coId);
  need(w, "Pick a valid sales worker");
  return w;
}
const note = (ctx, lead, text) => db.prepare("INSERT INTO notes (co,lead,by_u,text,t) VALUES (?,?,?,?,?)").run(ctx.co.id, lead, ctx.user.id, str(text, 2000), now());
const event = (ctx, type, extra = {}) => db.prepare("INSERT INTO events (co,u,type,t,end_t,key,reason,open) VALUES (?,?,?,?,?,?,?,?)")
  .run(ctx.co.id, ctx.user.id, type, extra.t || now(), extra.end || null, extra.key || null, extra.reason || null, extra.open ? 1 : 0);
const setStatus = (uid, status) => db.prepare("UPDATE users SET status=?, last_seen=? WHERE id=?").run(status, now(), uid);
const todayStart = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };

function loginTaken(phone, email, exceptId) {
  const p = ph10(phone);
  if (p.length === 10 && db.prepare("SELECT 1 FROM users WHERE phone10=? AND id IS NOT ? AND active=1").get(p, exceptId || null)) return "This phone number is already used by another login";
  if (email && db.prepare("SELECT 1 FROM users WHERE lower(email)=lower(?) AND id IS NOT ? AND active=1").get(email, exceptId || null)) return "This email is already used by another login";
  return null;
}
function createUser(coId, { name, role: r, phone, email, password, desig }) {
  name = str(name, 80); email = str(email, 120).toLowerCase(); password = String(password || "");
  need(name, "Enter a name");
  need(ROLES.includes(r), "Pick a role");
  if (str(phone)) { phone = mobile(phone); need(phone, PHONE_MSG); } else phone = "";
  need(phone || isEmail(email), "Enter a 10-digit mobile number or an email for login");
  need(!email || isEmail(email), "Check the email address");
  need(password.length >= 6, "Password must be at least 6 characters");
  const taken = loginTaken(phone, email); need(!taken, taken);
  const co = company(coId);
  const count = db.prepare("SELECT COUNT(*) n FROM users WHERE co=?").get(coId).n + 1;
  return insert("users", "u", {
    co: coId, name, role: r, emp: (co.short || co.name).replace(/[^A-Za-z]/g, "").slice(0, 2).toUpperCase() + "-" + String(count).padStart(3, "0"),
    desig: str(desig, 60) || r, phone, phone10: ph10(phone), email, joined: ymd(new Date()), pass: bcrypt.hashSync(password, 10), status: "off",
  });
}

// Round robin among active sales workers (or a fixed worker)
function pickWorker(coId, rule) {
  if (rule && rule !== "rr") {
    const w = db.prepare("SELECT id FROM users WHERE id=? AND co=? AND role='Sales Worker' AND active=1").get(rule, coId);
    if (w) return w.id;
  }
  const ws = db.prepare("SELECT id,status,last_seen FROM users WHERE co=? AND role='Sales Worker' AND active=1 ORDER BY n").all(coId);
  if (!ws.length) return null;
  const online = ws.filter(w => w.status !== "off" && w.last_seen && now() - w.last_seen < 300000);
  const pool = online.length ? online : ws;
  const c = company(coId); const m = J(c.meta, {});
  const i = (m.rr || 0) % pool.length; m.rr = (m.rr || 0) + 1;
  db.prepare("UPDATE companies SET meta=? WHERE id=?").run(JSON.stringify(m), coId);
  return pool[i].id;
}

function addLeadRow(coId, l) {
  const p = ph10(l.phone);
  if (p.length < 10) return { skipped: "Missing 10-digit phone" };
  const dup = db.prepare("SELECT id,name FROM leads WHERE co=? AND phone10=?").get(coId, p);
  if (dup) return { skipped: `Duplicate – already ${dup.id} ${dup.name}` };
  const id = insert("leads", "L", {
    co: coId, name: str(l.name, 100) || "Lead", phone: str(l.phone, 20), phone10: p, email: str(l.email, 120), city: str(l.city, 60) || "—",
    source: SOURCES.includes(l.source) ? l.source : "Manual", camp: l.camp || null, answers: l.answers ? JSON.stringify(l.answers) : null,
    status: "New", assigned: l.assigned || null, follow: null, created: l.created || now(), meta_id: l.meta_id || null,
  });
  if (!l.noCopy) copyToConnected(coId, id, l);
  return { id };
}
// Every new lead of the main company is also copied to connected companies (e.g. Creacora) that have
// "Copy new leads" switched on. Each company then works its own copy; the copy goes to the next worker in turn.
function copyToConnected(coId, srcId, l) {
  return; // Leads are private to each company – nothing is copied between companies
  const src = company(coId); if (!src || !src.is_main) return;
  for (const c of db.prepare("SELECT * FROM companies WHERE is_main=0").all()) {
    if (J(c.meta, {}).copyLeads === false) continue;
    const r = addLeadRow(c.id, { name: l.name, phone: l.phone, email: l.email, city: l.city, source: l.source, created: l.created,
      answers: l.answers, assigned: pickWorker(c.id, "rr"), noCopy: true });
    if (r.id) db.prepare("INSERT INTO notes (co,lead,by_u,text,t) VALUES (?,?,?,?,?)").run(c.id, r.id, null, `Copied from ${src.name} (lead ${srcId})`, now());
  }
}

function workDays(coId, from, to) {
  const hol = new Set(db.prepare("SELECT d FROM holidays WHERE co=?").all(coId).map(h => h.d));
  let n = 0; const d = new Date(from + "T12:00"), e = new Date(to + "T12:00");
  while (d <= e) { if (d.getDay() !== 0 && !hol.has(ymd(d))) n++; d.setDate(d.getDate() + 1); }
  return n;
}
function leaveBalance(coId, uid) {
  const s = settingsOf(coId), y = String(new Date().getFullYear()), used = { casual: 0, sick: 0 };
  for (const x of db.prepare("SELECT * FROM leaves WHERE co=? AND u=? AND status='Approved'").all(coId, uid)) {
    if (!String(x.from_d).startsWith(y)) continue;
    used[x.type === "Sick leave" ? "sick" : "casual"] += x.type === "Half day" ? 0.5 : workDays(coId, x.from_d, x.to_d);
  }
  return { casual: s.casual - used.casual, sick: s.sick - used.sick };
}

// ---------- delete + recycle bin ----------
// Deleted things go to the recycle bin first; the admin can restore them or delete them for good.
const rowsOf = (sql, ...a) => db.prepare(sql).all(...a);
function toBin(ctx, kind, label, data) {
  insert("trash", "T", { co: ctx.co.id, kind, label: str(label, 200), data: JSON.stringify(data), by_u: ctx.user.id, by_name: ctx.user.name, t: now() });
}
function putRows(table, rows) {
  for (const r of rows || []) {
    const cols = Object.keys(r);
    db.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(c => "@" + c).join(",")})`).run(r);
  }
}

const KIND_NAME = { lead: "Lead", note: "Note", followup: "Follow-up", call: "Call", leave: "Leave request", holiday: "Holiday",
  campaign: "Lead form", pwreq: "Password request", access: "Access request", logout: "Logout", punch: "Check-in / out", user: "User", daily: "Daily update" };

// ---------- daily update sheet (Crescora): staff fill it in the phone app, the website shows and edits it ----------
const WORKS = ["Call", "Meeting", "Visit", "Follow-up", "Quotation", "Other"];
function dailyFor(ctx, id) {   // the admin: every row; the manager: own and workers'; a worker: own
  const x = db.prepare("SELECT d.*, u.role urole FROM daily d LEFT JOIN users u ON u.id=d.u WHERE d.co=? AND d.id=?").get(ctx.co.id, str(id, 40)); need(x, "Row not found", 404);
  need(ctx.role === "Admin" || x.u === ctx.user.id || (ctx.role === "Sales Manager" && x.urole === "Sales Worker"), "You can't change this row", 403);
  return x;
}
function dailyLead(ctx, lead, phone) {   // the lead this row is about: picked, or found by its mobile number
  if (lead) return leadFor(ctx, lead).id;
  const p = ph10(phone); if (p.length < 10) return null;
  const l = db.prepare("SELECT id, assigned FROM leads WHERE co=? AND phone10=?").get(ctx.co.id, p);
  return l && (ctx.role !== "Sales Worker" || l.assigned === ctx.user.id) ? l.id : null;
}

function isOn(uid) {
  const e = db.prepare("SELECT type FROM events WHERE u=? AND type IN ('checkin','checkout') AND t>=? ORDER BY t DESC, n DESC LIMIT 1").get(uid, todayStart());
  return !!e && e.type === "checkin";
}
function punch(ctx, type) { insert("punches", "P", { co: ctx.co.id, u: ctx.user.id, type, t: now() }); }

// ---------- registrations ----------
const IV_STATUS = ["Scheduled", "Rescheduled", "Interview finished", "Attended", "Selected", "Rejected", "No show", "Cancelled"];
// Any phone with country code (for overseas clients) or an Indian 10-digit mobile → "+<digits>"
function mobileAny(p) {
  const raw = String(p ?? "").trim(); const m = mobile(raw); if (m) return m;
  const d = raw.replace(/\D/g, ""); return raw.startsWith("+") && d.length >= 8 && d.length <= 15 ? "+" + d : "";
}
function regFor(ctx, id) {
  const r = db.prepare("SELECT * FROM regs WHERE id=? AND co=?").get(str(id, 40), ctx.co.id); need(r, "Registration not found", 404);
  leadFor(ctx, r.lead); return r;
}
function regLog(ctx, r, text) {
  const log = J(db.prepare("SELECT log FROM regs WHERE id=?").get(r.id).log, []); log.push({ t: now(), by: ctx.user.name, text });
  db.prepare("UPDATE regs SET log=? WHERE id=?").run(JSON.stringify(log.slice(-200)), r.id);
  note(ctx, r.lead, "Registration: " + text);
}
function ensureReg(ctx, l, d = {}) {
  const ex = db.prepare("SELECT id FROM regs WHERE co=? AND lead=?").get(ctx.co.id, l.id); if (ex) return ex.id;
  const id = insert("regs", "R", { co: ctx.co.id, lead: l.id, job: str(d.job, 100), country: str(d.country, 60), amount: Math.max(0, Math.round(+d.amount || 0)),
    pay_token: require("crypto").randomBytes(12).toString("hex"), log: "[]", by_u: ctx.user.id, created: now(), updated: now() });
  regLog(ctx, { id, lead: l.id }, "Registration started (lead converted)");
  return id;
}

// ---------- connected-company projects (Crescora): converted lead → quotation → advance → work → delivered → full payment ----------
const P_STAGES = ["New", "Quotation sent", "Advance paid", "Work in progress", "Delivered", "Full payment received", "Cancelled"];
const pIdx = s => P_STAGES.indexOf(s);
function projFor(ctx, id) {
  const p = db.prepare("SELECT * FROM projects WHERE id=? AND co=?").get(str(id, 40), ctx.co.id); need(p, "Project not found", 404);
  leadFor(ctx, p.lead); return p;
}
function projLog(ctx, p, text) {
  const log = J(db.prepare("SELECT log FROM projects WHERE id=?").get(p.id).log, []); log.push({ t: now(), by: ctx.user.name, text });
  db.prepare("UPDATE projects SET log=?, updated=? WHERE id=?").run(JSON.stringify(log.slice(-200)), now(), p.id);
  note(ctx, p.lead, "Project: " + text);
}
function ensureProj(ctx, l) {
  const ex = db.prepare("SELECT id FROM projects WHERE co=? AND lead=?").get(ctx.co.id, l.id); if (ex) return ex.id;
  const id = insert("projects", "P", { co: ctx.co.id, lead: l.id, stage: "New", pay_token: require("crypto").randomBytes(12).toString("hex"), log: "[]", by_u: ctx.user.id, created: now(), updated: now() });
  projLog(ctx, { id, lead: l.id }, "Project started (lead converted)");
  return id;
}
const rupee = n => "₹" + Number(n || 0).toLocaleString("en-IN");

// ---------- onboarding (documents collected before payment) and meetings with the candidate ----------
const ONB_ITEMS = ["passport", "photo", "resume", "education", "experience", "idproof", "medical"];
const MTG_MODES = ["Zoom", "Google Meet", "Phone call", "Office visit", "WhatsApp video"];
const MTG_STATUS = ["Scheduled", "Done", "Missed", "Cancelled"];
function onbOf(r) { return J(r.onb, { items: [], doneAt: null, by: "", note: "" }); }
function onbFinish(ctx, r) {
  const o = onbOf(r); if (o.doneAt) return;
  o.doneAt = now(); o.by = ctx.user.name; db.prepare("UPDATE regs SET onb=? WHERE id=?").run(JSON.stringify(o), r.id);
  regLog(ctx, r, "Onboarding finished");
}

// Saving a quotation from a project links it and moves a new project to "Quotation sent"
function linkQuote(ctx, projId, quoteId, total) {
  if (!projId) return;
  const p = db.prepare("SELECT * FROM projects WHERE id=? AND co=?").get(str(projId, 40), ctx.co.id); if (!p) return;
  const t = Math.round(total);
  db.prepare("UPDATE projects SET quote=?, stage=CASE WHEN stage='New' THEN 'Quotation sent' ELSE stage END, total=CASE WHEN bal_paid_at IS NULL AND total=0 THEN ? ELSE total END, updated=? WHERE id=?").run(quoteId, t, now(), p.id);
  projLog(ctx, p, "Quotation linked" + (p.stage === "New" ? " – stage: Quotation sent" : ""));
}
const A = {
  projStart(ctx, d) {
    need(ctx.limited, "Not available", 403);
    const l = leadFor(ctx, d.lead); need(l.status === "Converted", "Mark the lead as Converted first");
    return { msg: "Project ready", projId: ensureProj(ctx, l) };
  },
  projSave(ctx, d) {
    need(ctx.limited, "Not available", 403); role(ctx, "Admin", "Sales Manager");
    const p = projFor(ctx, d.id);
    const total = Math.round(+d.total || 0), advance = Math.round(+d.advance || 0);
    need(total >= 0 && total <= 100000000 && advance >= 0, "Check the amounts");
    need(advance <= total, "Advance can't be more than the total");
    if (p.adv_paid_at) need(advance === p.advance, "Advance is already received – it can't change");
    if (p.bal_paid_at) need(total === p.total, "Full payment is already received – the total can't change");
    db.prepare("UPDATE projects SET total=?, advance=?, updated=? WHERE id=?").run(total, advance, now(), p.id);
    projLog(ctx, p, `Amounts saved – total ${rupee(total)}, advance ${rupee(advance)}, balance ${rupee(total - advance)}`);
    return { msg: "Project saved" };
  },
  projStage(ctx, d) {
    need(ctx.limited, "Not available", 403); role(ctx, "Admin", "Sales Manager");
    const p = projFor(ctx, d.id), st = d.stage; need(P_STAGES.includes(st), "Pick a stage");
    if (st === p.stage) return { msg: "No change" };
    let adv = p.adv_paid_at, bal = p.bal_paid_at;
    if (st === "Advance paid") { need(p.advance > 0, "Enter the advance amount first"); adv = adv || now(); }
    if (st === "Full payment received") { need(p.total > 0, "Enter the total amount first"); bal = bal || now(); if (p.advance > 0) adv = adv || bal; }
    if (st !== "Cancelled") { if (pIdx(st) < pIdx("Advance paid")) adv = null; if (pIdx(st) < pIdx("Full payment received")) bal = null; }
    db.prepare("UPDATE projects SET stage=?, adv_paid_at=?, bal_paid_at=?, updated=? WHERE id=?").run(st, adv, bal, now(), p.id);
    projLog(ctx, p, `Stage: ${st}${st === "Advance paid" ? " (" + rupee(p.advance) + ")" : st === "Full payment received" ? " (" + rupee(p.total) + ")" : ""}`);
    return { msg: "Stage: " + st };
  },
  projQr(ctx, d) {
    need(ctx.limited, "Not available", 403);
    const p = projFor(ctx, d.id);
    need(settingsOf(ctx.co.id).upi, "Ask the admin to add the company UPI ID (Profile → Payment QR)");
    const due = !p.adv_paid_at && p.advance > 0 ? ["advance", p.advance] : !p.bal_paid_at && p.total - (p.adv_paid_at ? p.advance : 0) > 0 ? ["balance", p.total - (p.adv_paid_at ? p.advance : 0)] : null;
    need(due, p.total ? "Nothing to pay – already paid" : "Enter the total and advance first");
    db.prepare("UPDATE projects SET qr_sent_at=? WHERE id=?").run(now(), p.id);
    projLog(ctx, p, `Payment QR for ${due[0]} (${rupee(due[1])}) sent on WhatsApp`);
    return { msg: "Payment QR sent" };
  },

  // ---------- presence ----------
  heartbeat(ctx) { db.prepare("UPDATE users SET last_seen=?, status=CASE WHEN status='off' THEN 'online' ELSE status END WHERE id=?").run(now(), ctx.user.id); return { quiet: true }; },

  breakStart(ctx, d) {
    mainOnly(ctx); role(ctx, "Sales Worker");
    const s = settingsOf(ctx.co.id), b = s.breaks.find(x => x.key === d.key); need(b, "Unknown break");
    need(!db.prepare("SELECT 1 FROM events WHERE u=? AND type='break' AND open=1").get(ctx.user.id), "You are already on a break");
    need(!db.prepare("SELECT 1 FROM events WHERE u=? AND type='break' AND key=? AND t>=?").get(ctx.user.id, b.key, todayStart()), "This break was already used today");
    event(ctx, "break", { key: b.key, open: 1 }); setStatus(ctx.user.id, "break");
    return { msg: b.name + " started" };
  },
  breakEnd(ctx) {
    db.prepare("UPDATE events SET open=0, end_t=? WHERE u=? AND type='break' AND open=1").run(now(), ctx.user.id);
    setStatus(ctx.user.id, "online"); return { msg: "Welcome back" };
  },
  idle(ctx, d) {
    const start = Math.min(now(), Math.max(now() - 6 * 3600000, +d.start || now()));
    event(ctx, "idle", { t: start, end: now() }); return { quiet: true };
  },
  // Check in / out can be switched ON and OFF many times a day. Each switch is shown to the admin
  // (and, for workers, to the managers) on the "Check-in / out" page.
  checkin(ctx) {
    role(ctx, "Sales Worker", "Sales Manager");
    need(!isOn(ctx.user.id), "You are already checked in");
    event(ctx, "checkin"); punch(ctx, "checkin"); return { msg: "Checked in" };
  },
  checkout(ctx) {
    role(ctx, "Sales Worker", "Sales Manager");
    need(isOn(ctx.user.id), "You are not checked in");
    db.prepare("UPDATE events SET open=0, end_t=? WHERE u=? AND type='break' AND open=1").run(now(), ctx.user.id);
    event(ctx, "checkout"); punch(ctx, "checkout"); return { msg: "Checked out" };
  },

  // ---------- leads ----------
  addLead(ctx, d) {
    need(!ctx.guest, "Not available", 403);
    const phone = leadPhone(d.phone); need(phone, LEAD_PHONE_MSG);
    need(!str(d.email) || isEmail(str(d.email)), "Check the email address"); // email is optional
    if (!str(d.name)) d.name = phone; // name is optional – show the number instead
    const st = okStatus(ctx, d.status) ? d.status : "New";
    const fu = st === "New" ? (+d.follow || null) : followFor(st, d.follow, ctx);
    const camp = d.camp ? str(d.camp, 20) : null;
    if (camp) need(db.prepare("SELECT id FROM campaigns WHERE id=? AND co=?").get(camp, ctx.co.id), "Pick a valid campaign");
    const assigned = ctx.role === "Sales Worker" ? ctx.user.id : d.assigned ? workerIn(ctx.co.id, d.assigned).id : pickWorker(ctx.co.id, "rr");
    const r = addLeadRow(ctx.co.id, { name: d.name, phone, email: d.email, city: d.city, source: d.source, camp, assigned });
    if (r.skipped) throw new Fail(r.skipped === "Missing 10-digit phone" ? "Enter a 10-digit phone number" : "This number is already in the CRM: " + r.skipped.replace("Duplicate – already ", ""));
    if (st !== "New") db.prepare("UPDATE leads SET status=?, follow=? WHERE id=?").run(st, fu, r.id);
    const parts = [str(d.req, 300) && "Requirement: " + str(d.req, 300), str(d.note, 2000)].filter(Boolean);
    note(ctx, r.id, "Added manually by " + ctx.user.name + (parts.length ? " – " + parts.join(" · ") : ""));
    const w = assigned && db.prepare("SELECT name FROM users WHERE id=?").get(assigned);
    if (st === "Converted") { const l = db.prepare("SELECT * FROM leads WHERE id=?").get(r.id); const regId = ensureReg(ctx, l); return { msg: "Lead added as Converted – start the onboarding", id: r.id, regId }; }
    return { msg: "Lead added and assigned to " + (w ? w.name : "nobody yet"), id: r.id };
  },
  bulkImport(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const rows = Array.isArray(d.rows) ? d.rows.slice(0, 5000) : [];
    const ws = db.prepare("SELECT id FROM users WHERE co=? AND role='Sales Worker' AND active=1 ORDER BY n").all(ctx.co.id).map(w => w.id);
    if (d.assign && d.assign !== "rr") workerIn(ctx.co.id, d.assign);
    let added = 0, skipped = 0, i = 0;
    db.transaction(() => {
      for (const r of rows) {
        const assigned = d.assign && d.assign !== "rr" ? d.assign : ws.length ? ws[i % ws.length] : null;
        const ph = mobile(r.phone);
        const res = ph ? addLeadRow(ctx.co.id, { name: r.name, phone: ph, email: r.email, city: r.city, source: r.source, assigned }) : { skipped: "Not a valid 10-digit mobile" };
        if (res.id) { added++; i++; } else skipped++;
      }
    })();
    return { msg: `${added} leads imported${skipped ? `, ${skipped} skipped` : ""}` };
  },
  assign(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const l = leadFor(ctx, d.lead), w = workerIn(ctx.co.id, d.to);
    db.prepare("UPDATE leads SET assigned=? WHERE id=?").run(w.id, l.id);
    return { msg: "Lead reassigned to " + w.name };
  },
  // Edit the status list (admin + manager). rows = [{from, to, fu}]; from "" = new; to "" = removed.
  statusesSave(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const rows = Array.isArray(d.rows) ? d.rows.slice(0, 60) : [];
    const list = [], ren = [], seen = new Set(["new"]);
    for (const r of rows) {
      const from = str(r.from, 40), to = str(r.to, 40);
      if (from === "Converted") { list.push({ n: "Converted", fu: false }); seen.add("converted"); continue; }   // fixed
      if (!to) continue;
      need(!seen.has(to.toLowerCase()), `"${to}" is in the list twice (New and Converted are always there)`);
      seen.add(to.toLowerCase()); list.push({ n: to, fu: !!r.fu });
      if (from && from !== to) ren.push([from, to]);
    }
    need(list.length >= 2, "Keep at least one status besides New and Converted");
    if (!list.some(x => x.n === "Converted")) list.push({ n: "Converted", fu: false });
    renameAll(ctx.co.id, "leads", "status", ren); renameAll(ctx.co.id, "calls", "status", ren);
    const st = J(company(ctx.co.id).settings, {}); st.statuses = list;
    db.prepare("UPDATE companies SET settings=? WHERE id=?").run(JSON.stringify(st), ctx.co.id);
    return { msg: `Status list saved (${list.length + 1} statuses)` };
  },
  // Agency / Employer, Interview or CV status on a lead (anyone who can see the lead; "" clears it).
  // CV status can carry the employer it was shared with (emp).
  leadField(ctx, d) {
    const l = leadFor(ctx, d.id), key = Object.keys(LISTS).find(k => LISTS[k].col === d.field);
    need(key, "Unknown field");
    const L = LISTS[key], v = str(d.value, 60), lists = listsOf(ctx.co.id);
    need(!v || lists[key].includes(v) || v === l[L.col], `Pick ${L.title} from the list`);
    let emp = l.cv_emp || "";
    if (d.field === "cv") {
      if (d.emp !== undefined) { emp = str(d.emp, 60); need(!emp || lists.agencies.includes(emp) || emp === l.cv_emp, "Pick the employer from the list"); }
      if (!v || v === "Collected") emp = "";
    }
    if ((l[L.col] || "") === v && (d.field !== "cv" || emp === (l.cv_emp || ""))) return { msg: "No change" };
    if (d.field === "cv") db.prepare("UPDATE leads SET cv=?, cv_emp=? WHERE id=?").run(v || null, emp || null, l.id);
    else db.prepare(`UPDATE leads SET ${L.col}=? WHERE id=?`).run(v || null, l.id);
    const text = v ? `${L.title}: ${v}${d.field === "cv" && emp ? ` (${emp})` : ""}` : `${L.title} cleared`;
    note(ctx, l.id, text);
    return { msg: `${l.name}: ${text}` };
  },
  // Contact details of one employer (Interview → Employee Details)
  employerSave(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const name = str(d.name, 60), old = str(d.from, 60), st = J(company(ctx.co.id).settings, {});
    need(name, "Enter the employer name");
    const list = agenciesOf(ctx.co.id).slice(), same = list.find(x => x.toLowerCase() === name.toLowerCase());
    if (!old) { need(!same, `"${same}" is already in the list`); need(list.length < 60, "The list is full"); list.push(name); }
    else need(old === name && list.includes(old), "Employer not found", 404);
    let phone = ""; if (str(d.phone)) { phone = mobileAny(d.phone); need(phone, "Check the phone number (add the country code outside India)"); }
    const email = str(d.email, 120); need(!email || isEmail(email), "Check the email");
    st.agencies = list; st.employers = { ...(st.employers || {}), [name]: { contact: str(d.contact, 80), phone, email, place: str(d.place, 120), note: str(d.note, 300) } };
    db.prepare("UPDATE companies SET settings=? WHERE id=?").run(JSON.stringify(st), ctx.co.id);
    return { msg: `${name} saved` };
  },
  leadAgency(ctx, d) { return A.leadField(ctx, { id: d.id, field: "agency", value: d.agency }); },
  // Edit one of the dropdown lists (admin + manager). rows = [{from, to}]; from "" = new; to "" = removed.
  listSave(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const key = LISTS[d.key] ? d.key : "agencies", L = LISTS[key];
    const rows = Array.isArray(d.rows) ? d.rows.slice(0, 60) : [];
    const list = [], ren = [];
    for (const r of rows) {
      const from = str(r.from, 60), to = str(r.to, 60);
      if (!to) continue;
      need(!list.some(x => x.toLowerCase() === to.toLowerCase()), `"${to}" is in the list twice`);
      list.push(to);
      if (from && from !== to) ren.push([from, to]);
    }
    renameAll(ctx.co.id, "leads", L.col, ren);
    if (key === "agencies") renameAll(ctx.co.id, "leads", "cv_emp", ren);
    if (key === "agencies" && ren.length) { // keep each employer's contact details with its new name
      const s0 = J(company(ctx.co.id).settings, {}), old = s0.employers || {}, nw = { ...old };
      ren.forEach(([f]) => delete nw[f]); ren.forEach(([f, t]) => { if (old[f]) nw[t] = old[f]; }); s0.employers = nw;
      db.prepare("UPDATE companies SET settings=? WHERE id=?").run(JSON.stringify(s0), ctx.co.id);
    }
    const st = J(company(ctx.co.id).settings, {}); st[key] = list;
    db.prepare("UPDATE companies SET settings=? WHERE id=?").run(JSON.stringify(st), ctx.co.id);
    return { msg: `${L.title} list saved (${list.length})` };
  },
  agenciesSave(ctx, d) { return A.listSave(ctx, { key: "agencies", rows: d.rows }); },
  // Edit a lead's details (admin + manager)
  leadEdit(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const l = leadFor(ctx, d.id);
    const phone = leadPhone(d.phone); need(phone, LEAD_PHONE_MSG);
    const name = str(d.name, 100) || phone; // name is optional
    const p10 = ph10(phone);
    const dup = db.prepare("SELECT id,name FROM leads WHERE co=? AND phone10=? AND id<>?").get(ctx.co.id, p10, l.id);
    need(!dup, dup ? `This number is already in the CRM: ${dup.id} ${dup.name}` : "");
    const email = str(d.email, 120); need(!email || isEmail(email), "Check the email address");
    const source = str(d.source, 40) || l.source;
    const changes = [];
    const set = { name, phone, phone10: p10, email: email || null, city: str(d.city, 60) || "—", source };
    for (const k of ["name", "phone", "email", "city", "source"]) if ((l[k] || "") !== (set[k] || "") && !(k === "city" && l[k] === set[k])) changes.push(`${k}: ${l[k] || "—"} → ${set[k] || "—"}`);
    if (!changes.length) return { msg: "Nothing changed" };
    db.prepare("UPDATE leads SET name=@name, phone=@phone, phone10=@phone10, email=@email, city=@city, source=@source WHERE id=@id").run({ ...set, id: l.id });
    note(ctx, l.id, "Edited by " + ctx.user.name + " – " + changes.join(" · "));
    return { msg: "Lead updated" };
  },
  // Select many leads and give them to one worker (admin + manager)
  bulkAssign(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const ids = Array.isArray(d.ids) ? [...new Set(d.ids.map(x => str(x, 40)))].slice(0, 2000) : [];
    need(ids.length, "Select at least one lead");
    const w = workerIn(ctx.co.id, d.to);
    let n = 0;
    for (const id of ids) {
      const l = db.prepare("SELECT id, assigned FROM leads WHERE id=? AND co=?").get(id, ctx.co.id);
      if (l && l.assigned !== w.id) { db.prepare("UPDATE leads SET assigned=? WHERE id=?").run(w.id, l.id); n++; }
    }
    return { msg: n ? `${n} lead${n === 1 ? "" : "s"} moved to ${w.name}` : `All selected leads are already with ${w.name}` };
  },
  // "Call" on the website: send the call to the same person's phone app, which dials, records and uploads
  callRequest(ctx, d) {
    need(!ctx.guest, "Not available", 403);
    const l = leadFor(ctx, d.lead);
    db.prepare("UPDATE callreq SET status='Replaced' WHERE u=? AND status='Pending'").run(ctx.user.id);
    const id = insert("callreq", "CR", { co: ctx.co.id, u: ctx.user.id, lead: l.id, t: now() });
    return { msg: "Sent to your phone", reqId: id, quiet: true };
  },
  callReqDone(ctx, d) {
    db.prepare("UPDATE callreq SET status=?, at=? WHERE id=? AND u=? AND status='Pending'")
      .run(d.status === "Cancelled" ? "Cancelled" : "Picked", now(), str(d.id, 40), ctx.user.id);
    return { quiet: true };
  },
  leadUpdate(ctx, d) {
    const l = leadFor(ctx, d.lead);
    need(okStatus(ctx, d.status), "Pick a status");
    const text = str(d.note, 2000); need(text, "Add a note – it is required");
    const fu = followFor(d.status, d.follow, ctx);
    db.prepare("UPDATE leads SET status=?, follow=? WHERE id=?").run(d.status, fu, l.id);
    note(ctx, l.id, text);
    if (d.status === "Converted") { const regId = ensureReg(ctx, { ...l, status: d.status }); return { msg: "Lead converted – start the onboarding", regId }; }
    return { msg: "Lead updated" };
  },
  addNote(ctx, d) { const l = leadFor(ctx, d.lead); need(str(d.text), "Write a note first"); note(ctx, l.id, d.text); return { msg: "Note saved" }; },
  setEmail(ctx, d) {
    const l = leadFor(ctx, d.lead), e = str(d.email, 120);
    need(!e || isEmail(e), "Check the email address");
    db.prepare("UPDATE leads SET email=? WHERE id=?").run(e, l.id); return { msg: "Email saved" };
  },

  // ---------- calls ----------
  callStart(ctx, d) { mainOnly(ctx); role(ctx, "Sales Worker", "Sales Manager", "Admin"); leadFor(ctx, d.lead); setStatus(ctx.user.id, "call"); return { quiet: true }; },
  callSave(ctx, d) {
    role(ctx, "Sales Worker", "Sales Manager", "Admin");
    const l = leadFor(ctx, d.lead);
    need(okStatus(ctx, d.status) && d.status !== "New", "Pick a status");
    const text = str(d.note, 2000); need(text, "Add a note – it is required");
    const fu = followFor(d.status, d.follow, ctx);
    const dur = Math.max(0, Math.min(6 * 3600, Math.round(+d.dur || 0)));
    const id = insert("calls", "C", { co: ctx.co.id, lead: l.id, worker: ctx.user.id, t: +d.t0 || now(), dur, status: d.status, rec: 0 });
    db.prepare("UPDATE leads SET status=?, follow=? WHERE id=?").run(d.status, fu, l.id);
    note(ctx, l.id, text); setStatus(ctx.user.id, "online");
    const regId = d.status === "Converted" ? ensureReg(ctx, { ...l, status: d.status }) : undefined;
    return { msg: d.status === "Converted" ? "Call saved – registration started" : "Call saved", callId: id, regId };
  },


  // ---------- delete (admin + manager) ----------
  del(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const adm = ctx.role === "Admin", co = ctx.co.id, id = str(d.id, 40), k = d.kind;
    if (ctx.limited) need(["lead", "note", "followup", "logout", "leave", "punch"].includes(k), "Not available in this workspace", 403);
    if (k === "lead") {
      const l = leadFor(ctx, id);
      const calls = rowsOf("SELECT * FROM calls WHERE co=? AND lead=?", co, l.id), notes = rowsOf("SELECT * FROM notes WHERE co=? AND lead=?", co, l.id);
      toBin(ctx, "lead", `${l.name} · ${l.phone || ""}`, { rows: { leads: [l], notes, calls } });
      db.prepare("DELETE FROM notes WHERE co=? AND lead=?").run(co, l.id);
      db.prepare("DELETE FROM calls WHERE co=? AND lead=?").run(co, l.id);
      db.prepare("DELETE FROM leads WHERE id=?").run(l.id);
      return { msg: "Lead deleted – admin can restore it from the Recycle bin" };
    }
    if (k === "note") {
      const n = db.prepare("SELECT * FROM notes WHERE co=? AND n=?").get(co, Math.round(+d.id) || 0); need(n, "Note not found");
      const l = leadFor(ctx, n.lead);
      toBin(ctx, "note", `${l.name}: ${n.text}`, { rows: { notes: [n] } });
      db.prepare("DELETE FROM notes WHERE n=?").run(n.n); return { msg: "Note deleted" };
    }
    if (k === "followup") {
      const l = leadFor(ctx, id); need(l.follow, "This lead has no follow-up");
      toBin(ctx, "followup", `${l.name} · follow-up`, { set: { table: "leads", id: l.id, values: { follow: l.follow } } });
      db.prepare("UPDATE leads SET follow=NULL WHERE id=?").run(l.id); return { msg: "Follow-up removed" };
    }
    if (k === "call") {
      const c = db.prepare("SELECT * FROM calls WHERE co=? AND id=?").get(co, id); need(c, "Call not found");
      const l = db.prepare("SELECT name FROM leads WHERE id=?").get(c.lead);
      toBin(ctx, "call", `Call with ${l ? l.name : "deleted lead"}`, { rows: { calls: [c] } });
      db.prepare("DELETE FROM calls WHERE id=?").run(c.id); return { msg: "Call deleted" };
    }
    if (k === "leave") {
      const x = db.prepare("SELECT l.*, u.name, u.role FROM leaves l JOIN users u ON u.id=l.u WHERE l.co=? AND l.id=?").get(co, id); need(x, "Leave request not found");
      need(adm || (x.role === "Sales Worker"), "Only admin can delete this", 403);
      const { name, role: _r, ...row } = x;
      toBin(ctx, "leave", `${name} · ${x.type} ${x.from_d}${x.to_d !== x.from_d ? " to " + x.to_d : ""}`, { rows: { leaves: [row] } });
      db.prepare("DELETE FROM leaves WHERE id=?").run(x.id); return { msg: "Leave request deleted" };
    }
    if (k === "pwreq") {
      const x = db.prepare("SELECT p.*, u.name, u.role FROM pwreq p JOIN users u ON u.id=p.u WHERE p.co=? AND p.id=?").get(co, id); need(x, "Request not found");
      need(adm || x.role === "Sales Worker", "Only admin can delete this", 403);
      const { name, role: _r, ...row } = x;
      toBin(ctx, "pwreq", `${name} · password change`, { rows: { pwreq: [row] } });
      db.prepare("DELETE FROM pwreq WHERE id=?").run(x.id); return { msg: "Request deleted" };
    }
    if (k === "logout") {
      const x = db.prepare("SELECT o.*, u.name, u.role FROM logouts o JOIN users u ON u.id=o.u WHERE o.co=? AND o.id=?").get(co, id); need(x, "Not found");
      need(adm || x.role === "Sales Worker", "Only admin can delete this", 403);
      const { name, role: _r, ...row } = x;
      toBin(ctx, "logout", `${name} · logged out`, { rows: { logouts: [row] } });
      db.prepare("DELETE FROM logouts WHERE id=?").run(x.id); return { msg: "Deleted" };
    }
    if (k === "punch") {
      const x = db.prepare("SELECT p.*, u.name, u.role FROM punches p JOIN users u ON u.id=p.u WHERE p.co=? AND p.id=?").get(co, id); need(x, "Not found");
      need(adm || x.role === "Sales Worker", "Only admin can delete this", 403);
      const { name, role: _r, ...row } = x;
      toBin(ctx, "punch", `${name} · ${x.type === "checkin" ? "checked in" : "checked out"}`, { rows: { punches: [row] } });
      db.prepare("DELETE FROM punches WHERE id=?").run(x.id); return { msg: "Deleted" };
    }
    if (k === "access") {
      mainOnly(ctx);
      const x = db.prepare("SELECT * FROM access WHERE id=?").get(id); need(x, "Request not found");
      toBin(ctx, "access", `${x.name} · access request`, { rows: { access: [x] } });
      db.prepare("UPDATE sessions SET guest=NULL WHERE guest=?").run(x.id);
      db.prepare("DELETE FROM access WHERE id=?").run(x.id); return { msg: "Access request deleted" };
    }
    // Admin only below
    need(adm, "Only admin can delete this", 403);
    if (k === "campaign") {
      const x = db.prepare("SELECT * FROM campaigns WHERE co=? AND id=?").get(co, id); need(x, "Lead form not found");
      toBin(ctx, "campaign", x.name, { rows: { campaigns: [x] } });
      db.prepare("DELETE FROM campaigns WHERE id=?").run(x.id); return { msg: "Lead form deleted – its leads stay in the CRM" };
    }
    if (k === "holiday") {
      const x = db.prepare("SELECT * FROM holidays WHERE co=? AND d=?").get(co, str(d.id, 10)); need(x, "Holiday not found");
      toBin(ctx, "holiday", `${x.name} · ${x.d}`, { rows: { holidays: [x] } });
      db.prepare("DELETE FROM holidays WHERE n=?").run(x.n); return { msg: "Holiday deleted" };
    }
    if (k === "user") return A.userDeactivate(ctx, { id });
    throw new Fail("Pick what to delete");
  },
  logoutSeen(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const rows = db.prepare("SELECT o.id, u.role FROM logouts o JOIN users u ON u.id=o.u WHERE o.co=? AND o.seen_at IS NULL" + (d.all ? "" : " AND o.id=?"))
      .all(...[ctx.co.id, d.all ? null : str(d.id, 40)].filter(x => x !== null)).filter(x => ctx.role === "Admin" || x.role === "Sales Worker");
    for (const x of rows) db.prepare("UPDATE logouts SET seen_by=?, seen_name=?, seen_at=? WHERE id=?").run(ctx.user.id, ctx.user.name, now(), x.id);
    return { msg: rows.length > 1 ? `${rows.length} marked as seen` : "Marked as seen" };
  },
  punchSeen(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const rows = db.prepare("SELECT p.id, u.role FROM punches p JOIN users u ON u.id=p.u WHERE p.co=? AND p.seen_at IS NULL" + (d.all ? "" : " AND p.id=?"))
      .all(...[ctx.co.id, d.all ? null : str(d.id, 40)].filter(x => x !== null)).filter(x => ctx.role === "Admin" || x.role === "Sales Worker");
    for (const x of rows) db.prepare("UPDATE punches SET seen_by=?, seen_name=?, seen_at=? WHERE id=?").run(ctx.user.id, ctx.user.name, now(), x.id);
    return { msg: rows.length > 1 ? `${rows.length} marked as seen` : "Marked as seen" };
  },
  restore(ctx, d) {
    role(ctx, "Admin");
    const x = db.prepare("SELECT * FROM trash WHERE co=? AND id=?").get(ctx.co.id, str(d.id, 40)); need(x, "Not in the recycle bin");
    const data = J(x.data, {});
    if (x.kind === "lead") {
      const l = data.rows.leads[0];
      need(!l.phone10 || !db.prepare("SELECT 1 FROM leads WHERE co=? AND phone10=?").get(ctx.co.id, l.phone10), "A lead with this phone number was added again – can't restore");
    }
    if (x.kind === "holiday") need(!db.prepare("SELECT 1 FROM holidays WHERE co=? AND d=?").get(ctx.co.id, data.rows.holidays[0].d), "That date is already a holiday");
    if (x.kind === "user") {
      const u = db.prepare("SELECT * FROM users WHERE co=? AND id=?").get(ctx.co.id, data.set.id); need(u, "User not found");
      need(!loginTaken(u.phone10, u.email, u.id), "Someone else now uses this phone or email");
    }
    if (data.rows) {
      if (data.rows.notes) data.rows.notes = data.rows.notes.filter(n => n.lead && (x.kind === "lead" || db.prepare("SELECT 1 FROM leads WHERE id=?").get(n.lead)));
      if (data.rows.calls && x.kind === "call") need(db.prepare("SELECT 1 FROM leads WHERE id=?").get(data.rows.calls[0].lead), "Restore the lead first");
      for (const t of ["leads", "notes", "calls", "leaves", "holidays", "campaigns", "pwreq", "access", "logouts", "punches", "daily"]) if (data.rows[t]) putRows(t, data.rows[t]);
    }
    if (data.set) {
      need(["leads", "users"].includes(data.set.table), "Can't restore this");
      const cols = Object.keys(data.set.values).filter(c => ["follow", "active"].includes(c));
      if (x.kind === "followup") need(db.prepare("SELECT 1 FROM leads WHERE id=?").get(data.set.id), "The lead was deleted");
      for (const c of cols) db.prepare(`UPDATE ${data.set.table} SET ${c}=? WHERE id=? AND co=?`).run(data.set.values[c], data.set.id, ctx.co.id);
    }
    db.prepare("DELETE FROM trash WHERE id=?").run(x.id);
    return { msg: (KIND_NAME[x.kind] || "Item") + " restored" };
  },
  purge(ctx, d) {
    role(ctx, "Admin");
    const ids = d.all ? rowsOf("SELECT id FROM trash WHERE co=?", ctx.co.id).map(r => r.id) : [str(d.id, 40)];
    let n = 0;
    for (const id of ids) {
      const x = db.prepare("SELECT * FROM trash WHERE co=? AND id=?").get(ctx.co.id, id); if (!x) continue;
      const data = J(x.data, {});
      for (const c of (data.rows && data.rows.calls) || []) if (c.file) setImmediate(() => require("./storage").remove(c.file));
      db.prepare("DELETE FROM trash WHERE id=?").run(x.id); n++;
    }
    need(n, "Not in the recycle bin");
    return { msg: n === 1 ? "Deleted for good" : `${n} items deleted for good` };
  },

  // ---------- daily update ----------
  dailySave(ctx, d) {
    need(ctx.limited, "Not available in this workspace", 403); role(ctx, "Admin", "Sales Manager", "Sales Worker");
    const old = d.id ? dailyFor(ctx, d.id) : null, has = k => d[k] !== undefined, v = {};
    const pick = (k, max) => has(k) ? str(d[k], max) : old ? old[k] || "" : "";
    v.d = pick("d", 10) || ymd(new Date()); need(isDate(v.d) && !isNaN(new Date(v.d + "T12:00")), "Pick the date"); need(v.d <= ymd(new Date()), "The date can't be after today");
    v.lead = has("lead") || has("phone") || !old ? dailyLead(ctx, has("lead") ? str(d.lead, 40) : old && !has("phone") ? old.lead : "", pick("phone", 30)) : old.lead;
    const l = v.lead ? db.prepare("SELECT name, phone FROM leads WHERE id=?").get(v.lead) : null;
    v.client = pick("client", 120) || (l ? l.name : ""); v.phone = pick("phone", 30) || (l ? l.phone : "") || "";
    need(v.client, "Enter the client name");
    v.work = pick("work", 20) || "Call"; need(WORKS.includes(v.work), "Pick the type of work");
    v.text = pick("text", 2000); need(v.text, "Write the update");
    v.next_d = pick("next_d", 10); need(!v.next_d || isDate(v.next_d), "Pick the next date"); v.next_d = v.next_d || null;
    v.updated = now(); v.by_name = ctx.user.name;
    if (old) { db.prepare("UPDATE daily SET d=@d, lead=@lead, client=@client, phone=@phone, work=@work, text=@text, next_d=@next_d, updated=@updated, by_name=@by_name WHERE id=@id").run({ ...v, id: old.id }); return { msg: "Saved", rowId: old.id }; }
    return { msg: "Added to today's sheet".replace("today's", v.d === ymd(new Date()) ? "today's" : "the"), rowId: insert("daily", "D", { co: ctx.co.id, u: ctx.user.id, call: null, t: now(), ...v }) };
  },
  dailyCalls(ctx) {   // today's saved calls that are not in the sheet yet
    need(ctx.limited, "Not available in this workspace", 403); role(ctx, "Admin", "Sales Manager", "Sales Worker");
    const cs = db.prepare(`SELECT c.*, l.name lname, l.phone lphone, l.follow lfollow FROM calls c JOIN leads l ON l.id=c.lead AND l.co=c.co
      WHERE c.co=? AND c.worker=? AND c.t>=? AND NOT EXISTS (SELECT 1 FROM daily d WHERE d.co=c.co AND d.call=c.id) ORDER BY c.t`).all(ctx.co.id, ctx.user.id, todayStart());
    for (const c of cs) {
      const n = db.prepare("SELECT text FROM notes WHERE co=? AND lead=? AND by_u=? AND t>=? ORDER BY t, n LIMIT 1").get(ctx.co.id, c.lead, ctx.user.id, c.t);
      insert("daily", "D", { co: ctx.co.id, u: ctx.user.id, d: ymd(new Date()), lead: c.lead, call: c.id, client: c.lname || c.lphone || "—", phone: c.lphone || "", work: "Call",
        text: str(c.status + (n && n.text ? " – " + n.text : ""), 2000), next_d: c.lfollow ? ymd(new Date(c.lfollow)) : null, t: now(), updated: now(), by_name: ctx.user.name });
    }
    return { msg: cs.length ? `${cs.length} call${cs.length === 1 ? "" : "s"} added` : "All of today's calls are already in the sheet" };
  },
  dailyDel(ctx, d) {
    need(ctx.limited, "Not available in this workspace", 403);
    const { urole, ...x } = dailyFor(ctx, d.id);
    toBin(ctx, "daily", `${x.client} · ${x.d}`, { rows: { daily: [x] } });
    db.prepare("DELETE FROM daily WHERE id=?").run(x.id); return { msg: "Row deleted" };
  },

  // ---------- leave ----------
  leaveApply(ctx, d) {
    role(ctx, "Sales Worker", "Sales Manager");
    need(LEAVE_TYPES.includes(d.type), "Pick a leave type");
    need(isDate(d.from) && isDate(d.to || d.from), "Pick the dates");
    const to = d.to || d.from; need(to >= d.from, "End date is before start date");
    const reason = str(d.reason, 500); need(reason, "Add a reason");
    const daysNeeded = d.type === "Half day" ? 0.5 : workDays(ctx.co.id, d.from, to);
    need(daysNeeded > 0, "These dates are all Sundays or holidays – no leave needed");
    const bk = d.type === "Sick leave" ? "sick" : "casual", left = leaveBalance(ctx.co.id, ctx.user.id)[bk];
    need(daysNeeded <= left, `Only ${left} ${bk} leave day(s) left`);
    insert("leaves", "LV", { co: ctx.co.id, u: ctx.user.id, type: d.type, from_d: d.from, to_d: to, reason, status: "Pending", t: now() });
    return { msg: "Leave request sent to your manager" };
  },
  leaveDecide(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const x = db.prepare("SELECT * FROM leaves WHERE id=? AND co=?").get(str(d.id, 40), ctx.co.id);
    need(x && x.status === "Pending", "Request not found");
    need(x.u !== ctx.user.id, "You can't decide your own leave");
    need(["Approved", "Rejected"].includes(d.status), "Pick approve or reject");
    db.prepare("UPDATE leaves SET status=?, by_u=?, remark=? WHERE id=?").run(d.status, ctx.user.id, str(d.remark, 300) || null, x.id);
    let moved = 0;
    if (d.status === "Approved" && d.moveTo) {
      const to = workerIn(ctx.co.id, d.moveTo); need(to.id !== x.u, "Pick another worker");
      const start = new Date(x.from_d + "T00:00").getTime(), end = new Date(x.to_d + "T23:59").getTime();
      const from = db.prepare("SELECT name FROM users WHERE id=?").get(x.u).name;
      const ls = db.prepare(`SELECT id FROM leads WHERE co=? AND assigned=? AND ((follow BETWEEN ? AND ?) ${d.alsoNew ? "OR status='New'" : ""})`).all(ctx.co.id, x.u, start, end);
      for (const l of ls) { db.prepare("UPDATE leads SET assigned=? WHERE id=?").run(to.id, l.id); note(ctx, l.id, `Moved from ${from} (on leave) to ${to.name}`); moved++; }
    }
    return { msg: d.status === "Approved" ? (moved ? `Leave approved · ${moved} lead(s) moved` : "Leave approved") : "Leave rejected" };
  },

  // ---------- company setup (main admin) ----------
  holidayAdd(ctx, d) {
    mainOnly(ctx); role(ctx, "Admin");
    need(isDate(d.d) && str(d.n), "Pick a date and enter a name");
    need(!db.prepare("SELECT 1 FROM holidays WHERE co=? AND d=?").get(ctx.co.id, d.d), "That date is already a holiday");
    db.prepare("INSERT INTO holidays (co,d,name) VALUES (?,?,?)").run(ctx.co.id, d.d, str(d.n, 60)); return { msg: "Holiday added" };
  },
  holidayDel(ctx, d) { mainOnly(ctx); return A.del(ctx, { kind: "holiday", id: d.d }); },
  settingsSave(ctx, d) {
    role(ctx, "Admin");
    const s = settingsOf(ctx.co.id);
    if (ctx.limited && d.office) {   // office time and leave days of a connected company
      const hm = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(v || ""), days = (v, t) => { v = Math.round(+v); need(Number.isFinite(v) && v >= 0 && v <= 365, "Enter the " + t + " leave days"); return v; };
      need(hm(d.late) && hm(d.end), "Enter the office start and end time"); need(d.end > d.late, "The end time must be after the start time");
      s.late = d.late; s.end = d.end; s.casual = days(d.casual, "casual"); s.sick = days(d.sick, "sick");
      db.prepare("UPDATE companies SET settings=? WHERE id=?").run(JSON.stringify(s), ctx.co.id); return { msg: "Office time saved" };
    }
    if (ctx.limited) {
      need(d.upi !== undefined, "Not available in this workspace", 403);
      const u = str(d.upi, 80); need(!u || /^[\w.\-]{2,}@[a-zA-Z][\w.]{1,}$/.test(u), "Check the UPI ID (like name@okhdfcbank)"); s.upi = u; s.upiName = str(d.upiName, 60);
      db.prepare("UPDATE companies SET settings=? WHERE id=?").run(JSON.stringify(s), ctx.co.id); return { msg: "UPI saved" };
    }
    const n = (v, min, max, def) => { v = Math.round(+v); return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : def; };
    s.idle = n(d.idle, 1, 240, s.idle); s.target = n(d.target, 1, 1000, s.target); s.casual = n(d.casual, 0, 365, s.casual); s.sick = n(d.sick, 0, 365, s.sick);
    if (/^\d{2}:\d{2}$/.test(d.late || "")) s.late = d.late;
    if (d.upi !== undefined) { const u = str(d.upi, 80); need(!u || /^[\w.\-]{2,}@[a-zA-Z][\w.]{1,}$/.test(u), "Check the UPI ID (like name@okhdfcbank)"); s.upi = u; s.upiName = str(d.upiName, 60); }
    if (Array.isArray(d.breaks)) s.breaks = s.breaks.map((b, i) => ({ ...b, name: str(d.breaks[i]?.name, 40) || b.name, min: n(d.breaks[i]?.min, 1, 240, b.min) }));
    db.prepare("UPDATE companies SET settings=? WHERE id=?").run(JSON.stringify(s), ctx.co.id); return { msg: "Settings saved" };
  },

  // ---------- users ----------
  addUser(ctx, d) { role(ctx, "Admin"); createUser(ctx.co.id, d); return { msg: "User added – share the login with them" }; },
  userReset(ctx, d) {
    role(ctx, "Admin");
    const u = db.prepare("SELECT * FROM users WHERE id=? AND co=?").get(str(d.id, 40), ctx.co.id); need(u, "User not found");
    need(String(d.password || "").length >= 6, "Password must be at least 6 characters");
    db.prepare("UPDATE users SET pass=? WHERE id=?").run(bcrypt.hashSync(String(d.password), 10), u.id);
    db.prepare("DELETE FROM sessions WHERE uid=?").run(u.id);
    return { msg: "Password changed for " + u.name };
  },
  userDeactivate(ctx, d) {
    role(ctx, "Admin");
    const u = db.prepare("SELECT * FROM users WHERE id=? AND co=?").get(str(d.id, 40), ctx.co.id); need(u, "User not found");
    need(u.id !== ctx.user.id, "You can't remove yourself");
    if (u.role === "Admin") need(db.prepare("SELECT COUNT(*) n FROM users WHERE co=? AND role='Admin' AND active=1").get(ctx.co.id).n > 1, "Keep at least one admin");
    db.prepare("UPDATE users SET active=0, status='off' WHERE id=?").run(u.id);
    toBin(ctx, "user", `${u.name} · ${u.role}`, { set: { table: "users", id: u.id, values: { active: 1 } } });
    db.prepare("DELETE FROM sessions WHERE uid=?").run(u.id);
    const nl = db.prepare("SELECT COUNT(*) n FROM leads WHERE co=? AND assigned=?").get(ctx.co.id, u.id).n;
    return { msg: `${u.name} removed${nl ? ` – reassign their ${nl} lead(s)` : ""}` };
  },
  profileSave(ctx, d) {
    const p = str(d.phone) ? mobile(d.phone) : "", e = str(d.email, 120).toLowerCase();
    need(!str(d.phone) || p, PHONE_MSG); need(!e || isEmail(e), "Check the email address");
    need(p || e, "Keep a mobile number or an email – you log in with it");
    const taken = loginTaken(p, e, ctx.user.id); need(!taken, taken);
    // admins may also rename themselves; other people's names are set by the admin
    const name = ctx.role === "Admin" && str(d.name, 80) ? str(d.name, 80) : ctx.user.name;
    db.prepare("UPDATE users SET name=?, phone=?, phone10=?, email=? WHERE id=?").run(name, p, ph10(p), e, ctx.user.id); return { msg: "Profile updated" };
  },
  // Admins change their own password straight away. Everyone else sends a request:
  // a manager's request is approved by an admin; a worker's by an admin or a manager.
  passwordChange(ctx, d) {
    need(bcrypt.compareSync(String(d.old || ""), ctx.user.pass), "Current password is wrong");
    need(String(d.password || "").length >= 6, "New password must be at least 6 characters");
    need(String(d.password) !== String(d.old), "The new password must be different");
    const hash = bcrypt.hashSync(String(d.password), 10);
    if (ctx.role === "Admin") { db.prepare("UPDATE users SET pass=? WHERE id=?").run(hash, ctx.user.id); return { msg: "Password changed" }; }
    db.prepare("UPDATE pwreq SET status='Cancelled', at=? WHERE u=? AND status='Pending'").run(now(), ctx.user.id);
    insert("pwreq", "PW", { co: ctx.co.id, u: ctx.user.id, hash, status: "Pending", t: now() });
    return { msg: ctx.role === "Sales Manager" ? "Request sent – an admin must approve your new password" : "Request sent – your admin or manager must approve your new password" };
  },
  pwDecide(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const r = db.prepare("SELECT * FROM pwreq WHERE id=? AND co=?").get(str(d.id, 40), ctx.co.id); need(r, "Request not found");
    need(r.status === "Pending", "This request was already handled");
    const u = db.prepare("SELECT * FROM users WHERE id=?").get(r.u); need(u && u.active, "This user is no longer active");
    if (ctx.role === "Sales Manager") need(u.role === "Sales Worker", "Only an admin can approve this", 403);
    need(u.id !== ctx.user.id, "You can't approve your own request", 403);
    const st = d.status === "Approved" ? "Approved" : "Rejected";
    if (st === "Approved") db.prepare("UPDATE users SET pass=? WHERE id=?").run(r.hash, u.id);
    db.prepare("UPDATE pwreq SET status=?, by_u=?, by_name=?, at=? WHERE id=?").run(st, ctx.user.id, ctx.user.name, now(), r.id);
    return { msg: st === "Approved" ? `New password approved for ${u.name}` : `Password change rejected for ${u.name}` };
  },

  // ---------- Meta lead ads ----------
  campAdd(ctx, d) {
    mainOnly(ctx); role(ctx, "Admin");
    need(str(d.name) && str(d.form), "Enter the campaign and form name");
    const rule = d.rule && d.rule !== "rr" ? workerIn(ctx.co.id, d.rule).id : "rr";
    insert("campaigns", "CP", { co: ctx.co.id, name: str(d.name, 100), form: str(d.form, 100), form_id: str(d.formId, 40) || null,
      platform: d.platform === "Instagram" ? "Instagram" : "Facebook", status: "Active", spend: Math.max(0, Math.round(+d.spend || 0)), rule, start: ymd(new Date()) });
    return { msg: "Lead form linked" };
  },
  campToggle(ctx, d) {
    mainOnly(ctx); role(ctx, "Admin", "Sales Manager");
    const c = db.prepare("SELECT * FROM campaigns WHERE id=? AND co=?").get(str(d.id, 40), ctx.co.id); need(c, "Campaign not found");
    const st = c.status === "Active" ? "Paused" : "Active"; db.prepare("UPDATE campaigns SET status=? WHERE id=?").run(st, c.id);
    return { msg: `${c.name}: ${st === "Active" ? "resumed" : "paused"}` };
  },
  campRule(ctx, d) {
    mainOnly(ctx); role(ctx, "Admin", "Sales Manager");
    const c = db.prepare("SELECT * FROM campaigns WHERE id=? AND co=?").get(str(d.id, 40), ctx.co.id); need(c, "Campaign not found");
    const rule = d.rule && d.rule !== "rr" ? workerIn(ctx.co.id, d.rule).id : "rr";
    db.prepare("UPDATE campaigns SET rule=? WHERE id=?").run(rule, c.id); return { msg: "Assignment rule saved" };
  },
  campSpend(ctx, d) {
    mainOnly(ctx); role(ctx, "Admin", "Sales Manager");
    db.prepare("UPDATE campaigns SET spend=? WHERE id=? AND co=?").run(Math.max(0, Math.round(+d.spend || 0)), str(d.id, 40), ctx.co.id); return { msg: "Spend updated" };
  },
  metaSave(ctx, d) {
    mainOnly(ctx); role(ctx, "Admin");
    const m = J(ctx.co.meta, {});
    Object.assign(m, { connected: true, page: str(d.page, 80), ig: str(d.ig, 80), ad: str(d.ad, 80), pageId: str(d.pageId, 40), since: m.since || ymd(new Date()) });
    if (str(d.token, 600)) m.token = str(d.token, 600);
    need(m.pageId, "Enter the Facebook Page ID");
    db.prepare("UPDATE companies SET meta=? WHERE id=?").run(JSON.stringify(m), ctx.co.id); return { msg: "Meta settings saved" };
  },
  metaDisconnect(ctx) {
    mainOnly(ctx); role(ctx, "Admin");
    const m = J(ctx.co.meta, {}); m.connected = false; delete m.token;
    db.prepare("UPDATE companies SET meta=? WHERE id=?").run(JSON.stringify(m), ctx.co.id); return { msg: "Meta disconnected – no new leads will arrive" };
  },
  metaTest(ctx) {
    mainOnly(ctx); role(ctx, "Admin", "Sales Manager");
    const c = db.prepare("SELECT * FROM campaigns WHERE co=? AND status='Active' ORDER BY RANDOM() LIMIT 1").get(ctx.co.id);
    need(c, "Link an active lead form first");
    const names = ["Test Lead A", "Test Lead B", "Test Lead C"], n = names[Math.floor(Math.random() * 3)];
    const r = addLeadRow(ctx.co.id, { name: n, phone: "+91 9" + String(Math.floor(100000000 + Math.random() * 899999999)), source: c.platform, camp: c.id,
      answers: [{ q: "Test", a: "Created from the CRM test button" }], assigned: pickWorker(ctx.co.id, c.rule) });
    need(r.id, "Could not create the test lead");
    const m = J(company(ctx.co.id).meta, {}); m.last = now(); db.prepare("UPDATE companies SET meta=? WHERE id=?").run(JSON.stringify(m), ctx.co.id);
    return { msg: "Test lead created in " + c.name };
  },

  // ---------- companies (main admin only) ----------
  switchCompany(ctx, d, sess) {
    need(ctx.rootAdmin, "Only the main admin can switch companies", 403);
    const c = company(str(d.co, 40)); need(c, "Company not found");
    // A connected company that set its own login PIN can only be opened from the main panel with that PIN
    const ph = !c.is_main && J(c.meta, {}).pinHash;
    if (ph) {
      const pin = String(d.pin ?? "").trim();
      need(pin, `Enter ${c.name}'s login PIN`);
      need(bcrypt.compareSync(pin, ph), "Wrong PIN");
    }
    db.prepare("UPDATE sessions SET co=? WHERE token=?").run(c.id, sess.token); return { msg: "Switched to " + c.name };
  },
  addCompany(ctx, d) {
    need(ctx.rootAdmin, "Only the main admin can add companies", 403);
    const name = str(d.name, 80); need(name, "Enter the company name");
    need(!db.prepare("SELECT 1 FROM companies WHERE lower(name)=lower(?)").get(name), "A company with this name already exists");
    const logo = String(d.logo || ""); need(!logo || (logo.startsWith("data:image/") && logo.length < 300000), "Logo is too large");
    let id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "company";
    while (company(id)) id += "-2";
    const color = /^#[0-9a-f]{6}$/i.test(d.color || "") ? d.color : "#0f9b8e";
    db.transaction(() => {
      db.prepare("INSERT INTO companies (id,name,short,logo,color,is_main,settings,meta,created) VALUES (?,?,?,?,?,0,?,?,?)")
        .run(id, name, name.split(" ")[0], logo || null, color, JSON.stringify(DEFAULT_SETTINGS), JSON.stringify({ connected: false, rr: 0 }), now());
      createUser(id, { name: d.adminName, role: "Admin", phone: d.adminPhone, email: d.adminEmail, password: d.adminPassword, desig: "Company admin" });
    })();
    return { msg: `${name} created – give the admin their login` };
  },
  coCopyToggle(ctx, d) {
    need(ctx.rootAdmin, "Only the main admin can change this", 403);
    const c = company(str(d.co, 40)); need(c && !c.is_main, "Company not found");
    const m = J(c.meta, {}); m.copyLeads = !!d.on;
    db.prepare("UPDATE companies SET meta=? WHERE id=?").run(JSON.stringify(m), c.id);
    return { msg: d.on ? `New leads will be copied to ${c.name}` : `${c.name} will no longer get copies of new leads` };
  },
  delCompany(ctx, d) {
    need(ctx.rootAdmin, "Only the main admin can remove companies", 403);
    const c = company(str(d.co, 40)); need(c && !c.is_main, "This company can't be removed");
    need(str(d.confirm) === c.name, "Type the company name to confirm");
    const files = db.prepare("SELECT file FROM calls WHERE co=? AND file IS NOT NULL").all(c.id);
    db.prepare("DELETE FROM sessions WHERE uid IN (SELECT id FROM users WHERE co=?)").run(c.id);
    db.prepare("DELETE FROM companies WHERE id=?").run(c.id);
    for (const f of files) fs.rm(path.join(__dirname, "uploads", f.file), () => {});
    return { msg: c.name + " removed" };
  },

  // ---------- main panel access ----------
  reqAccess(ctx, d) {
    need(false, "Leads are private to each company – the panels are not shared", 403);
    need(ctx.limited && ctx.co.id === ctx.user.co, "Only connected companies can ask for access");
    need(!db.prepare("SELECT 1 FROM access WHERE uid=? AND status IN ('Pending','Approved')").get(ctx.user.id), "You already have a request");
    insert("access", "AR", { from_co: ctx.co.id, uid: ctx.user.id, name: ctx.user.name, role: ctx.user.role, reason: str(d.reason, 300), status: "Pending", t: now() });
    return { msg: "Request sent to Aadhav admin and managers" };
  },
  accessDecide(ctx, d) {
    need(!ctx.limited, "Not allowed", 403); role(ctx, "Admin", "Sales Manager");
    const r = db.prepare("SELECT * FROM access WHERE id=?").get(str(d.id, 40)); need(r, "Request not found");
    need(["Approved", "Rejected", "Removed"].includes(d.status), "Pick a decision");
    need(d.status === "Removed" ? r.status === "Approved" : r.status === "Pending", "This request was already decided");
    db.prepare("UPDATE access SET status=?, by_u=?, by_name=?, remark=?, at=? WHERE id=?").run(d.status, ctx.user.id, ctx.user.name, str(d.remark, 300) || null, now(), r.id);
    if (d.status === "Removed") db.prepare("UPDATE sessions SET guest=NULL WHERE guest=?").run(r.id);
    return { msg: d.status === "Approved" ? "Access approved" : d.status === "Removed" ? "Access removed" : "Request rejected" };
  },
  guestEnter(ctx, d, sess) {
    need(false, "Leads are private to each company – the panels are not shared", 403);
    const r = db.prepare("SELECT * FROM access WHERE uid=? AND status='Approved' ORDER BY t DESC LIMIT 1").get(ctx.user.id);
    need(r, "Access is not approved");
    db.prepare("UPDATE sessions SET guest=? WHERE token=?").run(r.id, sess.token); return { msg: "Viewing Aadhav main panel (read-only)" };
  },
  guestLeave(ctx, d, sess) { db.prepare("UPDATE sessions SET guest=NULL WHERE token=?").run(sess.token); return { quiet: true }; },
  // ---------- Creacora (connected company) login PIN – set by that company's own admin ----------
  coPinSet(ctx, d) {
    need(ctx.limited && ctx.role === "Admin" && ctx.co.id === ctx.user.co, "Only this company's admin can set the login PIN", 403);
    const pin = String(d.pin ?? "").trim();
    const m = J(ctx.co.meta, {});
    if (!pin) { delete m.pinHash; db.prepare("UPDATE companies SET meta=? WHERE id=?").run(JSON.stringify(m), ctx.co.id); return { msg: "Login PIN removed" }; }
    need(/^\d{4,6}$/.test(pin), "PIN must be 4 to 6 digits");
    m.pinHash = bcrypt.hashSync(pin, 10); m.pinAt = now();
    db.prepare("UPDATE companies SET meta=? WHERE id=?").run(JSON.stringify(m), ctx.co.id);
    // everyone else in the company logs in again with the new PIN
    db.prepare("DELETE FROM sessions WHERE uid IN (SELECT id FROM users WHERE co=?) AND uid<>?").run(ctx.co.id, ctx.user.id);
    // the main admin, if they had this company open, goes back to their own panel
    db.prepare("UPDATE sessions SET co=NULL WHERE co=? AND uid NOT IN (SELECT id FROM users WHERE co=?)").run(ctx.co.id, ctx.co.id);
    return { msg: "Login PIN saved – everyone at " + ctx.co.name + " now needs it to log in" };
  },

  // ---------- tracker: one manual entry per day ----------
  trackSave(ctx, d) {
    role(ctx, "Admin", "Sales Manager"); need(!(ctx.limited && ctx.rootAdmin && ctx.user.co !== ctx.co.id), "Not available", 403);
    const day = str(d.d, 10); need(/^\d{4}-\d{2}-\d{2}$/.test(day) && !isNaN(Date.parse(day)), "Pick the date");
    const n = (k, max) => { const v = Math.round(+d[k] || 0); need(v >= 0 && v <= max, "Check the numbers"); return v; };
    const row = { leads: n("leads", 100000), calls: n("calls", 100000), followups: n("followups", 100000), converted: n("converted", 100000), regs: n("regs", 100000),
      payments: n("payments", 100000), income: n("income", 100000000), expense: n("expense", 100000000) };
    const activity = str(d.activity, 2000);
    const ex = db.prepare("SELECT n FROM track WHERE co=? AND d=?").get(ctx.co.id, day);
    if (ex) db.prepare("UPDATE track SET leads=?,calls=?,followups=?,converted=?,regs=?,payments=?,income=?,expense=?,activity=?,by_name=?,t=? WHERE n=?")
      .run(...Object.values(row), activity || null, ctx.user.name, now(), ex.n);
    else db.prepare("INSERT INTO track (co,d,leads,calls,followups,converted,regs,payments,income,expense,activity,by_name,t) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(ctx.co.id, day, ...Object.values(row), activity || null, ctx.user.name, now());
    return { msg: ex ? "Entry updated" : "Entry saved" };
  },
  // personal tracker: each staff member's own daily sheet
  ptrackSave(ctx, d) {
    need(!ctx.guest, "Not available", 403);
    const day = str(d.d, 10); need(/^\d{4}-\d{2}-\d{2}$/.test(day) && !isNaN(Date.parse(day)), "Pick the date");
    const n = (k, max) => { const v = Math.round(+d[k] || 0); need(v >= 0 && v <= max, "Check the numbers"); return v; };
    const v = [n("leads", 100000), n("calls", 100000), n("followups", 100000), n("converted", 100000), n("regs", 100000), n("payments", 100000), n("income", 100000000), n("expense", 100000000)];
    const activity = str(d.activity, 2000) || null;
    db.prepare(`INSERT INTO ptrack (co,u,d,leads,calls,followups,converted,regs,payments,income,expense,activity,t) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(co,u,d) DO UPDATE SET leads=excluded.leads,calls=excluded.calls,followups=excluded.followups,converted=excluded.converted,regs=excluded.regs,payments=excluded.payments,income=excluded.income,expense=excluded.expense,activity=excluded.activity,t=excluded.t`)
      .run(ctx.co.id, ctx.user.id, day, ...v, activity, now());
    return { msg: "Saved", quiet: true };
  },
  // secret tracker links (no password): admin sees and resets them
  tlinkList(ctx) {
    role(ctx, "Admin");
    const users = db.prepare("SELECT id,name,role FROM users WHERE co=? AND active=1 ORDER BY role='Admin' DESC, name").all(ctx.co.id);
    const get = (u, kind) => { let l = db.prepare("SELECT key FROM tlinks WHERE co=? AND u=? AND kind=?").get(ctx.co.id, u, kind);
      if (!l) { l = { key: require("crypto").randomBytes(16).toString("hex") }; db.prepare("INSERT INTO tlinks (key,co,u,kind,created) VALUES (?,?,?,?,?)").run(l.key, ctx.co.id, u, kind, now()); } return l.key; };
    const out = [];
    if (ctx.co.is_main && ctx.user.co === ctx.co.id) out.push({ name: "Owner tracker – both companies", role: "Admin", u: ctx.user.id, kind: "all", key: get(ctx.user.id, "all") });
    out.push({ name: "Company tracker", role: "Admin", u: ctx.user.id, kind: "co", key: get(ctx.user.id, "co") });
    users.forEach(u => out.push({ name: u.name, role: u.role, u: u.id, kind: "me", key: get(u.id, "me") }));
    return { msg: "Links ready", quiet: true, links: out };
  },
  tlinkReset(ctx, d) {
    role(ctx, "Admin");
    const kind = ["co", "all"].includes(d.kind) ? d.kind : "me", u = db.prepare("SELECT id FROM users WHERE id=? AND co=?").get(str(d.u, 40), ctx.co.id); need(u, "Not found", 404);
    db.prepare("DELETE FROM tlinks WHERE co=? AND u=? AND kind=?").run(ctx.co.id, u.id, kind);
    db.prepare("DELETE FROM sessions WHERE uid=? AND scope=?").run(u.id, "tracker-" + kind);
    return { msg: "Old link stopped – new link made", quiet: true };
  },
  ptrackDel(ctx, d) {
    need(!ctx.guest, "Not available", 403);
    need(db.prepare("DELETE FROM ptrack WHERE co=? AND u=? AND d=?").run(ctx.co.id, ctx.user.id, str(d.d, 10)).changes, "Not found", 404);
    return { msg: "Row cleared" };
  },
  trackDel(ctx, d) {
    role(ctx, "Admin"); const day = str(d.d, 10);
    need(db.prepare("DELETE FROM track WHERE co=? AND d=?").run(ctx.co.id, day).changes, "Not found", 404);
    return { msg: "Entry deleted" };
  },

  // ---------- tracker: money in / out (for profit) ----------
  moneyAdd(ctx, d) {
    role(ctx, "Admin", "Sales Manager"); need(!(ctx.limited && ctx.rootAdmin && ctx.user.co !== ctx.co.id), "Not available", 403);
    const day = str(d.d, 10); need(/^\d{4}-\d{2}-\d{2}$/.test(day) && !isNaN(Date.parse(day)), "Pick the date");
    const kind = d.kind === "Income" ? "Income" : "Expense";
    const amount = Math.round(+d.amount || 0); need(amount > 0 && amount <= 100000000, "Enter the amount");
    const cat = str(d.cat, 60) || (kind === "Income" ? "Other income" : "Other"), note = str(d.note, 300);
    insert("money", "X", { co: ctx.co.id, d: day, kind, cat, amount, note: note || null, by_name: ctx.user.name, t: now() });
    return { msg: `${kind} ₹${amount.toLocaleString("en-IN")} added` };
  },
  moneyDel(ctx, d) {
    role(ctx, "Admin"); const m = db.prepare("SELECT * FROM money WHERE id=? AND co=?").get(str(d.id, 40), ctx.co.id); need(m, "Not found", 404);
    db.prepare("DELETE FROM money WHERE id=?").run(m.id); return { msg: "Entry deleted" };
  },

  // ---------- onboarding ----------
  onbSave(ctx, d) {
    const r = regFor(ctx, d.id), o = onbOf(r);
    const items = (Array.isArray(d.items) ? d.items : []).filter(k => ONB_ITEMS.includes(k));
    const added = items.filter(k => !o.items.includes(k)), removed = o.items.filter(k => !items.includes(k));
    o.items = [...new Set(items)]; if (d.note !== undefined) o.note = str(d.note, 500);
    if (d.done === true) { role(ctx, "Admin", "Sales Manager"); if (!o.doneAt) { o.doneAt = now(); o.by = ctx.user.name; } }
    if (d.done === false) { role(ctx, "Admin", "Sales Manager"); need(r.pay_status !== "Paid", "Payment is already received – onboarding can't be reopened"); o.doneAt = null; o.by = ""; }
    db.prepare("UPDATE regs SET onb=?, updated=? WHERE id=?").run(JSON.stringify(o), now(), r.id);
    const parts = [];
    if (added.length) parts.push("received " + added.join(", ")); if (removed.length) parts.push("removed " + removed.join(", "));
    if (d.done === true) parts.push("onboarding finished"); if (d.done === false) parts.push("onboarding reopened");
    regLog(ctx, r, "Onboarding: " + (parts.join(" · ") || "saved"));
    return { msg: d.done === true ? "Onboarding finished – now the payment" : d.done === false ? "Onboarding reopened" : "Onboarding saved" };
  },
  // ---------- meetings with the candidate ----------
  mtgSave(ctx, d) {
    const r = regFor(ctx, d.reg);
    const at = +d.at || 0; need(at > 0, "Pick the meeting date and time");
    const status = MTG_STATUS.includes(d.status) ? d.status : "Scheduled";
    const mode = MTG_MODES.includes(d.mode) ? d.mode : "Zoom";
    const link = str(d.link, 500); need(!link || /^https:\/\/\S+$/i.test(link), "The meeting link must start with https://");
    const place = str(d.place, 200), note = str(d.note, 500);
    const when = new Date(at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
    if (d.id) {
      const m = db.prepare("SELECT * FROM meetings WHERE id=? AND co=? AND reg=?").get(str(d.id, 40), ctx.co.id, r.id); need(m, "Meeting not found", 404);
      db.prepare("UPDATE meetings SET at=?, mode=?, link=?, place=?, note=?, status=?, updated=? WHERE id=?").run(at, mode, link || null, place || null, note || null, status, now(), m.id);
      regLog(ctx, r, `Meeting updated – ${status} · ${when} · ${mode}`); return { msg: "Meeting updated", mtgId: m.id };
    }
    if (status === "Scheduled") need(at > now() - 60 * 60000, "The meeting time must be in the future");
    const id = insert("meetings", "M", { co: ctx.co.id, reg: r.id, lead: r.lead, at, mode, link: link || null, place: place || null, note: note || null, status, by_u: ctx.user.id, by_name: ctx.user.name, created: now(), updated: now() });
    regLog(ctx, r, `Meeting scheduled – ${when} · ${mode}`);
    return { msg: "Meeting scheduled", mtgId: id };
  },
  mtgSent(ctx, d) {
    const m = db.prepare("SELECT * FROM meetings WHERE id=? AND co=?").get(str(d.id, 40), ctx.co.id); need(m, "Meeting not found", 404);
    const r = regFor(ctx, m.reg);
    db.prepare("UPDATE meetings SET sent_at=?, updated=? WHERE id=?").run(now(), now(), m.id);
    regLog(ctx, r, "Meeting details sent to the candidate on WhatsApp"); return { msg: "Marked as sent" };
  },

  // ---------- after "Converted": onboarding → registration → payment QR → paid → interview ----------
  regStart(ctx, d) {
    const l = leadFor(ctx, d.lead);
    need(l.status === "Converted", "Mark the lead as Converted first");
    return { msg: "Registration started", id: ensureReg(ctx, l, d) };
  },
  regSave(ctx, d) {
    const r = regFor(ctx, d.id);
    const amount = Math.round(+d.amount || 0); need(amount >= 0 && amount <= 10000000, "Check the amount");
    if (r.pay_status === "Paid") need(amount === r.amount, "Payment is already received – the amount can't change");
    const job = str(d.job, 100), country = str(d.country, 60);
    db.prepare("UPDATE regs SET job=?, country=?, amount=?, updated=? WHERE id=?").run(job, country, amount, now(), r.id);
    regLog(ctx, r, `Details saved – ${[job, country, amount ? "₹" + amount.toLocaleString("en-IN") : ""].filter(Boolean).join(" · ") || "no details"}`);
    return { msg: "Registration saved" };
  },
  paySent(ctx, d) {
    const r = regFor(ctx, d.id);
    need(r.amount > 0, "Enter the registration amount first");
    need(settingsOf(ctx.co.id).upi, ctx.limited ? "Ask the admin to add the company UPI ID (Profile → Payment QR)" : "Ask the admin to add the company UPI ID in Settings");
    need(r.pay_status !== "Paid", "Already paid");
    db.prepare("UPDATE regs SET pay_status='QR sent', qr_sent_at=?, updated=? WHERE id=?").run(now(), now(), r.id);
    regLog(ctx, r, `Payment QR (₹${r.amount.toLocaleString("en-IN")}) sent on WhatsApp`);
    return { msg: "Marked as QR sent" };
  },
  payMark(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    let r = regFor(ctx, d.id);
    if (!(r.amount > 0) && !d.undo && Math.round(+d.amount || 0) > 0) { // amount typed next to "Mark as paid"
      const amt = Math.round(+d.amount); need(amt <= 10000000, "Check the amount");
      db.prepare("UPDATE regs SET amount=?, updated=? WHERE id=?").run(amt, now(), r.id); r = regFor(ctx, d.id);
    }
    need(r.amount > 0, "Enter the amount received");
    const ref = str(d.ref, 60);
    if (d.undo) {
      need(r.pay_status === "Paid", "Not marked as paid");
      db.prepare("UPDATE regs SET pay_status=?, paid_at=NULL, paid_ref=NULL, paid_by=NULL, reg_done_at=NULL, updated=? WHERE id=?").run(r.qr_sent_at ? "QR sent" : "Not sent", now(), r.id);
      regLog(ctx, r, "Payment mark removed"); return { msg: "Payment mark removed" };
    }
    need(r.pay_status !== "Paid", "Already marked as paid");
    onbFinish(ctx, r);
    db.prepare("UPDATE regs SET pay_status='Paid', paid_at=?, paid_ref=?, paid_by=?, updated=? WHERE id=?").run(now(), ref || null, ctx.user.name, now(), r.id);
    regLog(ctx, r, `Payment received ₹${r.amount.toLocaleString("en-IN")}${ref ? " · Ref " + ref : ""}`);
    return { msg: "Marked as paid" };
  },
  regDone(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const r = regFor(ctx, d.id);
    need(r.pay_status === "Paid", "Mark the payment as received first");
    need(!r.reg_done_at, "Registration is already finished");
    db.prepare("UPDATE regs SET reg_done_at=?, updated=? WHERE id=?").run(now(), now(), r.id);
    regLog(ctx, r, "Registration finished"); return { msg: "Registration finished – now schedule the interview" };
  },
  ivSave(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const r = regFor(ctx, d.id);
    need(r.reg_done_at, "Finish the registration first");
    const at = +d.at || 0; need(at > 0, "Pick the interview date and time");
    const status = IV_STATUS.includes(d.status) ? d.status : "Scheduled";
    if (status === "Scheduled") need(at > now() - 60 * 60000, "The interview time must be in the future");
    const client = str(d.client, 100); // optional
    let phone = ""; // client WhatsApp and email are optional – only the date and time are needed
    if (str(d.phone)) { phone = mobileAny(d.phone); need(phone, "Check the client's WhatsApp number (include the country code for numbers outside India)"); }
    const email = str(d.email, 120); need(!email || isEmail(email), "Check the client's email");
    const link = str(d.link, 500); need(!link || /^https:\/\/\S+$/i.test(link), "The meeting link must start with https://");
    const old = r.iv_at ? `${r.iv_status} ${new Date(r.iv_at).toISOString()}` : "";
    db.prepare("UPDATE regs SET iv_at=?, iv_client=?, iv_phone=?, iv_email=?, iv_link=?, iv_status=?, iv_note=?, updated=? WHERE id=?")
      .run(at, client, phone || null, email || null, link || null, status, str(d.note, 500) || null, now(), r.id);
    const when = new Date(at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
    regLog(ctx, r, (old ? "Interview updated" : "Interview scheduled") + ` – ${status} · ${when} · ${client}`);
    return { msg: old ? "Interview updated" : "Interview scheduled" };
  },
  ivSent(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    const r = regFor(ctx, d.id); need(r.iv_link, "Add the meeting link first");
    if (d.to === "client") db.prepare("UPDATE regs SET iv_sent_at=?, updated=? WHERE id=?").run(now(), now(), r.id);
    regLog(ctx, r, `Meeting link sent on WhatsApp to ${d.to === "client" ? "the client" : "the candidate"}`);
    return { msg: "Marked as sent" };
  },

  // ---------- Apify account for "Find leads" (Google Maps search) ----------
  apifyToken(ctx, d) {
    role(ctx, "Admin");
    need(ctx.limited, "Find leads is only in the Crescora panel", 403);
    const t = str(d.token, 200);
    need(!t || /^[A-Za-z0-9_\-]{20,200}$/.test(t), "That doesn't look like an Apify API token (Apify → Settings → API & Integrations)");
    const m = J(ctx.co.meta, {}); if (t) m.apifyToken = t; else delete m.apifyToken;
    db.prepare("UPDATE companies SET meta=? WHERE id=?").run(JSON.stringify(m), ctx.co.id);
    return { msg: t ? "Apify token saved" : "Apify token removed" };
  },

  // ---------- one-page quotations (connected companies, e.g. Creacora) ----------
  quoteSave(ctx, d) {
    need(ctx.limited, "Quotations are in the connected company workspace", 403); role(ctx, "Admin", "Sales Manager");
    const q = d.q || {};
    const items = (Array.isArray(q.items) ? q.items : []).slice(0, 40).map(i => ({ d: str(i.d, 200), qty: Math.max(0, +i.qty || 0), rate: Math.max(0, +i.rate || 0) }))
      .filter(i => i.d || i.qty || i.rate);
    need(items.length, "Add at least one item");
    need(items.every(i => i.d), "Every item needs a description");
    const gst = [0, 5, 12, 18, 28].includes(+q.gst) ? +q.gst : 18;
    const disc = Math.max(0, +q.disc || 0);
    const sub = items.reduce((a, i) => a + i.qty * i.rate, 0);
    need(disc <= sub, "Discount is more than the subtotal");
    const total = Math.round(((sub - disc) * (1 + gst / 100)) * 100) / 100;
    let phone = ""; if (str(q.phone)) { phone = mobileAny(q.phone); need(phone, "Check the client's WhatsApp number"); }
    const clean = {
      from: { name: str(q.from?.name, 100) || ctx.co.name, addr: str(q.from?.addr, 300), gstin: str(q.from?.gstin, 20).toUpperCase(), phone: str(q.from?.phone, 30), email: str(q.from?.email, 120) },
      client: str(q.client, 100), company: str(q.company, 100), phone, email: str(q.email, 120), addr: str(q.addr, 300),
      date: isDate(q.date) ? q.date : ymd(new Date()), valid: isDate(q.valid) ? q.valid : "", subject: str(q.subject, 150),
      items, gst, disc, terms: str(q.terms, 1500),
    };
    const m = J(ctx.co.meta, {}); m.quoteFrom = clean.from; m.quoteTerms = clean.terms;
    db.prepare("UPDATE companies SET meta=? WHERE id=?").run(JSON.stringify(m), ctx.co.id);
    const ex = d.id ? db.prepare("SELECT * FROM quotes WHERE id=? AND co=?").get(str(d.id, 40), ctx.co.id) : null;
    if (ex) {
      db.prepare("UPDATE quotes SET client=?, phone=?, data=?, total=?, updated=?, token=COALESCE(token, ?) WHERE id=?").run(clean.client, phone, JSON.stringify(clean), total, now(), require("crypto").randomBytes(12).toString("hex"), ex.id);
      linkQuote(ctx, d.proj, ex.id, total); return { msg: `Quotation ${ex.num} saved`, id: ex.id };
    }
    const y = new Date().getFullYear(), cnt = db.prepare("SELECT COUNT(*) n FROM quotes WHERE co=? AND num LIKE ?").get(ctx.co.id, `Q-${y}-%`).n;
    const num = `Q-${y}-${String(cnt + 1).padStart(3, "0")}`;
    const id = insert("quotes", "Q", { co: ctx.co.id, num, client: clean.client, phone, data: JSON.stringify(clean), total, by_u: ctx.user.id, by_name: ctx.user.name, t: now(), updated: now(), token: require("crypto").randomBytes(12).toString("hex") });
    linkQuote(ctx, d.proj, id, total); return { msg: `Quotation ${num} saved`, id };
  },
  quoteDel(ctx, d) {
    need(ctx.limited, "Not available", 403); role(ctx, "Admin", "Sales Manager");
    const q = db.prepare("SELECT * FROM quotes WHERE id=? AND co=?").get(str(d.id, 40), ctx.co.id); need(q, "Quotation not found");
    db.prepare("DELETE FROM quotes WHERE id=?").run(q.id);
    return { msg: `Quotation ${q.num} deleted` };
  },
};

// Actions a guest (read-only viewer) may still run
const GUEST_OK = new Set(["heartbeat", "guestLeave"]);

function run(type, ctx, data, sess) {
  const fn = Object.prototype.hasOwnProperty.call(A, type) ? A[type] : null;
  need(fn, "Unknown action", 404);
  if (ctx.guest) need(GUEST_OK.has(type), "Read-only view", 403);
  need(ctx.role, "No access to this company", 403);
  // The main admin visiting a connected company can manage its logins, but not see or touch its leads
  if (ctx.limited && ctx.rootAdmin && ctx.user.co !== ctx.co.id) need(["heartbeat", "switchCompany", "addUser", "userReset", "userDeactivate", "profileSave", "passwordChange"].includes(type),
    `${ctx.co.name}'s leads are private to ${ctx.co.name}`, 403);
  // Connected companies: leads only
  if (ctx.limited) need(["heartbeat", "dailySave", "dailyCalls", "dailyDel", "leaveApply", "leaveDecide", "checkin", "checkout", "punchSeen", "callRequest", "callReqDone", "callSave", "addLead", "bulkImport", "assign", "leadUpdate", "addNote", "setEmail", "addUser", "userReset", "userDeactivate",
    "profileSave", "passwordChange", "pwDecide", "del", "restore", "purge", "logoutSeen", "leadEdit", "leadAgency", "agenciesSave", "statusesSave", "leadField", "listSave", "bulkAssign", "reqAccess", "guestEnter", "guestLeave", "switchCompany", "coPinSet", "quoteSave", "quoteDel", "apifyToken", "projStart", "projSave", "projStage", "projQr", "settingsSave", "regStart", "regSave", "paySent", "payMark", "regDone", "ivSave", "ivSent", "onbSave", "mtgSave", "mtgSent", "moneyAdd", "moneyDel", "trackSave", "trackDel", "ptrackSave", "ptrackDel", "tlinkList", "tlinkReset"].includes(type), "Not available in this workspace", 403);
  return fn(ctx, data || {}, sess);
}

module.exports = { P_STAGES, run, Fail, createUser, addLeadRow, pickWorker, STATUSES, SOURCES, statusesOf, listsOf };
