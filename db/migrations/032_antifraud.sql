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
