# Aadhav Consultancy – Sales CRM

Web dashboard and API for the Aadhav Consultancy sales team, with connected companies (e.g. Creacora).

- **Main company (Aadhav):** leads, Meta lead ads, calls and recordings, live team, attendance (check-in/out, late mark, 3 breaks, idle logout), leave with approval and balance, holidays, reports with Excel/PDF export, users, settings, companies, access requests.
- **Manual lead entry:** admins and managers add walk-ins, phone enquiries and referrals with source, campaign, requirement, status, follow-up, first note and a duplicate check.
- **Connected companies:** leads-only workspace (dashboard, new leads, leads, follow-ups, lead history, update lead, users, profile). They can request read-only access to the Aadhav main panel; Aadhav admins/managers approve, reject or remove it.
- **Roles:** Admin, Sales Manager, Sales Worker. Every action is checked on the server.

---

## 1. What you need

- A server or VPS (Ubuntu 22.04/24.04 recommended, 1 GB RAM is enough to start)
- **Node.js 22 or newer** (`node -v`)
- A domain name pointing to the server (for HTTPS – needed for Meta webhooks and phone use)

No separate database server is needed. Data is kept in one SQLite file: `data/crm.db`.

## 2. Install

```bash
unzip aadhav-crm.zip && cd aadhav-crm
npm install --omit=dev
npm run setup            # asks for the main admin's name, phone/email and password
npm start                # runs on http://localhost:3000
```

Want to try it with sample people and leads first?

```bash
npm run setup:sample     # adds a sample team, leads and the Creacora company (password: demo1234)
```

Remove the sample users from the **Users** page (or delete the `data` and `uploads` folders and run `npm run setup` again) before going live.

## 3. Settings (environment variables)

Copy `.env.example` to `.env` and set the values, or set them in your process manager.

| Variable | What it is |
|---|---|
| `PORT` | Port to run on (default 3000) |
| `COOKIE_SECURE` | Set `1` when the site runs on HTTPS |
| `DATA_DIR` | Where the database is kept (default `./data`) |
| `UPLOAD_DIR` | Where call recordings are kept (default `./uploads`) |
| `META_APP_SECRET` | Meta app secret (Meta app → Settings → Basic) |
| `META_VERIFY_TOKEN` | Any secret word; type the same word in the Meta webhook setup |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | Backblaze B2 for call recordings (see section 5a). Leave empty to keep recordings on this server. |
| `S3_REGION` | Optional – worked out from the Backblaze endpoint |

To load `.env`: `node --env-file=.env server.js` (Node 20.6+), or use PM2's `ecosystem.config.js`.

## 4a. Quick install on a VPS (recommended – one command)

On a fresh **Ubuntu 22.04 or 24.04** VPS (e.g. Hostinger KVM 1):

1. Point the domain to the VPS: add a DNS **A record**, e.g. `crm` → the VPS IP address.
2. Open the VPS terminal (Hostinger: hPanel → VPS → **Browser terminal**, or `ssh root@<IP>`) and run:
   ```bash
   git clone https://github.com/whitewhaleagenc-ai/aadhav-crm.git /opt/aadhav-crm
   cd /opt/aadhav-crm
   sudo bash deploy/install.sh crm.yourdomain.com you@email.com
   ```
   GitHub asks for a username and password: use the GitHub username and a **personal access token**
   (GitHub → Settings → Developer settings → Fine-grained tokens → this repository only, **Contents: Read-only**).
3. It asks for the main admin's name, login and password, then finishes in about 5 minutes and prints the website address.

What it sets up: India time zone, Node.js 22, the CRM as a background service (starts on boot), Nginx, free HTTPS,
firewall, and a daily backup at 2:30 am (last 14 days in `backup/`). Run it again any time – it keeps your data.

| Task | Command |
|---|---|
| Update to the newest version | `sudo bash /opt/aadhav-crm/deploy/update.sh` |
| Change settings (Meta, Backblaze) | `sudo nano /opt/aadhav-crm/.env` then `sudo systemctl restart aadhav-crm` |
| Is it running? | `sudo systemctl status aadhav-crm` |
| See errors | `sudo journalctl -u aadhav-crm -n 100` |
| Backup now | `sudo -u crm bash /opt/aadhav-crm/deploy/backup.sh` |

Copy the backups off the server now and then (or use Backblaze B2 for recordings, section 5a).

