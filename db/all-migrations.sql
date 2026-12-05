-- ============================================================================
-- all-migrations.sql — Zenvy Digitals Billing Platform (Vercel deploy).
-- Run ONCE in the Supabase dashboard: SQL Editor -> paste this whole file
-- -> Run. It creates all 31 tables, seeds the 5 automation rules + 11 vendor
-- connections, adds the Paddle columns, installs the audit-log trigger,
-- widens the user/audit role checks for the 'clinic' role (Pass 5),
-- adds email verification (Pass 8: users.email_verified + email_codes)
-- and the billing fields (Pass 8: paddle_next_billed_at, last4,
-- cancel-at-period-end).
-- Pass 12 (branch pass12): fee schedules (017), payer rules + filing
-- limits + claims.submitted_at (018), push subscriptions (019).
-- Pass 12 (agent tasks): agent_tasks + agent_task_steps (020).
-- Pass 13 (branch pass12): themes + cover photo (021).
-- Pass 13.1 (branch pass12): owner profile picture, separate from the clinic logo (022).
-- Pass 14 (branch pass12): Google colours — Light / Dark only (024).
--   Supersedes 023 (Purple default): 'dark' stays 'dark', everything else -> 'light',
--   default 'light', CHECK re-added for ('light', 'dark'). Run the whole file
--   (023 then 024) — the net result is the Pass 14 state.
-- Pass 17 (branch pass17-stedi): Stedi clearinghouse tracking columns (025).
-- Pass 17 (branch pass17-stedi): clinic billing address for a valid 837P (027).
-- Pass 17 (branch pass17-stedi): patient demographics for a valid 837P (028).
-- Pass 18 (branch pass17-stedi): 1-to-3-day Test Pass — access_status +
--   test_pass_* columns on clinics + test_pass_requests table (029).
--   No standard free trial: only a 24h or 72h Test Pass, granted by the
--   Super Admin. The 14-day trial is gone (Pass 11).
--
-- SOURCE: verbatim concatenation of db/migrations/001_core.sql ..
-- 029_test_pass.sql, in order (026 is the Pass 17-complete session/audit
-- migration, which lives on the pass17-complete branch, NOT this branch —
-- it is applied from that branch's bundle), with exactly FIVE adjustments so this
-- file is safe to re-run (the original migration files are UNCHANGED):
--   (1) 002_billing.sql's two ALTER TABLE ... ADD CONSTRAINT statements are
--       wrapped in guarded DO blocks (a plain ADD CONSTRAINT errors if the
--       script runs twice, which would abort the file before 005 applies).
--   (2) 004_pass3.sql's two ADD COLUMN statements use IF NOT EXISTS.
--   (3) 008_locations.sql's three ADD COLUMN location_id use IF NOT EXISTS.
--   (4) 009_copay.sql's ADD COLUMN copay_amount uses IF NOT EXISTS.
--   (5) 013_security.sql's ADD CONSTRAINT users_token_version_check is
--       preceded by DROP CONSTRAINT IF EXISTS (2 Dec 2026: the plain
--       ADD CONSTRAINT aborted a re-run at this line with error 42710
--       "constraint already exists", before 017–020 could apply).
-- Everything else (CREATE TABLE/INDEX IF NOT EXISTS, INSERT ... ON CONFLICT
-- DO NOTHING, CREATE OR REPLACE FUNCTION, DROP TRIGGER IF EXISTS, and the
-- DROP-then-ADD constraint pairs in 006/011) was already idempotent.
-- 016 needs no adjustment (IF NOT EXISTS + idempotent UPDATE). The footer
-- records all 22 files in schema_migrations, so a later `npm run migrate`
-- (Render/local) skips them as already applied.
--
-- After running: verify with the two checks in DEPLOY.md (audit trigger
-- blocks UPDATE on audit_log; pg_trigger lists audit_log_no_update).
-- Re-running this file on real Postgres is safe (every statement above
-- is a no-op the second time). pg-mem cannot re-run it — that is an
-- emulator limit, not a SQL problem. First live run: 2 Dec 2026,
-- 001–016 applied in the Supabase SQL Editor; the 017–020 re-run is
-- the second live run.
-- NEVER put credentials in this file. No secrets are in it.
-- ============================================================================


-- ==================== 001_core.sql ====================
-- 001_core.sql — clinics, users, patients, referrals, verifications, authorizations
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so migrations also run in the pg-mem smoke test.
--
-- App-layer rules these tables rely on (enforced in code, not DDL):
--   * Patients are stored by INITIALS ONLY (never full names, never DOB).
--   * Real (non-demo) patients/referrals require the clinic's BAA signed.
--   * Partial updates MERGE with stored values — an omitted field is never blanked.
--   * Payer calls are OPT-IN per clinic, OFF by default (payer_calls_opt_in).

CREATE TABLE IF NOT EXISTS clinics (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT,
  state TEXT,
  timezone TEXT NOT NULL DEFAULT 'America/New_York',
  contact_name TEXT,
  contact_email TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused')),
  -- Privacy / consent flags (owner-only to change)
  baa_signed BOOLEAN NOT NULL DEFAULT FALSE,
  payer_calls_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  -- Email alerts
  alerts_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  alert_email TEXT,
  -- Subscription ($500/month per clinic; trial -> active -> paused/cancelled)
  subscription_status TEXT NOT NULL DEFAULT 'none'
    CHECK (subscription_status IN ('none', 'trial', 'active', 'paused', 'cancelled')),
  subscription_plan TEXT NOT NULL DEFAULT 'platform-500',
  trial_ends_at DATE,
  -- Demo data marker (demo clinic + everything under it is clearly labelled)
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER REFERENCES clinics(id) ON DELETE SET NULL,
  -- clinic_id NULL = Zenvy platform owner (sees Costs & Model, all clinics).
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'biller', 'viewer')),
  -- viewer: read-only (server-enforced); biller: works billing; owner: everything.
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_users_clinic ON users(clinic_id);

CREATE TABLE IF NOT EXISTS patients (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  initials TEXT NOT NULL CHECK (char_length(initials) <= 10),
  payer TEXT,
  member_id TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'discharged')),
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, initials, member_id)
);
CREATE INDEX IF NOT EXISTS idx_patients_clinic ON patients(clinic_id);

CREATE TABLE IF NOT EXISTS referrals (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  -- Converted referral links to the patient it became; unlink (not delete) on patient delete.
  patient_id INTEGER REFERENCES patients(id) ON DELETE SET NULL,
  referral_initials TEXT NOT NULL CHECK (char_length(referral_initials) <= 10),
  source TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'contacted', 'converted', 'closed')),
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_referrals_clinic ON referrals(clinic_id);

CREATE TABLE IF NOT EXISTS verifications (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  payer TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'eligible', 'ineligible')),
  coverage_start DATE,
  coverage_end DATE,
  notes TEXT,
  -- EDI 270/271 references (filled when the clearinghouse goes live)
  edi_270_ref TEXT,
  edi_271_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_verifications_patient ON verifications(patient_id);

CREATE TABLE IF NOT EXISTS authorizations (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  auth_number TEXT NOT NULL,
  payer TEXT,
  cpt_codes TEXT, -- e.g. '97153,97155'
  total_units INTEGER NOT NULL DEFAULT 0,
  units_used INTEGER NOT NULL DEFAULT 0,
  start_date DATE,
  end_date DATE,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'expiring', 'expired', 'exhausted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, auth_number)
);
CREATE INDEX IF NOT EXISTS idx_auths_patient ON authorizations(patient_id);
CREATE INDEX IF NOT EXISTS idx_auths_end_date ON authorizations(end_date);

-- ==================== 002_billing.sql ====================
-- 002_billing.sql — sessions, claims, denials, payer calls, appeals, ERA lines
-- Zenvy Digitals Billing Platform.
--
-- App-layer rules these tables rely on (enforced in code, not DDL):
--   * Scrub gate: a claim CANNOT be marked submitted until scrub passes.
--   * Denial-risk score is rule-based 0-100 with named factors (stored on claim).
--   * Deletes unlink linked records; a claim with a denial or logged payer call
--     keeps its record (RESTRICT below); ERA lines are financial records and
--     are never deleted with a claim (SET NULL).

CREATE TABLE IF NOT EXISTS sessions (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  -- Auth delete unlinks sessions (they keep their record).
  authorization_id INTEGER REFERENCES authorizations(id) ON DELETE SET NULL,
  -- claim_id FK is added by ALTER TABLE at the end of this file: claims is
  -- created after sessions, and real Postgres rejects a forward reference
  -- (pg-mem lets it slide — do not rely on that).
  claim_id INTEGER,
  session_date DATE NOT NULL,
  cpt_code TEXT NOT NULL,
  units INTEGER NOT NULL DEFAULT 0,
  duration_min INTEGER,
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'completed', 'cancelled', 'billed')),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sessions_patient ON sessions(patient_id);
CREATE INDEX IF NOT EXISTS idx_sessions_claim ON sessions(claim_id);

CREATE TABLE IF NOT EXISTS claims (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  authorization_id INTEGER REFERENCES authorizations(id) ON DELETE SET NULL,
  session_id INTEGER REFERENCES sessions(id) ON DELETE SET NULL,
  date_of_service DATE NOT NULL,
  cpt_code TEXT NOT NULL,
  units INTEGER NOT NULL DEFAULT 0,
  billed_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  paid_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'ready', 'submitted', 'partial', 'paid', 'denied')),
  -- Scrubber verdict (scrubclaim): pass / fail + error list; fail blocks submit.
  scrub_status TEXT NOT NULL DEFAULT 'not-run'
    CHECK (scrub_status IN ('not-run', 'passed', 'failed')),
  scrub_errors JSONB NOT NULL DEFAULT '[]',
  -- Denial-risk score 0-100 + named factors (scoreclaimrisk)
  risk_score INTEGER CHECK (risk_score BETWEEN 0 AND 100),
  risk_factors JSONB NOT NULL DEFAULT '[]',
  -- Clearinghouse / payer references
  clearinghouse_batch_ref TEXT,
  payer_claim_number TEXT,
  edi_276_ref TEXT,
  edi_277_ref TEXT,
  notes TEXT,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_claims_clinic_status ON claims(clinic_id, status);
CREATE INDEX IF NOT EXISTS idx_claims_patient ON claims(patient_id);
CREATE INDEX IF NOT EXISTS idx_claims_payer_number ON claims(payer_claim_number);

CREATE TABLE IF NOT EXISTS denials (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  denial_code TEXT, -- e.g. CO-97, CO-197
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'appealing', 'appealed', 'written-off')),
  appeal_deadline DATE,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_denials_claim ON denials(claim_id);
