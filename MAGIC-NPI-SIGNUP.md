# Magic NPI Auto-Fill Signup & Onboarding (Pass 22)

The capstone signup flow: a clean 3-step progressive wizard that takes a
real US ABA clinic from "I have an NPI" to a live 1-to-3-day Evaluation
Pass in about a minute — then, in one click, to live Stedi billing.

It is a wizard ON TOP of Pass 18 (test pass), Pass 19 (wallet + plans),
Pass 20 (ABA features) and Pass 21 (anti-fraud). It reuses every one of
those flows; it does not rebuild any of them.

## Step 1 — Instant Clinic Lookup (15 seconds)

**Screen:** `#magic-signup` (public, no sign-in). ONLY four fields:

| Field | Input |
|---|---|
| 10-digit US NPI | `npi`, numeric, exactly 10 digits |
| Work Email | `workEmail` |
| Phone | `phone` |
| Preferred Evaluation Pass | radio: **1 Day (24h)** / **3 Days (72h)** — 3 Days is the default |

**Endpoint:** `POST /api/public/signup/lookup`
`{ npi, workEmail, phone, preferredDurationHours: 24 | 72 }`
(public, no auth, 5/hour per IP shared limiter + the Pass 21 honeypot
field `website`).

1. The NPI must be exactly 10 digits (else 400).
2. It is verified live against the **free public NPPES NPI Registry**
   (`https://npiregistry.cms.hhs.gov/api/?version=2.1&number=<npi>`,
   no key, 10s timeout) — the Pass 21 `verifyNpi` in `src/npi.js`,
   reused, no second NPPES call anywhere. An invalid, inactive or
   not-found NPI returns 400 with a plain message and the signup is
   **blocked immediately — no session is ever created**.
3. On success the response carries the auto-fetched **Official Clinic
   Name, Practice Address, City/State, Taxonomy Description**, and the
   UI shows them in the auto-filled clinic panel.
4. A `signup_sessions` row is created with status `step1` and the
   email type from `isBusinessEmail` (Pass 21). A **free personal
   email** (@gmail.com, @yahoo.com, …) is accepted but the session is
   tagged **"Pending Super Admin Verification"** — it never blocks the
   test pass itself, it only flags the queue row for a manual check.
5. The lookup triggers the Step 2 OTP send (the existing email-code
   flow, purpose `magic_signup`, 10-minute expiry). A repeat lookup
   for the same NPI + email reuses the open session instead of
   creating a duplicate row.

## Step 2 — Email OTP + Pre-Loaded Sandbox

**Screen:** `#magic-signup` → OTP screen. Just the 6-digit code entry +
a "Send a new code" link (rate-limited).

**Endpoints:**
- `POST /api/public/signup/verify-otp` `{ sessionId, otp }`
- `POST /api/public/signup/resend-otp` `{ sessionId }`

The OTP is the platform's **existing 6-digit email-code flow**
(`src/email-codes.js`, Resend) — one OTP system, one table, one verify
path. The wizard adds a new purpose, `magic_signup`, with a per-request
TTL override:

| Purpose | Code expiry |
|---|---|
| `magic_signup` (this wizard) | **10 minutes** |
| `signup_verify`, `password_reset` (unchanged) | 30 minutes |

Codes are stored only as bcrypt hashes, never plaintext; a wrong or
expired code is the generic 400 and the pass is **not** activated.

On success the pass activates **immediately** via the existing
`grantTestPass` (Pass 18) — the clinic is created or linked by email
exactly the way the test-pass approval does it — and the session moves
to `active` with its `clinic_id`. Replaying an already-activated
session returns the same answer without re-checking the (consumed)
code.

**Pre-loaded ABA Demo Environment** (seeded at activation by
`loadMagicSignupDemoData` in `src/sample-data.js`, an extension of the
existing seeder — not a second one):

- **5 sample ABA patients** — L.M. (BCBS, M-1001), T.K. (Aetna,
  M-1002), A.B. (UHC, M-1003), J.D. (BCBS, M-1004), S.P. (Cigna,
  M-1005)
- **2 sample authorizations** — AUTH-MAGIC-1: L.M., BCBS, CPT 97153,
  40 units; AUTH-MAGIC-2: T.K., Aetna, CPT 97155, 20 units
