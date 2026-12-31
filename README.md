# WMS Portal

Warehouse Management System web app (hosted on Vercel), Firebase Realtime Database & Cloud Functions email dispatcher, and Android WebView wrapper APK.

## Structure

- `index.html`, `style.css`, `app.js` — Web frontend (Firebase Auth + Realtime DB + Excel/Barcode/QR/PDF tools)
- `functions/` — Firebase Cloud Functions v2 (`sendDueDispatchEmails` scheduled dispatcher)
- `database.rules.json` — Firebase Realtime Database security rules & query indexes
- `app/`, `build.gradle`, `settings.gradle`, `gradle.properties` — Android WebView wrapper project
- `.github/workflows/build-apk.yml` — GitHub Actions workflow to build `WMS-Portal-debug-APK`

## Security & Action Authorization

No plaintext passcodes are stored in the repository.

- All database listeners attach only after Firebase Authentication confirms a signed-in user.
- Sensitive actions (Factory Reset, Session Restore, Inventory/Damage/ODA unlock, item deletion, SKU pattern changes, ODA clear) call `verifyWmsPasscode(role, message)`:
  1. If `wms_data/security_config` contains SHA-256 hex hashes (`adminPinHash` and/or `staffPinHash`), those hashes are checked.
  2. Otherwise (or if no PIN hash is configured), the input is verified against the signed-in user's **Firebase Auth login password** via `reauthenticateWithCredential`.

To set optional custom PIN hashes in Firebase Console (`wms_data/security_config`), generate a SHA-256 hex digest (for example, `printf '%s' 'YOUR_NEW_PIN' | sha256sum`) and store it under `adminPinHash` / `staffPinHash`.

## Deploy Firebase Rules & Functions

```bash
firebase deploy --only database,functions
```

Cloud Functions require secrets:
- `GMAIL_USER`
- `GMAIL_APP_PASSWORD`

## Build Android APK

The GitHub Actions workflow `.github/workflows/build-apk.yml` builds the debug APK automatically when `app/**`, `*.gradle`, `gradle.properties`, or the workflow file changes, or manually via `workflow_dispatch`.