CREATE INDEX IF NOT EXISTS idx_denials_deadline ON denials(appeal_deadline);

CREATE TABLE IF NOT EXISTS payer_calls (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
  -- queue_id FK is added by ALTER TABLE at the end of this file:
  -- payer_call_queue is created after payer_calls (forward reference).
  queue_id INTEGER,
  caller TEXT NOT NULL DEFAULT 'team'
    CHECK (caller IN ('sara', 'team')),
  outcome TEXT,
  status_answer TEXT,
  reference_number TEXT,
  next_action TEXT,
  -- Simulation label: true until Twilio live calling is connected.
  is_simulated BOOLEAN NOT NULL DEFAULT TRUE,
  called_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payer_calls_claim ON payer_calls(claim_id);

CREATE TABLE IF NOT EXISTS payer_call_queue (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  question TEXT NOT NULL, -- the exact question to ask the payer
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'done', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_call_queue_status ON payer_call_queue(status);

CREATE TABLE IF NOT EXISTS appeal_drafts (
  id SERIAL PRIMARY KEY,
  denial_id INTEGER NOT NULL REFERENCES denials(id) ON DELETE RESTRICT,
  claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
  payer TEXT,
  template TEXT, -- e.g. 'aetna-co-97'
  draft_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'ready', 'filed')),
  -- Deleting a draft never deletes the denial. Marking filed -> denial 'appealing'.
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_appeal_drafts_denial ON appeal_drafts(denial_id);

CREATE TABLE IF NOT EXISTS era_lines (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  -- Matched claim, or NULL while unmatched (manual match later).
  claim_id INTEGER REFERENCES claims(id) ON DELETE SET NULL,
  payer_claim_number TEXT,
  patient_initials TEXT,
  date_of_service DATE,
  cpt_code TEXT,
  paid_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'unmatched'
    CHECK (status IN ('unmatched', 'matched', 'posted')),
  raw_ref TEXT, -- ERA / 835 trace reference
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  -- No updated_at, no delete path: ERA lines are financial records.
);
CREATE INDEX IF NOT EXISTS idx_era_lines_status ON era_lines(status);
CREATE INDEX IF NOT EXISTS idx_era_lines_payer_number ON era_lines(payer_claim_number);

-- Deferred foreign keys (tables referenced before they are created above).
-- Claim delete unlinks the session so it can be billed again.
-- (all-migrations.sql adjustment: guarded so a re-run does not error.)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_sessions_claim') THEN
    ALTER TABLE sessions ADD CONSTRAINT fk_sessions_claim
      FOREIGN KEY (claim_id) REFERENCES claims(id) ON DELETE SET NULL;
  END IF;
END $$;
-- (all-migrations.sql adjustment: guarded so a re-run does not error.)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_payer_calls_queue') THEN
    ALTER TABLE payer_calls ADD CONSTRAINT fk_payer_calls_queue
      FOREIGN KEY (queue_id) REFERENCES payer_call_queue(id) ON DELETE SET NULL;
  END IF;
END $$;

-- ==================== 003_platform.sql ====================
-- 003_platform.sql — audit log, automation, alert emails, vendor connections
-- Zenvy Digitals Billing Platform.
--
-- App-layer rules:
--   * audit_log is APPEND-ONLY: the API never exposes update/delete for it,
--     and every write action records who did what (actor, role, clinic,
--     entity, action, detail). A DB-level trigger blocking UPDATE/DELETE is
--     a hardening step for a later pass (kept out so migrations stay
--     runnable in the pg-mem smoke test, which has no trigger support).
--   * connections.mode 'live' is REFUSED until the real vendor account,
--     credentials and approvals exist — the platform never presents a
--     connection as live when it is not.

CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('owner', 'biller', 'viewer')),
  clinic_id INTEGER REFERENCES clinics(id) ON DELETE SET NULL,
  entity TEXT NOT NULL, -- e.g. 'claim', 'clinic', 'patient'
  entity_id INTEGER,
  action TEXT NOT NULL, -- e.g. 'create', 'update', 'submit', 'delete', 'login'
  detail JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_clinic ON audit_log(clinic_id);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

