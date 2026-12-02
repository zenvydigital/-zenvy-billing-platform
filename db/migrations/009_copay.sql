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

ALTER TABLE authorizations ADD COLUMN copay_amount NUMERIC(12,2);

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
