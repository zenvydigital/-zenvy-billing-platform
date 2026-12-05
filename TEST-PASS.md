# Test Pass — 1-to-3-Day Limited Test Access (Pass 18)

The owner's strict rule: **NO standard free trials (no 7/14/30-day).**
The ONLY trial-like access is a **1-day (24h) or maximum 3-day (72h)
limited Test Pass**, granted by the Super Admin. Nothing more, under any
circumstances. The words **"Free Trial" never appear in any user-facing
copy** — it is always a "Test Pass" / "Test Access". The app's old
14-day trial is gone (Pass 11 ended it; `POST /api/public/start-trial`
and `POST /subscriptions/trial` return 410).

## Policy

- A clinic asks for test access from the marketing site
  ("Request 1-to-3 Day Clinic Test Pass") or directly via the API.
  It picks a preferred duration: **1 Day (24h)** or **3 Days (72h)**.
- The **Super Admin (platform owner, role `owner` + `clinic_id` NULL)**
  approves the request and sets the timer to **24 Hours or 72 Hours**,
  or rejects it. Approving creates the clinic (or links an existing
  clinic by email — never a duplicate) and starts the pass
  (`started_at = now`, `expires_at = now + duration`).
- The Super Admin can also (re)grant/extend a pass for any existing
  clinic, or activate full paid access.
- **Auto-lock:** the moment a pass expires, the account locks
  automatically. The clinic can still **read** its own data (so it can
  see what it would lose) but **cannot create or submit anything** —
  writes are refused with a 402 pointing at the paid plan. Upgrading to
  the paid $500/month plan (Paddle checkout, or the owner's
  activate-paid fallback) restores full access.
- A clinic that never had a pass (status `none`, no expiry) is NOT
  "expired" — it keeps the generic subscribe message and blocked reads.
