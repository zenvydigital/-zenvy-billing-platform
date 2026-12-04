# Zenvy Digitals Billing Platform — standalone rebuild

ABA therapy billing for US clinics. Node.js + Express + Postgres, deployed on
**Vercel (Hobby, serverless)** at **app.zenvydigitals.online**. This is the standalone rebuild of the
Muse fullstack artifact `zenvy-digitals-billing-platform` (which cannot be
exported or made public). Same features, same Zenvy navy + gold branding.

**Status: Pass 11 — free trial removed (pay-first $500/month signup, subscription gate) + Zenvy Agent (in-app AI agent: daily brief, proactive watch, grounded Q&A in English/Urdu, 6 agentic actions — appeal letters, batch eligibility, AR follow-up, claim scrubbing, auth renewals, weekly report — all clinic-scoped, audited, nothing sent/paid/deleted without owner approval; Gemini integration point via `GEMINI_API_KEY`, data-grounded fallback).** Tests: **1,907 checks, all passing** — migrations (16 files, 24 tables) + pass2 70 + pass3 69 + pass4 62 + pass5 67 + pass5-emails 54 + pass6 19 + pass7 1,078 (credentialing 55, appeals 614, analytics 36, copay + locations 62, ERA + batch 45, branding 57, integrations 68, self-service 71, security 70) + pass8 128 (auth 74, billing 54) + pass9 140 (checkout 11, emails 129) + pass10-emails 56 + pass11 164 (agent 99, trial 65).
clinics + flags, patients/referrals + BAA gate, verifications, authorizations
+ expiry scan, sessions → draft claims, claims + scrubber + submit gate,
clearinghouse submit (simulation), denials,
ERA import/match/post, AR aging + reports + dashboard, audit log, CSV
import/export, demo data loader, full app UI — plus: Paddle subscriptions
($500/mo, pay-first, lifecycle + webhook), email alert digests (Resend,
delivery recorded honestly), 5 automation rules + daily sweep, Costs & Model
(Zenvy owner only) — plus: Integrations page (11 vendors, live mode refused
honestly), denial-risk score 0–100 with named factors, auto-appeal drafts
(55 templates: 6 payers × 8 denial codes + payer-generic + generic), Clinic Portal (own clinic only), audit-log DB trigger — plus now:
public paid signup (no login) at `https://app.zenvydigitals.online/#subscribe`,
clinic-scoped owner accounts, split-screen auth with product showcase,
dashboard Quick-Start checklist + subscribe prompt — see [PLAN.md](PLAN.md)
for the build order and the verification log. Live on Vercel at
**app.zenvydigitals.online** (Hobby); pending only Rza's steps: Supabase
SQL Editor migrations (001–016), Vercel env vars (including
`CREDENTIALS_ENCRYPTION_KEY`), daily-sweep cron.
(Render is BLOCKED — Rza's account is asked for a card at service creation;
Koyeb free tier is dead since Feb 2026 and Zeabur's free hosted tier is gone.
See DEPLOY.md.)

## Pass 7 — advanced features (what is live, what is simulation)

**Numbers reconcile.** One definition of Open AR is used everywhere (dashboard, AR aging, weekly report, locations summary, Clinic Portal, CSV AR export): submitted, partial or denied claims. Draft / ready claims are not open AR yet — no payer owes anything until the claim goes out — so their balance is shown separately as "draft claims awaiting submission". The sample set reconciles exactly: total billed $1,120 = recovered $240 + open AR $160 + drafts $720. The demo ERA line for the paid claim (posted, $240) makes ERA "collected" agree with the dashboard's "recovered". A scrub that passes with warnings now says so ("passed with warnings") and lists the warnings plainly, instead of showing "passed" next to "1 issue(s)".

**Automation screen for every clinic.** The sidebar Automation tab is no longer Zenvy-owner only: clinic users see their own clinic's automation status (auth-expiry alerts, appeal-deadline alerts, daily digest, scrubber, Sara opt-in) and recent digests. The 5 platform rules, run history and Run-now stay Zenvy-owner only.

**Credentialing tracker.** Providers table (name, role, credential/license, payer, expiry date) with add/edit/renew, 90/60/30-day expiry bands plus a lapsed band, dashboard alerts and digest sections. A lapsed credential warns clearly: do not bill under it until renewed.

