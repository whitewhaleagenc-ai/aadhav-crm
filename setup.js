// First-time setup: creates Aadhav Consultancy (main company) and its first admin login.
//   npm run setup            -> asks for the admin's name, login and password
//   npm run setup:sample     -> also adds a sample team, leads and the Creacora company to try things out
// Non-interactive: ADMIN_NAME, ADMIN_LOGIN (phone or email), ADMIN_PASSWORD environment variables.
const readline = require("readline");
const fs = require("fs");
const path = require("path");
const { db, DEFAULT_SETTINGS, insert, ph10 } = require("./db");
const { createUser } = require("./actions");

const SAMPLE = process.argv.includes("--sample");
const ask = q => new Promise(r => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, a => { rl.close(); r(a.trim()); }); });

async function main() {
  if (db.prepare("SELECT 1 FROM companies WHERE is_main=1").get()) {
    console.log("Setup already done. To start again, stop the server and delete the data folder.");
    if (!SAMPLE) return;
  } else {
    const name = process.env.ADMIN_NAME || await ask("Main admin full name: ");
    const login = process.env.ADMIN_LOGIN || await ask("Admin login (10-digit phone or email): ");
    const password = process.env.ADMIN_PASSWORD || await ask("Admin password (min 6 characters): ");
    if (!password || password.length < 6) { console.log("Password must be at least 6 characters."); process.exit(1); }
    db.transaction(() => {
      db.prepare("INSERT INTO companies (id,name,short,logo,color,is_main,settings,meta,created) VALUES (?,?,?,?,?,1,?,?,?)")
        .run("aadhav", "Aadhav Consultancy", "Aadhav", "/img/aadhav-round.jpg", "#13306b", JSON.stringify(DEFAULT_SETTINGS), JSON.stringify({ connected: false, rr: 0 }), Date.now());
      createUser("aadhav", { name, role: "Admin", phone: login.includes("@") ? "" : login, email: login.includes("@") ? login : (process.env.ADMIN_EMAIL || ""), password, desig: "Main admin" });
      const y = new Date().getFullYear();
      for (const [d, n] of [[`${y}-01-01`, "New Year"], [`${y}-01-15`, "Pongal"], [`${y}-01-26`, "Republic Day"], [`${y}-08-15`, "Independence Day"], [`${y}-10-02`, "Gandhi Jayanti"], [`${y}-12-25`, "Christmas"], [`${y + 1}-01-01`, "New Year"], [`${y + 1}-01-15`, "Pongal"], [`${y + 1}-01-26`, "Republic Day"]])
        db.prepare("INSERT INTO holidays (co,d,name) VALUES ('aadhav',?,?)").run(d, n);
    })();
    console.log(`\nDone. Aadhav Consultancy created. Log in with ${login}.`);
  }
  if (SAMPLE) addSample();
}

function wav(seconds, freq) { // short tone so sample recordings can be played
  const rate = 8000, n = rate * seconds, b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / rate) * 3000 * Math.min(1, (n - i) / 800)), 44 + i * 2);
  return b;
}