- The clinic dashboard shows a **countdown banner** at the top while
  the pass is live ("Test Access Active: 47 Hours 12 Minutes
  Remaining"), recomputed every minute, turning red/urgent under
  6 hours. When expired it shows the upgrade prompt with a Subscribe
  button instead. Paid clinics see no banner.

## Data model (migration 029)

`clinics` gains:

- `access_status` TEXT — `test_pass` | `paid` | `locked` | `expired`
  (default `test_pass` for new rows; the migration backfills existing
  rows: paying → `paid`; legacy `trial` with a future `trial_ends_at`
  → `test_pass` with `expires_at = trial_ends_at`; past trial →
  `expired`; everything else → `locked` with no expiry).
- `test_pass_started_at` / `test_pass_expires_at` TIMESTAMPTZ —
  **full datetimes, never date-only** (the countdown needs the exact
  hour/minute; `cleanRow`'s `isoDate` would strip the time, so these
  fields are never passed as date fields).
- `test_pass_duration_hours` INT — 24 or 72 only (CHECK).
- `test_pass_granted_by` INT — the owner's user id (nullable).

`test_pass_requests` (new table): `id`, `clinic_name`, `doctor_name`,
`email`, `phone`, `preferred_duration_hours` INT (24 or 72, CHECK),
`status` TEXT (`pending` | `approved` | `rejected`, default
`pending`), `clinic_id` INT nullable (set on approval), `created_at`,
`decided_at`, `decided_by`. Index on `(status, created_at DESC)`.

## Endpoints

Public (no auth, rate-limited 5/hour per IP — shared with signup):

| Method | Path | Notes |
|---|---|---|
| POST | `/api/public/test-pass-request` | `{ clinicName, doctorName, email, phone, preferredDurationHours (24\|72) }` → `201 { ok:true, requestId }`. Bad email / bad duration / missing field → 400. |

Super Admin only (`requirePlatformOwner` — role `owner` + `clinic_id`
NULL; clinic users get 403, no session gets 401):

| Method | Path | Notes |
|---|---|---|
| GET | `/api/admin/test-pass-requests` | Pending first, newest first, with `{ pending, approved, rejected }` counts. |
| POST | `/api/admin/test-pass-requests/:id/approve` | `{ durationHours (24\|72) }` → creates (or links by email) the clinic + starts the pass. A second approve of the same request → 409. A second request for the same email reuses the same clinic (no duplicate). |
| POST | `/api/admin/test-pass-requests/:id/reject` | Marks rejected. A second reject → 409. |
| POST | `/api/admin/clinics/:clinicId/test-pass` | `{ durationHours (24\|72) }` — (re)grant or extend a pass for an existing clinic (expiry = now + duration). |
| POST | `/api/admin/clinics/:clinicId/activate-paid` | Full paid access: `access_status='paid'`, test-pass expiry + duration cleared. (Owner fallback — Paddle is the normal path.) |
| GET | `/api/admin/clinics/overview` | `active` (live passes, with `testPassHoursRemaining`), `expired` (had a pass, it ran out — including a live `test_pass` row whose expiry already passed, so it shows up even before the sweep runs), `paid`, and `counts`. Clinics that never had a pass are NOT listed under expired. |

Signup (`POST /api/public/start-signup`): if a clinic with the same
email already exists **with no users yet** (an approved Test Pass
clinic), the signup reuses it instead of creating a duplicate, and the
response note names the live pass + its expiry date (MM/DD/YYYY).
A clinic that already has users is never reused.

## Auto-lock rule (exact behaviour)

Enforced in `requireActiveSubscription` (`src/middleware.js`), which
every billing route runs through:

- **Live pass** (expiry in the future): full access, reads + writes.
- **Expired pass** (a pass was granted and its expiry has passed):
  - **Writes** (POST / PATCH / DELETE, anything but GET/HEAD) →
    **402** with the exact message:
    `Your 1-to-3-day test pass has expired — upgrade to the paid $500/month plan to continue using your data.`
  - **Reads** (GET / HEAD) → pass through (200). The clinic sees its
    own data, the countdown banner switches to the upgrade prompt.
- **Never had a pass** (`none`, no expiry): the generic 402 on all
  methods (unchanged Pass 11 behaviour).
- **Paid** (`subscription_status='active'` or `access_status='paid'`):
  full access, no banner.

The gate computes expiry **live on every request**, so a pass locks
the moment it runs out — it does not wait for the sweep.

**Daily sweep:** `sweepExpiredTestPasses(q)` (exported from
`src/test-pass.js`) flips past-expiry live passes to `access_status =
'expired'` (returns `{ expired, clinicIds }`). It is wired into
`runDailySweep` (`src/automation.js`), which runs on the existing
`POST /api/internal/run-daily` cron route — the sweep result appears
as `summary.testPassSweep`. It is NOT an automation rule (no toggle):
it always runs first.

**Design decision (owner's spec did not settle it):** a locked clinic
**CAN export/read its data** — it cannot create or submit anything.
That is the safer option: the clinic can see (and take) what it would
lose, which is also the honest sales position.

## Frontend

- **Banner** (`#testPassBanner` in `public/index.html`, styles in
  `public/style.css` mirroring `#simBanner` + a red `.urgent`
  variant): filled by `refreshTestPassBanner()` in `public/app.js`
  from the current clinic row; called on every tab render and once a
  minute by a ticker started in `showApp()`. Pure helper
  `testPassBannerHtml(clinic, nowMs)` returns `{ html, urgent }` or
  `null` (paid / never-had-a-pass → no banner).
  - Live: `Test Access Active: 47 Hours 12 Minutes Remaining` (or
    `32 Minutes Remaining` under an hour); red pill + red banner
    under 6 hours.
  - Expired: `Test Pass Expired — Your 1-to-3-day test pass has
    expired — your data is still here. [Upgrade to $500/month]` (a
    `goto-tab` Subscribe button).
- **Super Admin tab "Test Passes"** (platform owner only —
  `visibleTabs()` gates it on `isZenvyOwner()`; the server still
  enforces 403, the UI only hides): pending requests (Approve 24h /
  Approve 72h / Reject), active passes (hours remaining, Extend 24h /
  72h, Activate paid), expired/locked (Activate paid), paid clinics,
  counts. Works with no clinic selected (like Automation / Costs).
- **Landing:** a clinic on a live OR expired Test Pass lands on the
  Dashboard (banner shows); only a clinic with no pass and no payment
  lands on Subscribe.

## Shared helpers (`src/test-pass.js`)

`TEST_PASS_DURATIONS = [24, 72]`, `TEST_PASS_EXPIRED_MESSAGE`,
`isValidDuration`, `testPassState(clinic, nowMs)` (`paid` |
`test_pass` | `expired` | `locked` | `none`), `testPassHoursRemaining`
(fractional, null when no live pass), `formatTestPassRemaining`
(`"47 Hours 12 Minutes Remaining"` / `"32 Minutes Remaining"`),
`isTestPassExpired` (true only when a pass was granted and ran out),
`grantTestPass(q, clinicId, durationHours, grantedBy)`,
`activatePaid(q, clinicId)`, `sweepExpiredTestPasses(q, now)`.

## Tests

`test/pass18-test-pass.test.js` — **84 checks** (pg-mem backend
routes + vm frontend renders, following the pass17 pattern). Run with
`node test/pass18-test-pass.test.js`. Full suite must stay green.
