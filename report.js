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
function build(ctx, q) {
  const today = dayKey(Date.now());
  let from = okDay(q.from) ? q.from : today, to = okDay(q.to) ? q.to : from;
  if (from > to) [from, to] = [to, from];
  const rows = db.prepare("SELECT * FROM track WHERE co=? AND d>=? AND d<=? ORDER BY d").all(ctx.co.id, from, to)
    .map(r => ({ date: r.d, ...Object.fromEntries(F.map(k => [k, r[k] || 0])), profit: (r.income || 0) - (r.expense || 0), activity: r.activity || "", by: r.by_name || "", t: r.t }));
  const totals = Object.fromEntries([...F, "profit"].map(k => [k, rows.reduce((a, r) => a + r[k], 0)]));
  return { co: ctx.co.name, from, to, rows, totals };
}

async function xlsx(rep) {
  const ExcelJS = require("exceljs");
  const wb = new ExcelJS.Workbook(); wb.creator = rep.co; wb.created = new Date();
  const RS = '"₹"#,##0;[Red]-"₹"#,##0';
  const ws = wb.addWorksheet("Daily tracker", { views: [{ state: "frozen", ySplit: 3 }] });
  ws.columns = [["Date", 12], ["New leads", 11], ["Calls", 9], ["Follow-ups", 11], ["Converted", 11], ["Registrations", 13], ["Payments", 10], ["Income", 14], ["Expenses", 14], ["Profit", 14], ["Daily activities", 60], ["Entered by", 16]]
    .map(([h, w]) => ({ width: w }));
  ws.mergeCells("A1:L1"); ws.getCell("A1").value = `${rep.co} – daily tracker`; ws.getCell("A1").font = { bold: true, size: 15 };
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
  return wb.xlsx.writeBuffer();
}
module.exports = { build, xlsx, allowed, dayKey };
