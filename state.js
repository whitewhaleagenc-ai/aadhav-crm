// Builds the data one signed-in person is allowed to see.
const { db, J, DEFAULT_SETTINGS } = require("./db");

const DAY = 86400000;
const OFFLINE_AFTER = 5 * 60 * 1000; // no heartbeat for 5 min = logged out on the live board

const mainCompany = () => db.prepare("SELECT * FROM companies WHERE is_main=1 LIMIT 1").get();
const company = id => db.prepare("SELECT * FROM companies WHERE id=?").get(id);
const userById = id => db.prepare("SELECT * FROM users WHERE id=?").get(id);

function letterLogo(name, color) {
  const ch = String(name || "?").trim().charAt(0).toUpperCase().replace(/[<&>"']/g, "") || "?";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="18" fill="${/^#[0-9a-f]{6}$/i.test(color) ? color : "#13306b"}"/><text x="32" y="42" font-family="Arial,sans-serif" font-size="30" font-weight="700" fill="#fff" text-anchor="middle">${ch}</text></svg>`;
  return "data:image/svg+xml," + encodeURIComponent(svg);
}
function brandOf(c, stats) {
  const b = { name: c.name, short: c.short || c.name, logo: c.logo || letterLogo(c.name, c.color || "#13306b"), color: c.color || "#13306b", main: !!c.is_main,
    copyLeads: !c.is_main && J(c.meta, {}).copyLeads !== false, hasPin: !c.is_main && !!J(c.meta, {}).pinHash };
  if (stats) Object.assign(b, stats);
  return b;
}

function publicUser(u) {
  let status = u.status || "off";
  if (status !== "off" && status !== "break" && (!u.last_seen || Date.now() - u.last_seen > OFFLINE_AFTER)) status = "off";
  return { id: u.id, name: u.name, role: u.role, emp: u.emp || "", desig: u.desig || "", phone: u.phone || "", email: u.email || "", joined: u.joined || "", status, active: !!u.active };
}

// What the session is: who, which company they are looking at, and their role there
function context(sess) {
  const user = userById(sess.uid);
  if (!user || !user.active) return null;
  const home = company(user.co);
  const main = mainCompany();
  const rootAdmin = !!(home && home.is_main && user.role === "Admin");
  let co = sess.co && rootAdmin ? company(sess.co) : home;
  if (!co) co = home;
  const role = co.id === user.co ? user.role : (rootAdmin ? "Admin" : null);
  return { user, home, main, co, role, rootAdmin, limited: !co.is_main, guest: null }; // shared "guest" viewing between companies is switched off
}

function leadRows(coId, workerId) {
  const leads = workerId
    ? db.prepare("SELECT * FROM leads WHERE co=? AND assigned=? ORDER BY created DESC").all(coId, workerId)
    : db.prepare("SELECT * FROM leads WHERE co=? ORDER BY created DESC").all(coId);
  if (!leads.length) return [];
  const notes = db.prepare(`SELECT n,lead,by_u,text,t FROM notes WHERE co=? ORDER BY t`).all(coId);
  const byLead = {};
  for (const n of notes) (byLead[n.lead] = byLead[n.lead] || []).push({ n: n.n, t: n.t, by: n.by_u, text: n.text });
  return leads.map(l => ({
    id: l.id, name: l.name, phone: l.phone || "", email: l.email || "", city: l.city || "—", source: l.source || "Manual",
    camp: l.camp || undefined, answers: J(l.answers, undefined), status: l.status, assigned: l.assigned, follow: l.follow || null,
    created: l.created, notes: byLead[l.id] || [], agency: l.agency || "", iv: l.iv || "", cv: l.cv || "", cvEmp: l.cv_emp || "",
  }));
}

// Password change requests: admins see all, managers see workers' (and their own), others only their own
function pwReqs(coId, ctx) {
  const rows = db.prepare(`SELECT p.id, p.u, p.status, p.t, p.at, p.by_name, u.name, u.role FROM pwreq p JOIN users u ON u.id=p.u
    WHERE p.co=? AND p.status<>'Cancelled' ORDER BY p.t DESC LIMIT 200`).all(coId);
  const r = ctx && ctx.role, me = ctx && ctx.user && ctx.user.id;
  return rows.filter(x => r === "Admin" || x.u === me || (r === "Sales Manager" && x.role === "Sales Worker"))
    .map(x => ({ id: x.id, u: x.u, name: x.name, role: x.role, status: x.status, t: x.t, at: x.at, byName: x.by_name }));
}
// Logouts from the phone app (last 30 days): admin sees all, manager sees workers'
function logoutsFor(coId, ctx) {
  const r = ctx && ctx.role; if (r !== "Admin" && r !== "Sales Manager") return [];
  return db.prepare(`SELECT o.*, u.name, u.role FROM logouts o JOIN users u ON u.id=o.u WHERE o.co=? AND o.t>=? ORDER BY o.t DESC LIMIT 500`)
    .all(coId, Date.now() - 30 * DAY).filter(x => r === "Admin" || x.role === "Sales Worker")
    .map(x => ({ id: x.id, u: x.u, name: x.name, reason: x.reason || "", t: x.t, seen: !!x.seen_at, seenBy: x.seen_name || "", seenAt: x.seen_at || null }));
}
// Check-in / out switches (last 30 days): admin sees managers' and workers', manager sees workers'
function punchesFor(coId, ctx) {
  const r = ctx && ctx.role; if (r !== "Admin" && r !== "Sales Manager") return [];
  return db.prepare(`SELECT p.*, u.name, u.role FROM punches p JOIN users u ON u.id=p.u WHERE p.co=? AND p.t>=? ORDER BY p.t DESC LIMIT 1000`)
    .all(coId, Date.now() - 30 * DAY).filter(x => x.u !== ctx.user.id && (r === "Admin" || x.role === "Sales Worker"))
    .map(x => ({ id: x.id, u: x.u, name: x.name, role: x.role, type: x.type, t: x.t, seen: !!x.seen_at, seenBy: x.seen_name || "" }));
}
// Daily update sheet (connected companies): admin sees all, manager own and workers', worker own
function dailyRows(coId, ctx) {
  const r = ctx && ctx.role, me = ctx && ctx.user && ctx.user.id; if (!me) return [];
  return db.prepare(`SELECT d.*, u.name, u.role FROM daily d LEFT JOIN users u ON u.id=d.u WHERE d.co=? ${r === "Sales Worker" ? "AND d.u=?" : ""} ORDER BY d.d DESC, d.n DESC LIMIT 5000`)
    .all(...(r === "Sales Worker" ? [coId, me] : [coId])).filter(x => r === "Admin" || x.u === me || (r === "Sales Manager" && x.role === "Sales Worker"))
    .map(x => ({ id: x.id, u: x.u, name: x.name || "", d: x.d, lead: x.lead || "", client: x.client || "", phone: x.phone || "", work: x.work || "", text: x.text || "", next: x.next_d || "", t: x.t, updated: x.updated, by: x.by_name || "" }));
}
// Registrations after a lead is converted (payment, interview)
function regsFor(coId, workerId) {
  return db.prepare(`SELECT r.* FROM regs r JOIN leads l ON l.id=r.lead AND l.co=r.co WHERE r.co=? ${workerId ? "AND l.assigned=?" : ""} ORDER BY r.updated DESC`)
    .all(...[coId, workerId].filter(Boolean)).map(r => ({
      id: r.id, lead: r.lead, job: r.job || "", country: r.country || "", amount: r.amount || 0, pay: r.pay_status, token: r.pay_token,
      qrAt: r.qr_sent_at, paidAt: r.paid_at, paidRef: r.paid_ref || "", paidBy: r.paid_by || "", doneAt: r.reg_done_at,
      iv: r.iv_at ? { at: r.iv_at, client: r.iv_client || "", phone: r.iv_phone || "", email: r.iv_email || "", link: r.iv_link || "", status: r.iv_status || "Scheduled", note: r.iv_note || "", sentAt: r.iv_sent_at } : null,
      onb: J(r.onb, { items: [], doneAt: null, by: "", note: "" }), log: J(r.log, []), created: r.created, updated: r.updated,
    }));
}
function dataFor(coId, ctx, opts = {}) {
  const c = company(coId);
  const since = Date.now() - 70 * DAY;
  const workerOnly = opts.workerId || null;
  const users = db.prepare("SELECT * FROM users WHERE co=? AND active=1 ORDER BY n").all(coId).map(publicUser);
  const calls = db.prepare(`SELECT * FROM calls WHERE co=? AND t>=? ${workerOnly ? "AND worker=?" : ""} ORDER BY t`)
    .all(...[coId, since, workerOnly].filter(x => x !== null))
    .map(x => ({ id: x.id, lead: x.lead, worker: x.worker, t: x.t, dur: x.dur, status: x.status, rec: !!x.rec }));
  // Every call ever saved, per person (the list above holds only the last 70 days)
  const callTotals = Object.fromEntries(db.prepare(`SELECT worker, COUNT(*) n FROM calls WHERE co=? ${workerOnly ? "AND worker=?" : ""} GROUP BY worker`).all(...[coId, workerOnly].filter(Boolean)).map(x => [x.worker, x.n]));
  const log = db.prepare(`SELECT * FROM events WHERE co=? AND t>=? ${workerOnly ? "AND u=?" : ""} ORDER BY t`)
    .all(...[coId, since, workerOnly].filter(x => x !== null))
    .map(e => ({ u: e.u, type: e.type, t: e.t, end: e.end_t || undefined, key: e.key || undefined, reason: e.reason || undefined, open: !!e.open }));
  const leaves = db.prepare(`SELECT * FROM leaves WHERE co=? ${workerOnly ? "AND u=?" : ""} ORDER BY t DESC`)
    .all(...[coId, workerOnly].filter(x => x !== null))
    .map(x => ({ id: x.id, u: x.u, type: x.type, from: x.from_d, to: x.to_d, reason: x.reason, status: x.status, by: x.by_u || undefined, remark: x.remark || undefined, t: x.t }));
  const holidays = db.prepare("SELECT d, name AS n FROM holidays WHERE co=? ORDER BY d").all(coId);
  const campaigns = db.prepare("SELECT id,name,form,platform,status,spend,rule,start FROM campaigns WHERE co=? ORDER BY n").all(coId);
  const m = J(c.meta, {});
  const meta = { connected: !!m.connected, page: m.page || "", ig: m.ig || "", ad: m.ad || "", pageId: m.pageId || "", since: m.since || "", last: m.last || null, hasToken: !!m.token };
  return {
    users, leads: leadRows(coId, workerOnly), calls, callTotals, log, leaves, holidays, campaigns, meta, pwreqs: pwReqs(coId, ctx),
    logouts: opts.workerId ? [] : logoutsFor(coId, ctx),
    punches: opts.workerId ? [] : punchesFor(coId, ctx),
    trash: ctx && ctx.role === "Admin" && !opts.workerId ? db.prepare("SELECT id,kind,label,by_name,t FROM trash WHERE co=? ORDER BY t DESC LIMIT 500").all(coId)
      .map(x => ({ id: x.id, kind: x.kind, label: x.label, byName: x.by_name, t: x.t })) : [],
    regs: regsFor(coId, workerOnly),
    daily: c.is_main ? [] : dailyRows(coId, ctx),
    files: db.prepare(`SELECT f.id,f.lead,f.name,f.mime,f.size,f.by_u,f.t FROM files f JOIN leads l ON l.id=f.lead AND l.co=f.co WHERE f.co=? ${workerOnly ? "AND l.assigned=?" : ""} ORDER BY f.t DESC LIMIT 3000`).all(...(workerOnly ? [coId, workerOnly] : [coId])).map(f => ({ id: f.id, lead: f.lead, name: f.name, mime: f.mime, size: f.size, by: f.by_u, t: f.t })),
    meetings: db.prepare(`SELECT m.* FROM meetings m JOIN leads l ON l.id=m.lead AND l.co=m.co WHERE m.co=? ${workerOnly ? "AND l.assigned=?" : ""} ORDER BY m.at DESC LIMIT 1000`).all(...(workerOnly ? [coId, workerOnly] : [coId]))
      .map(m => ({ id: m.id, reg: m.reg, lead: m.lead, at: m.at, mode: m.mode || "", link: m.link || "", place: m.place || "", note: m.note || "", status: m.status, sentAt: m.sent_at, byName: m.by_name || "", created: m.created })),
    projects: !c.is_main ? db.prepare(`SELECT p.id,p.lead,p.stage,p.total,p.advance,p.adv_paid_at,p.bal_paid_at,p.qr_sent_at,p.quote,p.pay_token,p.log,p.updated FROM projects p JOIN leads l ON l.id=p.lead AND l.co=p.co WHERE p.co=? ${workerOnly ? "AND l.assigned=?" : ""} ORDER BY p.updated DESC`).all(...(workerOnly ? [coId, workerOnly] : [coId])).map(p => ({ ...p, log: JSON.parse(p.log || "[]") })) : [],
    quotes: !c.is_main && ctx && (ctx.role === "Admin" || ctx.role === "Sales Manager") ? db.prepare("SELECT * FROM quotes WHERE co=? ORDER BY t DESC LIMIT 500").all(coId)
      .map(q => ({ id: q.id, num: q.num, token: q.token || "", client: q.client, phone: q.phone || "", total: q.total, byName: q.by_name, t: q.t, updated: q.updated, q: J(q.data, {}) })) : [],
    finds: !c.is_main && ctx && (ctx.role === "Admin" || ctx.role === "Sales Manager") ? db.prepare("SELECT * FROM finds WHERE co=? ORDER BY t DESC LIMIT 30").all(coId).map(require("./finds").row) : [],
    apify: { own: !!m.apifyToken, last4: m.apifyToken ? String(m.apifyToken).slice(-4) : "", any: !c.is_main && !!m.apifyToken },
    quoteFrom: !c.is_main ? (m.quoteFrom || null) : null, quoteTerms: !c.is_main ? (m.quoteTerms || "") : "",
    settings: { ...DEFAULT_SETTINGS, ...J(c.settings, {}) },
    statuses: require("./actions").statusesOf(coId),
    ...require("./actions").listsOf(coId),
    storage: require("./storage").label(),
  };
}

function buildState(sess) {
  const ctx = context(sess);
  if (!ctx) return null;
  const { user, main, co, role, rootAdmin } = ctx;

  // Guest = person from a connected company viewing the main panel, read-only
  if (ctx.guest && false) {
    const r = db.prepare("SELECT * FROM access WHERE id=?").get(ctx.guest);
    if (r && r.status === "Approved" && r.uid === user.id) {
      const S = dataFor(main.id, ctx);
      S.access = []; S.pwreqs = []; S.trash = []; S.logouts = []; S.punches = []; S.regs = []; S.meetings = []; S.files = []; S.projects = []; S.finds = []; S.me = "guest";
      return {
        S, co: main.id, main: main.id, rootAdmin: false, brands: { [main.id]: brandOf(main) },
        guest: { name: user.name, coName: ctx.home.name, by: r.by_name || "", rid: r.id },
      };
    }
  }

  const S = dataFor(co.id, ctx, { workerId: role === "Sales Worker" ? user.id : null });
  // Leads are private to each company: the main admin visiting a connected company sees its team, not its leads
  if (ctx.limited && ctx.rootAdmin && user.co !== co.id) { S.leads = []; S.calls = []; S.callTotals = {}; S.daily = []; S.quotes = []; S.finds = []; S.regs = []; S.meetings = []; S.files = []; S.projects = []; S.trash = []; S.private = true; }
  if (role === "Sales Worker") {
    // workers see their team mates' names for history, but nothing else about them
    S.users = db.prepare("SELECT * FROM users WHERE co=? AND active=1").all(co.id).map(publicUser);
  }
  if (co.id !== user.co) S.users.push({ ...publicUser(user), role: "Admin", desig: "Main admin (visiting)" });
  S.me = user.id;

  // Access requests (main company admin and managers decide)
  if (co.is_main && (role === "Admin" || role === "Sales Manager")) {
    S.access = db.prepare("SELECT * FROM access ORDER BY t DESC").all().map(a => ({
      id: a.id, co: a.from_co, coName: (company(a.from_co) || {}).name || "", uid: a.uid, name: a.name, role: a.role,
      reason: a.reason, status: a.status, by: a.by_u, byName: a.by_name, remark: a.remark, t: a.t,
    }));
  } else S.access = [];
  let myAccess = null;
  if (!co.is_main) {
    const a = db.prepare("SELECT * FROM access WHERE uid=? ORDER BY t DESC LIMIT 1").get(user.id);
    if (a) myAccess = { id: a.id, status: a.status, byName: a.by_name, remark: a.remark, t: a.t };
  }

  // Companies the person can see
  const brands = {};
  const all = rootAdmin ? db.prepare("SELECT * FROM companies ORDER BY is_main DESC, created").all() : [main, co].filter(Boolean);
  for (const c of all) {
    const stats = rootAdmin ? {
      users: db.prepare("SELECT COUNT(*) n FROM users WHERE co=? AND active=1").get(c.id).n,
      leads: c.is_main ? db.prepare("SELECT COUNT(*) n FROM leads WHERE co=?").get(c.id).n : null,
      admin: (db.prepare("SELECT name FROM users WHERE co=? AND role='Admin' AND active=1 ORDER BY n LIMIT 1").get(c.id) || {}).name || "—",
    } : null;
    brands[c.id] = brandOf(c, stats);
  }
  return { S, co: co.id, main: main.id, rootAdmin, brands, myAccess, guest: null, home: user.co };
}

module.exports = { dailyRows, buildState, context, company, mainCompany, userById, DAY, brandOf };
