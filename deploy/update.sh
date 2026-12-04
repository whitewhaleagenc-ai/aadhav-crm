#!/usr/bin/env bash
# Install the newest version from GitHub and restart:  sudo bash deploy/update.sh
# (If you installed from a zip instead of git: copy the new files over the old ones, keep data/, uploads/ and .env, then run this.)
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Please run with sudo"; exit 1; }
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$APP_DIR"
echo "==> Backup first"
sudo -u crm bash deploy/backup.sh || echo "(backup skipped)"
if [ -d .git ]; then
  echo "==> Getting the newest version from GitHub"
  git config --global --add safe.directory "$APP_DIR"
  git pull --ff-only
fi
echo "==> Packages"
npm ci --omit=dev --no-audit --no-fund
chown -R crm:crm "$APP_DIR"
chmod 600 .env
echo "==> Restart"
systemctl restart aadhav-crm
sleep 2
systemctl is-active --quiet aadhav-crm && echo "✔ Updated and running" || { echo "!! Not running – see: journalctl -u aadhav-crm -n 50"; exit 1; }
