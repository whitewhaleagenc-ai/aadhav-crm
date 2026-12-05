// Start fresh: delete all leads, notes, calls + recordings, attendance, breaks, leave, campaigns,
// access requests and connected companies (e.g. the sample Creacora). Keeps the main company,
// its users (all with password demo1234 for testing), settings and holidays.
//   1. Stop the server (Ctrl + C)   2. npm run clean-data   3. npm start
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { db, DATA_DIR } = require("./db");
const storage = require("./storage");
const bcrypt = require("bcryptjs");
const TEST_PASSWORD = "demo1234";   // every kept user gets this password (for testing – change before going live)

const main = db.prepare("SELECT * FROM companies WHERE is_main=1").get();
if (!main) { console.log("Nothing to clean – run setup first."); process.exit(0); }

const count = t => db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c;
const others = db.prepare("SELECT id, name FROM companies WHERE is_main=0").all();
console.log(`This deletes: ${count("leads")} leads, ${count("calls")} calls (with recordings), ${count("events")} attendance/break records, ` +
  `${count("leaves")} leave requests, ${count("campaigns")} lead forms${others.length ? `, and the companies ${others.map(o => o.name).join(", ")} with their users` : ""}.`);
console.log(`Kept: ${main.name}, its ${db.prepare("SELECT COUNT(*) c FROM users WHERE co=? AND active=1").get(main.id).c} users, settings and holidays. All their passwords become: ${TEST_PASSWORD}`);

const go = async () => {
  if (!process.argv.includes("--yes")) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const a = await new Promise(r => rl.question('Type YES to delete: ', r)); rl.close();
    if (a.trim() !== "YES") { console.log("Cancelled – nothing deleted."); return; }
  }
  // safety copy of the database first
  const bdir = path.join(path.dirname(DATA_DIR), "backup"); fs.mkdirSync(bdir, { recursive: true });
  const copy = path.join(bdir, `before-clean-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.db`);
  await db.backup(copy);
  console.log("Backup saved:", copy);

  const files = db.prepare("SELECT file FROM calls WHERE file IS NOT NULL").all().map(r => r.file);
  db.transaction(() => {
    for (const t of ["notes", "calls", "leads", "events", "leaves", "campaigns", "access"]) db.prepare(`DELETE FROM ${t}`).run();
    for (const o of others) {
      db.prepare("DELETE FROM sessions WHERE co=? OR uid IN (SELECT id FROM users WHERE co=?)").run(o.id, o.id);
      db.prepare("DELETE FROM users WHERE co=?").run(o.id);
      db.prepare("DELETE FROM holidays WHERE co=?").run(o.id);
      db.prepare("DELETE FROM companies WHERE id=?").run(o.id);
    }
    db.prepare("UPDATE sessions SET co=? WHERE co<>?").run(main.id, main.id);
    db.prepare("UPDATE users SET status='off', last_seen=NULL, pass=?").run(bcrypt.hashSync(TEST_PASSWORD, 10));
    const m = JSON.parse(main.meta || "{}"); m.rr = 0;
    db.prepare("UPDATE companies SET meta=? WHERE id=?").run(JSON.stringify(m), main.id);
  })();
  for (const f of files) await storage.remove(f);
  console.log(`Done. ${files.length} recording file(s) removed.`);
  console.log("Logins (password " + TEST_PASSWORD + "):");
  for (const u of db.prepare("SELECT name, role, phone, email FROM users WHERE co=? AND active=1 ORDER BY n").all(main.id)) console.log(`  ${u.role.padEnd(13)} ${u.name.padEnd(14)} ${u.phone || u.email}`);
  console.log("Start the CRM again with: npm start");
};
go().catch(e => { console.error(e); process.exit(1); });
