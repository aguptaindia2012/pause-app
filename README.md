# Pause — cigarette control web app

Pause is a mobile-first Progressive Web App that helps you space out cigarettes.
Every cigarette starts a minimum gap (2 hours to begin with). If an urge comes during
the gap, the app suggests a glass of water first. It logs cigarettes, water and meals,
and shows weekly insights.

- Plain HTML, CSS and vanilla JavaScript. No build step, no backend, no accounts.
- All data stays on your device (IndexedDB, with a localStorage fallback).
- Works fully offline after the first visit, and can be installed to your home screen.

## Files

```
index.html          app shell
css/styles.css      styles (dark and light themes)
js/app.js           routing and UI
js/db.js            storage layer
js/timer.js         gap logic, countdown, weekly review
js/insights.js      weekly stats and SVG charts
manifest.json       PWA manifest
service-worker.js   offline cache (versioned)
icons/              app icons (192 and 512 px)
```

## Run locally

Service workers need `http://`, not `file://`. From this folder:

```
npx serve .
```

Then open the address it prints.

## Deploy to GitHub Pages

1. Create a GitHub repository (for example `pause-app`) and push these files to the `main` branch.
2. On GitHub, open the repository, then **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to *Deploy from a branch*. Choose branch **main**
   and folder **/ (root)**, then click **Save**.
4. After a minute or two the app is live at `https://<your-username>.github.io/pause-app/`.

All paths are relative (`./`), so the app works under the `/pause-app/` sub-path without changes.

## Install on your phone

Open the live URL in Chrome, tap the **⋮** menu, then **Add to Home screen** (or **Install app**).

## Publishing updates

1. Edit the files.
2. Open `service-worker.js` and bump `VERSION` (for example `v1.0.0` → `v1.0.1`). This gives the cache
   a new name, so installed copies download the new files.
3. Commit and push to `main`. GitHub Pages redeploys on its own. The app picks up the new version the
   next time it is opened while online, and reloads once.

## Back up your data

Data lives only on the device. Tap **Back up now** on the Home reminder, or go to **Settings → Back up now**.
On phones this opens the share sheet, so you can save the file to Google Drive, WhatsApp or Files. Elsewhere
the file downloads. Home shows a gentle reminder when the last backup is more than 7 days old.

**Import / restore backup** checks the file and shows a preview: number of records, date range, and how many
are new. It then **merges** the backup into your data. Records are matched by UUID, so importing the same
file twice never creates duplicates, and nothing on the phone is deleted.

## Data safety and future sync

- Every event has a UUID (`crypto.randomUUID`), an ISO UTC `timestamp`, and `createdAt`/`updatedAt`.
  This makes it ready to sync to a backend such as Supabase later.
- The database and backup files carry a `schemaVersion` (currently 2). `js/db.js` has migrations that
  run in a single all-or-nothing transaction, so an app update can't half-migrate or lose data. Older
  backups are migrated when you import them.
- The app calls `navigator.storage.persist()` so the browser doesn't clear the data on its own.
- When the service worker updates, it deletes only old `pause-*` file caches. It never touches
  IndexedDB or localStorage.

## Target device

Built only for Android Chrome, installed with Add to Home Screen. It's designed for portrait screens
360–430px wide, with orientation locked to portrait. On a wider screen the phone layout is centred.
It respects safe areas (notch and gesture bar), uses `dvh` units, and disables pull-to-refresh and
double-tap zoom. Logging gives a light haptic tap. The default theme is AMOLED black.