**ERA auto-posting.** `POST /era/import` accepts `auto_post` (default off): matched lines post immediately, unmatched lines are never auto-posted and stay in the review queue. The import summary and `GET /era/summary` report the match rate and cash collected (posted lines only). Manual match/post stays as the fallback; a posted line is immutable.

**Batch eligibility.** Select multiple patients and create one pending verification per patient (already-pending patients are skipped, never duplicated). Results are recorded per patient — eligible / not eligible / needs info (needs info stays `pending` with a note, so it stays in the work queue). Honest limit: there is no live payer check — batch creates `pending` rows and the biller records the payer's answer; live auto-check needs an Availity 270/271 connection.

**Appeal templates.** 55 templates: 6 payers (BCBS, UHC, Aetna, Cigna, Humana, Medicaid) × 8 denial codes (CO-97, CO-16, CO-22, CO-29, CO-50, PR-1, CO-109, CO-197) plus payer-generic and generic fallbacks. The auto-appeal draft picks the right payer + code template; drafts use only the claim's own facts plus `[bracketed]` placeholders — no invented addresses, fax numbers, portal URLs or deadlines (the biller uses the denial notice).

**Payer performance analytics.** Denial rate by payer, by CPT and by denial reason, plus average days to pay per payer — computed from the clinic's real claim/payment/denial rows, never invented. Days-to-pay is an approximation (`updated_at − date of service`, because no separate payment-received date is stored) and every response carrying it says so. Empty clinics show zeros plus "Not enough data yet".

**Copay collection.** Copay due per patient is derived from authorizations (Σ copay − Σ payments, floored at $0); staff record payments manually (cash / card / phone / check). The screen says "Pay by phone — call the clinic": there is deliberately no online copay pay link, because the only Paddle price is the $500/month subscription — a separate one-time Paddle price is needed before any live copay checkout can exist (owner step).

**Multi-location.** Clinics can have several locations (name, city, state, timezone); patients, claims and authorizations carry a location (NULL = main location); lists filter with `?location_id=`; the Locations screen shows per-location totals. One primary location per clinic; the primary cannot be deleted.

### Integrations — connect your own systems (self-service)

Each clinic connects its own EHR, clearinghouse and payer systems itself, in about 5 minutes per system, with no waiting on Zenvy:

1. Open **My Connections**, pick a system (CentralReach, Rethink BH, Catalyst, Availity, Office Ally, Waystar, Change Healthcare, Optum, Trizetto, WPS EDI, Twilio).
2. Enter the credentials for that system — an API key, or a client ID + client secret where the vendor uses OAuth. Credentials are encrypted on the server (AES-256-GCM, key from `CREDENTIALS_ENCRYPTION_KEY`) and are never shown back.
3. Press **Test connection**. The test only checks that what was saved is shaped like a real credential — it never calls the vendor and never moves any data.
4. Choose what syncs (sessions, authorizations, claims, ERA) and turn sync on. Status becomes **Connected** once credentials are saved, the test has passed and sync is on.

What syncs where: sessions, attendance, authorizations and the client roster flow in from the clinic's EHR; claim status, payments, denials and AR flow back out. For clearinghouses the flows are the EDI transactions (837 claims out; 276/277 status and 835 ERA in). Scheduling, session notes and clinical work stay in the clinic's own system — we do not replace it. This platform is the billing/money hub: eligibility, claims, denials, AR and payments.

Everything runs in Simulation mode until the real vendor account, credentials and approvals exist. A connection is never shown as live when it is not, and **live mode cannot be switched on from the app** — it stays refused until the vendor enrollment and approvals are genuinely in place. Until a live connection exists, the working path is file upload: ERA file, aging report and CSV import — the bridge, not a failure.

Zenvy staff never see or handle a clinic's vendor passwords. There is no manual onboarding step: the clinic does it all on the My Connections page.