CREATE TABLE IF NOT EXISTS automation_rules (
  id SERIAL PRIMARY KEY,
  rule_key TEXT NOT NULL UNIQUE
    CHECK (rule_key IN ('eligibility_checks', 'auth_scan', 'followup_scan', 'call_runner', 'alert_digest')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed the 5 automation rules (owner can toggle each on/off).
INSERT INTO automation_rules (rule_key, enabled) VALUES
  ('eligibility_checks', TRUE),
  ('auth_scan', TRUE),
  ('followup_scan', TRUE),
  ('call_runner', TRUE),
  ('alert_digest', TRUE)
ON CONFLICT (rule_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS automation_runs (
  id SERIAL PRIMARY KEY,
  rule_key TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  result JSONB NOT NULL DEFAULT '{}',
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_automation_runs_rule ON automation_runs(rule_key);

CREATE TABLE IF NOT EXISTS alert_emails (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  digest_date DATE NOT NULL,
  items JSONB NOT NULL DEFAULT '[]', -- auth expiries <= 30d, appeal deadlines <= 14d
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sent', 'failed')),
  error TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_alert_emails_clinic_date ON alert_emails(clinic_id, digest_date);

CREATE TABLE IF NOT EXISTS connections (
  id SERIAL PRIMARY KEY,
  vendor TEXT NOT NULL UNIQUE
    CHECK (vendor IN ('centralreach', 'rethink', 'catalyst', 'availity', 'office_ally', 'waystar', 'twilio')),
  mode TEXT NOT NULL DEFAULT 'off'
    CHECK (mode IN ('off', 'simulation', 'live')),
  notes TEXT, -- exact authorization steps the clinic must complete
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed the 7 vendor connections in Simulation mode (honest default until
-- real vendor accounts/approvals exist).
INSERT INTO connections (vendor, mode) VALUES
  ('centralreach', 'simulation'),
  ('rethink', 'simulation'),
  ('catalyst', 'simulation'),
  ('availity', 'simulation'),
  ('office_ally', 'simulation'),
  ('waystar', 'simulation'),
  ('twilio', 'simulation')
ON CONFLICT (vendor) DO NOTHING;

-- ==================== 004_pass3.sql ====================
-- 004_pass3.sql — Paddle references on clinics (Pass 3: subscriptions).
--
-- No new tables: clinics already carry subscription_status / subscription_plan /
-- trial_ends_at (001), and alert_emails / automation_rules / automation_runs
-- already exist (003). This pass only adds the Paddle identifiers so a
-- webhook can map a Paddle subscription back to its clinic.
-- One digest per clinic per day is enforced in code (check-then-insert);
-- the sweep runs once a day, so no unique index is needed.

ALTER TABLE clinics ADD COLUMN IF NOT EXISTS paddle_customer_id TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS paddle_subscription_id TEXT;

-- ==================== 005_pass4.sql ====================
-- 005_pass4.sql — audit-log hardening (REAL POSTGRES ONLY).
-- REAL-POSTGRES-ONLY: pg-mem (the in-memory test database) cannot run
-- CREATE FUNCTION with LANGUAGE plpgsql or CREATE TRIGGER, so the test
-- harness skips this file (see src/migrate.js — it skips files carrying
-- this marker when NODE_ENV is 'test' — and test/migrations.test.js,
-- which asserts the trigger DDL is present instead of executing it).
-- On real Postgres (Supabase at deploy) this file applies normally at
-- startup like every other migration. The trigger makes audit_log
-- append-only at the DATABASE level: any UPDATE, DELETE or TRUNCATE
-- raises an exception, so no code path — and no direct SQL access —
-- can ever rewrite history. The API already exposes no update/delete
-- route for audit_log; this is the second lock on the same door.
-- FIRST LIVE VERIFICATION: run on Supabase at deploy (no real Postgres
-- exists on the build VM to verify against yet).

CREATE OR REPLACE FUNCTION forbid_audit_log_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only — audit records cannot be changed or deleted';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_log_no_update ON audit_log;
CREATE TRIGGER audit_log_no_update
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_audit_log_change();

DROP TRIGGER IF EXISTS audit_log_no_truncate ON audit_log;
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_audit_log_change();

-- ==================== 006_pass5.sql ====================
-- 006_pass5.sql — clinic-scoped owner role ('clinic') for public trial signup.
--
-- Pass 5 adds a public 7-day free trial: a clinic signs up from the
-- website's Subscribe button, and the server creates their clinic plus a
-- clinic-scoped owner account (role 'clinic', clinic_id = their clinic).
-- Platform owners keep clinic_id NULL and see everything; a 'clinic' user
-- sees and manages ONLY their own clinic (enforced server-side by
-- loadClinic + the role checks in src/middleware.js).
--
-- The users.clinic_id column already exists (001_core.sql) — the ADD
-- COLUMN below is a guarded no-op so this file is safe to re-run on a
-- database that already has it (e.g. the live Supabase DB, where
-- db/all-migrations.sql was already applied once).
-- The role CHECK is widened: the old constraint (owner/biller/viewer)
-- would reject 'clinic' inserts on real Postgres with a 23514 error.
-- Two DROP statements, because the two engines name the original inline
-- CHECK differently: real Postgres calls it users_role_check (its
-- <table>_<column>_check convention), while pg-mem (test only) calls it
-- users_constraint_1. Each DROP is IF EXISTS, so on either engine the
-- name that does not exist is a harmless no-op.

ALTER TABLE users ADD COLUMN IF NOT EXISTS clinic_id INTEGER REFERENCES clinics(id) ON DELETE SET NULL;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_constraint_1;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner', 'biller', 'viewer', 'clinic'));

-- The audit log records the actor's role too (003_platform.sql), so its
-- actor_role CHECK needs the same widening — otherwise every write a
-- 'clinic' user makes would fail on the audit insert. Same two-name
-- DROP as above (audit_log_actor_role_check on real Postgres,
-- audit_log_constraint_1 in pg-mem).
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_actor_role_check;
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_constraint_1;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_actor_role_check CHECK (actor_role IN ('owner', 'biller', 'viewer', 'clinic'));

-- ==================== 007_credentialing.sql ====================
-- 007_credentialing.sql — provider credentialing tracker (B.1).
--
-- One row per provider credential: who the provider is, what role they
-- work as (BCBA / RBT / BCaBA / ...), the credential / license number,
-- which payer they are credentialed with (nullable — a state license or
-- BACB certification is not tied to one payer), when the credential
-- expires, and free-text notes.
--
-- Status is NOT stored — it is computed server-side from expiry_date
-- (see src/routes/credentialing.js):
--   lapsed   — expiry_date has passed (days_left < 0)
--   expiring — expires within 90 days (0 <= days_left <= 90)
--   valid    — more than 90 days left
-- A lapsed credential must be flagged clearly in the UI and the digest.
--
-- Plain Postgres DDL (no extensions, no triggers, no plpgsql) so this
-- file also runs in the pg-mem migration smoke test.
-- The providers table is clinic-scoped data, NOT patient data: it holds
-- staff names and license numbers only, so the BAA gate does not apply.

CREATE TABLE IF NOT EXISTS providers (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  role TEXT,
  credential_number TEXT,
  payer TEXT,
  expiry_date DATE NOT NULL,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_providers_clinic ON providers(clinic_id);
CREATE INDEX IF NOT EXISTS idx_providers_expiry ON providers(clinic_id, expiry_date);

-- ==================== 008_locations.sql ====================
-- 008_locations.sql — multi-location support (Pass 7)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions,
-- no triggers) so the migration also runs in the pg-mem smoke test.
--
-- A clinic can have several physical locations. location_id on patients,
-- claims and authorizations is NULLABLE: NULL means the clinic's main
-- location (the primary location, or the clinic itself before any
-- locations are added). Deleting a location unlinks its records
-- (SET NULL) instead of deleting them.
--
-- App-layer rules these tables rely on (enforced in code, not DDL):
--   * At most one primary location per clinic (enforced by the route:
--     setting a location primary clears the flag on the clinic's others).
--   * The primary location cannot be deleted until another location is
--     made primary (enforced by the route).
--   * Location filtering on the patients/claims list endpoints
--     (?location_id=) is a coordinator wiring job on the existing
--     list routes — this migration only adds the columns.

CREATE TABLE IF NOT EXISTS locations (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  city TEXT,
  state TEXT,
  timezone TEXT NOT NULL DEFAULT 'America/New_York',
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_locations_clinic ON locations(clinic_id);

ALTER TABLE patients ADD COLUMN IF NOT EXISTS location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL;
ALTER TABLE authorizations ADD COLUMN IF NOT EXISTS location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_patients_location ON patients(location_id);
CREATE INDEX IF NOT EXISTS idx_claims_location ON claims(location_id);
CREATE INDEX IF NOT EXISTS idx_auths_location ON authorizations(location_id);

-- ==================== 009_copay.sql ====================
-- 009_copay.sql — copay collection (Pass 7)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions,
-- no triggers) so the migration also runs in the pg-mem smoke test.
--
-- copay_amount on authorizations is the per-visit copay the patient's
-- payer expects the family to pay (NULL = no copay on that authorization).
-- copay_payments records money actually collected. The amount a patient
-- still owes is DERIVED (sum of copay_amount across their authorizations
-- minus sum of their copay payments) — it is never stored as a separate
-- fact, so it can never drift out of sync with the payments.
--
-- There is NO online copay checkout in the platform: copays are collected
-- by phone / in person and recorded manually by clinic staff. Do not add
-- a Paddle price or checkout link for copays without the owner step in
-- NOTES-copay-locations.md (a separate one-time Paddle price is needed
-- before any live pay link can exist).

ALTER TABLE authorizations ADD COLUMN IF NOT EXISTS copay_amount NUMERIC(12,2);

CREATE TABLE IF NOT EXISTS copay_payments (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  -- The claim this payment relates to, if the staff member links one.
  -- NULL is normal (a copay is per visit, not per claim).
  claim_id INTEGER REFERENCES claims(id) ON DELETE SET NULL,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  -- How the money was taken: cash / card / phone / check.
  -- 'phone' means the family paid by phone — staff record it manually.
  method TEXT NOT NULL DEFAULT 'phone',
  paid_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  recorded_by TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_copay_payments_clinic ON copay_payments(clinic_id);
CREATE INDEX IF NOT EXISTS idx_copay_payments_patient ON copay_payments(patient_id);

-- ==================== 010_integrations.sql ====================
-- 010_integrations.sql — extend vendor connections to 11 vendors +
-- per-clinic vendor credentials (Pass 7 / workstream B.8).
--
-- 1. Widen the connections.vendor CHECK from the original 7 vendors to
--    all 11 (adds Change Healthcare, Optum, Trizetto, WPS EDI) and seed
--    the 4 new vendors in 'simulation' mode. The old constraint is
--    dropped by both of its names: real Postgres calls the inline CHECK
--    connections_vendor_check (its <table>_<column>_check convention),
--    while pg-mem (test only) calls it connections_constraint_1. Each
--    DROP is IF EXISTS, so on either engine the name that does not exist
--    is a harmless no-op. The mode CHECK is NOT touched.
-- 2. clinic_vendor_credentials: per-clinic vendor credentials, stored
--    server-side only. The API NEVER returns the value — GET returns
--    vendor, name, has_value and created_at only. One row per
--    (clinic, vendor, name); re-storing the same name replaces the value.
-- 3. No live connection is faked anywhere: there is no last_sync_at
--    column, and setConnectionMode('live') stays refused in the app.

-- --- widen the connections vendor CHECK -------------------------------
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_vendor_check;
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_constraint_1;
ALTER TABLE connections ADD CONSTRAINT connections_vendor_check CHECK (vendor IN (
  'centralreach', 'rethink', 'catalyst', 'availity', 'office_ally',
  'waystar', 'change_healthcare', 'optum', 'trizetto', 'wps_edi', 'twilio'
));

-- Seed the 4 new clearinghouse connections in Simulation mode (honest
-- default until real vendor accounts/approvals exist).
INSERT INTO connections (vendor, mode) VALUES
  ('change_healthcare', 'simulation'),
  ('optum', 'simulation'),
  ('trizetto', 'simulation'),
  ('wps_edi', 'simulation')
ON CONFLICT (vendor) DO NOTHING;

-- --- per-clinic vendor credentials (server-side only) ------------------
CREATE TABLE IF NOT EXISTS clinic_vendor_credentials (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  vendor TEXT NOT NULL CHECK (vendor IN (
    'centralreach', 'rethink', 'catalyst', 'availity', 'office_ally',
    'waystar', 'change_healthcare', 'optum', 'trizetto', 'wps_edi', 'twilio'
  )),
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, vendor, name)
);
CREATE INDEX IF NOT EXISTS idx_clinic_vendor_credentials_clinic
  ON clinic_vendor_credentials(clinic_id);

-- ==================== 011_self_service.sql ====================
-- 011_self_service.sql — per-clinic self-service vendor connections
-- (Pass 7 / workstream B.8 extension).
--
-- clinic_vendor_connections: one row per (clinic, vendor) for all 11
-- vendors. The clinic connects its own systems itself — Zenvy staff
-- never handle a clinic's vendor passwords, and there is no manual
-- onboarding step anywhere in this flow.
--
--   status: 'not_connected' (no credentials saved, test not passed, or
--     sync off), 'connected' (credentials saved + test passed + sync
--     enabled), 'error' (last connection test failed — see
--     last_test_error for the plain-language reason).
--   sync_enabled + sync_sessions / sync_authorizations / sync_claims /
--     sync_era: the scope the clinic chooses.
--   credential_id: the encrypted credential blob row in
--     clinic_vendor_credentials (name 'credentials', value AES-256-GCM
--     via src/crypto-credentials.js). NULL when nothing is saved.
--     The credential VALUE is never returned by any API.
--   last_test_at / last_test_result / last_test_error: the last
--     "Test connection" run. The test only decrypts the stored
--     credentials and validates their format for that vendor — it NEVER
--     calls a vendor API, NEVER syncs real data, and NEVER claims a
--     vendor call succeeded when none happened.
--
-- No live sync is faked anywhere: even a 'connected' row is still in
-- Simulation mode until a live vendor connection is approved
-- (connections.mode 'live' stays refused in src/integrations.js).

CREATE TABLE IF NOT EXISTS clinic_vendor_connections (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  vendor TEXT NOT NULL CHECK (vendor IN (
    'centralreach', 'rethink', 'catalyst', 'availity', 'office_ally',
    'waystar', 'change_healthcare', 'optum', 'trizetto', 'wps_edi', 'twilio'
  )),
  status TEXT NOT NULL DEFAULT 'not_connected'
    CHECK (status IN ('not_connected', 'connected', 'error')),
  sync_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  sync_sessions BOOLEAN NOT NULL DEFAULT FALSE,
  sync_authorizations BOOLEAN NOT NULL DEFAULT FALSE,
  sync_claims BOOLEAN NOT NULL DEFAULT FALSE,
  sync_era BOOLEAN NOT NULL DEFAULT FALSE,
  credential_id INTEGER REFERENCES clinic_vendor_credentials(id) ON DELETE SET NULL,
  last_test_at TIMESTAMPTZ,
  last_test_result TEXT CHECK (last_test_result IS NULL OR last_test_result IN ('passed', 'failed')),
  last_test_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, vendor)
);
CREATE INDEX IF NOT EXISTS idx_clinic_vendor_connections_clinic
  ON clinic_vendor_connections(clinic_id);

-- ==================== 012_branding.sql ====================
-- 012_branding.sql — clinic branding / white-label
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so the migration also runs in the pg-mem smoke test.
--
-- Each clinic can brand the software as its own (name, tagline, accent
-- colour, logo) while Zenvy stays honestly credited with a small
-- "Powered by Zenvy Digitals" footer line. The clinic name already lives
-- in clinics.name — it is NOT duplicated here.
--
-- The logo is stored as a data URL (TEXT) in the database, not as a file
-- on disk: the app runs on Vercel serverless where the filesystem is
-- ephemeral, so a file upload would vanish on the next deploy. A
-- DB-stored logo survives deploys. Logos are capped at 200KB decoded
-- (PNG or JPEG only) — enforced in the API, see src/routes/branding.js.

ALTER TABLE clinics ADD COLUMN IF NOT EXISTS logo_data TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS tagline TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS accent_color TEXT;

-- ==================== 013_security.sql ====================
-- 013_security.sql — session revocation (token_version on users)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions,
-- no triggers) so the migration also runs in the pg-mem smoke test.
--
-- Sessions are stateless JWTs, so "sign out everywhere" cannot delete
-- a server-side session row — there is none. Revocation works through
-- a token version instead: POST /api/auth/sessions/revoke-all
-- (src/routes/sessions.js) bumps token_version by 1 for every user of
-- a clinic, and src/security.js checkTokenVersion rejects any token
-- whose `tv` claim (the version it was issued at) no longer matches
-- the user's current token_version. New tokens are issued at the
-- current version (src/auth.js signToken must carry
-- `tv: user.token_version ?? 0` — coordinator wiring, see
-- NOTES-security.md). Default 0 keeps every existing session valid
-- until the first revoke-all for its clinic.

ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
-- (all-migrations.sql adjustment: DROP first — a plain ADD CONSTRAINT
-- errors on a re-run because the constraint already exists, which
-- aborted the file at this line on 2 Dec 2026 before 017–020 applied.)
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_token_version_check;
ALTER TABLE users ADD CONSTRAINT users_token_version_check CHECK (token_version >= 0);

-- ==================== 014_reconciliation.sql ====================
-- 014_reconciliation.sql — Pass 7 reconciliation fix.
--
-- ERA lines are financial records with NO delete path for real rows.
-- The one exception is SAMPLE (is_demo) ERA lines created by the demo
-- loader: the clinic-scoped demo-remove path deletes ONLY those rows,
-- so a trial clinic can load and remove its sample set cleanly.
-- Real ERA lines (is_demo FALSE) are never deleted by any route.
-- pg-mem compatible (plain ALTER TABLE, no plpgsql).

ALTER TABLE era_lines ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_era_lines_demo ON era_lines(is_demo);

-- ==================== 015_email_verification.sql ====================
-- 015_email_verification.sql — Pass 8.1 + 8.2 account security.
--
-- New public signups start UNVERIFIED and must confirm a 6-digit code
-- emailed to them before they can sign in (see src/email-codes.js and
-- src/routes/public.js). Password resets use the same code mechanism.
--
-- Grandfathering: every account that already exists is marked verified
-- immediately — those accounts were created by the platform owner or
-- are already in use, so blocking them would lock out real users.
-- Only NEW public signups start unverified.
-- pg-mem compatible (plain ALTER TABLE / CREATE TABLE, no plpgsql).

ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE users SET email_verified = TRUE;

CREATE TABLE IF NOT EXISTS email_codes (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('signup_verify', 'password_reset')),
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_email_codes_lookup ON email_codes(email, purpose, created_at);

-- ==================== 016_billing_fields.sql ====================
-- 016_billing_fields.sql — Pass 8.3 billing screen data.
--
-- Stores what the subscription view and the Paddle webhook learn about a
-- clinic's billing: when it is next billed, the last 4 digits of the card
-- on file (last4 only — never full card data), and whether the
-- subscription is scheduled to cancel at the end of the current period.
-- pg-mem compatible (plain ALTER TABLE, no plpgsql).

ALTER TABLE clinics ADD COLUMN IF NOT EXISTS paddle_next_billed_at TIMESTAMPTZ;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS paddle_payment_last4 TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS paddle_cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE;

-- ==================== schema_migrations bookkeeping ====================
-- Records the 16 files as applied, so `npm run migrate` (Render/local)
-- later skips them instead of re-applying.
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 017_fee_schedules.sql (Pass 12)
-- ----------------------------------------------------------------------------
-- 017_fee_schedules.sql — payer fee schedules (Pass 12, catalog #40)
-- Zenvy Digitals Billing Platform.
--
-- Contracted rate per CPT per payer, stored per clinic. Underpayment
-- detection (catalog #39, src/underpayments.js) compares what a payer
-- actually paid on a claim against rate * units from this table.
--
-- App-layer rules these tables rely on (enforced in code, not DDL):
--   * payer is free text (the payer name as it appears on patients.payer);
--     it is trimmed on write, never invented.
--   * cpt_code must be a valid ABA code (97151-97158) — validated in
--     src/routes/fee-schedules.js, not here.
--   * Only ONE active rate per (clinic, payer, cpt_code): the UNIQUE
--     constraint below enforces it. A renegotiated rate is a PATCH of
--     the existing row (or deactivate the old row and create a new one
--     after changing the payer/cpt), never a second live row.
--   * A claim whose payer/CPT has NO rate on file is never treated as
--     underpaid — it is reported separately as 'no-rate'.

CREATE TABLE IF NOT EXISTS fee_schedules (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  payer TEXT NOT NULL,
  cpt_code TEXT NOT NULL,
  rate NUMERIC(12,2) NOT NULL CHECK (rate > 0),
  effective_from DATE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, payer, cpt_code)
);
CREATE INDEX IF NOT EXISTS idx_fee_schedules_clinic_payer ON fee_schedules(clinic_id, payer);
CREATE INDEX IF NOT EXISTS idx_fee_schedules_clinic_cpt ON fee_schedules(clinic_id, cpt_code);

-- ----------------------------------------------------------------------------
-- 018_payer_rules.sql (Pass 12)
-- ----------------------------------------------------------------------------
-- 018_payer_rules.sql — Pass 12 (#43 payer-specific scrubbing rules,
-- #64 timely filing deadline tracker).
--
-- PAYER RULES ARE CLINIC-CONFIGURED, NEVER INVENTED: this migration ships
-- ZERO payer-specific defaults. The tables only hold the RULE TYPES
-- (modifier-required, units-max, auth-required, cpt-allowed, note) and the
-- clinic fills in its own per-payer values. A payer rule that was never
-- configured simply never fires.
--
-- payer_rules: one rule per (clinic, payer, CPT-or-all, rule type).
--   rule_type 'note' is informational only — it never fails a scrub.
-- payer_filing_limits: one timely-filing limit (days) per (clinic, payer).
--   A payer with no row here falls back to 365 days (labelled
--   'default-365' in the tracker output, never presented as a real rule).
-- claims.submitted_at: stamped when a claim's status becomes 'submitted'
--   (see the submit route) so the tracker can tell filed-on-time from
--   filed-late. pg-mem compatible (plain DDL, no plpgsql).

CREATE TABLE IF NOT EXISTS payer_rules (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  payer TEXT NOT NULL,
  cpt_code TEXT,
  rule_type TEXT NOT NULL
    CHECK (rule_type IN ('modifier-required', 'units-max', 'auth-required', 'cpt-allowed', 'note')),
  config JSONB NOT NULL DEFAULT '{}',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, payer, cpt_code, rule_type)
);
CREATE INDEX IF NOT EXISTS idx_payer_rules_clinic_payer ON payer_rules(clinic_id, payer);

CREATE TABLE IF NOT EXISTS payer_filing_limits (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  payer TEXT NOT NULL,
  limit_days INTEGER NOT NULL CHECK (limit_days > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, payer)
);
CREATE INDEX IF NOT EXISTS idx_payer_filing_limits_clinic ON payer_filing_limits(clinic_id);

ALTER TABLE claims ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ;

-- ----------------------------------------------------------------------------
-- 019_push_subscriptions.sql (Pass 12)
-- ----------------------------------------------------------------------------
-- 019_push_subscriptions.sql — Pass 12 (#54 PWA + push notifications).
--
-- One row per browser/device that opted in to push alerts for a clinic.
-- The browser's push endpoint is globally unique (one device = one
-- endpoint), and the p256dh/auth keys are the encryption keys the
-- server needs to send that device a payload — they are opaque
-- browser material, never a password or credential. Deleting a clinic
-- removes its subscriptions with it. pg-mem compatible (plain DDL).

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  endpoint TEXT NOT NULL UNIQUE,
  keys JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- ----------------------------------------------------------------------------
-- 020_agent_tasks.sql (Pass 12)
-- ----------------------------------------------------------------------------
-- 020_agent_tasks.sql — Pass 12 (Zenvy Agent task-run model).
--
-- DB-backed background tasks: the owner gives the agent a job in plain
-- words ("appeal this denial", "prepare my weekly report") and the
-- agent breaks it into steps, works through them, and reports back.
-- The app runs on serverless, where a function instance can freeze
-- mid-task — so tasks live in the database, not in memory. Starting a
-- task returns immediately; the server works the steps asynchronously,
-- and a later status poll resumes a task whose updated_at went stale
-- (see src/agent-tasks.js). Steps are quick and idempotent, so a
-- resumed task never repeats a side effect (e.g. an appeal draft is
-- reused, never created twice).
--
-- Guardrails: a task only ever PREPARES work through the existing
-- orchestrator (src/agent.js runAction) — no payer submissions, no
-- payments, no deletes. Every task start + completion is audited
-- (entity 'agent_task'). pg-mem compatible (plain DDL).

CREATE TABLE IF NOT EXISTS agent_tasks (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  input JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'waiting-approval', 'done', 'failed')),
  result JSONB,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_clinic ON agent_tasks(clinic_id);

CREATE TABLE IF NOT EXISTS agent_task_steps (
  id SERIAL PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped')),
  detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agent_task_steps_task ON agent_task_steps(task_id);

-- ----------------------------------------------------------------------------
-- 021_themes.sql (Pass 13)
-- ----------------------------------------------------------------------------
-- 021_themes.sql — Pass 13 (design + themes + clinic branding)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so the migration also runs in the pg-mem smoke test.
--
-- Each clinic picks a dashboard theme: one of four presets (zenvy navy+gold
-- default, purple, teal light, dark) or 'custom' with manual sidebar /
-- accent colours + light/dark mode. Custom values are stored even while a
-- preset is active, so returning to Custom restores them; the API only
-- resolves them when the preset is 'custom' (see src/themes.js).
-- The clinic may also upload a cover photo for the dashboard header,
-- stored as a data URL (TEXT) like the logo — the app runs on Vercel
-- serverless where the filesystem is ephemeral, so a file upload would
-- vanish on the next deploy. Cover images are capped at 1MB decoded
-- (PNG or JPEG only) — enforced in the API, see src/routes/branding.js.

ALTER TABLE clinics ADD COLUMN IF NOT EXISTS theme_preset TEXT NOT NULL DEFAULT 'zenvy'
  CHECK (theme_preset IN ('zenvy', 'purple', 'teal', 'dark', 'custom'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS theme_sidebar TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS theme_accent TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS theme_mode TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS cover_data TEXT;

-- ----------------------------------------------------------------------------
-- 022_avatar.sql (Pass 13.1)
-- ----------------------------------------------------------------------------
-- 022_avatar.sql — Pass 13.1 (owner profile picture, separate from clinic logo)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so the migration also runs in the pg-mem smoke test.
--
-- The clinic owner's PROFILE picture is separate from the clinic LOGO
-- (branding, clinics.logo_data): the avatar belongs to the signed-in
-- user, not the clinic, so it lives on users.avatar_data. A clinic
-- owner changing their own photo must never change the clinic logo,
-- and a logo change must never touch the avatar.
-- Stored as a data URL (TEXT) like the logo/cover — the app runs on
-- Vercel serverless where the filesystem is ephemeral, so a file upload
-- would vanish on the next deploy. Avatars are capped at 500KB decoded
-- (PNG or JPEG only) — enforced in the API, see src/routes/auth.js.
-- No disk storage, no paid service.

ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_data TEXT;

-- ----------------------------------------------------------------------------
-- 023_purple_default.sql (Pass 13.2)
-- ----------------------------------------------------------------------------
-- 023_purple_default.sql — Pass 13.2 (Purple is the default theme)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so the migration also runs in the pg-mem smoke test.
--
-- Rza picked Design 4 (Purple) as the app's look, so Purple becomes the
-- default theme for every clinic. The Zenvy Navy + Gold preset (the logo
-- style) stays available as a one-tap choice — nothing is removed.
-- The theme feature is 1 day old and only the test clinic has used it
-- (switched to Purple, then back to Navy in the browser test), so no
-- clinic has an explicit navy choice to protect: every stored 'zenvy'
-- row moves to 'purple' with this migration.

ALTER TABLE clinics ALTER COLUMN theme_preset SET DEFAULT 'purple';
UPDATE clinics SET theme_preset = 'purple' WHERE theme_preset = 'zenvy';

-- ----------------------------------------------------------------------------
-- 024_google_themes.sql (Pass 14)
-- ----------------------------------------------------------------------------
-- 024_google_themes.sql — Pass 14 (Google colours: Light / Dark only)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so the migration also runs in the pg-mem smoke test.
--
-- The theme system is now exactly two modes: 'light' (Google Day) and
-- 'dark' (Google Night). The old presets are gone: 'dark' stays 'dark',
-- EVERYTHING else ('zenvy', 'purple', 'teal', 'custom', anything) becomes
-- 'light', and the column default becomes 'light'. This SUPERSEDES
-- migration 023 (Purple default) — 023 must NOT be run on its own.
-- The CHECK constraint from 021 only allowed the old preset ids, so it
-- is dropped and re-added for ('light', 'dark') BEFORE the UPDATE —
-- otherwise updating rows to 'light' would violate the old CHECK.
-- Two DROP statements, because the two engines name the original inline
-- CHECK differently (same convention as 006_pass5.sql / 010_integrations.sql):
-- real Postgres calls it clinics_theme_preset_check (its
-- <table>_<column>_check convention), while pg-mem (test only) calls it
-- clinics_constraint_3. Each DROP is IF EXISTS, so on either engine the
-- name that does not exist is a harmless no-op.
-- theme_sidebar / theme_accent / theme_mode are KEPT (nullable, unused):
-- no columns are dropped.

ALTER TABLE clinics DROP CONSTRAINT IF EXISTS clinics_theme_preset_check;
ALTER TABLE clinics DROP CONSTRAINT IF EXISTS clinics_constraint_3;
ALTER TABLE clinics ALTER COLUMN theme_preset SET DEFAULT 'light';
UPDATE clinics SET theme_preset = 'light' WHERE theme_preset <> 'dark';
ALTER TABLE clinics ADD CONSTRAINT clinics_theme_preset_check CHECK (theme_preset IN ('light', 'dark'));

-- ----------------------------------------------------------------------------
-- 025_stedi.sql (Pass 17)
-- ----------------------------------------------------------------------------
-- 025_stedi.sql — Stedi clearinghouse (live EDI) tracking columns (Pass 17).
-- See db/migrations/025_stedi.sql for the full comment. All statements use
-- IF NOT EXISTS, so no adjustment is needed for re-runs.

ALTER TABLE claims ADD COLUMN IF NOT EXISTS stedi_submission_id TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS stedi_environment TEXT
  CHECK (stedi_environment IS NULL OR stedi_environment IN ('sandbox', 'production'));
ALTER TABLE claims ADD COLUMN IF NOT EXISTS stedi_status TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS stedi_submitted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_claims_stedi_submission ON claims(stedi_submission_id);

ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_vendor_check;
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_constraint_1;
ALTER TABLE connections ADD CONSTRAINT connections_vendor_check CHECK (vendor IN (
  'centralreach', 'rethink', 'catalyst', 'availity', 'office_ally',
  'waystar', 'change_healthcare', 'optum', 'trizetto', 'wps_edi', 'twilio', 'stedi'
));

ALTER TABLE clinic_vendor_connections DROP CONSTRAINT IF EXISTS clinic_vendor_connections_vendor_check;
ALTER TABLE clinic_vendor_connections DROP CONSTRAINT IF EXISTS clinic_vendor_connections_constraint_1;
ALTER TABLE clinic_vendor_connections ADD CONSTRAINT clinic_vendor_connections_vendor_check CHECK (vendor IN (
  'centralreach', 'rethink', 'catalyst', 'availity', 'office_ally',
  'waystar', 'change_healthcare', 'optum', 'trizetto', 'wps_edi', 'twilio', 'stedi'
));

ALTER TABLE clinic_vendor_credentials DROP CONSTRAINT IF EXISTS clinic_vendor_credentials_vendor_check;
ALTER TABLE clinic_vendor_credentials DROP CONSTRAINT IF EXISTS clinic_vendor_credentials_constraint_1;
ALTER TABLE clinic_vendor_credentials ADD CONSTRAINT clinic_vendor_credentials_vendor_check CHECK (vendor IN (
  'centralreach', 'rethink', 'catalyst', 'availity', 'office_ally',
  'waystar', 'change_healthcare', 'optum', 'trizetto', 'wps_edi', 'twilio', 'stedi'
));

INSERT INTO schema_migrations (filename) VALUES
  ('001_core.sql'),
  ('002_billing.sql'),
  ('003_platform.sql'),
  ('004_pass3.sql'),
  ('005_pass4.sql'),
  ('006_pass5.sql'),
  ('007_credentialing.sql'),
  ('008_locations.sql'),
  ('009_copay.sql'),
  ('010_integrations.sql'),
  ('011_self_service.sql'),
  ('012_branding.sql'),
  ('013_security.sql'),
  ('014_reconciliation.sql'),
  ('015_email_verification.sql'),
  ('016_billing_fields.sql'),
  ('017_fee_schedules.sql'),
  ('018_payer_rules.sql'),
  ('019_push_subscriptions.sql'),
  ('020_agent_tasks.sql'),
  ('021_themes.sql'),
  ('022_avatar.sql'),
  ('023_purple_default.sql'),
  ('024_google_themes.sql'),
  ('025_stedi.sql'),
  ('027_clinic_billing_address.sql'),
  ('028_patient_demographics.sql'),
  ('029_test_pass.sql'),
  ('030_wallet_pricing.sql'),
  ('031_aba_features.sql'),
  ('032_antifraud.sql'),
  ('033_audit_log_immutable.sql'),
  ('034_magic_npi_signup.sql'),
  ('035_ai_support.sql')
ON CONFLICT (filename) DO NOTHING;
-- 027_clinic_billing_address.sql — billing address + phone for the clinic (Pass 17 fix).
--
-- A valid 837P REQUIRES the billing provider's address in Loop 2010AA
-- (N3 street + N4 city/state/ZIP). The clinics table had no street
-- address, no ZIP and no phone, so build837P emitted an invalid N1*PE
-- segment instead — Stedi's strict parser refused every submission
-- ("Unexpected segment N1: segment N3 is the next required segment",
-- Loop 2010AA). These columns let the clinic owner enter the real
-- billing address in Settings; the Stedi submit refuses with a plain
-- message until the address is complete, instead of sending a file
-- Stedi will reject. Existing clinics are unaffected (all nullable).
-- The 837P download path uses the same address when present.
--
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS address_line1 TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS address_line2 TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS zip TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS phone TEXT;
-- 028_patient_demographics.sql — patient demographics for a valid 837P (Pass 17 fix).
--
-- A valid 837P REQUIRES the subscriber's identity in Loop 2000B: first
-- name + last name (NM1*IL, entity type 1 = person), date of birth +
-- gender (DMG), and address (N3 + N4) — because SBR02 = 18 means the
-- patient IS the subscriber. The patients table stored initials only,
-- so Stedi rejected every submission with three data errors ("The
-- patient's date of birth and gender are both missing", "Missing First
-- Name", "Missing subscriber address and/or demographics") even though
-- the X12 structure itself was valid. These columns let the clinic
-- record the demographics the payer requires. The app still shows
-- initials everywhere in lists and reports — full names appear only
-- inside the 837P file itself, which is the payer's document.
-- Existing patients are unaffected (all nullable); a claim for a
-- patient without demographics is refused with a plain message naming
-- the patient and the missing fields, instead of sending a file Stedi
-- will reject.
--
ALTER TABLE patients ADD COLUMN IF NOT EXISTS first_name TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS last_name TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS date_of_birth DATE;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS gender TEXT CHECK (gender IS NULL OR gender IN ('M', 'F', 'U'));
ALTER TABLE patients ADD COLUMN IF NOT EXISTS address_line1 TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS address_line2 TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS state TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS zip TEXT;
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
-- 030_wallet_pricing.sql — Prepaid Claim Wallet + 3-Tier Pricing (Pass 19).
--
-- The owner's final pricing (5 Dec 2026) — this SUPERSEDES the single
-- $500/month plan and the $0.40 flat per-claim rate. There is NO $0.40
-- flat rate anywhere: the wallet is for OVERAGE claims ONLY, and the
-- clinic's tier sets its included allowance + overage rate.
--
--   Core Clinic       $500/month   1,000 claims/mo included, overage $0.45
--   Growth Clinic     $799/month   2,500 claims/mo included, overage $0.35
--   Enterprise/Agency $1,199/month 5,000 claims/mo included, overage $0.25
-- Annual prepay is 10x monthly ("Pay Annually & Get 2 Months Free"):
--   Core $5,000/yr, Growth $7,990/yr, Enterprise $11,990/yr.
-- $0 setup fee on every tier.
--
-- Zero-loss rule: per-claim costs are NEVER paid out of the owner's
-- pocket. A clinic prepays into its wallet ($50 or $100 bulk top-ups
-- only, so the $0.50 + 5% gateway fee is paid once per top-up, never
-- on a micro-claim). A claim submitted BEYOND the tier's included
-- allowance deducts that tier's overage rate from the wallet BEFORE
-- the Stedi call; if the wallet cannot cover it, the submit is refused
-- with 402 and Stedi is never called (no Stedi credit is burned). If
-- Stedi rejects the file, the deducted overage is REFUNDED — a
-- rejected claim never costs the clinic money or allowance.
-- BYOK (billing_mode 'byok'): the clinic uses its OWN Stedi API key
-- and Stedi bills them directly — no wallet deduction at all.
--
-- Payment-method incentive: ACH Bank Transfer is the default
-- (0% extra fee); a 6.2% Card Convenience Fee applies when the clinic
-- pays by Credit/Debit Card, so the ~5% gateway fee is covered by the
-- clinic, not Zenvy's margin.
--
-- Plan changes: changing plan resets NOTHING (the monthly counter
-- keeps counting). The new tier's included allowance applies from the
-- NEXT month — the change is stored as a pending plan (pending_plan /
-- pending_billing_period / pending_plan_month) and applied by the
-- monthly rollover (src/wallet.js resetMonthlyUsageIfNeeded). The
-- current month keeps the old tier's allowance.
--
-- Top-ups: the Paddle one-time charge helper (chargeSavedCard,
-- src/paddle.js) charges the saved card via POST /transactions and
-- credits the wallet on success. A top-up whose charge has not been
-- made is recorded as PENDING and does NOT move the balance.
-- (The same honesty rule applies to auto-reload: a failed attempt is
-- recorded as 'auto_reload_failed' and never throws inside the
-- submit path.)

-- Plans config (the single source of truth for tiers; src/wallet.js
-- mirrors it as a constant so the frontend and tests never hardcode
-- a price or an overage rate).
CREATE TABLE IF NOT EXISTS plans (
  code TEXT PRIMARY KEY CHECK (code IN ('core', 'growth', 'enterprise')),
  name TEXT NOT NULL,
  monthly_price_cents INT NOT NULL CHECK (monthly_price_cents > 0),
  annual_price_cents INT NOT NULL CHECK (annual_price_cents > 0),
  included_claims INT NOT NULL CHECK (included_claims > 0),
  overage_rate_cents INT NOT NULL CHECK (overage_rate_cents > 0)
);
INSERT INTO plans (code, name, monthly_price_cents, annual_price_cents, included_claims, overage_rate_cents)
VALUES
  ('core', 'Core Clinic', 50000, 500000, 1000, 45),
  ('growth', 'Growth Clinic', 79900, 799000, 2500, 35),
  ('enterprise', 'Enterprise / Billing Agency', 119900, 1199000, 5000, 25)
ON CONFLICT (code) DO NOTHING;

-- One wallet per clinic. The balance is in cents; it only ever grows
-- by a COMPLETED top-up (or a refund) and shrinks by an overage
-- deduction. A pending top-up does not move the balance.
CREATE TABLE IF NOT EXISTS claim_wallets (
  id SERIAL PRIMARY KEY,
  clinic_id INT NOT NULL UNIQUE REFERENCES clinics(id) ON DELETE CASCADE,
  balance_cents INT NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  auto_reload_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  auto_reload_amount_cents INT NOT NULL DEFAULT 5000 CHECK (auto_reload_amount_cents IN (5000, 10000)),
  auto_reload_threshold_cents INT NOT NULL DEFAULT 1000 CHECK (auto_reload_threshold_cents > 0),
  paddle_customer_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every wallet movement, append-only. amount_cents is positive for a
-- credit (top-up, refund) and negative for a debit (claim deduction).
-- balance_after_cents is the wallet balance after this row — the audit
-- trail for "where did the money go". status: 'completed' moves money;
-- 'pending' is a top-up whose charge has not been made yet (balance
-- NOT credited); 'failed' is an auto-reload attempt that could not
-- charge.
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id SERIAL PRIMARY KEY,
  wallet_id INT NOT NULL REFERENCES claim_wallets(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('top_up', 'claim_deduction', 'auto_reload', 'auto_reload_failed', 'refund', 'adjustment')),
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'pending', 'failed')),
  amount_cents INT NOT NULL,
  claim_id INT REFERENCES claims(id) ON DELETE SET NULL,
  balance_after_cents INT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_wallet_created
  ON wallet_transactions (wallet_id, created_at DESC);

-- The clinic's tier + billing mode + monthly claim counter.
-- plan/billing_mode/billing_period are the CURRENT values; a plan
-- change is stored as pending_* and applied by the monthly rollover
-- (see the header comment). claims_month is 'YYYY-MM' (UTC) — the
-- month the counter belongs to; when the month rolls over, the
-- counter resets to 0 and the pending plan (if any) becomes current.
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'core'
  CHECK (plan IN ('core', 'growth', 'enterprise'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS billing_mode TEXT NOT NULL DEFAULT 'wallet'
  CHECK (billing_mode IN ('wallet', 'byok'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS billing_period TEXT NOT NULL DEFAULT 'monthly'
  CHECK (billing_period IN ('monthly', 'annual'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS claims_used_this_month INT NOT NULL DEFAULT 0
  CHECK (claims_used_this_month >= 0);
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS claims_month TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pending_plan TEXT
  CHECK (pending_plan IS NULL OR pending_plan IN ('core', 'growth', 'enterprise'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pending_billing_period TEXT
  CHECK (pending_billing_period IS NULL OR pending_billing_period IN ('monthly', 'annual'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pending_plan_month TEXT;
-- 031_aba_features.sql — ABA-native features (Pass 20).
--
-- The four must-haves that make the software ABA-native, not generic
-- billing (owner's US market-intelligence spec, 5 Dec 2026):
--   (1) CPT Modifier Engine — 97151–97158 + HN/HO/U7, RBT/BCBA
--       supervision validation (src/cpt.js).
--   (2) Authorization unit tracker — 80%/90% usage alerts
--       (src/auth-units.js).
--   (3) "No Signed Note = No Bill" lock + therapist time-overlap
--       blocker (scrubber rules in src/scrub.js).
--   (4) One-Click AI Appeal PDF for denied claims
--       (src/appeal-pdf.js).
--
-- NOTE on authorizations.total_units / units_used: they ALREADY exist
-- (db/migrations/001_core.sql) — this file does NOT re-add them.
-- The stored units_used is what the biller maintains by hand (and
-- what the scrubber's auth-units check enforces); the 80%/90% alerts
-- use a LIVE computed usage (sessions + claims linked to the auth),
-- which is the honest number when the stored counter is stale.
-- See ABA-FEATURES.md.
--
-- NOTE on the three extra session columns (therapist, provider_role,
-- supervised_by): the task's list names only start/end time + note
-- columns, but the overlap blocker needs a therapist identity and
-- the role/supervision scrub needs the rendering role + the
-- supervising BCBA — without them those two features cannot run.
-- All three are nullable; legacy sessions (no times, no therapist,
-- no role) are never blocked by the overlap check, only by the
-- signed-note lock when a claim is built from them.

-- CPT reference (the single source of truth; src/cpt.js mirrors it
-- as a static fallback so the reference endpoint never dies when
-- the table is empty). Descriptions are the standard published CPT
-- descriptors (short form); no code or rate is invented here.
CREATE TABLE IF NOT EXISTS cpt_codes (
  code TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('assessment', 'treatment', 'family-guidance')),
  billable_by TEXT NOT NULL,
  requires_supervision BOOLEAN NOT NULL DEFAULT FALSE,
  supervision_note TEXT,
  default_modifiers TEXT
);
INSERT INTO cpt_codes (code, description, category, billable_by, requires_supervision, supervision_note, default_modifiers)
VALUES
  ('97151', 'Behavior identification assessment, face-to-face with patient and/or guardian(s), each 15 minutes', 'assessment', 'BCBA/BCaBA', FALSE, NULL, 'HO'),
  ('97152', 'Behavior identification-supporting assessment, each 15 minutes (add-on to 97151)', 'assessment', 'BCBA/BCaBA', FALSE, NULL, 'HO'),
  ('97153', 'Adaptive behavior treatment by protocol, administered by technician, face-to-face with one patient, each 15 minutes', 'treatment', 'RBT/BCBA/BCaBA', TRUE, 'Rendered by an RBT under BCBA supervision — record the supervising BCBA on the session; supervision must meet the 5% BCBA supervision standard.', 'HN'),
  ('97154', 'Group adaptive behavior treatment by protocol, administered by technician, face-to-face with two or more patients, each 15 minutes', 'treatment', 'RBT/BCBA/BCaBA', TRUE, 'Rendered by an RBT under BCBA supervision — record the supervising BCBA on the session; supervision must meet the 5% BCBA supervision standard.', 'HN'),
  ('97155', 'Adaptive behavior treatment with protocol modification, administered by physician or other qualified health care professional, face-to-face with one patient, each 15 minutes', 'treatment', 'BCBA', FALSE, NULL, 'HO'),
  ('97156', 'Family adaptive behavior treatment guidance, administered by physician or other qualified health care professional, face-to-face with guardian(s)/caregiver(s), each 15 minutes', 'family-guidance', 'RBT/BCBA/BCaBA', FALSE, NULL, 'HO'),
  ('97157', 'Multiple-family group adaptive behavior treatment guidance, administered by physician or other qualified health care professional, face-to-face with multiple sets of guardians/caregivers, each 15 minutes', 'family-guidance', 'BCBA/BCaBA', FALSE, NULL, 'HO'),
  ('97158', 'Group adaptive behavior treatment with protocol modification, administered by physician or other qualified health care professional, face-to-face with multiple patients, each 15 minutes', 'treatment', 'BCBA', FALSE, NULL, 'HO')
ON CONFLICT (code) DO NOTHING;

-- Modifier reference (standard meanings; nothing invented).
CREATE TABLE IF NOT EXISTS cpt_modifiers (
  code TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  applies_to TEXT NOT NULL
);
INSERT INTO cpt_modifiers (code, description, applies_to)
VALUES
  ('HN', 'Bachelor''s degree level — rendering provider holds a bachelor''s degree', 'RBT, BCaBA'),
  ('HO', 'Master''s degree level — rendering provider holds a master''s degree', 'BCBA'),
  ('U7', 'Medicaid', 'Medicaid payers')
ON CONFLICT (code) DO NOTHING;

-- Sessions: start/end times (the overlap blocker needs them),
-- therapist identity (the overlap blocker needs it), rendering
-- role + supervising BCBA (the CPT role/supervision scrub needs
-- them), and the session note + signature (the "No Signed Note =
-- No Bill" lock needs them). All nullable — existing sessions have
-- none of these and must NOT break.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS start_time TIME;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS end_time TIME;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS therapist TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS provider_role TEXT
  CHECK (provider_role IS NULL OR provider_role IN ('RBT', 'BCaBA', 'BCBA'));
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS supervised_by TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS note_text TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS note_signed_by TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS note_signed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_sessions_therapist_date ON sessions (clinic_id, therapist, session_date);
-- 032_antifraud.sql — Anti-Fraud, Security, Legal Shield + Growth Engine (Pass 21).
--
-- The owner's rules (5 Dec 2026): only real US ABA clinics get access.
-- NPI verification is MANDATORY (NPPES registry). Live Stedi stays locked
-- until NPI verified + paid + BAA signed. The clinic is solely legally
-- responsible for the accuracy of its medical claims; consumed claim
-- credits are non-refundable. Referral credit is $50 (the owner's
-- default), NOT the old $250 idea (never built, superseded).
--
-- NOTES on names (read before renaming anything):
--   * `clinic_referrals`, NOT `referrals`: a `referrals` table already
--     exists (001_core.sql) and it is the PATIENT-referral table
--     (referral_initials, source, notes, status new/contacted/
--     converted/closed). A second table named `referrals` would fail
--     (or silently no-op and leave the wrong shape). The clinic-to-
--     clinic referral system lives in `clinic_referrals` with the
--     exact columns the spec names.
--   * `clinics.baa_signed` already exists (001_core.sql) — the ADD
--     COLUMN below is a guarded no-op. `baa_signed_at` is new.
--   * `audit_log.ip_address` does NOT exist in this branch (migration
--     026 lives on the pass17-complete branch only) — it is added
--     here, and src/audit.js records it (login IP first).
--   * The audit-log immutability TRIGGER is NOT in this file: pg-mem
--     cannot run plpgsql / CREATE TRIGGER, and the migration runner
--     (src/migrate.js) + the migration smoke test
--     (test/migrations.test.js) already expect it as its own
--     in a separate file that the test runner skips — see
--     033_audit_log_immutable.sql.
--     That file applies on real Postgres (Supabase) and is skipped
--     in the pg-mem test env, where the DDL is asserted by reading
--     the file instead.

-- BAA digital signatures (one row per signing; the latest signed row
-- is the clinic's BAA of record). pdf_url is the download URL
-- (/api/clinics/:id/baa.pdf) — the PDF is regenerated from the stored
-- row, so there is no file to lose. terms_version 'v1' is the text in
-- BAA-TERMS.md (the single source of truth) + src/baa.js.
CREATE TABLE IF NOT EXISTS baa_signatures (
  id SERIAL PRIMARY KEY,
  clinic_id INT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  signed_by_name TEXT NOT NULL,
  signed_by_title TEXT,
  signed_by_email TEXT NOT NULL,
  signature TEXT NOT NULL,
  signed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ip_address TEXT,
  pdf_url TEXT,
  terms_version TEXT NOT NULL DEFAULT 'v1',
  status TEXT NOT NULL DEFAULT 'signed' CHECK (status IN ('signed', 'revoked'))
);
CREATE INDEX IF NOT EXISTS idx_baa_signatures_clinic ON baa_signatures (clinic_id, signed_at DESC);

-- Clinic-to-clinic referrals (named clinic_referrals — see the header
-- note: `referrals` is already the patient-referral table).
-- status: pending (referred clinic signed up, not paid yet) →
-- subscribed (they paid) → credited ($50 wallet credit given).
CREATE TABLE IF NOT EXISTS clinic_referrals (
  id SERIAL PRIMARY KEY,
  referrer_clinic_id INT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  referral_code TEXT NOT NULL,
  referred_email TEXT NOT NULL,
  referred_clinic_id INT REFERENCES clinics(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'subscribed', 'credited')),
  credit_amount_cents INT NOT NULL DEFAULT 5000 CHECK (credit_amount_cents > 0),
  credited_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_clinic_referrals_referrer ON clinic_referrals (referrer_clinic_id);
CREATE INDEX IF NOT EXISTS idx_clinic_referrals_referred ON clinic_referrals (referred_clinic_id);
CREATE INDEX IF NOT EXISTS idx_clinic_referrals_code ON clinic_referrals (referral_code);

-- Billing agencies: one agency manages many clinics under one login.
-- The agency's owner is a users row with role 'agency'.
CREATE TABLE IF NOT EXISTS agencies (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agencies_owner ON agencies (owner_user_id);

-- Clinics: NPI + verification, business email, agency link, BAA
-- timestamp, the live-Stedi lock flag, and the clinic's own referral
-- code (unique, generated lazily on first GET /referral).
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS npi TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS npi_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS npi_verified_at TIMESTAMPTZ;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS business_email TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS agency_id INT REFERENCES agencies(id) ON DELETE SET NULL;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS baa_signed_at TIMESTAMPTZ;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS live_stedi_unlocked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS referral_code TEXT UNIQUE;

-- Test Pass requests: the NPI + business email the clinic asked with,
-- and the verification outcome (a free email is accepted but flagged
-- manual_review for the Super Admin to check by hand).
ALTER TABLE test_pass_requests ADD COLUMN IF NOT EXISTS npi TEXT;
ALTER TABLE test_pass_requests ADD COLUMN IF NOT EXISTS business_email TEXT;
ALTER TABLE test_pass_requests ADD COLUMN IF NOT EXISTS npi_verification_status TEXT NOT NULL DEFAULT 'pending'
  CHECK (npi_verification_status IN ('pending', 'verified', 'failed', 'manual_review'));

-- Audit log: the IP address of the actor (the login audit is the first
-- writer; the BAA signing and the admin actions follow). See
-- 033_audit_log_immutable.sql for the append-only trigger.
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS ip_address TEXT;

-- The 'agency' role: a billing agency manages many clinics under one
-- login. Widen the users role CHECK (migration 006's two-name DROP
-- pattern: real Postgres calls it users_role_check, pg-mem calls it
-- users_constraint_1) and the audit_log actor_role CHECK the same way,
-- or every write an agency user makes would fail on the audit insert.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_constraint_1;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner', 'biller', 'viewer', 'clinic', 'agency'));
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_actor_role_check;
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_constraint_1;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_actor_role_check CHECK (actor_role IN ('owner', 'biller', 'viewer', 'clinic', 'agency'));

-- The referral credit: a 'referral_credit' wallet transaction (the
-- $50 credit to the referrer when a referred clinic pays). Same
-- two-name DROP pattern as the role CHECKs above (the inline CHECK
-- from 030 is wallet_transactions_type_check on real Postgres,
-- wallet_transactions_constraint_1 in pg-mem).
ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS wallet_transactions_type_check;
ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS wallet_transactions_constraint_1;
ALTER TABLE wallet_transactions ADD CONSTRAINT wallet_transactions_type_check
  CHECK (type IN ('top_up', 'claim_deduction', 'auto_reload', 'auto_reload_failed', 'refund', 'adjustment', 'referral_credit'));
-- 033_audit_log_immutable.sql — append-only audit log (Pass 21).
--
-- REAL-POSTGRES-ONLY: pg-mem cannot run plpgsql or CREATE TRIGGER, so
-- this file is skipped in the test environment by the migration
-- runner (src/migrate.js) and the migration smoke test
-- (test/migrations.test.js) — both assert the DDL by reading this
-- file instead (it must contain CREATE TRIGGER, audit_log and
-- RAISE EXCEPTION). On real Postgres (Supabase) it applies normally.
--
-- The audit log is the HIPAA record of who did what: logins (with IP),
-- patient record access, claim submissions, BAA signings, admin
-- actions. It must be append-only — no UPDATE, no DELETE, ever. The
-- app never issues either (src/audit.js only INSERTs), and this
-- trigger is the database-level backstop: even a compromised or
-- mistaken session cannot rewrite history.
-- REAL-POSTGRES-ONLY

CREATE OR REPLACE FUNCTION forbid_audit_log_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only — entries are never updated or deleted';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_log_no_update ON audit_log;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_audit_log_change();

DROP TRIGGER IF EXISTS audit_log_no_delete ON audit_log;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_audit_log_change();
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
-- 035_ai_support.sql — AI Support Assistant (Pass 23).
--
-- The Zenvy Agent chat is LOCKED DOWN to read-only / zero-task: the
-- chat backend (src/support-chat.js + src/support-knowledge.js +
-- src/routes/support-public.js) may ONLY call the LLM and read the
-- knowledge base below. It never submits a Stedi claim, never
-- deducts/refunds a wallet balance, never extends a test pass, never
-- modifies patient data, and never changes account settings — the
-- zero-task guarantee is enforced by a test that greps those files
-- for every mutation function name (see test/pass23-ai-support.test.js).
--
--   * ai_knowledge — the CLOSED knowledge base. The assistant answers
--     ONLY from active rows here (plus the clinic's own read-only
--     data for denials/AR/authorizations). Outside both, it replies
--     with the exact fallback phrase: "I don't have the exact answer
--     to that—let me connect you with our live support specialist."
--     Rows are seeded below from VERIFIED facts only: the 8 ABA CPT
--     codes + 3 modifiers (migration 031 seed), the 3-tier pricing
--     (Pass 19), the 1–3 day test-pass policy (Pass 18), the 3-step
--     Magic NPI signup + Go-Live checklist (Pass 22), and the Stedi
--     onboarding steps (Pass 17/21). The internal $0.30 Stedi
--     wholesale cost is NEVER in the knowledge base (clinics must
--     never see it). Title is UNIQUE so re-runs never duplicate rows.
--   * ai_chat_logs — every support conversation, one row per chat
--     session (clinic_id NULL for Website 1 visitors). messages is
--     a JSON array of { role: 'user' | 'agent', text, at }.
--     A message that trips the PHI guard is stored REDACTED
--     ('[message removed — possible personal information]'), never
--     with the raw text — an SSN must never land in the database.
--   * ai_support_tickets — human-escalation tickets. The permanent
--     "Talk to Human Support" button creates one with priority
--     'high' and the chat summary attached. Super Admin resolves
--     them from the AI Knowledge & Chat Logs panel.
--   * ai_settings — the kill switch. Key 'widget_enabled' ('true' /
--     'false'): when 'false' the widget is hidden everywhere (the
--     in-app FAB + chat card and the Website 1 widget) and the chat
--     endpoints refuse with 503. No auto-opening, no proactive
--     popups, no "Need help?" interruptions — the user opens the
--     widget only when they want help, and Super Admin is notified
--     ONLY for escalations, never for every chat.

CREATE TABLE IF NOT EXISTS ai_knowledge (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('howto', 'cpt', 'stedi', 'pricing', 'policy')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by INT REFERENCES users (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_chat_logs (
  id SERIAL PRIMARY KEY,
  clinic_id INT REFERENCES clinics (id),
  user_id INT REFERENCES users (id),
  session_id TEXT NOT NULL,
  messages JSONB NOT NULL DEFAULT '[]',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  escalated BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS idx_ai_chat_logs_session ON ai_chat_logs (clinic_id, session_id);
CREATE INDEX IF NOT EXISTS idx_ai_chat_logs_started ON ai_chat_logs (started_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_chat_logs_escalated ON ai_chat_logs (escalated, started_at DESC);

CREATE TABLE IF NOT EXISTS ai_support_tickets (
  id SERIAL PRIMARY KEY,
  clinic_id INT REFERENCES clinics (id),
  user_id INT REFERENCES users (id),
  chat_log_id INT REFERENCES ai_chat_logs (id),
  summary TEXT NOT NULL,
  contact_name TEXT,
  contact_email TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved')),
  priority TEXT NOT NULL DEFAULT 'high' CHECK (priority IN ('low', 'normal', 'high')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_ai_support_tickets_status ON ai_support_tickets (status, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO ai_settings (key, value) VALUES ('widget_enabled', 'true')
ON CONFLICT (key) DO NOTHING;

-- Seed: verified facts only. No invented price, code, rate or policy.
-- The $0.30 Stedi wholesale cost is internal and is NOT seeded here.
INSERT INTO ai_knowledge (title, content, category) VALUES
  ('How much does Zenvy cost?',
   'Zenvy has three monthly plans, month-to-month, no setup fee. Core Clinic is $500/month and includes 1,000 electronic claims a month; extra claims are $0.45 each. Growth Clinic is $799/month and includes 2,500 claims a month; extra claims are $0.35 each, and it adds the AI Denial Appeal Generator plus unlimited RBT and BCBA staff logins. Enterprise / Billing Agency is $1,199/month and includes 5,000 claims a month; extra claims are $0.25 each, and it adds a multi-clinic dashboard, dedicated onboarding, and the bring-your-own-Stedi-key option. Pay annually and get 2 months free: $5,000 a year instead of $6,000. There is a $0 setup fee.',
   'pricing'),
  ('What is the Prepaid Claim Wallet?',
   'The Prepaid Claim Wallet pays for claims above your plan''s monthly included amount — nothing else. Top up only $50 or $100 at a time. Pay by ACH bank transfer with no extra fee, or by credit or debit card with a 6.2% convenience fee. Turn on auto-reload and the wallet tops itself up when the balance falls below $10. If the balance hits $0 and auto-reload is off or fails, claim submissions pause — you can still view patients and add new ones. With the bring-your-own-Stedi-key option (BYOK), you enter your own Stedi API key and Stedi bills you directly, so nothing is deducted from the wallet.',
   'pricing'),
  ('How does the 1-to-3-day test pass work?',
   'There is no standard free trial. A clinic can request a strict 1-day (24 hours) or 3-day (72 hours) limited test pass. The steps are: request the pass, the Zenvy Super Admin approves it for 24 or 72 hours, and the clinic uses the full platform with pre-loaded sample ABA data. When the pass expires it locks itself automatically — the clinic keeps read-only access to its data and upgrades to the paid plan to continue. To go live, the clinic signs the HIPAA BAA and Terms, attaches a monthly plan and a credit card, and tops up the Prepaid Claim Wallet.',
   'policy'),
  ('How do I sign up? (Magic NPI signup)',
   'Signing up takes three steps and starts with four fields only: your 10-digit US NPI, your work email, your phone, and whether you want a 1-day or 3-day evaluation pass (3 days is the default). Step 1: enter the NPI — Zenvy looks it up in the official NPI registry and fills in your clinic name, practice address, city and state, and taxonomy automatically. An invalid, inactive or not-found NPI stops signup immediately. A free personal email (Gmail, Yahoo and similar) is accepted but flagged for manual Super Admin verification. Step 2: enter the 6-digit code emailed to you — the code expires in 10 minutes. Once it verifies, your 24-hour or 72-hour pass starts immediately and the pre-loaded ABA demo environment appears: 5 sample patients, sample authorizations for CPT 97153 and 97155, and 3 sample claims, all clearly marked as demo data with a 1-click clear. Step 3: press "Go Live & Submit Real Claims" in the banner and complete the three-part checklist: sign the HIPAA BAA and Terms, attach your monthly plan and credit card, and top up the Prepaid Claim Wallet with $50 or $100.',
   'howto'),
  ('How do I go live and submit real claims?',
   'Press "Go Live & Submit Real Claims" in the countdown banner and complete all three checklist items: (1) sign the digital HIPAA BAA and Terms of Service — one click, timestamped and logged; (2) choose your monthly plan (Core $500, Growth $799, or Enterprise $1,199) and attach your clinic credit card; (3) top up the Prepaid Claim Wallet with $50 or $100. Live Stedi billing unlocks only when all three are done, your clinic''s NPI is verified, and your subscription is paid. During a test pass, live Stedi submissions are strictly disabled — only simulated sandbox claims run.',
   'howto'),
  ('Why is live Stedi locked?',
   'Live Stedi billing stays locked until three gates are all complete: (1) your clinic''s NPI is verified against the official NPI registry (or manually approved by the Zenvy Super Admin); (2) your subscription is paid and your Prepaid Claim Wallet balance is above $0; (3) you have digitally signed the HIPAA BAA and Terms. The Super Admin can tell you exactly which gate is still missing. Sandbox Stedi stays open during a test pass for simulated claims — no real claim and no real money moves there.',
   'stedi'),
  ('What is Stedi onboarding?',
   'Stedi is the clearinghouse Zenvy uses to submit claims electronically to US payers. There are two modes. Sandbox (test mode) is for evaluation: you can search payers and run simulated claims, but no real claim is submitted. Production (live mode) needs your clinic''s own Stedi account and production API key, plus per-payer enrollment — most payers enroll the same day for claims and eligibility, while ERA (electronic remittance advice) enrollment typically takes 2 to 4 weeks. ERA enrollment is exclusive: enrolling moves your ERAs to Stedi from your old clearinghouse, one clearinghouse at a time. Stedi covers 3,500+ US payers. Your clinic is solely legally responsible for the accuracy of its medical claims.',
   'stedi'),
  ('How do I submit a claim through Stedi?',
   'First make sure the claim is clean: run the claim scrubber and fix every error, and make sure the session note is signed — "No Signed Note = No Bill" blocks submission without one. Then open the claim in the Claims tab and press "Submit via Stedi". Zenvy builds the 837P claim file and sends it to Stedi, which routes it to the payer and returns a 277CA acknowledgement. If Stedi refuses the file, the exact reason is shown in the app and written to the audit log, and the claim stays "ready" so you can fix it and resubmit. Check the claim''s status any time with the Stedi status check, and fetch ERAs from the ERA tab.',
   'howto'),
  ('What are the ABA CPT codes 97151–97158?',
   '97151: Behavior identification assessment, face-to-face with patient and/or guardian(s), each 15 minutes — billed by BCBA or BCaBA. 97152: Behavior identification-supporting assessment, each 15 minutes, an add-on to 97151 — BCBA or BCaBA. 97153: Adaptive behavior treatment by protocol, administered by technician, face-to-face with one patient, each 15 minutes — RBT, BCBA or BCaBA, with BCBA supervision required. 97154: Group adaptive behavior treatment by protocol, face-to-face with two or more patients, each 15 minutes — RBT, BCBA or BCaBA, with BCBA supervision required. 97155: Adaptive behavior treatment with protocol modification, face-to-face with one patient, each 15 minutes — BCBA only. 97156: Family adaptive behavior treatment guidance, face-to-face with guardian(s) or caregiver(s), each 15 minutes — RBT, BCBA or BCaBA. 97157: Multiple-family group adaptive behavior treatment guidance, face-to-face with multiple sets of guardians or caregivers, each 15 minutes — BCBA or BCaBA. 97158: Group adaptive behavior treatment with protocol modification, face-to-face with multiple patients, each 15 minutes — BCBA only. One unit always equals 15 minutes, so hours times 4 equals units.',
   'cpt'),
  ('Which modifiers do I use — HN, HO, U7?',
   'HN means the rendering provider holds a bachelor''s degree — use it for RBT and BCaBA rendering providers. HO means the rendering provider holds a master''s degree — use it for BCBA rendering providers. U7 means Medicaid — add it for Medicaid payers. The CPT reference in the app suggests the right modifier for each code and role, and the claim scrubber flags a wrong role for a code as a hard error: for example, an RBT cannot bill 97155 or 97158, which are BCBA-only.',
   'cpt'),
  ('How do units work? (15-minute units)',
   'One unit equals 15 minutes of ABA therapy, so hours times 4 equals units. Authorizations carry a total number of approved units, and the app tracks how many are used: at 80% used you get a warning, and at 90% used an urgent alert to renew before the units run out. Sessions need a start time, end time, therapist, and provider role (RBT, BCaBA or BCBA). Sessions for 97153 and 97154 need a supervising BCBA recorded, meeting the 5% BCBA supervision standard. The "No Signed Note = No Bill" lock blocks billing a session whose note is not signed, and two sessions for the same therapist at overlapping times on the same day cannot both be billed.',
   'cpt'),
  ('How do authorizations work?',
   'Each authorization records the payer, the CPT codes it covers, the total approved units, and the start and end dates. The app tracks units used against the total and warns at 80% used and urgently at 90% used, so you can renew before the units run out. Authorizations also warn 30, 14 and 7 days before they expire. Never bill past an authorization''s end date, and never bill more units than it approves — the claim scrubber blocks claims with an expired authorization.',
   'howto'),
  ('How do I appeal a denial?',
   'Open the denied claim in the Claims tab and press "Download appeal PDF". Zenvy builds a one-click appeal letter on your clinic letterhead with the denial code and reason — patient initials only, never a full name or date of birth — plus a supporting paragraph. Review the letter, then send it to the payer yourself through their portal or fax. Appeal drafts stay drafts until you review and file them. The 55 appeal templates in the Appeals tab cover the common denial codes, and the AI Denial Appeal Generator (Growth plan and above) drafts the supporting text.',
   'howto'),
  ('How do I add a patient and create a claim?',
   'Add the patient in the Patients tab with their initials, date of birth, payer and member ID — full names stay inside your clinic''s own systems. Add an authorization for the patient with the approved CPT codes and units. Record sessions (date, start and end time, therapist, role, and a signed note). Convert a session to a claim from the Sessions tab, or create a claim directly in the Claims tab — the app converts hours to 15-minute units automatically. Scrub the claim to catch errors, then submit it through Stedi. Track the payer decision, post the ERA when it arrives, and follow up on denials and AR oldest first.',
   'howto'),
  ('How do I top up my claim wallet?',
   'Open the Subscribe tab and find the wallet section. Press "Top Up $50" or "Top Up $100" — those are the only two amounts. Choose ACH bank transfer (no extra fee, recommended) or credit or debit card (6.2% convenience fee). The top-up amount is credited to the wallet in full; the card fee is charged on top. Turn on auto-reload to top up automatically when the balance falls below $10. If the balance hits $0 and auto-reload is off or fails, claim submissions pause until you top up again.',
   'howto'),
  ('Is Zenvy HIPAA compliant?',
   'Zenvy is built for HIPAA: patient data is shown by initials only, clinic data is isolated per clinic, every login, patient-record access and claim submission is written to an append-only audit log, vendor credentials are encrypted, and clinics sign a digital HIPAA Business Associate Agreement before live billing. The owner has completed HIPAA Compliance Training (certificate HIPAA-0159172, issued 7 November 2026, expires 7 November 2027). Zenvy never claims to be "HIPAA Certified" — no software company can certify itself that way. Never paste patient names, Social Security numbers or dates of birth into the support chat.',
   'policy')
ON CONFLICT (title) DO NOTHING;
