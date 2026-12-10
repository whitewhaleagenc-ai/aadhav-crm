// Tracker: daily activity, leads, payments, money in/out and profit for one company, for a date range (India time).
const { db } = require("./db");
const IST = 5.5 * 3600e3;
const dayKey = t => new Date(t + IST).toISOString().slice(0, 10);
const dayStart = d => Date.parse(d + "T00:00:00Z") - IST;
const okDay = d => /^\d{4}-\d{2}-\d{2}$/.test(d || "") && !isNaN(Date.parse(d));
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

function allowed(ctx) {
  if (!ctx || ctx.guest || !["Admin", "Sales Manager"].includes(ctx.role)) return false;
  if (ctx.limited && ctx.rootAdmin && ctx.user.co !== ctx.co.id) return false; // the other company's figures stay private
  return true;
}

function range(q) {
  const today = dayKey(Date.now());
  let from = okDay(q.from) ? q.from : today, to = okDay(q.to) ? q.to : from;
  if (from > to) [from, to] = [to, from];
  const days = [];
  for (let t = dayStart(from); dayKey(t) <= to && days.length < 400; t += 86400e3) days.push(dayKey(t));
  return { from, to: days[days.length - 1], days, t0: dayStart(from), t1: dayStart(days[days.length - 1]) + 86400e3 };
}

function build(ctx, q) {
  const co = ctx.co.id, r = range(q), { t0, t1 } = r;
  const users = db.prepare("SELECT id,name,role FROM users WHERE co=?").all(co), uname = id => (users.find(u => u.id === id) || {}).name || "—";
  const leadsAll = db.prepare("SELECT id,name,phone,source,status,assigned,created FROM leads WHERE co=?").all(co), lById = Object.fromEntries(leadsAll.map(l => [l.id, l]));
  const leads = leadsAll.filter(l => l.created >= t0 && l.created < t1).sort((a, b) => a.created - b.created);
  const calls = db.prepare("SELECT lead,worker,t,dur,status FROM calls WHERE co=? AND t>=? AND t<?").all(co, t0, t1);
  const regs = db.prepare("SELECT * FROM regs WHERE co=?").all(co);
  const inR = t => t && t >= t0 && t < t1;
  const conv = regs.filter(x => inR(x.created));
  const paid = regs.filter(x => x.pay_status === "Paid" && inR(x.paid_at)).sort((a, b) => a.paid_at - b.paid_at);
  const onb = regs.filter(x => inR(J(x.onb, {}).doneAt));
  const regDone = regs.filter(x => inR(x.reg_done_at));
  const ivs = regs.filter(x => inR(x.iv_at));
  const mtgs = db.prepare("SELECT * FROM meetings WHERE co=? AND at>=? AND at<?").all(co, t0, t1);
  const money = db.prepare("SELECT * FROM money WHERE co=? AND d>=? AND d<=? ORDER BY d, t").all(co, r.from, r.to);
  const logins = db.prepare("SELECT u,t FROM events WHERE co=? AND type='login' AND t>=? AND t<?").all(co, t0, t1);

  const day = Object.fromEntries(r.days.map(d => [d, { date: d, newLeads: 0, calls: 0, connected: 0, talk: 0, converted: 0, onboarded: 0, paidCount: 0, income: 0, otherIncome: 0, expense: 0, regDone: 0, interviews: 0, meetings: 0, profit: 0 }]));
  const add = (t, k, v = 1) => { const x = day[dayKey(t)]; if (x) x[k] += v; };
  leads.forEach(l => add(l.created, "newLeads"));
  calls.forEach(c => { add(c.t, "calls"); if (c.dur > 0) { add(c.t, "connected"); add(c.t, "talk", c.dur); } });
  conv.forEach(x => add(x.created, "converted"));
  onb.forEach(x => add(J(x.onb, {}).doneAt, "onboarded"));
  paid.forEach(x => { add(x.paid_at, "paidCount"); add(x.paid_at, "income", x.amount || 0); });
  regDone.forEach(x => add(x.reg_done_at, "regDone"));
  ivs.forEach(x => add(x.iv_at, "interviews"));
  mtgs.forEach(m => add(m.at, "meetings"));
  money.forEach(m => { const x = day[m.d]; if (x) x[m.kind === "Income" ? "otherIncome" : "expense"] += m.amount; });
  const daily = r.days.map(d => { const x = day[d]; x.profit = x.income + x.otherIncome - x.expense; return x; });
  const sum = k => daily.reduce((a, x) => a + x[k], 0);
  const totals = Object.fromEntries(Object.keys(daily[0]).filter(k => k !== "date").map(k => [k, sum(k)]));

  const sources = {}; leads.forEach(l => { const s = l.source || "Other"; sources[s] = (sources[s] || 0) + 1; });
  const workers = users.filter(u => u.role !== "Admin").map(u => {
    const mc = calls.filter(c => c.worker === u.id), mine = x => (lById[x.lead] || {}).assigned === u.id;
    const fl = logins.filter(e => e.u === u.id).map(e => e.t);
    return { id: u.id, name: u.name, role: u.role, newLeads: leads.filter(l => l.assigned === u.id).length, calls: mc.length, connected: mc.filter(c => c.dur > 0).length,
      talk: mc.reduce((a, c) => a + (c.dur || 0), 0), converted: conv.filter(mine).length, paidCount: paid.filter(mine).length, income: paid.filter(mine).reduce((a, x) => a + (x.amount || 0), 0),
      meetings: mtgs.filter(mine).length, firstLogin: fl.length ? Math.min(...fl) : null, activeDays: new Set(fl.map(dayKey)).size };
  });
  const lname = id => (lById[id] || {}).name || "—";
  return {
    co: ctx.co.name, from: r.from, to: r.to, days: r.days.length, daily, totals, sources, workers,
    leads: leads.map(l => ({ date: dayKey(l.created), t: l.created, name: l.name, phone: l.phone, source: l.source || "Other", status: l.status, worker: uname(l.assigned) })),
    payments: paid.map(x => ({ date: dayKey(x.paid_at), t: x.paid_at, name: lname(x.lead), job: x.job || "", amount: x.amount || 0, ref: x.paid_ref || "", by: x.paid_by || "", worker: uname((lById[x.lead] || {}).assigned) })),
    money: money.map(m => ({ id: m.id, date: m.d, kind: m.kind, cat: m.cat, amount: m.amount, note: m.note || "", by: m.by_name || "" })),
    activity: [...calls.map(c => ({ t: c.t, who: uname(c.worker), what: `Call – ${lname(c.lead)}${c.dur > 0 ? ` (${Math.round(c.dur / 60)}m)` : " (not connected)"}` })),
      ...conv.map(x => ({ t: x.created, who: uname((lById[x.lead] || {}).assigned), what: `Converted – ${lname(x.lead)}` })),
      ...paid.map(x => ({ t: x.paid_at, who: x.paid_by || "", what: `Payment ₹${(x.amount || 0).toLocaleString("en-IN")} – ${lname(x.lead)}` })),
      ...mtgs.map(m => ({ t: m.at, who: m.by_name || "", what: `Meeting (${m.mode}, ${m.status}) – ${lname(m.lead)}` })),
      ...logins.map(e => ({ t: e.t, who: uname(e.u), what: "Logged in" }))].sort((a, b) => b.t - a.t).slice(0, 1500)
  };
}