function addSample() {
  if (db.prepare("SELECT 1 FROM users WHERE email='karthik@aadhav.in'").get()) { console.log("Sample data is already there."); return; }
  const at = (h, m, d = 0) => { const x = new Date(); x.setDate(x.getDate() + d); x.setHours(h, m, 0, 0); return x.getTime(); };
  const P = "demo1234";
  const ids = {};
  db.transaction(() => {
    for (const [k, name, role, phone, email, desig] of [
      ["mgr", "Karthik R", "Sales Manager", "9840010004", "karthik@aadhav.in", "Sales Manager"],
      ["w1", "Ravi Kumar", "Sales Worker", "9840011223", "ravi@aadhav.in", "Sales Executive"],
      ["w2", "Divya M", "Sales Worker", "9840010009", "divya@aadhav.in", "Senior Sales Executive"],
      ["w3", "Arun P", "Sales Worker", "9840010010", "arun@aadhav.in", "Sales Executive"]])
      ids[k] = createUser("aadhav", { name, role, phone, email, password: P, desig });
    db.prepare("UPDATE users SET joined='2025-03-10' WHERE id IN (?,?,?,?)").run(ids.mgr, ids.w1, ids.w2, ids.w3);
    const W = [ids.w1, ids.w2, ids.w3];
    // campaigns
    const cp1 = insert("campaigns", "CP", { co: "aadhav", name: "Year-end offer – Chennai", form: "Get a callback", platform: "Facebook", status: "Active", spend: 4200, rule: "rr", start: new Date(at(9, 0, -22)).toISOString().slice(0, 10) });
    const cp2 = insert("campaigns", "CP", { co: "aadhav", name: "Free demo – Reels", form: "Book a free demo", platform: "Instagram", status: "Active", spend: 2600, rule: ids.w1, start: new Date(at(9, 0, -12)).toISOString().slice(0, 10) });
    // leads
    const names = [["Suresh Babu", "Chennai"], ["Lakshmi N", "Coimbatore"], ["Mohammed Irfan", "Madurai"], ["Anitha R", "Trichy"], ["Vignesh K", "Chennai"], ["Fathima J", "Salem"], ["Ramesh T", "Erode"], ["Kavya S", "Bengaluru"], ["Senthil V", "Tirunelveli"], ["Deepa P", "Chennai"], ["Gokul M", "Vellore"], ["Priyanka D", "Madurai"], ["Hari Prasad", "Coimbatore"], ["Nisha A", "Pondicherry"]];
    const st = ["Interested", "Call back", "New", "Busy", "Converted", "Not reachable", "Call back", "New", "Interested", "Not interested", "Call back", "New", "Busy", "Interested"];
    const who = [0, 0, 0, 1, 0, 1, 0, 2, 1, 0, 1, 0, 2, 0].map(i => W[i]);
    const src = ["WhatsApp", "Facebook", "Instagram", "Manual"];
    const leadIds = names.map(([n, c], i) => {
      const s = src[i % 4];
      const id = insert("leads", "L", { co: "aadhav", name: n, phone: "+91 9" + String(840012345 + i * 7351).slice(0, 9), phone10: "9" + String(840012345 + i * 7351).slice(0, 9),
        email: n.split(" ")[0].toLowerCase() + "@gmail.com", city: c, source: s, camp: s === "Facebook" ? cp1 : s === "Instagram" ? cp2 : null,
        answers: s === "Facebook" || s === "Instagram" ? JSON.stringify([{ q: "Budget", a: ["₹5–10 lakh", "Below ₹5 lakh", "₹10 lakh+"][i % 3] }]) : null,
        status: st[i], assigned: who[i], follow: ["Call back", "Busy"].includes(st[i]) ? at(10 + i % 7, i % 2 ? 30 : 0, i % 3 === 0 ? -1 : i % 3 === 1 ? 0 : 1) : null, created: at(9, 0, -(i % 5)) });
      if (st[i] !== "New") db.prepare("INSERT INTO notes (co,lead,by_u,text,t) VALUES ('aadhav',?,?,?,?)").run(id, who[i], ["Asked for price list", "Wants demo on Saturday", "Busy in meeting, call evening", "Payment done", "Phone switched off", "Comparing with others"][i % 6], at(10 + i % 6, 15, -1));
      return id;
    });
    // calls today with playable sample recordings
    const dir = path.join(process.env.UPLOAD_DIR || path.join(__dirname, "uploads"), "aadhav"); fs.mkdirSync(dir, { recursive: true });
    [[0, 0, 9, 42, 184, 1], [1, 0, 10, 5, 96, 1], [3, 1, 10, 20, 40, 1], [4, 0, 10, 48, 412, 1], [6, 0, 11, 35, 151, 0], [8, 1, 11, 52, 233, 1], [9, 0, 12, 15, 64, 1], [13, 0, 12, 40, 302, 0]]
      .forEach(([li, wi, h, m, d, r], k) => {
        const t = Math.min(at(h, m), Date.now() - (8 - k) * 60000);
        const id = insert("calls", "C", { co: "aadhav", lead: leadIds[li], worker: W[wi], t, dur: d, status: st[li], rec: r });
        if (r) { const f = `${id}-sample.wav`; fs.writeFileSync(path.join(dir, f), wav(3, 330 + k * 40)); db.prepare("UPDATE calls SET file=?, mime='audio/wav' WHERE id=?").run(path.join("aadhav", f), id); }
      });
    // attendance for the last 30 days
    for (let d = 30; d >= 1; d--) {
      const day = new Date(); day.setDate(day.getDate() - d); if (day.getDay() === 0) continue;
      W.concat(ids.mgr).forEach((u, i) => {
        const r = (d * 7 + i * 13) % 20; if (r === 0) return; // absent
        const late = r < 3 ? 25 : 0;
        db.prepare("INSERT INTO events (co,u,type,t) VALUES ('aadhav',?,?,?)").run(u, "checkin", at(9, 20 + i * 5 + late, -d));
        db.prepare("INSERT INTO events (co,u,type,t) VALUES ('aadhav',?,?,?)").run(u, "checkout", at(18, 10 + i * 3, -d));
      });
    }
    const today = (h, m) => Math.min(at(h, m), Date.now() - 60000);
    db.prepare("INSERT INTO events (co,u,type,t) VALUES ('aadhav',?,?,?)").run(ids.w1, "checkin", today(9, 30));
    db.prepare("INSERT INTO events (co,u,type,t) VALUES ('aadhav',?,?,?)").run(ids.w2, "checkin", today(9, 52));
    db.prepare("INSERT INTO events (co,u,type,t) VALUES ('aadhav',?,?,?)").run(ids.mgr, "checkin", today(9, 16));
    // leave
    const fut = d => { const x = new Date(); x.setDate(x.getDate() + d); if (x.getDay() === 0) x.setDate(x.getDate() + 1); return x.toISOString().slice(0, 10); };
    insert("leaves", "LV", { co: "aadhav", u: ids.w2, type: "Sick leave", from_d: fut(3), to_d: fut(3), reason: "Doctor appointment", status: "Pending", t: Date.now() - 3600000 });
    insert("leaves", "LV", { co: "aadhav", u: ids.w3, type: "Casual leave", from_d: fut(8), to_d: fut(9), reason: "Family function", status: "Pending", t: Date.now() - 7200000 });

    // connected company: Creacora
    db.prepare("INSERT INTO companies (id,name,short,logo,color,is_main,settings,meta,created) VALUES (?,?,?,?,?,0,?,?,?)")
      .run("creacora", "Creacora", "Creacora", "/img/creacora.jpg", "#b8862b", JSON.stringify(DEFAULT_SETTINGS), JSON.stringify({ connected: false, rr: 0 }), Date.now());
    const cAdmin = createUser("creacora", { name: "Meera J", role: "Admin", phone: "9444020001", email: "meera@creacora.in", password: P, desig: "Director" });
    const cMgr = createUser("creacora", { name: "Prakash N", role: "Sales Manager", phone: "9444020008", email: "prakash@creacora.in", password: P });
    const cW = createUser("creacora", { name: "Sneha L", role: "Sales Worker", phone: "9444020015", email: "sneha@creacora.in", password: P, desig: "Sales Executive" });
    ["Rajesh Iyer", "Swathi B", "Naveen P", "Harini S", "Yusuf A", "Kalai M", "Dinesh R", "Pooja K"].forEach((n, i) => {
      const p = "9944055" + String(100 + i * 37).padStart(3, "0");
      insert("leads", "L", { co: "creacora", name: n, phone: "+91 " + p, phone10: p, email: n.split(" ")[0].toLowerCase() + "@yahoo.in", city: ["Chennai", "Madurai", "Salem", "Trichy"][i % 4],
        source: src[i % 4], status: ["New", "Interested", "Call back", "New", "Converted", "Busy", "Interested", "New"][i], assigned: cW,
        follow: [2, 5].includes(i) ? at(11 + i, 0, 1) : null, created: at(10, 0, -(i % 4)) });
    });
    insert("access", "AR", { from_co: "creacora", uid: cMgr, name: "Prakash N", role: "Sales Manager", reason: "To see shared campaign results", status: "Pending", t: Date.now() - 1800000 });
  })();
  console.log(`
Sample data added. All sample passwords: ${P}
  Aadhav  – Sales Manager: 9840010004   Sales Worker: 9840011223
  Creacora – Admin: 9444020001   Manager: 9444020008   Worker: 9444020015
Delete these users (Users page) before going live.`);
}

main();
