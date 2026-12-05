#!/usr/bin/env bash
# Aadhav Consultancy CRM – one-command install on a fresh Ubuntu 22.04 / 24.04 VPS.
#
#   1. Point your domain (e.g. crm.aadhavconsultancy.com) to the VPS IP address (DNS "A" record).
#   2. Put this project on the VPS and run, from inside the project folder:
#         sudo bash deploy/install.sh crm.aadhavconsultancy.com you@email.com
#
# It installs Node.js, the CRM, a background service, Nginx, free HTTPS, a firewall and daily backups.
# Safe to run again – finished steps are skipped and your data is kept.
set -euo pipefail

DOMAIN="${1:-}"
EMAIL="${2:-}"
say()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*"; }

[ "$(id -u)" -eq 0 ] || { echo "Please run with sudo:  sudo bash deploy/install.sh <domain> <email>"; exit 1; }
if [ -z "$DOMAIN" ] || [ -z "$EMAIL" ]; then
  echo "Usage:  sudo bash deploy/install.sh crm.yourdomain.com you@email.com"; exit 1
fi
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -f "$APP_DIR/server.js" ] || { echo "Run this from the aadhav-crm folder (server.js not found)."; exit 1; }
cd "$APP_DIR"

say "1/9 India time zone"
timedatectl set-timezone Asia/Kolkata 2>/dev/null || ln -sf /usr/share/zoneinfo/Asia/Kolkata /etc/localtime

say "2/9 System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates gnupg git nginx certbot python3-certbot-nginx sqlite3 ufw build-essential python3

# small servers: add swap so installing packages never runs out of memory
if [ "$(awk '/MemTotal/{print $2}' /proc/meminfo)" -lt 2000000 ] && ! swapon --show | grep -q .; then
  say "Adding 2 GB swap (small server)"
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

say "3/9 Node.js 22"
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
echo "Node $(node -v)"

say "4/9 CRM packages"
id crm >/dev/null 2>&1 || useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin crm
mkdir -p "$APP_DIR/data" "$APP_DIR/uploads" "$APP_DIR/backup"
npm ci --omit=dev --no-audit --no-fund

say "5/9 Settings (.env)"
if [ ! -f .env ]; then
  VERIFY="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  cat > .env <<ENV
PORT=3000
COOKIE_SECURE=0
TZ=Asia/Kolkata
DATA_DIR=$APP_DIR/data
UPLOAD_DIR=$APP_DIR/uploads
# Meta lead ads (README section 6)
META_APP_SECRET=
META_VERIFY_TOKEN=$VERIFY
# Backblaze B2 for call recordings (README section 5a) – empty = keep them on this server
S3_ENDPOINT=
S3_REGION=
S3_BUCKET=
S3_ACCESS_KEY=
S3_SECRET_KEY=
ENV
  echo "Created .env"
else
  echo ".env already there – kept"
fi
chmod 600 .env
chown -R crm:crm "$APP_DIR"

say "6/9 Main admin login"
if sudo -u crm env DATA_DIR="$APP_DIR/data" node -e "const {db}=require('./db');process.exit(db.prepare('SELECT 1 FROM companies WHERE is_main=1').get()?0:1)"; then
  echo "Admin already set up – skipped"
else
  echo "Create the main admin (the client's owner). Use a 10-digit phone number or an email to log in."
  sudo -u crm env DATA_DIR="$APP_DIR/data" node setup.js
fi

say "7/9 Background service (starts on boot, restarts if it stops)"
cat > /etc/systemd/system/aadhav-crm.service <<UNIT
[Unit]
Description=Aadhav Consultancy CRM
After=network.target

[Service]
Type=simple
User=crm
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
Environment=NODE_ENV=production
ExecStart=$(command -v node) server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable aadhav-crm >/dev/null
systemctl restart aadhav-crm
sleep 2
systemctl is-active --quiet aadhav-crm || { warn "The CRM did not start. See: journalctl -u aadhav-crm -n 50"; exit 1; }

say "8/9 Website address, firewall and HTTPS"
cat > /etc/nginx/sites-available/aadhav-crm <<NGINX
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;
    client_max_body_size 64m;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 180s;
    }
}
NGINX
ln -sf /etc/nginx/sites-available/aadhav-crm /etc/nginx/sites-enabled/aadhav-crm
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx
ufw allow OpenSSH >/dev/null && ufw allow 'Nginx Full' >/dev/null && ufw --force enable >/dev/null
HTTPS=0
if certbot --nginx -d "$DOMAIN" -m "$EMAIL" --agree-tos --non-interactive --redirect; then
  HTTPS=1
else
  warn "HTTPS could not be set up yet. Usually the domain doesn't point to this server yet."
  warn "When it does, run:  sudo certbot --nginx -d $DOMAIN -m $EMAIL --agree-tos --redirect"
fi

say "9/9 Daily backup (2:30 am, last 14 days kept in $APP_DIR/backup)"
chmod +x "$APP_DIR/deploy/"*.sh
echo "30 2 * * * crm /bin/bash $APP_DIR/deploy/backup.sh >> $APP_DIR/backup/backup.log 2>&1" > /etc/cron.d/aadhav-crm
chmod 644 /etc/cron.d/aadhav-crm

URL="http://$DOMAIN"; [ "$HTTPS" = 1 ] && URL="https://$DOMAIN"
VT="$(grep '^META_VERIFY_TOKEN=' .env | cut -d= -f2)"
printf '\n\033[1;32m✔ Aadhav CRM is installed.\033[0m\n\n'
echo "  Website:            $URL"
echo "  Worker app server:  $DOMAIN"
echo "  Meta webhook URL:   https://$DOMAIN/meta/webhook   (verify token: $VT)"
echo
echo "  Status:   sudo systemctl status aadhav-crm"
echo "  Logs:     sudo journalctl -u aadhav-crm -f"
echo "  Settings: sudo nano $APP_DIR/.env   then   sudo systemctl restart aadhav-crm"
echo "  Update:   sudo bash $APP_DIR/deploy/update.sh"
echo "  Backup now: sudo -u crm bash $APP_DIR/deploy/backup.sh"
