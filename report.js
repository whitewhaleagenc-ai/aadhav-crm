// Tracker: manual daily entries (one per day per company), date range totals and an Excel file with formulas.
const { db } = require("./db");
const IST = 5.5 * 3600e3;
const dayKey = t => new Date(t + IST).toISOString().slice(0, 10);
const okDay = d => /^\d{4}-\d{2}-\d{2}$/.test(d || "") && !isNaN(Date.parse(d));
const F = ["leads", "calls", "followups", "converted", "regs", "payments", "income", "expense"];

function allowed(ctx) {
  if (!ctx || ctx.guest || !["Admin", "Sales Manager"].includes(ctx.role)) return false;
  if (ctx.limited && ctx.rootAdmin && ctx.user.co !== ctx.co.id) return false;
  return true;
}
const rowOf = r => ({ date: r.d, ...Object.fromEntries(F.map(k => [k, r[k] || 0])), profit: (r.income || 0) - (r.expense || 0), activity: r.activity || "", by: r.by_name || "", t: r.t });
const sumOf = rows => Object.fromEntries([...F, "profit"].map(k => [k, rows.reduce((a, r) => a + (r[k] || 0), 0)]));
function canSee(ctx, mode) {
  if (!ctx || ctx.guest) return false;
  if (ctx.limited && ctx.rootAdmin && ctx.user.co !== ctx.co.id) return false;
  if (mode === "me") return true;
  if (mode === "team") return ctx.role === "Admin";
  return ["Admin", "Sales Manager"].includes(ctx.role);
}
function build(ctx, q) {
  const mode = q.mode === "me" ? "me" : "co";
  const today = dayKey(Date.now());
  let from = okDay(q.from) ? q.from : today, to = okDay(q.to) ? q.to : from;
  if (from > to) [from, to] = [to, from];
  const rows = (mode === "me" ? db.prepare("SELECT * FROM ptrack WHERE co=? AND u=? AND d>=? AND d<=? ORDER BY d").all(ctx.co.id, ctx.user.id, from, to)
    : db.prepare("SELECT * FROM track WHERE co=? AND d>=? AND d<=? ORDER BY d").all(ctx.co.id, from, to)).map(rowOf);
  const out = { co: ctx.co.name, mode, from, to, rows, totals: sumOf(rows) };
  if (mode === "co" && ctx.role === "Admin") {
    // personal sheets of the team, and company sheet vs team total, day by day
    const users = db.prepare("SELECT id,name,role FROM users WHERE co=? ORDER BY name").all(ctx.co.id);
    const prow = db.prepare("SELECT * FROM ptrack WHERE co=? AND d>=? AND d<=? ORDER BY d").all(ctx.co.id, from, to);
    out.team = users.map(u => { const r = prow.filter(x => x.u === u.id).map(rowOf); return { id: u.id, name: u.name, role: u.role, rows: r, totals: sumOf(r) }; }).filter(u => u.rows.length || u.role !== "Admin");
    const days = [...new Set([...rows.map(r => r.date), ...prow.map(r => r.d)])].sort();
    out.compare = days.map(d => {
      const c = rows.find(r => r.date === d), t = sumOf(prow.filter(x => x.d === d).map(rowOf));
      return { date: d, company: c ? Object.fromEntries(F.map(k => [k, c[k]])) : null, team: Object.fromEntries(F.map(k => [k, t[k]])), people: prow.filter(x => x.d === d).length };
    });
  }
  return out;
}

