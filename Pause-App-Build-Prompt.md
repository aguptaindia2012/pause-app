# Build Prompt: "Pause" — Cigarette Control Web App (PWA)

## Role & goal
You are building a mobile-first Progressive Web App (PWA) called **Pause** that helps one user control cigarette consumption. Core rule: every cigarette must be spaced by a minimum gap (starting at 2 hours). Urges inside that gap are redirected to drinking water, because the user believes most urges are actually thirst. The app logs cigarettes, water and meals, and shows insights.

It will be hosted on **GitHub Pages** as a static site. No backend, no accounts, no external APIs. All data stays on the device.

## Tech constraints
- Plain **HTML + CSS + vanilla JavaScript** (ES modules). No build step, no frameworks, so it deploys to GitHub Pages as-is.
- Charts: draw with SVG/Canvas by hand, or load **Chart.js from a CDN** (jsDelivr). Nothing else external.
- Storage: **IndexedDB** (via a small wrapper) with a localStorage fallback. Wrap all storage calls in try/catch.
- PWA: `manifest.json` (name, icons 192/512, `display: standalone`, theme colour) + `service-worker.js` that caches all assets for **full offline use**.
- All paths **relative** (`./`) so it works under `https://<user>.github.io/<repo>/`.
- Timezone: use the device's local time (user is in IST).

## File structure
```
/index.html
/css/styles.css
/js/app.js        (routing, UI)
/js/db.js         (storage layer)
/js/timer.js      (gap logic, countdown)
/js/insights.js   (calculations + charts)
/manifest.json
/service-worker.js
/icons/icon-192.png, icon-512.png   (simple generated icons)
/README.md        (deployment steps for GitHub Pages)
```

## Data model
Store a list of events:
```js
{ id, type: "smoke" | "water" | "meal" | "urge_resisted",
  timestamp,              // ISO string
  early: boolean,         // smoke only: logged before gap ended
  mealType: "breakfast" | "lunch" | "dinner" | "snack",  // meal only
  withTeaCoffee: boolean, // meal only, optional
  amountMl: number }      // water only (default 250)
```
Settings object:
```js
{ startDate, baseGapMin: 120, weeklyIncrementMin: 10, gapCapMin: 240 | null,
  reductionPaused: false, manualAdjustMin: 0, glassMl: 250,
  endOfGapNotification: false, currentGapMin, lastGapReviewDate }
```

## Screens

### 1. Home (default screen)
- **Large circular countdown ring** in the centre showing time remaining in the current gap, e.g. `1:23:45`, updating every second.
  - Red/amber while locked; turns **green** when the gap has passed, then shows "Clear · 2h 14m since last cigarette" counting up.
  - If no cigarette is logged yet, show "No cigarette logged yet".
- Line under the ring: `Current gap: 2h 20m · Week 3`.
- Today strip: `Cigarettes 4 · Water 9 · Meals 3`.
- Three large thumb-friendly buttons at the bottom: **💧 Water**, **🍽️ Meal**, **🚬 Smoked**.
- **Screen Wake Lock API**: keep the screen on while Home is visible. Re-acquire on `visibilitychange`. Fail silently if unsupported.
- **Undo** toast (5 seconds) after every log entry.

### 2. Urge flow (tapping 🚬 while the gap is active)
Do NOT log immediately. Show a full-screen modal:
> "47 minutes to go. Drink a glass of water first."

Buttons:
- **💧 Drink water** → logs water, starts a **5-minute "check again" countdown** on the modal. When it ends, ask: "Still want to smoke?" → **No, urge passed** (logs `urge_resisted`) / **Yes** (returns to modal).
- **I resisted** → logs `urge_resisted`, closes.
- **Smoke anyway** (smaller, secondary style) → logs smoke with `early: true`. Neutral wording, no shaming.

If the gap has passed, 🚬 logs the cigarette straight away and restarts the timer.

### 3. Meal logging
Tapping 🍽️ opens a bottom sheet with 4 options: **Breakfast · Lunch · Dinner · Snack**. Pre-select by time of day: before 11:00 Breakfast; 11:00–16:00 Lunch; 19:00–23:00 Dinner; otherwise Snack. An optional "☕ with tea/coffee" toggle. Meals do not affect the timer.

