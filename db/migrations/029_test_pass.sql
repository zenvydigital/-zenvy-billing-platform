-- 029_test_pass.sql — strict 1-to-3-day Test Pass (Pass 18).
--
-- The 14-day free trial is GONE (Pass 11 ended it; POST /start-trial
-- returns 410). The ONLY trial-like access from now on is the strict
-- 1-day (24h) or 3-day (72h) Test Pass, granted by the Zenvy platform
-- owner — never "Free Trial" (that wording is banned everywhere in
-- user-facing copy). A clinic on a live Test Pass can use the platform;
-- once it expires the account locks and the clinic must upgrade to the
-- paid $500/month plan to continue using its data. The clinic can
-- still READ its own data while locked (so it can see what it would
-- lose) but cannot create or submit anything new.
--
-- access_status is the Test Pass state machine:
--   test_pass — a live Test Pass (test_pass_expires_at in the future)
--   paid      — full paid access (Paddle, or owner-activated)
--   expired   — the Test Pass ran out (set by the daily sweep)
--   locked    — manually locked / no access (see below)
-- A fresh public signup starts with subscription 'none' and the
-- default access_status 'test_pass' but NO expiry — which means "no
-- pass granted yet", not a live pass (the gate requires an expiry in
-- the future). Backfill: paying clinics are 'paid'; legacy 14-day
-- trials (pre-Pass-11) become test passes expiring at their old
-- trial_ends_at; trials that already ended are 'expired'; everyone
-- else (never paid, never had a pass) is 'locked' with no expiry —
-- the gate treats those as "no access" (generic subscribe message,
-- reads blocked), NOT as expired test passes, because they never had
-- a pass to lose.
-- test_pass_duration_hours is 24 or 72 for a real pass; NULL for
-- legacy trials (they were 14 days — no 24/72 duration applies) and
-- for clinics with no pass at all.
--
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS access_status TEXT NOT NULL DEFAULT 'test_pass'
  CHECK (access_status IN ('test_pass', 'paid', 'locked', 'expired'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS test_pass_started_at TIMESTAMPTZ;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS test_pass_expires_at TIMESTAMPTZ;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS test_pass_duration_hours INT
  CHECK (test_pass_duration_hours IS NULL OR test_pass_duration_hours IN (24, 72));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS test_pass_granted_by INT REFERENCES users(id) ON DELETE SET NULL;

-- Backfill from the subscription state (idempotent: a re-run is a
-- no-op for clinics already migrated, because the DEFAULT is
-- 'test_pass' and these UPDATEs only move clinics whose state says
-- otherwise — but they are written to be safe on a re-run anyway).
UPDATE clinics SET access_status = 'paid'
  WHERE subscription_status = 'active';
UPDATE clinics SET access_status = 'test_pass',
  test_pass_expires_at = trial_ends_at::timestamptz
  WHERE subscription_status = 'trial' AND trial_ends_at IS NOT NULL AND trial_ends_at >= CURRENT_DATE;
UPDATE clinics SET access_status = 'expired',
  test_pass_expires_at = trial_ends_at::timestamptz
  WHERE subscription_status = 'trial' AND trial_ends_at IS NOT NULL AND trial_ends_at < CURRENT_DATE;
UPDATE clinics SET access_status = 'locked'
  WHERE subscription_status NOT IN ('active', 'trial');

-- Test Pass requests (Website 1 form → Super Admin approval queue).
-- A request is a prospect, not a clinic yet: clinic_id is set only
-- when the owner approves it (the clinic is created or linked then).
CREATE TABLE IF NOT EXISTS test_pass_requests (
  id SERIAL PRIMARY KEY,
  clinic_name TEXT NOT NULL,
  doctor_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  preferred_duration_hours INT NOT NULL CHECK (preferred_duration_hours IN (24, 72)),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  clinic_id INT REFERENCES clinics(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  decided_by INT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_test_pass_requests_status_created
  ON test_pass_requests (status, created_at DESC);