## 4. Run it permanently by hand (PM2 + Nginx + HTTPS)

```bash
sudo npm install -g pm2
pm2 start ecosystem.config.js
pm2 save && pm2 startup
```

Nginx (replace `crm.yourdomain.com`):

```nginx
server {
  server_name crm.yourdomain.com;
  client_max_body_size 64m;
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

Then HTTPS: `sudo certbot --nginx -d crm.yourdomain.com`, and set `COOKIE_SECURE=1`.

## 5. Backups (important)

Back up these two folders every day: `data/` (database) and `uploads/` (call recordings – not needed once recordings are on Backblaze B2).

```bash
# example daily backup at 2am (crontab -e)
0 2 * * * cd /path/to/aadhav-crm && sqlite3 data/crm.db ".backup 'backup/crm-$(date +\%F).db'" && tar czf backup/uploads-$(date +\%F).tgz uploads
```

## 5a. Call recordings on Backblaze B2 (recommended)

Recordings are then kept safely outside the server, never run out of space, and are **never deleted automatically**.
Cost: first 10 GB free, then about $6.95 per TB a month (≈ ₹35/month for a year of recordings).

1. Sign up at backblaze.com → **B2 Cloud Storage**.
2. **Buckets → Create a Bucket**: any name (e.g. `aadhav-recordings`), Files in Bucket: **Private**. Copy the **Endpoint** shown on the bucket (e.g. `s3.us-west-004.backblazeb2.com`).
3. **Application Keys → Add a New Application Key**: allow access to that bucket only, type **Read and Write**. Copy the **keyID** and **applicationKey** (the key is shown only once).
4. Put them in `ecosystem.config.js` (the `env` part) – or in `.env` if you start with `node --env-file=.env server.js` – and restart (`pm2 restart ecosystem.config.js --update-env`):
   ```
   S3_ENDPOINT=https://s3.us-west-004.backblazeb2.com
   S3_BUCKET=aadhav-recordings
   S3_ACCESS_KEY=<keyID>
   S3_SECRET_KEY=<applicationKey>
   ```
5. Already have recordings on the server? Move them once: `npm run move-recordings` (safe to run again).

Settings in the CRM shows where recordings are stored. Playing works for everyone who may see the call;
**downloading a recording is for admins only** (⬇ next to each recording in Calls & recordings and in lead history).
The same settings also work with Cloudflare R2, Wasabi or Amazon S3.

## 6. Meta lead ads (Facebook / Instagram)

1. Create an app at developers.facebook.com and add **Webhooks**. Subscribe the **Page** object to the **leadgen** field.
   - Callback URL: `https://crm.yourdomain.com/meta/webhook`
   - Verify token: the same as `META_VERIFY_TOKEN`
2. Ask for these permissions in App Review: `leads_retrieval`, `pages_manage_metadata`, `pages_show_list`, `pages_read_engagement`, `ads_read`. Complete Business Verification.
3. Get a long-lived **Page access token** and install the app on the client's Facebook Page.
4. In the CRM: **Meta lead ads → Connect Meta** → enter the Page ID and token.
5. **Link a lead form** with its form ID and choose who gets its leads.

New leads arrive within seconds. Every hour the server also pulls the last 2 days of leads, in case a webhook was missed. Meta's Lead Ads Testing Tool can send test leads before app approval.

## 7. First steps after install

1. Log in as the main admin.
2. **Users** → add your sales manager and workers (each gets a phone/email login and a starting password).
3. **Settings** → late time, call target, breaks, idle logout, leave per year.
4. **Holidays** → check the list for this year.
5. **Companies** → add connected companies and their admin login.

## 8. Worker Android app

The app is in `android-app/` and uses the same server. GitHub builds the APK automatically: **Releases → AadhavCRM.apk**. See `android-app/README.md` for install and first use, and `API.md` for the API.

## 9. Files

```
server.js      web server, login, API, recordings, static files
actions.js     every change, with permission checks
state.js       what each person is allowed to see
db.js          database tables
meta.js        Meta lead ads webhook + hourly sync
storage.js     where recordings are kept (server disk or Backblaze B2)
deploy/        install.sh (one-command VPS install), update.sh, backup.sh
move-recordings.js  one-time move of recordings to Backblaze B2
setup.js       first-time setup (+ sample data)
public/        the web dashboard
data/          database (created on setup)  – back up
uploads/       call recordings              – back up
```
