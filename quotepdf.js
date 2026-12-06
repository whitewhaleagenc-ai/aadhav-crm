// One-page A4 quotation PDF (connected companies, e.g. Crescora).
// Fonts: DejaVu Sans (free licence, has the ₹ sign) in ./fonts.
const PDFDocument = require("pdfkit");
const path = require("path");

const F = path.join(__dirname, "fonts", "DejaVuSans.ttf");
const FB = path.join(__dirname, "fonts", "DejaVuSans-Bold.ttf");
const inr = n => "₹" + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: Number(n) % 1 ? 2 : 0 });
const dmy = s => (s ? String(s).split("-").reverse().join("-") : "");

function logoBuf(logo) {
  const m = /^data:image\/(png|jpe?g);base64,(.+)$/i.exec(logo || "");
  return m ? Buffer.from(m[2], "base64") : null;
}

// q = saved quotation data, brand = { name, color, logo }, num = "Q-2026-001"
function quotePdf(q, brand, num) {
  const doc = new PDFDocument({ size: "A4", margin: 42, info: { Title: `Quotation ${num} – ${q.client}`, Author: (q.from && q.from.name) || brand.name } });
  doc.registerFont("R", F); doc.registerFont("B", FB);
  const C = /^#[0-9a-f]{6}$/i.test(brand.color || "") ? brand.color : "#b8862b";
  const W = doc.page.width, L = 42, R = W - 42, fr = q.from || {};
  const items = Array.isArray(q.items) ? q.items : [];
  const sub = items.reduce((a, i) => a + (+i.qty || 0) * (+i.rate || 0), 0), disc = Math.min(+q.disc || 0, sub);
  const tax = (sub - disc) * (+q.gst || 0) / 100, total = Math.round((sub - disc + tax) * 100) / 100;

  // header
  let x = L; const lg = logoBuf(brand.logo);
  if (lg) { try { doc.image(lg, L, 40, { fit: [56, 56] }); x = L + 68; } catch (e) { /* bad image: skip */ } }
  doc.font("B").fontSize(15).fillColor("#111").text(fr.name || brand.name, x, 42, { width: 290 });
  doc.font("R").fontSize(9).fillColor("#444");
  if (fr.addr) doc.text(fr.addr, x, doc.y + 2, { width: 290 });
  const ct = [fr.phone, fr.email].filter(Boolean).join("  ·  "); if (ct) doc.text(ct, x, doc.y + 1, { width: 290 });
  if (fr.gstin) doc.text("GSTIN: " + fr.gstin, x, doc.y + 1, { width: 290 });
  const leftBottom = doc.y;
  doc.font("B").fontSize(22).fillColor(C).text("QUOTATION", R - 220, 40, { width: 220, align: "right" });
  doc.font("B").fontSize(10).fillColor("#111").text(num || "Draft", R - 220, doc.y + 2, { width: 220, align: "right" });
  doc.font("R").fontSize(9).fillColor("#444").text("Date: " + dmy(q.date), R - 220, doc.y + 2, { width: 220, align: "right" });
  if (q.valid) doc.text("Valid until: " + dmy(q.valid), R - 220, doc.y + 1, { width: 220, align: "right" });
  let y = Math.max(leftBottom, doc.y, 100) + 10;
  doc.moveTo(L, y).lineTo(R, y).lineWidth(2.5).strokeColor(C).stroke(); y += 14;

  // client + subject
  doc.font("R").fontSize(8).fillColor("#777").text("QUOTATION FOR", L, y);
  doc.font("B").fontSize(11).fillColor("#111").text(q.client || "", L, doc.y + 2, { width: 260 });
  doc.font("R").fontSize(9).fillColor("#333");
  for (const t of [q.company, q.addr, [q.phone, q.email].filter(Boolean).join("  ·  ")]) if (t) doc.text(t, L, doc.y + 1, { width: 260 });
  const cb = doc.y;
  if (q.subject) {
    doc.font("R").fontSize(8).fillColor("#777").text("SUBJECT", R - 240, y, { width: 240 });
    doc.font("R").fontSize(10).fillColor("#111").text(q.subject, R - 240, doc.y + 2, { width: 240 });
  }
  y = Math.max(cb, doc.y) + 16;

  // items table
  const cols = [[L, 24, "#", "left"], [L + 26, 255, "Description", "left"], [L + 285, 50, "Qty", "right"], [L + 340, 80, "Rate", "right"], [L + 425, R - L - 425, "Amount", "right"]];
  const head = () => {
    doc.rect(L, y, R - L, 20).fill("#f3efe6");
    doc.font("B").fontSize(9).fillColor("#333");
    for (const [cx, w, t, a] of cols) doc.text(t, cx + 4, y + 6, { width: w - 8, align: a });
    y += 22;
  };
  head();
  items.forEach((it, n) => {
    const amt = (+it.qty || 0) * (+it.rate || 0);
    doc.font("R").fontSize(9.5);
    const h = Math.max(18, doc.heightOfString(it.d || "", { width: cols[1][1] - 8 }) + 8);
    if (y + h > doc.page.height - 200) { doc.addPage(); y = 50; head(); }
    doc.fillColor("#111");
    const row = [String(n + 1), it.d || "", String(+it.qty || 0), inr(it.rate), inr(amt)];
    cols.forEach(([cx, w, , a], i) => doc.text(row[i], cx + 4, y + 5, { width: w - 8, align: a }));
    y += h; doc.moveTo(L, y).lineTo(R, y).lineWidth(0.5).strokeColor("#dddddd").stroke();
  });

  // totals
  y += 10; const tx = R - 230;
  const line = (label, val, bold) => {
    doc.font(bold ? "B" : "R").fontSize(bold ? 12 : 9.5).fillColor("#111");
    doc.text(label, tx, y, { width: 120 }); doc.text(val, tx + 120, y, { width: 110, align: "right" }); y += bold ? 20 : 16;
  };
  line("Subtotal", inr(sub)); if (disc) line("Discount", "− " + inr(disc)); line(`GST ${+q.gst || 0}%`, inr(tax));
  doc.moveTo(tx, y - 2).lineTo(R, y - 2).lineWidth(1.5).strokeColor("#333").stroke(); y += 4; line("Total", inr(total), true);

  // terms
  if (q.terms) {
    y += 10; if (y > doc.page.height - 160) { doc.addPage(); y = 50; }
    doc.font("R").fontSize(8).fillColor("#777").text("TERMS & NOTES", L, y);
    doc.font("R").fontSize(9).fillColor("#333").text(q.terms, L, doc.y + 3, { width: R - L });
    y = doc.y;
  }
  // signature
  y = Math.max(y + 40, doc.page.height - 150);
  doc.font("R").fontSize(9.5).fillColor("#111").text("For ", R - 220, y, { width: 220, align: "right", continued: false });
  doc.font("B").text(fr.name || brand.name, R - 220, doc.y, { width: 220, align: "right" });
  doc.font("R").fillColor("#555").text("Authorised signatory", R - 220, doc.y + 34, { width: 220, align: "right" });
  doc.end();
  return doc;
}

module.exports = { quotePdf };