async function xlsx(rep) {
  const ExcelJS = require("exceljs");
  const wb = new ExcelJS.Workbook(); wb.creator = rep.co; wb.created = new Date();
  const RS = '"₹"#,##0;[Red]-"₹"#,##0';
  const ws = wb.addWorksheet("Daily tracker", { views: [{ state: "frozen", ySplit: 3 }] });
  ws.columns = [["Date", 12], ["New leads", 11], ["Calls", 9], ["Follow-ups", 11], ["Converted", 11], ["Registrations", 13], ["Payments", 10], ["Income", 14], ["Expenses", 14], ["Profit", 14], ["Daily activities", 60], ["Entered by", 16]]
    .map(([h, w]) => ({ width: w }));
  ws.mergeCells("A1:L1"); ws.getCell("A1").value = `${rep.co} – ${rep.mode === "me" ? "my daily tracker" + (rep.who ? " (" + rep.who + ")" : "") : "daily tracker"}`; ws.getCell("A1").font = { bold: true, size: 15 };
  ws.mergeCells("A2:L2"); ws.getCell("A2").value = `From ${rep.from} to ${rep.to}`; ws.getCell("A2").font = { color: { argb: "FF6B7280" } };
  const hdr = ws.getRow(3); hdr.values = ["Date", "New leads", "Calls", "Follow-ups", "Converted", "Registrations", "Payments", "Income", "Expenses", "Profit", "Daily activities", "Entered by"];
  hdr.eachCell(c => { c.font = { bold: true, color: { argb: "FFFFFFFF" } }; c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } }; c.alignment = { vertical: "middle", wrapText: true }; }); hdr.height = 22;
  rep.rows.forEach(r => {
    const row = ws.addRow([r.date, r.leads, r.calls, r.followups, r.converted, r.regs, r.payments, r.income, r.expense, null, r.activity, r.by]);
    row.getCell(10).value = { formula: `H${row.number}-I${row.number}` };
    [8, 9, 10].forEach(c => { row.getCell(c).numFmt = RS; }); row.getCell(11).alignment = { wrapText: true, vertical: "top" };
  });
  const first = 4, last = ws.rowCount, tot = ws.addRow(["TOTAL"]);
  for (let c = 2; c <= 10; c++) { const L = String.fromCharCode(64 + c); tot.getCell(c).value = last >= first ? { formula: `SUM(${L}${first}:${L}${last})` } : 0; if (c >= 8) tot.getCell(c).numFmt = RS; }
  tot.font = { bold: true }; tot.eachCell(c => { c.border = { top: { style: "thin" } }; c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8F5E9" } }; });
  ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: 12 } };
  const head = (w, vals) => { const h = w.getRow(1); h.values = vals; h.eachCell(c => { c.font = { bold: true, color: { argb: "FFFFFFFF" } }; c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } }; }); w.views = [{ state: "frozen", ySplit: 1 }]; };
  const NAMES = ["New leads", "Calls", "Follow-ups", "Converted", "Registrations", "Payments", "Income", "Expenses"];
  if (rep.team) {
    const t = wb.addWorksheet("Team sheets"); head(t, ["Person", "Role", "Date", ...NAMES, "Profit", "Daily activities"]);
    t.columns = [20, 14, 12, 10, 8, 10, 10, 12, 10, 13, 13, 13, 50].map(w => ({ width: w }));
    rep.team.forEach(u => u.rows.forEach(r => { const x = t.addRow([u.name, u.role, r.date, ...F.map(k => r[k]), null, r.activity]); x.getCell(12).value = { formula: `J${x.number}-K${x.number}` }; [10, 11, 12].forEach(c => x.getCell(c).numFmt = RS); }));
    const c = wb.addWorksheet("Compare"); head(c, ["Date", "What", "Company sheet", "Team total", "Difference", "OK?"]);
    c.columns = [12, 16, 15, 13, 13, 10].map(w => ({ width: w }));
    rep.compare.forEach(d => F.forEach((k, i) => {
      const x = c.addRow([d.date, NAMES[i], d.company ? d.company[k] : null, d.team[k], null, null]);
      x.getCell(5).value = { formula: `C${x.number}-D${x.number}` }; x.getCell(6).value = { formula: `IF(C${x.number}="","No company entry",IF(E${x.number}=0,"Match","Check"))` };
      if (k === "income" || k === "expense") [3, 4, 5].forEach(n => x.getCell(n).numFmt = RS);
    }));
    c.addConditionalFormatting({ ref: `F2:F${Math.max(2, c.rowCount)}`, rules: [{ type: "containsText", operator: "containsText", text: "Check", style: { font: { color: { argb: "FFDC2626" }, bold: true } } }, { type: "containsText", operator: "containsText", text: "Match", style: { font: { color: { argb: "FF16A34A" } } } }] });
  }
  return wb.xlsx.writeBuffer();
}
// Both companies: one sheet per company plus a Combined sheet (formulas add the two)
async function xlsxBoth(rep) {
  const ExcelJS = require("exceljs"), wb = new ExcelJS.Workbook(); wb.created = new Date();
  const RS = '"₹"#,##0;[Red]-"₹"#,##0', NAMES = ["New leads", "Calls", "Follow-ups", "Converted", "Registrations", "Payments", "Income", "Expenses"];
  const head = (ws, title, extra) => {
    ws.mergeCells("A1:L1"); ws.getCell("A1").value = title; ws.getCell("A1").font = { bold: true, size: 15 };
    ws.mergeCells("A2:L2"); ws.getCell("A2").value = `From ${rep.from} to ${rep.to}`; ws.getCell("A2").font = { color: { argb: "FF6B7280" } };
    const h = ws.getRow(3); h.values = ["Date", ...NAMES, "Profit", ...extra];
    h.eachCell(c => { c.font = { bold: true, color: { argb: "FFFFFFFF" } }; c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } }; });
    ws.columns = [12, 11, 9, 11, 11, 13, 10, 14, 14, 14, 50, 16].map(w => ({ width: w })); ws.views = [{ state: "frozen", ySplit: 3 }];
  };
  const tot = ws => { const last = ws.rowCount, r = ws.addRow(["TOTAL"]); for (let c = 2; c <= 10; c++) { const L = String.fromCharCode(64 + c); r.getCell(c).value = last >= 4 ? { formula: `SUM(${L}4:${L}${last})` } : 0; if (c >= 8) r.getCell(c).numFmt = RS; } r.font = { bold: true }; r.eachCell(c => c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8F5E9" } }); };
  const dates = rep.rows.map(r => r.date), sheetNames = [];
  rep.companies.forEach(c => {
    const name = c.name.replace(/[\\/?*\[\]:]/g, "").slice(0, 28) || "Company"; sheetNames.push(name);
    const ws = wb.addWorksheet(name); head(ws, `${c.name} – daily tracker`, ["Daily activities"]);
    dates.forEach(d => { const r = c.rows.find(x => x.date === d) || {}; const x = ws.addRow([d, ...F.map(k => r[k] || 0), null, r.activity || ""]); x.getCell(10).value = { formula: `H${x.number}-I${x.number}` }; [8, 9, 10].forEach(n => x.getCell(n).numFmt = RS); });
    tot(ws);
  });
  const all = wb.addWorksheet("Both combined"); head(all, "Both companies – combined", []);
  dates.forEach((d, i) => { const row = 4 + i, x = all.addRow([d]);
    for (let c = 2; c <= 10; c++) { const L = String.fromCharCode(64 + c); x.getCell(c).value = { formula: sheetNames.map(n => `'${n}'!${L}${row}`).join("+") || "0" }; if (c >= 8) x.getCell(c).numFmt = RS; } });
  tot(all);
  wb.worksheets.unshift && 0; // sheet order: companies first, combined last
  return wb.xlsx.writeBuffer();
}
module.exports = { build, xlsx, xlsxBoth, allowed, canSee, dayKey };
