# SECURITY.md — Zenvy Digitals Billing Platform

Plain-language security model for the clinic billing platform
($500/month per clinic, 7-day free trial, no card). This file stays
in the repo. If anything here stops matching the code, the code is
wrong until this file is updated in the same change.

## What is protected

A clinic's patient data: patient initials, payer member IDs,
authorizations, sessions, claims, denials, ERA lines, and the
clinic's vendor credentials. Patients are stored by **initials
only** — full names and dates of birth are rejected by the server
(`src/util.js` `initialsError`, enforced in `src/routes/patients.js`
and `src/routes/csv.js`). Real patient data cannot be entered at all
until the clinic's BAA (Business Associate Agreement) is recorded
(the BAA gate in `src/routes/patients.js` `requireBaa` and the CSV
import in `src/routes/csv.js`).

## What is encrypted / hashed

- **Vendor credentials at rest:** AES-256-GCM, key from the
  `CREDENTIALS_ENCRYPTION_KEY` environment variable only
  (`src/crypto-credentials.js`). A fresh random 12-byte IV is used
  for every encryption, so the same credential encrypts differently
  each time. If the key is missing or invalid, saving credentials
  fails closed with 503 — plaintext is never stored as a fallback.
- **Passwords:** bcrypt (cost 10) — only the hash is stored
  (`src/auth.js` `hashPassword`).
- **Sessions:** JWT, 12-hour expiry, carried in an httpOnly cookie
  (`zenvy_session`; `secure` in production, `sameSite: lax`,
  `maxAge` 12 hours — `src/auth.js` `setSessionCookie`).
- **Database transport:** Postgres over SSL when the connection
  string requires it (Supabase/Render — `src/db.js`).

## What is never stored or shown

- **Card details:** never. Paddle handles all payments; the app
  stores only Paddle customer/subscription IDs. No card number,
  expiry, or CVC ever touches our database, logs, or emails.
- **Credential values:** never returned to the browser. The API
  returns metadata only (`hasCredentials: true`, vendor, name,
  last test result). Audit entries record vendor + field names
  only — never a value. The old plaintext credential route
  (`src/routes/vendor-credentials.js`) is **not mounted** and must
  never be mounted: it stores values without encryption.
- **Full patient identifiers:** never a full name or date of birth,
  in the API, the UI, emails, logs, or CSV exports.
- **Secrets in logs:** no console line in `src/` prints a password,
  token, API key, session value, or credential (checked by
  `test/pass7-security.test.js`, §4, and listed in
  `NOTES-security.md` §3).

## Defences in the request path

- **Login rate limiting** (`src/security.js`): 5 failed logins in
  15 minutes locks that IP *and* that account for 15 minutes
  (429, plain message). A successful login resets the counters.
  Public trial signup is separately limited to 5/hour per IP
  (`src/routes/public.js`).
- **Security headers** (`src/security.js` `securityHeaders`,
  mounted globally): Content-Security-Policy (app + Paddle only),
  X-Frame-Options DENY, Strict-Transport-Security (1 year),
  X-Content-Type-Options nosniff, Referrer-Policy no-referrer.
- **Session revocation** (`src/routes/sessions.js`):
  POST `/api/auth/sessions/revoke-all` (clinic owner only,
  audited) bumps `users.token_version` for every user of the
  clinic; any token issued before the bump is rejected.
- **Request-size caps:** JSON bodies 2 MB (`src/app.js`);
  Paddle webhook raw body 2 MB.
- **SQL safety:** every query is parameterised (`$1`, `$2`, …).
  The only `${…}` interpolations in SQL are fixed table/column
  names from hardcoded whitelists — never request data
  (reviewed in `NOTES-security.md` §3).
- **Audit log:** append-only. Every mutation in the app writes an
  audit row, and a database trigger blocks UPDATE, DELETE, and
  TRUNCATE on `audit_log` (`db/migrations/005_pass4.sql`).
  Known gaps are listed in `NOTES-security.md` §4 (logout and
  CSV export are not yet audited; there is no password-change
  endpoint yet).

## What the owner must do

1. **Set `CREDENTIALS_ENCRYPTION_KEY` in Vercel before any clinic
   saves vendor credentials.** Generate it with:
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   (64 hex characters = 32 random bytes). Add it as an environment
   variable in Vercel (Production + Preview + Development), then
   redeploy. Without it, credential saving answers 503 and nothing
   is stored. Never put the key in code, in a chat message, or in
   the repo. If it ever leaks, rotate it (see below) — old
   credentials cannot be decrypted with the new key, so each
   clinic must re-save theirs.
