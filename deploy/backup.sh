#!/usr/bin/env bash
# Daily backup of the database (and recordings kept on this server). Keeps the last 14 days in backup/.
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$APP_DIR"
mkdir -p backup
D="$(date +%F)"
DB="${DATA_DIR:-data}/crm.db"
[ -f .env ] && DB="$(grep '^DATA_DIR=' .env | cut -d= -f2- || true)/crm.db" && [ "$DB" = "/crm.db" ] && DB="data/crm.db"
# safe copy while the CRM is running (uses the CRM's own SQLite library)
node -e "require('better-sqlite3')(process.argv[1],{readonly:true}).backup(process.argv[2]).catch(e=>{console.error(e.message);process.exit(1)})" "$DB" "backup/crm-$D.db"
gzip -f "backup/crm-$D.db"
if [ -n "$(find uploads -type f 2>/dev/null | head -n 1)" ]; then
  tar czf "backup/uploads-$D.tgz" uploads
fi
find backup -type f \( -name 'crm-*.db.gz' -o -name 'uploads-*.tgz' \) -mtime +14 -delete
echo "$(date '+%F %T') backup ok: backup/crm-$D.db.gz"