- **2 completed sessions with signed notes** (Pass 20 compliant:
  start/end time, RBT therapist, supervising BCBA Dr. Ana)
- **3 sample claims** — C1 clean 97153 $240, C2 clean 97155 $160,
  C3 draft 97153 $240

All of it is marked demo data (`is_demo` on patients/claims; auths
and sessions are tied to demo patients, the same convention as the
existing sample data) and the dashboard shows it as such. The existing
**1-click "Clear demo data"** (`POST /api/clinics/:clinicId/demo/remove`)
deletes exactly this set and nothing else.

**Zero-loss rule:** live Stedi submissions are strictly disabled
during the pass — enforced by the Pass 21 live-Stedi lock
(`src/routes/stedi.js`, production-only). The wizard adds no second
lock.

**Account signup after the wizard:** the wizard creates no user
account (Step 1 has no name/password). The done screen sends the
clinic to `#subscribe`; the normal paid signup **reuses the wizard's
clinic by email** (the Pass 18 reuse rule — only clinics with no users
are reused) and the standard sample-data load is **skipped when demo
patients already exist**, so the wizard set is never doubled.

## Step 3 — 1-Click "Go Live" Upgrade

The existing countdown banner (Pass 18) gains a **"Go Live & Submit
Real Claims"** button (live passes only). It opens a 3-part checklist
modal (`POST /api/clinics/:clinicId/go-live-check`, `src/routes/go-live.js`):

1. **Digital HIPAA BAA & Terms Acceptance** — BAA summary + 1-click
   e-signature, calling the existing `POST /api/clinics/:clinicId/baa-sign`
   (Pass 21; timestamp + IP already logged there).
2. **Monthly Plan + Clinic Credit Card Attachment** — the existing
   plan switcher (Core $500 / Growth $799 / Enterprise $1,199) +
   the existing Paddle card attachment (3D Secure). The checklist
   reads "done" when the subscription is `active` — paying through
   Paddle means a card was attached and charged at checkout, so
   `active` is the observable state; there is no separate card-on-file
   check.
3. **Prepaid Claim Wallet Initial Top-Up** — the existing top-up
   ($50 or $100, ACH 0% fee by default) via `POST /wallet/topup`.
   "Done" means balance > $0.

Each item shows Done/Pending. When **all three are done**, the
endpoint re-runs the Pass 21 `checkLiveStediUnlocked` and flips
`live_stedi_unlocked` to `true` — never a partial unlock. If the
checklist reads done but a gate still fails (e.g. the NPI was never
verified), the response names the missing gates instead of unlocking.
The linked signup session moves to `live`, and the banner changes to
**"Live — real claim submissions unlocked."**

The checklist never re-implements any of the three flows — it only
surfaces the existing ones in one place.

## Super Admin Signup Control Panel

The Super Admin **Test Passes** tab gains two sections, fed by
`GET /api/admin/signup-sessions` (platform owner only; `?status=`
filter, `?abandoned=1`):

### Signup & Risk Queue