2. **Never share `JWT_SECRET`, `CRON_SECRET`, `PADDLE_API_KEY`,
   `RESEND_API_KEY`, or `CREDENTIALS_ENCRYPTION_KEY`.** These live
   in Vercel / Supabase environment settings only. `JWT_SECRET`
   must be a long random string in production — the app refuses to
   sign sessions without it there.
3. **Weekly database backups until Supabase Pro.** Supabase free
   tier does not include point-in-time recovery: export a backup
   every week (Supabase Dashboard → Database → Backups, or
   `pg_dump`) and keep it somewhere only the owner can reach.
   Move to Supabase Pro once the first clinic pays.
4. **Vercel Pro once the first clinic pays.** The Hobby plan's
   limits are fine for a trial; a paying clinic deserves the
   Pro plan's better uptime and support.
5. **Keep dependencies current.** Run `npm audit` before each
   deploy and fix what it flags (see "Known limitations" below).
   Never run `npm audit fix` blindly on the live checkout path —
   review the change first.

## Incident basics

- **A clinic user's account is compromised:** the clinic owner
  signs in and calls POST `/api/auth/sessions/revoke-all`
  (Settings → "Sign out everywhere" in the UI once wired) — every
  session for that clinic dies at once, including the attacker's.
  Then delete the compromised user (Settings → Users) and create
  a fresh one. Check the audit log (Audit tab) for what the
  account did.
- **A clinic must be removed:** only the Zenvy platform owner can
  delete a clinic (DELETE `/api/clinics/:clinicId`), and only when
  it holds no real billing data — the server refuses otherwise
  (409, plain message). Deleting a clinic deletes its users and
  sample data with it. This is audited.
- **A secret leaks (key, token, API key):** rotate it at the
  source first (Vercel env var / Paddle dashboard / Resend
  dashboard), redeploy, then revoke sessions
  (`/api/auth/sessions/revoke-all`) for every clinic. For
  `CREDENTIALS_ENCRYPTION_KEY`, rotating means clinics must
  re-save their vendor credentials (the old blobs cannot be
  decrypted with the new key) — tell each clinic owner directly.
- **A vendor credential is suspected leaked:** the clinic owner
  deletes it (Integrations → vendor → Remove credentials) and
  rotates it at the vendor (new API key in CentralReach / Rethink
  BH / Catalyst / Availity / Waystar / Office Ally), then saves
  the new one. The delete is audited.
- **Something looks wrong in the data:** check the Audit tab
  first (who changed what, when). Audit rows cannot be edited or
  deleted — if a row is missing, that is itself evidence of
  direct database access, and the database credentials must be
  rotated immediately.

## Known limitations (honest)

- **`npm audit` could not be run in this workstream.** The sandbox
  registry proxy refused the audit endpoint (403
  `policy_denied`, 2 Dec 2026). No audit findings are recorded
  here because none could be obtained — run `npm audit` on a
  machine with normal registry access before deploying, and
  record the result in `NOTES-security.md`. Current pinned
  versions: express 4.21.2, jsonwebtoken 9.0.3, pg 8.13.1,
  bcryptjs 3.0.3, dotenv 16.4.5, pg-mem 3.0.5 (dev).
- **Rate limiting is in-memory.** One server process keeps its own
  counters. On Vercel serverless (many short-lived instances) a
  determined attacker can spread attempts across instances.
  This is acceptable for launch; if login abuse is ever observed,
  move the counters to Postgres or Upstash Redis.
- **The live app does not yet enforce the new controls.**
  `src/security.js` and `src/routes/sessions.js` are written and
  tested, but the coordinator still has to wire them in
  (`NOTES-security.md` §1 lists the exact lines): mount the
  headers middleware globally, mount the login limiter on
  POST `/api/auth/login`, mount the sessions router, add the
  `tv` claim to `signToken`, and call `checkTokenVersion` in
  `requireAuth`. Until that wiring lands, the old behaviour
  (no login lockout, no headers, no revoke) is what runs.
- **No browser render-verification was possible** in this
  workstream (no browser access). The skeleton / empty-state /
  responsive CSS in `public/style.css` is written and asserted
  by the test, but nobody has watched it render at 390 px yet.
- **Logout and CSV export are not yet audited**, and there is no
  password-change endpoint yet (see `NOTES-security.md` §4).
