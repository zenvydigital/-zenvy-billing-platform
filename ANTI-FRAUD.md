# Anti-Fraud, Security, Legal Shield + Growth Engine (Pass 21)

The owner's rules (5 Dec 2026): only real US ABA clinics get access.
Live Stedi stays locked during the test pass. The clinic — not Zenvy —
is legally responsible for its own medical claims. Referral credit is
$50. This document is the single operational summary; the enforceable
BAA text is `BAA-TERMS.md` (terms_version `v1`).

## 1. NPI verification — mandatory

- The test-pass request (`POST /api/public/test-pass-request`) now
  **REQUIRES** a 10-digit US NPI (`npi`) and a business email
  (`business_email`). A missing or non-10-digit NPI is a plain 400.
- The NPI is verified **live** against the free public **NPPES NPI
  Registry** (`https://npiregistry.cms.hhs.gov/api/?version=2.1&number=<npi>`,
  no key) — `src/npi.js` `verifyNpi(npi)`. The registry returns the
  clinic's official name, practice address, city/state and taxonomy.
  - Found + active → `npi_verification_status = 'verified'`.
  - Not found / inactive / deactivated → the request is **refused
    (400)**. The system fails closed: an NPI the registry does not
    know is never accepted.
  - The live Stedi test proved the same rule on the other side: Stedi
    rejects fake NPIs against the NPPES registry too.
- **Business-email rule** — `src/npi.js` `isBusinessEmail(email)`:
  free providers are **gmail, yahoo, hotmail, outlook, live, aol,
  icloud, protonmail, zoho**. A request from a free email is **not**
  refused, but it is flagged `npi_verification_status = 'manual_review'`
  and the Super Admin Test Passes tab shows a **"Free email — manual
  review"** tag. A work/business domain is verified normally.
- **Super Admin override** — `POST /api/admin/test-pass-requests/:id/verify-npi`
  `{ status: 'verified' | 'failed' }` lets the platform owner manually
  verify (or fail) an NPI, and sets `npi_verified` on the linked clinic.
- **Website 1 note:** the request-access form posts to the Cloudflare
  Worker, which is out of scope for this pass. The Worker payload
  should carry `npi` + `business_email` so the same checks apply there.

## 2. Live Stedi lock — the three gates

Live (production) Stedi submissions are **LOCKED** until all three
gates pass. Sandbox Stedi stays open — it is the demo/evaluation path
(no real claim, no real money) — and the built-in simulation submit
stays open. Only the production route is refused.

- **The exact lock message** (HTTP 402, from `src/npi.js`
  `LIVE_STEDI_LOCKED_MESSAGE`):
  > "Live Stedi billing is locked — complete your NPI verification,
  > subscription + wallet top-up, and HIPAA BAA signature to unlock
  > real claim submissions."
- **The three gates** (helper `checkLiveStediUnlocked(clinic)` in
  `src/npi.js`, reused by the submit route and the admin endpoint):
  1. **NPI verified** — `clinics.npi_verified` is true (live NPPES
     check, or a Super Admin manual approval).
  2. **Paid + wallet funded** — `access_status = 'paid'` (a live
     subscription) **and** the Prepaid Claim Wallet balance is > 0
     (a $50/$100 top-up has been made).
  3. **BAA signed** — `clinics.baa_signed` is true (see §3).
- **Where it is enforced** — in the submit handler
  (`src/routes/stedi.js` `POST /stedi/submit`), immediately after the
  Stedi credentials are loaded and **before** the wallet/Stedi call.
  The check reads the credential `environment`: only `production`
  is locked. The existing test-pass lock (expired pass → 402) still
  runs first and is unchanged.
- **Unlock** — `POST /api/admin/clinics/:clinicId/unlock-live-stedi`
  (platform owner only) re-checks all three gates: it unlocks and
  returns the clinic, or returns **409 naming the gates that are
  still missing** (e.g. "NPI not verified"). Unlocking is a Super
  Admin action; it never happens automatically on payment alone.

## 3. HIPAA BAA + Terms — digital signing

- **Text** — `BAA-TERMS.md` at the repo root is the single source of
  truth for terms_version `v1`. `src/baa.js` (`BAA_TEXT`) must stay
  identical to it (a test asserts the three load-bearing sentences
  are in both). The key sentences:
  > "The clinic is solely legally responsible for the accuracy of its
  > medical claims."
  > "Consumed claim credits are non-refundable."
  > "Zenvy Digitals is the software provider, not the billing provider
  > of record."
- **Sign** — `POST /api/clinics/:clinicId/baa-sign`
  `{ signedByName, signedByTitle, signedByEmail, signature }`
  (clinic-scoped + `requireWrite`). It records a `baa_signatures`
  row (signed_by_name/title/email, signature, signed_at, the request
  **IP address**, `terms_version 'v1'`, status 'signed'), generates a
  **PDF of the signed BAA** (hand-rolled PDF, `src/pdf.js`) and stores
  its URL in `pdf_url`, then sets `clinics.baa_signed = true` and
  `baa_signed_at = now()`.