| System | Kind | What syncs in | What syncs out | What the owner must obtain for live |
|---|---|---|---|---|
| CentralReach | Practice management / EHR | Sessions and attendance; authorizations; client/patient roster | Claim status updates; payments and ERA applied; denials and AR updates | CentralReach partner-API approval; clinic API key; data-use authorization naming Zenvy Digitals as billing vendor (under the BAA) |
| Rethink BH | Practice management / EHR | Sessions and attendance; authorizations; client/patient roster | Claim status updates; payments and ERA applied; denials and AR updates | Rethink BH API/integration access enabled; clinic API credentials; data-use authorization (BAA) |
| Catalyst (Therapy Brands) | Data collection / practice software | Sessions and attendance; authorizations; client/patient roster | Claim status updates; payments and ERA applied; denials and AR updates | Catalyst (Therapy Brands) API access enabled; clinic API key; data-use authorization (BAA) |
| Availity | Clearinghouse / payer portal network | Eligibility responses (271); claim status responses (277); ERA (835) | Eligibility requests (270); claim status requests (276) | Availity enrollment + trading-partner agreement; 270/271, 276/277, 835 enabled per payer; Availity organization ID; OAuth client ID + client secret |
| Office Ally | Clearinghouse | ERA (835) — payments and adjustments | Claim submissions (837) | Office Ally clearinghouse enrollment; payer enrollment per payer; clinic sender ID |
| Waystar | Clearinghouse / revenue cycle | Claim status responses (277); ERA (835) | Claim submissions (837); claim status requests (276) | Waystar enrollment + payer enrollments; Zenvy authorized as submitter; submitter approval |
| Change Healthcare | Clearinghouse | Claim status responses (277); ERA (835) | Claim submissions (837); claim status requests (276) | Change Healthcare enrollment + trading-partner agreement; payer enrollment per payer; submitter/sender credentials; OAuth client ID + client secret |
| Optum | Clearinghouse / EDI network | Claim status responses (277); ERA (835) | Claim submissions (837); claim status requests (276) | Optum EDI enrollment + trading-partner agreement; payer enrollment per payer; submitter/sender credentials; OAuth client ID + client secret |
| Trizetto (Cognizant) | Clearinghouse | Claim status responses (277); ERA (835) | Claim submissions (837); claim status requests (276) | Trizetto enrollment + trading-partner agreement; payer enrollment per payer; submitter/sender credentials; API key |
| WPS EDI | Clearinghouse | Claim status responses (277); ERA (835) | Claim submissions (837); claim status requests (276) | WPS EDI enrollment + trading-partner agreement; payer enrollment per payer; submitter ID + password |
| Twilio | Phone — Sara payer calls | Call delivery status; payer-call outcomes against the call queue | Outbound payer calls (voice) | Twilio account + verified US number; approved Business Primary Customer Profile; Account SID + Auth Token stored server-side only (.env) |

Honest flags: the exact enrollment/approval processes for Change Healthcare, Optum, Trizetto and WPS EDI, and for Catalyst / Therapy Brands, were not confirmed against each vendor's own documentation — their steps above are the generic true requirement (enrollment + trading-partner agreement + payer enrollment per payer + submitter/sender credentials + approval) and must be confirmed with the vendor before a clinic is told they are exact. The same applies to the exact auth mechanism for Waystar, Trizetto, Office Ally and WPS EDI. The OAuth redirect/callback flow is NOT built and NOT faked: OAuth vendors store client ID + secret the same encrypted way, but there is no "Sign in with Availity" redirect, no callback endpoint and no token exchange yet. No vendor API was ever called — a passed connection test means "shaped correctly", not "the vendor accepted them".

### Clinic branding / white-label

