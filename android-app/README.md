# Aadhav CRM – worker Android app

The app for sales workers. It logs in to the same CRM server as the website.

## Get the APK

You don't need Android Studio. Every change to this folder on GitHub builds the app automatically:

1. Open the repository on GitHub → **Releases** (right side of the main page).
2. Open the newest **Aadhav CRM app** release and download **AadhavCRM.apk**.
3. Send the APK to the worker's phone (WhatsApp/Drive/USB), open it and allow "Install unknown apps".

You can also start a build by hand: **Actions → Build Android app → Run workflow**.

## First use on the phone

1. Open **Aadhav CRM** and allow the permissions it asks for:
   - **Phone** – call the customer straight from the app
   - **Call logs** – read the real call length
   - **Music and audio / Files** – find the call recording
2. Turn on **automatic call recording** in the phone's own dialer (Samsung, Xiaomi, OnePlus, Vivo, Realme and others have it).
3. Log in with the CRM website address (for example `crm.yourcompany.com`), the worker's phone number and password.

"Try demo with sample data" shows the app without a server.

## What the worker can do

- Check in / check out (late mark after the set time) and take the 3 breaks with a timer
- See only their own leads: new leads, search, filter by status
- Call with one tap → after the call the app fills in the call length from the call log, finds the new recording, and asks for the result, note and next follow-up → saves the call and uploads the recording
- Choose the recording file by hand if it wasn't found
- WhatsApp the customer, add notes, update a lead without calling
- Follow-ups grouped as Overdue / Today / Upcoming
- Apply for leave and see the balance and status, change password
- Logged out after the set idle time (15 min) while checked in

Admins and managers use the website; the app only accepts Sales Worker logins.

## Files

| File | What it is |
|---|---|
| `app/src/main/assets/index.html` | All the app screens (HTML/JS) |
| `app/src/main/java/.../MainActivity.java` | Android part: dialing, call log, finding and uploading recordings |
| `app/src/main/AndroidManifest.xml` | App name, icon, permissions |
| `app/debug.keystore` | Signing key, made by the first GitHub build and kept so new versions install over old ones. For the Play Store make your own key. |
| `../.github/workflows/android.yml` | The automatic build |

Change the version in `app/build.gradle` (`versionCode`, `versionName`) for each new release.