- **Read** — `GET /api/clinics/:clinicId/baa` (status + text),
  `GET /api/clinics/:clinicId/baa.pdf` (the stored signed PDF,
  regenerated from the row).
- **UI** — a "Sign the HIPAA BAA & Terms" section in the Subscribe
  tab, next to the wallet: the full BAA text, the four fields and a
  Sign button. After signing it shows
  "BAA signed on <date> by <name>".

## 4. Immutable audit log

- **Trigger** — `db/migrations/033_audit_log_immutable.sql`
  (real-Postgres-only; pg-mem cannot run plpgsql / `CREATE TRIGGER`).
  A `BEFORE UPDATE` and a `BEFORE DELETE` trigger on `audit_log`
  raise an exception, so the log is **append-only**: no UPDATE and no
  DELETE can ever change or erase an entry. The test asserts the
  trigger DDL exists in the file and that no code in `src/` issues
  an UPDATE/DELETE against `audit_log`.
- **What is recorded** — every login (with IP address, `audit_log.ip_address`
  — added by migration 032, since it did not exist on this branch),
  every patient-record access (`GET /patients/:id` audits action
  `'view'`), and every claim submission (Stedi submits, including
  rejections). The login audit passes `ip: clientIp(req)`; the
  patient-view audit was added by this pass (list reads are NOT
  audited — only opening a record).
- **Admin UI + endpoint** — the Audit Log tab (platform owner only)
  now has a filter bar: text search, action filter, clinic filter,
  date range (from/to) + Search/Clear. The endpoint
  `GET /api/admin/audit-log?q&action&clinicId&from&to&limit&offset`
  (platform owner only — a clinic user gets 403) returns **all
  clinics'** entries, newest first, with pagination. Clinic users
  keep the old per-clinic view.

## 5. Strong passwords

- `src/passwords.js` — one shared validator, used by **public
  signup, password reset, and change-password** (the three
  user-facing routes):
  - minimum **12 characters**,
  - at least one **uppercase** letter,
  - at least one **lowercase** letter,
  - at least one **number**,
  - at least one **special character**.
- A failure is a plain **400 naming the missing rule** (e.g.
  "Password must be at least 12 characters long."), never a generic
  "weak password".
- The **admin register route keeps its 8-char rule** on purpose:
  the existing test suite creates accounts with short test
  passwords ('password123'). Strengthening register is a follow-up
  that needs test updates — it is NOT done in this pass.

## 6. Bot protection

