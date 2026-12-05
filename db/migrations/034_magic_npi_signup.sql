-- 034_magic_npi_signup.sql — Magic NPI Auto-Fill Signup & Onboarding (Pass 22).
--
-- The capstone signup flow (owner spec, 5 Dec 2026): a clean 3-step
-- progressive wizard. Step 1 — Instant Clinic Lookup: ONLY 4 fields
-- (10-digit US NPI, Work Email, Phone, Preferred Evaluation Pass
-- 1 Day / 3 Days). The NPI is verified live against the free public
-- NPPES NPI Registry (src/npi.js — the Pass 21 verifier, reused, no
-- second NPPES call anywhere) and the official clinic name, practice
-- address, city/state and taxonomy are auto-filled. An invalid /
-- inactive / not-found NPI blocks signup immediately — no session is
-- ever created for it. A free personal email (gmail, yahoo, …) is
-- accepted but tagged for "Pending Super Admin Verification".
-- Step 2 — Email OTP (the platform's existing 6-digit email-code
-- flow, purpose 'magic_signup', 10-minute expiry) + the pre-loaded
-- ABA Demo Environment (5 sample patients, authorizations 97153 +
-- 97155, 3 sample claims — all is_demo, cleared by the existing
-- 1-click demo remove). Once the code verifies, the 24h or 72h
-- Evaluation Pass activates IMMEDIATELY via the existing
-- grantTestPass — no second pass mechanism. Step 3 — 1-Click "Go
-- Live" Upgrade: the existing BAA signing + plan/card + wallet
-- top-up, surfaced as one checklist (src/routes/go-live.js).
--
-- NOTES on names (read before renaming anything):
--   * `signup_sessions` is the wizard's own table — it is NOT the
--     test_pass_requests table (Pass 18, the Website 1 request form)
--     and NOT the email_codes table (Pass 8, the OTP store). A
--     session tracks ONE wizard run from lookup to live.
--   * Abandonment is COMPUTED, never stored: status step1/otp_pending
--     with last_step_at more than 1 hour old. No flag column.
--   * The status CHECK carries 'frozen' as well as the spec's six
--     values: the Super Admin's Freeze/Ban action parks a session
--     here (the clinic itself is flipped to access_status 'locked').
--   * `clinics.is_frozen` is new: freezing must block even a PAID
--     clinic, and subscription_status 'active' would otherwise sail
--     straight through requireActiveSubscription. The middleware
--     checks is_frozen FIRST (reads 200, writes 402). Re-granting a
--     Test Pass or activating paid clears it (src/test-pass.js) —
--     that is the owner's unfreeze path.

CREATE TABLE IF NOT EXISTS signup_sessions (
  id SERIAL PRIMARY KEY,
  npi TEXT NOT NULL,
  clinic_name TEXT,
  practice_address TEXT,
  city TEXT,
  state TEXT,
  taxonomy TEXT,
  work_email TEXT NOT NULL,
  email_type TEXT NOT NULL DEFAULT 'work' CHECK (email_type IN ('work', 'free')),
  phone TEXT,
  preferred_duration_hours INT NOT NULL CHECK (preferred_duration_hours IN (24, 72)),
  otp_verified BOOLEAN NOT NULL DEFAULT FALSE,
  otp_code_hash TEXT,
  otp_expires_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'step1'
    CHECK (status IN ('step1', 'otp_pending', 'verified', 'active', 'abandoned', 'live', 'frozen')),
  clinic_id INT REFERENCES clinics (id),
  last_step_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_signup_sessions_status_last_step
  ON signup_sessions (status, last_step_at);
CREATE INDEX IF NOT EXISTS idx_signup_sessions_work_email
  ON signup_sessions (work_email);
CREATE INDEX IF NOT EXISTS idx_signup_sessions_clinic
  ON signup_sessions (clinic_id);

-- The Super Admin's Freeze/Ban: a frozen clinic stays frozen even
-- when its subscription is paid (subscription_status 'active' alone
-- would pass the gate). See src/middleware.js — is_frozen is checked
-- first: reads stay open (200), writes are refused (402).
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS is_frozen BOOLEAN NOT NULL DEFAULT FALSE;

-- The wizard OTP reuses the platform's existing email-code flow with a
-- new purpose ('magic_signup', 10-minute TTL — see src/email-codes.js).
-- Migration 015 created email_codes with a purpose CHECK that only
-- allows 'signup_verify' + 'password_reset', so the wizard code could
-- never be stored (the insert fails the CHECK and the send is
-- best-effort — the lookup would answer 201 but no code would ever
-- arrive). Widen the CHECK here. The constraint is unnamed in 015, so
-- real Postgres auto-named it email_codes_purpose_check while pg-mem
-- calls it email_codes_constraint_1 — drop both names (IF EXISTS) and
-- re-add one explicit constraint. Migration 034 has not run on live
-- yet, so this rides with it.
ALTER TABLE email_codes DROP CONSTRAINT IF EXISTS email_codes_purpose_check;
ALTER TABLE email_codes DROP CONSTRAINT IF EXISTS email_codes_constraint_1;
ALTER TABLE email_codes ADD CONSTRAINT email_codes_purpose_check
  CHECK (purpose IN ('signup_verify', 'password_reset', 'magic_signup'));
