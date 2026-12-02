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
