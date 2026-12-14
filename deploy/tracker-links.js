// Prints the direct (no password) tracker links for every company and person, making any that are missing.
// Run on the server:  node /opt/aadhav-crm/deploy/tracker-links.js
process.chdir(__dirname + "/..");
const { db } = require("../db");
const crypto = require("crypto"), base = "https://crm.aadhavconsultancy.in/t/";
const get = (co, u, kind) => { let l = db.prepare("SELECT key FROM tlinks WHERE co=? AND u=? AND kind=?").get(co, u, kind);
  if (!l) { l = { key: crypto.randomBytes(16).toString("hex") }; db.prepare("INSERT INTO tlinks (key,co,u,kind,created) VALUES (?,?,?,?,?)").run(l.key, co, u, kind, Date.now()); } return l.key; };
for (const c of db.prepare("SELECT * FROM companies ORDER BY is_main DESC").all()) {
  const users = db.prepare("SELECT id,name,role FROM users WHERE co=? AND active=1 ORDER BY role='Admin' DESC, name").all(c.id);
  const admin = users.find(u => u.role === "Admin");
  console.log(`\n== ${c.name} ==`);
  if (admin && c.is_main) console.log(`OWNER – BOTH COMPANIES | ${base}${get(c.id, admin.id, "all")}`);
  if (admin) console.log(`COMPANY TRACKER | ${base}${get(c.id, admin.id, "co")}`);
  users.forEach(u => console.log(`PERSONAL ${u.name} (${u.role}) | ${base}${get(c.id, u.id, "me")}`));
}