// ---------- Excel workbook (real formulas, so totals and profit recalculate in Excel) ----------
async function xlsx(rep) {
  const ExcelJS = require("exceljs");
  const wb = new ExcelJS.Workbook(); wb.creator = rep.co; wb.created = new Date();
  const H = { font: { bold: true, color: { argb: "FFFFFFFF" } }, fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } }, alignment: { vertical: "middle" } };
  const RS = '"₹"#,##0;[Red]-"₹"#,##0';
  const sheet = (name, cols, rows) => {
    const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = cols.map(([header, key, width, fmt]) => ({ header, key, width: width || 14, style: fmt ? { numFmt: fmt } : {} }));
    ws.getRow(1).eachCell(c => Object.assign(c, { style: { ...c.style, ...H } })); ws.getRow(1).height = 22;
    rows.forEach(x => ws.addRow(x)); ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
    return ws;
  };
  const col = n => String.fromCharCode(64 + n);
  const totalRow = (ws, labelCol, sumCols) => {
    const last = ws.rowCount, r = ws.addRow([]); r.getCell(labelCol).value = "TOTAL";
    sumCols.forEach(c => { r.getCell(c).value = last > 1 ? { formula: `SUM(${col(c)}2:${col(c)}${last})` } : 0; });
    r.font = { bold: true }; r.eachCell(c => { c.border = { top: { style: "thin" } }; });
    return r.number;
  };

  // Summary pulls its numbers from the Daily report totals
  const dt = rep.daily.length + 2; // the TOTAL row of the Daily report
  const s = wb.addWorksheet("Summary", { views: [{ showGridLines: false }] }); s.columns = [{ width: 30 }, { width: 22 }];
  s.addRow([`${rep.co} – report`]).font = { bold: true, size: 15 };
  s.addRow([`From ${rep.from} to ${rep.to} (${rep.days} day${rep.days > 1 ? "s" : ""})`]).font = { color: { argb: "FF6B7280" } }; s.addRow([]);
  const ref = c => ({ formula: `'Daily report'!${c}${dt}` });
  [["New leads", ref("B")], ["Calls made", ref("C")], ["Calls connected", ref("D")], ["Talk time (minutes)", ref("E")], ["Converted", ref("F")], ["Onboarding finished", ref("G")],
    ["Payments received", ref("H")], ["Interviews", ref("M")], ["Meetings", ref("N")]].forEach(([k, v]) => s.addRow([k, v]));
  s.addRow([]);
  const money0 = s.rowCount + 1;
  [["Registration income", ref("I")], ["Other income", ref("J")], ["Expenses", ref("K")]].forEach(([k, v]) => { const r = s.addRow([k, v]); r.getCell(2).numFmt = RS; });
  const pr = s.addRow(["PROFIT", { formula: `B${money0}+B${money0 + 1}-B${money0 + 2}` }]); pr.font = { bold: true, size: 13 }; pr.getCell(2).numFmt = RS;
  pr.getCell(2).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8F5E9" } };
  s.addRow([]); s.addRow(["Leads by source"]).font = { bold: true };
  Object.entries(rep.sources).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => s.addRow([k, v]));

  // Daily report: profit is a formula = income + other income − expenses
  const d = sheet("Daily report", [["Date", "date", 12], ["New leads", "newLeads", 11], ["Calls", "calls", 9], ["Connected", "connected", 11], ["Talk (min)", "talkMin", 11, "0"],
    ["Converted", "converted", 11], ["Onboarded", "onboarded", 11], ["Payments", "paidCount", 10], ["Registration income", "income", 18, RS], ["Other income", "otherIncome", 14, RS],
    ["Expenses", "expense", 13, RS], ["Profit", "profit", 14, RS], ["Interviews", "interviews", 11], ["Meetings", "meetings", 10]],
    rep.daily.map(x => ({ ...x, talkMin: Math.round(x.talk / 60), profit: 0 })));
  for (let i = 2; i <= d.rowCount; i++) d.getCell("L" + i).value = { formula: `I${i}+J${i}-K${i}` };
  totalRow(d, 1, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);

  const w = sheet("Workers", [["Name", "name", 20], ["Role", "role", 14], ["New leads", "newLeads", 11], ["Calls", "calls", 9], ["Connected", "connected", 11], ["Talk (min)", "talkMin", 11],
    ["Converted", "converted", 11], ["Payments", "paidCount", 10], ["Income", "income", 14, RS], ["Meetings", "meetings", 10], ["Days active", "activeDays", 11]],
    rep.workers.map(x => ({ ...x, talkMin: Math.round(x.talk / 60) })));
  totalRow(w, 1, [3, 4, 5, 6, 7, 8, 9, 10]);
  const p = sheet("Payments", [["Date", "date", 12], ["Candidate", "name", 22], ["Job", "job", 18], ["Amount", "amount", 14, RS], ["Reference", "ref", 18], ["Marked by", "by", 16], ["Worker", "worker", 16]], rep.payments);
  totalRow(p, 1, [4]);
  const m = sheet("Money in-out", [["Date", "date", 12], ["Type", "kind", 10], ["Category", "cat", 18], ["Amount", "amount", 14, RS], ["Note", "note", 30], ["Added by", "by", 16]], rep.money);
  const mr = m.addRow([]); mr.getCell(3).value = "Income total"; mr.getCell(4).value = { formula: `SUMIF(B2:B${Math.max(2, m.rowCount - 1)},"Income",D2:D${Math.max(2, m.rowCount - 1)})` }; mr.getCell(4).numFmt = RS;
  const er = m.addRow([]); er.getCell(3).value = "Expense total"; er.getCell(4).value = { formula: `SUMIF(B2:B${Math.max(2, m.rowCount - 2)},"Expense",D2:D${Math.max(2, m.rowCount - 2)})` }; er.getCell(4).numFmt = RS;
  mr.font = er.font = { bold: true };
  sheet("New leads", [["Date", "date", 12], ["Name", "name", 22], ["Phone", "phone", 15], ["Source", "source", 14], ["Status", "status", 14], ["Worker", "worker", 16]], rep.leads);
  sheet("Activity", [["Date & time", "when", 20], ["Who", "who", 18], ["What", "what", 50]],
    rep.activity.map(a => ({ ...a, when: new Date(a.t + IST).toISOString().slice(0, 16).replace("T", " ") })));
  return wb.xlsx.writeBuffer();
}

module.exports = { build, xlsx, allowed, dayKey };