Each clinic brands the software as its own: clinic name, logo upload (PNG/JPEG, max 200KB, stored as a data URL in the database because Vercel's filesystem is ephemeral), tagline (max 120 characters) and an accent colour. The branding appears in the app header (logo + name + accent border), the Clinic Portal, reports and the email headers; a small "Powered by Zenvy Digitals" line stays in the footer — our credit is never hidden and never the other way round. Each clinic sees only its own branding. The login page keeps the Zenvy brand — pre-auth the app cannot know which clinic is signing in, so per-clinic login branding is not faked.

### Security — see SECURITY.md

Login rate limit (5 failed logins in 15 minutes → 15-minute lockout, per IP and per account), security headers (CSP, X-Frame-Options DENY, HSTS, nosniff, Referrer-Policy), session revoke ("Sign out everywhere", via `users.token_version`), vendor credentials encrypted at rest (AES-256-GCM, `CREDENTIALS_ENCRYPTION_KEY`), no sensitive data in logs, all queries parameterised, patients initials-only everywhere, BAA gate hard, audit log append-only and covering login/logout, password change, credential save/test/delete, BAA signing, clinic/user create/delete, subscription changes and data exports. `npm audit` could not run on the build machine (the registry proxy blocks the audit endpoint) — run it on a machine with normal registry access before deploy and record the result in SECURITY.md. Owner duties (rotate keys, weekly backups until Supabase Pro, Vercel Pro once the first clinic pays, never share JWT/CRON secrets) and incident basics are in [SECURITY.md](SECURITY.md).

## Pass 8 — professional accounts + billing

**Signup email verification.** A public trial signup no longer signs the clinic in on the spot: the account is created inactive, a 6-digit code is emailed to the clinic owner's work email, and the account activates only when the code is entered (code screen in the app, "Send a new code" link). Codes expire in 30 minutes, are stored bcrypt-hashed (never plain, never logged, never returned by any API), allow 5 wrong attempts before a 30-minute lockout, and are rate-limited to 5 code requests per hour per email. The welcome email and the Zenvy notification now send at verification, not at signup. Existing accounts were grandfathered verified in the migration — nobody already using the app is locked out. Owner-created staff accounts are verified by creation (an authenticated owner made them).

**Forgot password + change password.** "Forgot password?" on the login screen → enter email → 6-digit reset code → new password (min 8 characters). The forgot-password response is identical whether the email has an account or not (no account enumeration). A successful reset invalidates ALL sessions everywhere (token_version bump) and also marks the account email-verified (proving ownership of the inbox). Change Password in Settings (verify current password, new one different) was already built in Pass 7 and is covered by the Pass 8 tests.

**Billing / Subscribe screen.** The Subscribe tab now shows the billing facts plainly: Auto-renew ON (Paddle subscriptions renew monthly by default; a trial renews into a paid subscription when it ends unless cancelled), next billing date, $500/month, payment method (card last 4, fetched from Paddle's payment-methods API and cached — never full card data), a "Manage billing (Paddle portal)" button that mints a per-click portal session, and Cancel subscription (confirm first; access continues until the paid period ends). Cancelling through Paddle uses the verified operation `POST /subscriptions/{subscription_id}/cancel` with `effective_from: 'next_billing_period'` — Paddle has no PATCH-update way to cancel a subscription. A clinic that never went through Paddle (manual owner activation) still cancels locally; a clinic with a Paddle subscription but no API key gets an honest 503 telling it to cancel from the Paddle dashboard or email billing@, instead of a local cancel that would lie about the Paddle side.

**Zenvy-branded payment email.** On the Paddle `transaction.completed` webhook the platform now sends a Zenvy-branded receipt to the clinic owner (amount, billing period, next billing date, link to the app) via Resend, on top of Paddle's own automatic receipt. The webhook also records the payment in the audit log and stores the next billing date. The email is best-effort: if Resend fails, the webhook still returns 200 — a failed email never fails a payment acknowledgement.

**Email failure is graceful everywhere.** The Resend domain is being re-verified (DNS fix in progress separately), so sends may fail right now. Every email path in this build — signup code, resend, forgot-password, verification welcome, payment receipt — treats a failed send as a reported outcome, never a crash: the signup screen shows "We could not send the verification code — email billing@zenvydigitals.online" and offers a resend, and no account is ever left half-active (inactive-until-verified is the designed state, and resend-code is the recovery path).

## Paddle checkout (live catalogue, client token still needed)

**Paddle product (created 2026-12-02):** "Zenvy Digitals Billing Platform" (`pro_01m8vc6vhtt5t90fb6xhv1xtxq`), recurring price **$500.00 USD/month** (`pri_01m8vc7jaa99zxdj0ah34cbq55`), no trial in Paddle — the 7-day free trial is managed inside the app. The Subscribe button opens Paddle.js v2 checkout with that price; on payment the Paddle webhook activates the clinic. **Still needed before checkout can go live:** the Paddle **client-side token** — Paddle dashboard → Developer Tools → Authentication → client-side token — set as the `PADDLE_CLIENT_TOKEN` Vercel env var (it must match `PADDLE_ENV`: sandbox token with `sandbox`, live token with `live`). Until it is set, `GET /api/config` reports `configured: false` and the Subscribe button shows a clear "checkout is not set up yet" message instead of a dead checkout. The token is publishable by design (it can only open checkouts); the server-side `PADDLE_API_KEY` is never sent to the browser. Legal pages live at `/terms.html`, `/privacy.html`, `/refund.html` (linked from the footer and the trial signup page) — Paddle's verification asks for them, plus on-site prices matching the Paddle catalogue.

## Public trial signup (Pass 5)

A clinic with no account signs up from the website's Subscribe button:

**Trial signup URL: https://app.zenvydigitals.online/#trial**

`POST /api/public/start-trial` (no login) takes clinic name, your name, work
email, password (min 8 chars) and creates the clinic (status `trial`,
trial_ends_at = today + 7 days, $500/month plan) + a clinic-scoped owner
account (role `clinic`) that starts UNVERIFIED: a 6-digit code is emailed
to the work email, and only entering the code (POST /api/public/verify-email,
30-minute expiry, 5 attempts then 30-minute lockout) activates the account
and signs them in — they land on the dashboard with the Quick-Start
checklist and sample data already loaded (3 sample patients, 4 claims, 1
open denial, 1 sample referral and a demo ERA line for the paid claim —
clearly marked SAMPLE DATA, removable in one click; the dashboard is
never empty for a new trial). One trial per email; max 5 signup
attempts/hour per IP. The hard BAA gate still blocks real patient entry
until the clinic records its BAA. The welcome email + Zenvy notification
send at verification (best-effort — see Pass 8 above for the email-failure
behaviour): a welcome email to the clinic's work email and a
notification to billing@zenvydigitals.online. Both need `RESEND_API_KEY` set
in the environment (Vercel dashboard in production); without it the signup
works but no email goes out, and the server log says so. Trial owners see and
manage only their own clinic — never other clinics, Costs & Model, or
platform administration. The logged-out screen is a split screen: product
showcase on the left, sign-in on the right.

Neither Render free nor Vercel runs the sweep natively, so the daily sweep is an HTTP endpoint:
`POST /api/internal/run-daily` with header `x-cron-secret: <CRON_SECRET>`.
Schedule it with a free external pinger (UptimeRobot / cron-job.org):
automated checks sweep ~07:45 PKT, alert digest ~08:30 PKT — one call runs
both (the sweep runs all 5 enabled rules in order). The same sweep runs
from the Automation tab (Zenvy owner only). On DigitalOcean the Droplet's
own `cron` calls the same endpoint. Until a live Supabase database exists,
the sweep runs against whatever DATABASE_URL is set — with no database it
cannot run (the server still starts; `/health` reports `db: "not-configured"`).

## Weekly database export (runbook — until a paid plan adds backups)

Supabase Free has **no automatic backups**. Until the move to a paid plan,
export the database **every week** (same day each week — pick Monday):

1. Open the Supabase dashboard → your project → **Database → Backups**
   (or use the SQL editor / `pg_dump` from any machine with Postgres):
   `pg_dump "$DATABASE_URL" -F c -f zenvy-backup-YYYY-MM-DD.dump`
   (use the **direct** connection string, not the pooler, for pg_dump).
2. Store the file somewhere safe **outside** Supabase (your own computer
   + a second copy, e.g. Google Drive). Never commit it to the repo.
3. Restore test (once a month): create an empty database and run
   `pg_restore -d <empty-db> zenvy-backup-YYYY-MM-DD.dump`, then check
   the clinic count matches the live one.
4. If the Supabase project ever **pauses** (1 week of inactivity): restore
   it from the dashboard (one click, no data lost) — the daily sweep +
   health check normally prevent pauses on a live beta.
5. When the first clinic pays: move to Supabase Pro (daily backups) or
   Postgres on the DigitalOcean Droplet — then this runbook retires.

## Quick start (local)

```bash
cp .env.example .env        # fill DATABASE_URL (Supabase) when you have one
npm install
npm run test:migrations     # SQL smoke test (in-memory, no live DB needed)
npm start                   # → http://localhost:3000/health
```

Without `DATABASE_URL` the server still starts and `/health` reports
`db: "not-configured"`. With it set, migrations run automatically at startup.

## Deploy (Vercel Hobby — current route)

1. Supabase SQL Editor → run `db/all-migrations.sql` once (migrations 001–016, see DEPLOY.md A1),
   then verify the audit-log trigger.
2. Vercel → Sign Up with GitHub → Add New → Project → Import this repo.
3. In Vercel set `DATABASE_URL` (Supabase **session pooler** string),
   `JWT_SECRET`, `NODE_ENV=production`, `APP_BASE_URL`, `CRON_SECRET`,
   `RESEND_API_KEY`, `CREDENTIALS_ENCRYPTION_KEY` (generate with
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` — required before any clinic can save vendor credentials).
4. Deploy → `https://<project>.vercel.app` → check `/health` (`db: "up"`).
5. Custom domain: `app.zenvydigitals.online` → Vercel (CNAME in Cloudflare;
   Vercel provisions free SSL). Full steps in PLAN.md §5b and DEPLOY.md.
6. Daily sweep: external cron (cron-job.org, free) POSTs
   `/api/internal/run-daily` with `x-cron-secret` — Vercel Cron is NOT used
   (legacy cron is GET-only and cannot send the custom header).

Vercel Hobby limits (verified Oct–Nov 2026): 300 s max function duration;
2 GB / 1 vCPU; 1M invocations, 100 GB transfer, 4 h active CPU per month;
cold starts after idle. **Hobby is for personal, non-commercial use
(Vercel's terms)** — move to Pro ($20/seat/mo) once the first clinic pays.

## Deploy (Render — BLOCKED)

Render asks Rza's account for a card at service creation (account-level
anti-fraud check) — Blueprint and direct Web Service alike. The app still
supports it (`npm start`, `Dockerfile`, `render.yaml` untouched) if the card
check is ever cleared; see DEPLOY.md Route B. Do NOT use Koyeb or Zeabur
(both free tiers are dead since Feb 2026).

## Rules (never break)

- No real credentials, API keys or patient data in code or files. Ever.
- Patients by **initials only**. No full names, no DOB.
- Real (non-demo) patient/referral data requires the clinic's **BAA signed**.
- Payer calls (Sara) are **opt-in per clinic, OFF by default**, server-enforced.
- `audit_log` is **append-only**.
- Everything vendor-related runs in labelled **Simulation mode** until the real
  vendor account, credentials and approvals exist. The platform refuses to
  show any connection as live until then. No portal scraping, ever — EDI via
  clearinghouse is the real route.
- Partial updates **merge** with stored values — an omitted field is never blanked.
- Deletes **unlink** linked records and show plain-language messages, never raw SQL.
- The Zenvy platform owner can delete an empty clinic from Settings — a clinic holding billing records refuses with a plain message (409), never a silent delete; clinic-scoped users never see the button.

## Pass 12 (branch `pass12` — Rza tests the Vercel preview; merge to main only after he passes it)

Launch money features (catalog #41, #39, #40, #54, #43, #64): self-serve Free AR Audit (clinic upload + live-data report, plus a public no-login endpoint); underpayment detection + payer fee schedule storage; PWA (installable, offline shell, web-push subscriptions with VAPID); payer-specific scrubbing rules (clinic-configured — no invented payer defaults) + timely filing deadline tracker (default 365 days, labelled). Zenvy Agent upgrades (Rza): live blinking SVG avatar (panel header + chat) and a Muse-style task model — plain-words tasks run as multi-step background jobs with step progress and a completion report; proactive watch + one-tap actions; delightful, shows its work. Guardrails unchanged: nothing irreversible without owner approval; audited; clinic-scoped. New tables: fee_schedules, payer_rules, payer_filing_limits, push_subscriptions (migrations 017–019; run the updated db/all-migrations.sql once in Supabase before testing the preview — it is safe to re-run). VAPID keys: run node scripts/generate-vapid.js and set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY in Vercel env before push alerts can arrive.