A real-time table of `signup_sessions`: Clinic Name, Verified NPI
status, Email type (Work vs Free — free emails carry the "Free email —
manual review" tag), Selected Pass (1 vs 3 Days), Time Remaining,
and 1-click actions:

- **Extend** — 24h or 72h. The cap is **3 days in total from the pass
  start**: a 24h pass + 24h = 48h is allowed; anything that would pass
  72h total is refused (400, "A test pass can be extended to at most
  3 days in total"). A 72h pass cannot be extended at all.
- **Freeze / Ban** — `POST /api/admin/signup-sessions/:id/freeze`.
  The session moves to `frozen` and the clinic flips to
  `access_status = 'locked'` + `is_frozen = TRUE` (its live pass
  expiry is set to now). The existing lock behaviour applies: **reads
  stay open (200), writes are refused (402)** — "This clinic is
  frozen — contact Zenvy to restore access." Re-granting a Test Pass
  or activating paid clears `is_frozen` (the owner's unfreeze path).
  The freeze gate is checked **first** in `requireActiveSubscription`,
  before the subscription check, so it also blocks a paid clinic.
- **Approve for Live Stedi Billing** — `POST
  /api/admin/signup-sessions/:id/approve-live`. Runs the existing
  `checkLiveStediUnlocked`; on success the clinic unlocks and the
  session moves to `live`; otherwise 409 naming the missing gates
  (NPI verification / subscription / wallet top-up / BAA).

### Abandonment Recovery

Sessions with status `step1` / `otp_pending` and `last_step_at` more
than **1 hour** old — clinics that entered their NPI in Step 1 and
never finished Step 2. The list shows NPI, email, phone, last step and
time since. Abandonment is **computed, never stored** (helper
`isAbandoned` in `src/routes/signup-sessions.js`); there is no flag
column.

## Schema (migration 034)

`db/migrations/034_magic_npi_signup.sql` (also appended to
`db/all-migrations.sql`):

- `signup_sessions` — `id`, `npi` (10 digits), `clinic_name`,
  `practice_address`, `city`, `state`, `taxonomy`, `work_email`,
  `email_type` CHECK (`work`/`free`), `phone`,
  `preferred_duration_hours` INT CHECK (24|72), `otp_verified`,
  `otp_code_hash`, `otp_expires_at`, `status` CHECK
  (`step1`/`otp_pending`/`verified`/`active`/`abandoned`/`live`/
  `frozen` — `frozen` is extra, needed for Freeze/Ban),
  `clinic_id` REFERENCES clinics, `last_step_at`, `created_at`;
  indexes on `(status, last_step_at)`, `work_email`, `clinic_id`.
- `clinics.is_frozen` BOOLEAN DEFAULT FALSE.
- The `email_codes.purpose` CHECK is widened to allow
  `magic_signup` (migration 015 only allowed `signup_verify` +
  `password_reset` — without this the wizard code could never be
  stored, and the lookup would answer 201 while no code ever
  arrived). The constraint is unnamed in 015, so the migration drops
  both possible names (`email_codes_purpose_check` on real Postgres,
  `email_codes_constraint_1` in pg-mem) and re-adds one explicit
  constraint.

## Files

| Area | File |
|---|---|
| Migration | `db/migrations/034_magic_npi_signup.sql` (+ `db/all-migrations.sql`) |
| OTP | `src/email-codes.js` (purpose `magic_signup`, `MAGIC_SIGNUP_CODE_TTL_MS` = 10 min), `src/trial-emails.js` (purpose-aware code email copy) |
| Demo seeder | `src/sample-data.js` (`loadMagicSignupDemoData`) |
| Wizard routes | `src/routes/public.js` (`/signup/lookup`, `/signup/verify-otp`, `/signup/resend-otp`; start-signup demo guard) |
| Go-Live | `src/routes/go-live.js` (new), mounted at `/api/clinics/:clinicId` |
| Admin queue | `src/routes/signup-sessions.js` (new), mounted at `/api/admin` |
| Freeze gate | `src/middleware.js` (`is_frozen` first in `requireActiveSubscription`), `src/test-pass.js` (grant/activate clear it) |
| Frontend | `public/index.html` (`#modalRoot`), `public/style.css` (modal + honeypot), `public/app.js` (wizard screens `#magic-signup`, banner Go Live button, `goLiveChecklistHtml`, click actions, Test Passes queue + abandonment) |
| Tests | `test/pass22-magic-npi.test.js` — **102 checks** |

## Tests

Run with `node test/pass22-magic-npi.test.js` (wired into `npm test`).

Covered: Step 1 lookup (valid NPI via mocked NPPES → clinic details +
session `step1`; invalid/not-found/deactivated/non-10-digit NPI → 400
+ no session; free email → `email_type` free + "Pending Super Admin
Verification"; honeypot → 400); Step 2 OTP (wrong/expired code → 400
+ pass not activated; correct code → 24h/72h pass via `grantTestPass`
+ 5 patients + auths 97153/97155 + 3 claims marked demo; replay is
idempotent); Step 3 Go-Live (checklist pending → done item by item
through the existing endpoints; BAA + paid but no wallet top-up stays
locked); Super Admin panel (queue + abandonment 1-hour rule; extend
beyond 72h total refused; freeze locks writes 402 / reads 200, and a
re-grant unfreezes; approve-live 409 naming missing gates); demo clear
(removes the 5 + 2 + 3 + 2 and nothing else — the other clinic and the
real rows survive); account signup reuses the wizard clinic without
double-seeding; vm renders (wizard screens, banner, checklist modal,
queue + abandonment).
