# API – for the worker Android app

The app itself is in `android-app/` (see its README).

Base URL: `https://crm.yourdomain.com`. All bodies are JSON unless noted.

## Login

`POST /api/login`  `{ "login": "9840011223", "password": "..." }`
→ `{ "ok": true, "token": "…", "state": {…} }`

Send the token on every request: `Authorization: Bearer <token>` (sessions last 30 days).

The API answers cross-origin requests (CORS), so the app can call it from its own screens. Only Sales Worker accounts are accepted by the app.

`POST /api/logout`  `{ "reason": "Manual logout" }`

## Read data

`GET /api/state` → everything the person may see:

```
{ "S": { "me", "users", "leads", "calls", "log", "leaves", "holidays", "campaigns", "meta", "settings" },
  "co", "main", "brands", "rootAdmin", "myAccess", "guest" }
```

A Sales Worker only receives leads assigned to them and their own calls and attendance. Calling this endpoint also counts as "online" for the live team board.

## Change data

`POST /api/act`  `{ "action": "<name>", …fields }` → `{ "ok": true, "msg": "…", "state": {…} }` or `{ "error": "…" }` with status 400/403/404.

| Action | Fields | Who |
|---|---|---|
| `checkin` / `checkout` | – | worker, manager (main company) |
| `breakStart` | `key` (`tea1`, `tea2`, `lunch`) | worker |
| `breakEnd` | – | worker |
| `idle` | `start` (ms time of last activity) | worker – then call `/api/logout` with a reason |
| `callStart` | `lead` | worker |
| `callSave` | `lead`, `dur` (seconds), `t0` (start ms), `status`, `note`, `follow` (ms, for Call back/Busy) → returns `callId` | worker |
| `leadUpdate` | `lead`, `status`, `note`, `follow` | anyone with the lead |
| `addNote` | `lead`, `text` | anyone with the lead |
| `setEmail` | `lead`, `email` | anyone with the lead |
| `leaveApply` | `type` (`Casual leave`, `Sick leave`, `Half day`, `Emergency leave`), `from`, `to` (YYYY-MM-DD), `reason` | worker, manager |
| `profileSave` | `phone`, `email` | anyone |
| `passwordChange` | `old`, `password` | anyone |

Statuses: `New`, `Interested`, `Call back`, `Busy`, `Not reachable`, `Not interested`, `Converted`.

## Call recording upload

After `callSave`, upload the phone's recording file:

`POST /api/calls/<callId>/recording` – `multipart/form-data`, field name `file` (m4a, amr, mp3, aac, wav, 3gp, ogg, opus; max 60 MB).

Play a recording: `GET /api/recordings/<callId>` (same login rules).

## App flow (suggested)

1. Login → keep the token.
2. Home: `GET /api/state` every 30–60 s (also keeps the worker "online").
3. Tap Call → `callStart` → open the phone dialer.
4. Call ends → read the newest file in the phone's call-recording folder → `callSave` → upload the file with the returned `callId`.
5. Breaks, check-in/out and idle logout use the actions above.
