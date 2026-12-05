// Every change from the dashboard or the worker app comes through here.
// Each action checks who is asking and whether they are allowed.
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");
const { db, J, ph10, insert, DEFAULT_SETTINGS } = require("./db");
const { company } = require("./state");

const STATUSES = ["New", "Interested", "Call back", "Busy", "Not reachable", "Not interested", "Converted"];
const SOURCES = ["WhatsApp", "Facebook", "Instagram", "Walk-in", "Phone call", "Referral", "Website", "Manual"];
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
// Follow-up is needed for every status except a closed lead
const CLOSED = ["Converted", "Not interested"];
function followFor(status, f) {
  if (CLOSED.includes(status)) return null;
  const fu = +f || 0;
  need(fu, "Pick the next follow-up date and time");
  need(fu > Date.now() - 5 * 60000, "The next follow-up must be in the future");
  return fu;
}

function settingsOf(coId) { return { ...DEFAULT_SETTINGS, ...J(company(coId).settings, {}) }; }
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
  return { id };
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

const A = {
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
  checkin(ctx) {
    mainOnly(ctx); role(ctx, "Sales Worker", "Sales Manager");
    need(!db.prepare("SELECT 1 FROM events WHERE u=? AND type='checkin' AND t>=?").get(ctx.user.id, todayStart()), "Already checked in today");
    event(ctx, "checkin"); return { msg: "Checked in" };
  },
  checkout(ctx) {
    mainOnly(ctx); role(ctx, "Sales Worker", "Sales Manager");
    need(db.prepare("SELECT 1 FROM events WHERE u=? AND type='checkin' AND t>=?").get(ctx.user.id, todayStart()), "Check in first");
    need(!db.prepare("SELECT 1 FROM events WHERE u=? AND type='checkout' AND t>=?").get(ctx.user.id, todayStart()), "Already checked out today");
    event(ctx, "checkout"); return { msg: "Checked out" };
  },

  // ---------- leads ----------
  addLead(ctx, d) {
    role(ctx, "Admin", "Sales Manager");
    need(str(d.name), "Enter a name");
    const phone = mobile(d.phone); need(phone, PHONE_MSG);
    need(!d.email || isEmail(str(d.email)), "Check the email address");
    const st = ["New", "Interested", "Call back"].includes(d.status) ? d.status : "New";
    const fu = st === "New" ? (+d.follow || null) : followFor(st, d.follow);
    const camp = d.camp ? str(d.camp, 20) : null;
    if (camp) need(db.prepare("SELECT id FROM campaigns WHERE id=? AND co=?").get(camp, ctx.co.id), "Pick a valid campaign");
    const assigned = d.assigned ? workerIn(ctx.co.id, d.assigned).id : pickWorker(ctx.co.id, "rr");
    const r = addLeadRow(ctx.co.id, { name: d.name, phone, email: d.email, city: d.city, source: d.source, camp, assigned });
    if (r.skipped) throw new Fail(r.skipped === "Missing 10-digit phone" ? "Enter a 10-digit phone number" : "This number is already in the CRM: " + r.skipped.replace("Duplicate – already ", ""));
    if (st !== "New") db.prepare("UPDATE leads SET status=?, follow=? WHERE id=?").run(st, fu, r.id);
    const parts = [str(d.req, 300) && "Requirement: " + str(d.req, 300), str(d.note, 2000)].filter(Boolean);
    note(ctx, r.id, "Added manually by " + ctx.user.name + (parts.length ? " – " + parts.join(" · ") : ""));
    const w = assigned && db.prepare("SELECT name FROM users WHERE id=?").get(assigned);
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
  leadUpdate(ctx, d) {
    const l = leadFor(ctx, d.lead);
    need(STATUSES.includes(d.status), "Pick a status");
    const text = str(d.note, 2000); need(text, "Add a note – it is required");
    const fu = followFor(d.status, d.follow);
    db.prepare("UPDATE leads SET status=?, follow=? WHERE id=?").run(d.status, fu, l.id);
    note(ctx, l.id, text); return { msg: "Lead updated" };
  },
  addNote(ctx, d) { const l = leadFor(ctx, d.lead); need(str(d.text), "Write a note first"); note(ctx, l.id, d.text); return { msg: "Note saved" }; },
  setEmail(ctx, d) {
    const l = leadFor(ctx, d.lead), e = str(d.email, 120);
    need(!e || isEmail(e), "Check the email address");
    db.prepare("UPDATE leads SET email=? WHERE id=?").run(e, l.id); return { msg: "Email saved" };
  },

  // ---------- calls ----------
  callStart(ctx, d) { mainOnly(ctx); role(ctx, "Sales Worker"); leadFor(ctx, d.lead); setStatus(ctx.user.id, "call"); return { quiet: true }; },
  callSave(ctx, d) {
    mainOnly(ctx); role(ctx, "Sales Worker");
    const l = leadFor(ctx, d.lead);
    need(STATUSES.includes(d.status) && d.status !== "New", "Pick a status");
    const text = str(d.note, 2000); need(text, "Add a note – it is required");
    const fu = followFor(d.status, d.follow);
    const dur = Math.max(0, Math.min(6 * 3600, Math.round(+d.dur || 0)));
    const id = insert("calls", "C", { co: ctx.co.id, lead: l.id, worker: ctx.user.id, t: +d.t0 || now(), dur, status: d.status, rec: 0 });
    db.prepare("UPDATE leads SET status=?, follow=? WHERE id=?").run(d.status, fu, l.id);
    note(ctx, l.id, text); setStatus(ctx.user.id, "online");
    return { msg: "Call saved", callId: id };
  },

  // ---------- leave ----------
  leaveApply(ctx, d) {
    mainOnly(ctx); role(ctx, "Sales Worker", "Sales Manager");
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
    mainOnly(ctx); role(ctx, "Admin", "Sales Manager");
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
  holidayDel(ctx, d) { mainOnly(ctx); role(ctx, "Admin"); db.prepare("DELETE FROM holidays WHERE co=? AND d=?").run(ctx.co.id, str(d.d, 10)); return { msg: "Holiday removed" }; },
  settingsSave(ctx, d) {
    mainOnly(ctx); role(ctx, "Admin");
    const s = settingsOf(ctx.co.id);
    const n = (v, min, max, def) => { v = Math.round(+v); return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : def; };
    s.idle = n(d.idle, 1, 240, s.idle); s.target = n(d.target, 1, 1000, s.target); s.casual = n(d.casual, 0, 365, s.casual); s.sick = n(d.sick, 0, 365, s.sick);
    if (/^\d{2}:\d{2}$/.test(d.late || "")) s.late = d.late;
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
    db.prepare("DELETE FROM sessions WHERE uid=?").run(u.id);
    const nl = db.prepare("SELECT COUNT(*) n FROM leads WHERE co=? AND assigned=?").get(ctx.co.id, u.id).n;
    return { msg: `${u.name} removed${nl ? ` – reassign their ${nl} lead(s)` : ""}` };
  },
  profileSave(ctx, d) {
    const p = mobile(d.phone), e = str(d.email, 120).toLowerCase();
    need(p, PHONE_MSG); need(isEmail(e), "Check the email address");
    const taken = loginTaken(p, e, ctx.user.id); need(!taken, taken);
    db.prepare("UPDATE users SET phone=?, phone10=?, email=? WHERE id=?").run(p, ph10(p), e, ctx.user.id); return { msg: "Profile updated" };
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
    need(company(str(d.co, 40)), "Company not found");
    db.prepare("UPDATE sessions SET co=? WHERE token=?").run(d.co, sess.token); return { msg: "Switched to " + company(d.co).name };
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
    const r = db.prepare("SELECT * FROM access WHERE uid=? AND status='Approved' ORDER BY t DESC LIMIT 1").get(ctx.user.id);
    need(r, "Access is not approved");
    db.prepare("UPDATE sessions SET guest=? WHERE token=?").run(r.id, sess.token); return { msg: "Viewing Aadhav main panel (read-only)" };
  },
  guestLeave(ctx, d, sess) { db.prepare("UPDATE sessions SET guest=NULL WHERE token=?").run(sess.token); return { quiet: true }; },
};

// Actions a guest (read-only viewer) may still run
const GUEST_OK = new Set(["heartbeat", "guestLeave"]);

function run(type, ctx, data, sess) {
  const fn = Object.prototype.hasOwnProperty.call(A, type) ? A[type] : null;
  need(fn, "Unknown action", 404);
  if (ctx.guest) need(GUEST_OK.has(type), "Read-only view", 403);
  need(ctx.role, "No access to this company", 403);
  // Connected companies: leads only
  if (ctx.limited) need(["heartbeat", "addLead", "bulkImport", "assign", "leadUpdate", "addNote", "setEmail", "addUser", "userReset", "userDeactivate",
    "profileSave", "passwordChange", "pwDecide", "reqAccess", "guestEnter", "guestLeave", "switchCompany"].includes(type), "Not available in this workspace", 403);
  return fn(ctx, data || {}, sess);
}

module.exports = { run, Fail, createUser, addLeadRow, pickWorker, STATUSES, SOURCES };