- **Honeypot** — the public test-pass request and the public signup
  both accept a hidden `website` field that must stay empty. A
  filled honeypot returns a plain **400** ("Something went wrong —
  please try again.") that **never names the honeypot**. The check
  runs before the rate limiter, so bots burn no quota.
- **Rate limiting** — the public test-pass endpoint is limited to
  **5/hour per IP** (unchanged, confirmed still enforced). The
  **public signup endpoint now has the same 5/hour per-IP limiter**
  (`publicSignupLimiter`, wired in `src/routes/public.js`).

## 7. Agency / multi-clinic mode

- **Tables** — `agencies` (id, name, owner_user_id, created_at);
  `clinics.agency_id` links a clinic to an agency.
- **Endpoints** — `POST /api/agencies` (any signed-in owner creates
  an agency; the creator becomes `owner_user_id`), `POST
  /api/agencies/:agencyId/clinics/:clinicId/link` (links a clinic —
  the clinic must already have an owner account), `GET
  /api/agencies/:agencyId/clinics` (lists the agency's clinics).
- **The 'agency' role** — added to the `users.role` CHECK and the
  `audit_log.actor_role` CHECK (migration 032, via the 006
  two-name DROP pattern). An agency user has `clinic_id = NULL`.
- **Clinic switching** — `GET /api/clinics` returns **only the
  agency's clinics** for an agency user, so the existing clinic
  picker works for them with no frontend change.
- **Isolation** — `loadClinic` (`src/middleware.js`) refuses an
  agency user for any clinic that is not theirs (403). Data stays
  isolated per `clinic_id` in every query; the test proves an agency
  user cannot list or read another agency's clinic.

## 8. Referral system — $50

- **Code** — `src/referrals.js`: `generateReferralCode()` makes a
  short (8-char), uppercase, URL-safe code with no look-alike
  letters (no `0/O`, `1/I/L`). `referralLink(code)` is
  `https://zenvydigitals.online/?ref=<code>` (a Website 1 URL — the
  app only stores the code, on `clinics.referral_code`).
- **Endpoint** — `GET /api/clinics/:clinicId/referral` returns the
  code + link + the $50 credit amount + earned total + pending /
  credited counts. The code is generated lazily on first read.
- **Signup** — a new clinic signing up with `?ref=<code>`
  (`referralCode` / `ref` in the signup body) creates a
  `clinic_referrals` row with status `'pending'`, the referrer's
  clinic id, the referred email and `credit_amount_cents = 5000`.
  (The table is `clinic_referrals`, **not** `referrals` — that name
  is already the patient-referral table from migration 001.)
- **Credit** — when the referred clinic's subscription flips to
  paid (`access_status = 'paid'`), the referral flips to
  `'subscribed'` and the **referrer's Prepaid Claim Wallet is
  credited $50 (5000 cents)** as a `referral_credit` transaction
  (migration 032 widens the `wallet_transactions` type CHECK to
  include it) and the referral becomes `'credited'` with
  `credited_at` set. The credit is **idempotent** — a second
  activation never credits twice.
- **Hooks** — the credit fires from `activate-paid`
  (`src/routes/test-pass.js`) and from the Paddle webhook when a
  subscription flips to `'active'` (`src/routes/paddle-webhook.js`).
- **UI** — a "Refer & Earn $50" card in the Subscribe tab, next to
  the wallet: the referral link, a Copy button, and the earned
  total.

## 9. What changed, file by file

| File | Change |
| --- | --- |
| `db/migrations/032_antifraud.sql` | `baa_signatures`, `clinic_referrals`, `agencies`; clinics add npi / npi_verified / npi_verified_at / business_email / agency_id / baa_signed_at / live_stedi_unlocked / referral_code; test_pass_requests add npi / business_email / npi_verification_status; `audit_log.ip_address`; users + audit_log role CHECKs widened to 'agency'; wallet_transactions type CHECK gains 'referral_credit'. |
| `db/migrations/033_audit_log_immutable.sql` | Real-Postgres-only trigger file: `BEFORE UPDATE` + `BEFORE DELETE` on `audit_log` raise an exception. |
| `src/npi.js` | NPPES verification, business-email check, the live-Stedi lock message + `checkLiveStediUnlocked`. |
| `src/passwords.js` | The shared 12-char strong-password validator. |
| `src/referrals.js` | Referral code generation, link, signup recording, the $50 credit (idempotent). |
| `src/baa.js` | BAA terms_version `v1` text + PDF lines (must match `BAA-TERMS.md`). |
| `src/routes/baa.js` | GET /baa, POST /baa-sign, GET /baa.pdf. |
| `src/routes/referrals.js` | GET /referral. |
| `src/routes/agencies.js` | POST /agencies, POST /agencies/:agencyId/clinics/:clinicId/link, GET /agencies/:agencyId/clinics. |
| `src/routes/admin.js` | GET /api/admin/audit-log (all clinics, filters, pagination). |
| `src/routes/test-pass.js` | verify-npi + unlock-live-stedi endpoints; activate-paid credits referrals. |
| `src/routes/paddle-webhook.js` | On a flip to 'active', credits the referral. |
| `src/routes/public.js` | Test-pass request requires NPI + business email, verifies via NPPES, honeypot + rate limit; signup uses the strong-password rule + honeypot + rate limit + referral code; reset-password uses the strong rule. |
| `src/routes/auth.js` | Change-password uses the strong rule; login audit carries the IP. |
| `src/routes/patients.js` | GET /patients/:id audits the record access. |
| `src/routes/stedi.js` | Production-only live-Stedi lock in the submit handler. |
| `src/middleware.js` | Agency users are scoped to their own agency's clinics. |
| `src/routes/clinics.js` | GET /api/clinics returns only the agency's clinics for an agency user. |
| `src/audit.js` | Accepts and stores the request IP. |
| `src/app.js` | Mounts baa + referrals, agencies, admin. |
| `public/app.js` | BAA section + referral card in Subscribe; admin audit filter bar; Test Passes NPI columns + verify/unlock buttons. |
| `BAA-TERMS.md` | The single source of truth for the v1 BAA text. |
| `test/pass21-antifraud.test.js` | **99 checks PASS** (pg-mem + vm). |
| `db/all-migrations.sql` | 032 + 033 appended verbatim. |

## 10. What is NOT done here (follow-ups)

- The **admin register route still uses the 8-char rule** (see §5).
- The **Website 1 request-access form** still posts to the Cloudflare
  Worker without `npi` / `business_email` — the Worker payload
  needs those fields (see §1).
- **2FA** is still not built (issue #58).
- The **audit-log watch noise** fix and the **10-hour auth red
  alert** are still open.
- The live-Stedi lock is **production-only by design**: sandbox
  Stedi stays open as the demo path. If the owner ever wants the
  sandbox locked too, the gate is one condition in
  `src/routes/stedi.js`.
