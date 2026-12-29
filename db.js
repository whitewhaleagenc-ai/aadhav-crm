// Database: one SQLite file (data/crm.db). No separate database server needed.
const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, "crm.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS companies (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, short TEXT, logo TEXT, color TEXT DEFAULT '#13306b',
  is_main INTEGER DEFAULT 0, settings TEXT, meta TEXT, created INTEGER
);
CREATE TABLE IF NOT EXISTS users (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL, role TEXT NOT NULL, emp TEXT, desig TEXT, phone TEXT, phone10 TEXT, email TEXT,
  joined TEXT, pass TEXT NOT NULL, status TEXT DEFAULT 'off', last_seen INTEGER, active INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS leads (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT, phone TEXT, phone10 TEXT, email TEXT, city TEXT, source TEXT, camp TEXT, answers TEXT,
  status TEXT DEFAULT 'New', assigned TEXT, follow INTEGER, created INTEGER, meta_id TEXT
);
CREATE TABLE IF NOT EXISTS notes (
  n INTEGER PRIMARY KEY AUTOINCREMENT, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  lead TEXT NOT NULL, by_u TEXT, text TEXT, t INTEGER
);
CREATE TABLE IF NOT EXISTS calls (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  lead TEXT, worker TEXT, t INTEGER, dur INTEGER DEFAULT 0, status TEXT, rec INTEGER DEFAULT 0, file TEXT, mime TEXT
);
CREATE TABLE IF NOT EXISTS events (
  n INTEGER PRIMARY KEY AUTOINCREMENT, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  u TEXT NOT NULL, type TEXT NOT NULL, t INTEGER NOT NULL, end_t INTEGER, key TEXT, reason TEXT, open INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS leaves (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  u TEXT, type TEXT, from_d TEXT, to_d TEXT, reason TEXT, status TEXT DEFAULT 'Pending', by_u TEXT, remark TEXT, t INTEGER
);
CREATE TABLE IF NOT EXISTS holidays (
  n INTEGER PRIMARY KEY AUTOINCREMENT, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, d TEXT, name TEXT
);
CREATE TABLE IF NOT EXISTS campaigns (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT, form TEXT, form_id TEXT, platform TEXT, status TEXT DEFAULT 'Active', spend INTEGER DEFAULT 0, rule TEXT DEFAULT 'rr', start TEXT
);
CREATE TABLE IF NOT EXISTS access (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, from_co TEXT REFERENCES companies(id) ON DELETE CASCADE,
  uid TEXT, name TEXT, role TEXT, reason TEXT, status TEXT DEFAULT 'Pending', by_u TEXT, by_name TEXT, remark TEXT, t INTEGER, at INTEGER
);
CREATE TABLE IF NOT EXISTS pwreq (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  u TEXT NOT NULL, hash TEXT NOT NULL, status TEXT DEFAULT 'Pending', by_u TEXT, by_name TEXT, t INTEGER, at INTEGER
);
CREATE TABLE IF NOT EXISTS logouts (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  u TEXT NOT NULL, reason TEXT, t INTEGER, seen_by TEXT, seen_name TEXT, seen_at INTEGER
);
CREATE TABLE IF NOT EXISTS punches (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  u TEXT NOT NULL, type TEXT, t INTEGER, seen_by TEXT, seen_name TEXT, seen_at INTEGER
);
CREATE TABLE IF NOT EXISTS callreq (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  u TEXT NOT NULL, lead TEXT NOT NULL, t INTEGER, status TEXT DEFAULT 'Pending', at INTEGER
);
CREATE TABLE IF NOT EXISTS trash (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind TEXT, label TEXT, data TEXT, by_u TEXT, by_name TEXT, t INTEGER
);
CREATE TABLE IF NOT EXISTS regs (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  lead TEXT NOT NULL, job TEXT, country TEXT, amount INTEGER DEFAULT 0, pay_status TEXT DEFAULT 'Not sent', pay_token TEXT UNIQUE,
  qr_sent_at INTEGER, paid_at INTEGER, paid_ref TEXT, paid_by TEXT, reg_done_at INTEGER,
  iv_at INTEGER, iv_client TEXT, iv_phone TEXT, iv_email TEXT, iv_link TEXT, iv_status TEXT, iv_note TEXT, iv_sent_at INTEGER,
  log TEXT, by_u TEXT, created INTEGER, updated INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS i_regs_lead ON regs(co, lead);
CREATE TABLE IF NOT EXISTS projects (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  lead TEXT NOT NULL, stage TEXT DEFAULT 'New', total INTEGER DEFAULT 0, advance INTEGER DEFAULT 0, adv_paid_at INTEGER, bal_paid_at INTEGER,
  qr_sent_at INTEGER, quote TEXT, pay_token TEXT UNIQUE, log TEXT, by_u TEXT, created INTEGER, updated INTEGER
);
CREATE TABLE IF NOT EXISTS track (
  n INTEGER PRIMARY KEY AUTOINCREMENT, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, d TEXT NOT NULL,
  leads INTEGER DEFAULT 0, calls INTEGER DEFAULT 0, followups INTEGER DEFAULT 0, converted INTEGER DEFAULT 0, regs INTEGER DEFAULT 0,
  payments INTEGER DEFAULT 0, income INTEGER DEFAULT 0, expense INTEGER DEFAULT 0, activity TEXT, by_name TEXT, t INTEGER, UNIQUE(co, d)
);
CREATE TABLE IF NOT EXISTS ptrack (
  n INTEGER PRIMARY KEY AUTOINCREMENT, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, u TEXT NOT NULL, d TEXT NOT NULL,
  leads INTEGER DEFAULT 0, calls INTEGER DEFAULT 0, followups INTEGER DEFAULT 0, converted INTEGER DEFAULT 0, regs INTEGER DEFAULT 0,
  payments INTEGER DEFAULT 0, income INTEGER DEFAULT 0, expense INTEGER DEFAULT 0, activity TEXT, t INTEGER, UNIQUE(co, u, d)
);
CREATE TABLE IF NOT EXISTS money (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  d TEXT NOT NULL, kind TEXT NOT NULL, cat TEXT, amount INTEGER NOT NULL, note TEXT, by_name TEXT, t INTEGER
);
CREATE TABLE IF NOT EXISTS meetings (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  reg TEXT NOT NULL, lead TEXT NOT NULL, at INTEGER, mode TEXT, link TEXT, place TEXT, note TEXT, status TEXT DEFAULT 'Scheduled',
  sent_at INTEGER, by_u TEXT, by_name TEXT, created INTEGER, updated INTEGER
);
CREATE TABLE IF NOT EXISTS quotes (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  num TEXT, client TEXT, phone TEXT, data TEXT, total REAL DEFAULT 0, by_u TEXT, by_name TEXT, t INTEGER, updated INTEGER
);
CREATE TABLE IF NOT EXISTS finds (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  run_id TEXT, ds_id TEXT, query TEXT, loc TEXT, maxn INTEGER, nosite INTEGER, status TEXT, count INTEGER, added INTEGER, items TEXT, err TEXT,
  by_u TEXT, by_name TEXT, t INTEGER, done_at INTEGER
);
CREATE TABLE IF NOT EXISTS files (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  lead TEXT NOT NULL, name TEXT, mime TEXT, size INTEGER, file TEXT, by_u TEXT, t INTEGER
);
CREATE TABLE IF NOT EXISTS daily (
  n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  u TEXT NOT NULL, d TEXT NOT NULL, lead TEXT, call TEXT, client TEXT, phone TEXT, work TEXT, text TEXT, next_d TEXT,
  t INTEGER, updated INTEGER, by_name TEXT
);
CREATE INDEX IF NOT EXISTS i_daily_co ON daily(co, d);
CREATE TABLE IF NOT EXISTS tlinks (
  key TEXT PRIMARY KEY, co TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, u TEXT NOT NULL, kind TEXT NOT NULL, created INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, uid TEXT NOT NULL, co TEXT, guest TEXT, created INTEGER, last INTEGER
);
CREATE INDEX IF NOT EXISTS i_leads_co ON leads(co, assigned);
CREATE INDEX IF NOT EXISTS i_leads_phone ON leads(co, phone10);
CREATE INDEX IF NOT EXISTS i_notes_lead ON notes(lead);
CREATE INDEX IF NOT EXISTS i_calls_co ON calls(co, t);
CREATE INDEX IF NOT EXISTS i_events_co ON events(co, t);
CREATE INDEX IF NOT EXISTS i_users_phone ON users(phone10);
CREATE INDEX IF NOT EXISTS i_users_email ON users(email);
`);

const DEFAULT_SETTINGS = {
  late: "09:45", target: 60, casual: 12, sick: 6, idle: 15,
  breaks: [{ key: "tea1", name: "Tea break 1", min: 20 }, { key: "tea2", name: "Tea break 2", min: 20 }, { key: "lunch", name: "Lunch", min: 60 }],
};

// Connected companies (Crescora): office time 9:30 AM to 6:00 PM, set once; the admin can change it later
for (const c of db.prepare("SELECT id, settings FROM companies WHERE is_main=0").all()) {
  let s = {}; try { s = JSON.parse(c.settings || "{}") || {}; } catch {}
  if (!s.end) db.prepare("UPDATE companies SET settings=? WHERE id=?").run(JSON.stringify({ ...s, late: "09:30", end: "18:00" }), c.id);
}

// Small column additions for older databases
for (const sql of ["ALTER TABLE quotes ADD COLUMN token TEXT", "ALTER TABLE regs ADD COLUMN onb TEXT", "ALTER TABLE sessions ADD COLUMN scope TEXT", "ALTER TABLE leads ADD COLUMN agency TEXT", "ALTER TABLE leads ADD COLUMN iv TEXT", "ALTER TABLE leads ADD COLUMN cv TEXT", "ALTER TABLE leads ADD COLUMN cv_emp TEXT"]) { try { db.exec(sql); } catch (e) { /* already there */ } }

const ph10 = p => String(p || "").replace(/\D/g, "").slice(-10);
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

// Insert a row and give it a readable id like L12, C5, LV3
function insert(table, prefix, row) {
  const cols = Object.keys(row);
  const info = db.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(c => "@" + c).join(",")})`).run(row);
  if (!prefix) return info.lastInsertRowid;
  const id = prefix + info.lastInsertRowid;
  db.prepare(`UPDATE ${table} SET id=? WHERE n=?`).run(id, info.lastInsertRowid);
  return id;
}

module.exports = { db, DATA_DIR, DEFAULT_SETTINGS, ph10, J, insert };
