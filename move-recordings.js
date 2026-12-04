// One-time: move call recordings from the server disk to Backblaze B2 (or any S3 storage set in .env).
// Run:  npm run move-recordings      (safe to run again – already-moved files are skipped)
const { db } = require("./db");
const storage = require("./storage");

(async () => {
  if (!storage.S3_ON) { console.log("Cloud storage is not set up. Fill in the S3_* settings in .env first (see README)."); process.exit(1); }
  const rows = db.prepare("SELECT id, file, mime FROM calls WHERE rec=1 AND file IS NOT NULL AND file NOT LIKE 's3:%'").all();
  console.log(`${rows.length} recording(s) on the server disk → ${storage.label()}`);
  let moved = 0, missing = 0, failed = 0;
  for (const r of rows) {
    try {
      const name = await storage.moveToCloud(r.file, r.mime);
      if (!name) { missing++; continue; }
      db.prepare("UPDATE calls SET file=? WHERE id=?").run(name, r.id); moved++;
      if (moved % 50 === 0) console.log(`  ${moved} moved…`);
    } catch (e) { failed++; console.error(`  ${r.id}: ${e.message}`); }
  }
  console.log(`Done. Moved ${moved}${missing ? `, file not found ${missing}` : ""}${failed ? `, failed ${failed} (run again to retry)` : ""}.`);
})();