### 4. History
- Grouped by day (newest first), each event with icon + time, swipe or long-press to delete/edit time.
- Per day: number of cigarettes, average gap, early count, water total (glasses + ml), urges resisted.
- **Daily timeline strip**: a horizontal 24h bar with 🍽️ 💧 🚬 markers in time order.
- Ability to add a past entry with a custom time (for things forgotten in the moment).

### 5. Insights (weekly view, with previous/next week navigation)
- Cigarettes per day (bar chart).
- **Target gap vs actual average gap** per week (line chart).
- Early vs on-time cigarettes, and urges resisted.
- **Post-meal analysis**: % of cigarettes within 30 min after a meal, split by meal type; flag tea/coffee meals separately.
- **Water vs urges**: average water in the 60 min before each cigarette vs before resisted urges.
- **Peak urge hours**: heat strip of cigarettes + urges by hour of day.

### 6. Settings
- Base gap, weekly increment (default 10 min), optional cap (default 4h, can be turned off).
- Pause automatic increase; step back 10 min manually.
- Glass size (ml).
- End-of-gap notification (default **OFF**; use the Notifications API only if the user enables it).
- **Export CSV** and **Export/Import JSON backup** (important, since data lives only on the device).
- Reset all data (with a confirmation step).

## Gap reduction logic (`timer.js`)
- Week number = whole weeks since `startDate`.
- Every 7 days from `startDate` (checked on app open), run a review of the past week:
  - If **early cigarettes ≤ 30%** of that week's cigarettes and reduction is not paused → `currentGapMin += weeklyIncrementMin`, capped at `gapCapMin`.
  - Otherwise keep the gap the same and show: "Holding at 2h 20m this week. You've got this."
  - Apply any `manualAdjustMin`.
- If several weeks were missed while the app was closed, run each week's review in order.
- After each review, show a one-time banner: "New gap: 2h 30m. Last week you averaged 2h 14m between cigarettes."
- Remaining time = (last smoke timestamp + currentGapMin) − now. Always compute from timestamps, never from a running counter, so it stays correct after the app is closed or the phone sleeps.

## Design & UX
- Mobile-first, one-hand use, buttons at least 64px tall, **no more than two taps for any log**.
- Calm, dark-first theme with a light mode toggle; system font stack; high contrast.
- Tone: supportive and neutral. Never guilt-tripping, never encouraging smoking. Notifications never say "time to smoke"; use "Your gap is complete" instead.
- Bottom tab bar: Home · History · Insights · Settings.
- Works fully offline after first load.

## Acceptance checklist
1. Logging a cigarette starts the countdown; it stays correct after closing/reopening the app.
2. Tapping 🚬 during the gap opens the urge flow; "Smoke anyway" records `early: true`.
3. The 5-minute check-again timer works and can log `urge_resisted`.
4. Meal sheet pre-selects the right meal by time of day.
5. Weekly review raises the gap by 10 min only when early cigarettes ≤ 30%, and respects the cap/pause settings.
6. The screen stays on while Home is open (on supported browsers).
7. CSV/JSON export and JSON import round-trip correctly.
8. Installable as a PWA ("Add to Home Screen") and works in airplane mode.
9. Deploys to GitHub Pages with no build step; README explains: push to repo → Settings → Pages → deploy from `main` branch root.

Deliver all files complete and working, with brief comments in the code.

## Deployment to GitHub Pages (do this after the build)
1. Initialise a git repo and commit all files.
2. If the GitHub CLI (`gh`) is installed and authenticated: create a public repo named `pause-app`, push to `main`, and enable GitHub Pages from the `main` branch root (`gh api` call to `/repos/{owner}/pause-app/pages`). Then print the live URL (`https://<username>.github.io/pause-app/`).
3. If `gh` is not available or not logged in, stop and give me beginner-friendly, numbered steps: install/log in to `gh` (or create the repo on github.com), push the code, and enable Pages under Settings → Pages.
4. Finally, tell me how to install it on my phone: open the URL in Chrome → menu → "Add to Home screen".
5. Explain how to publish future updates (commit + push; Pages redeploys automatically; the service worker should use a versioned cache name so updates show up).
