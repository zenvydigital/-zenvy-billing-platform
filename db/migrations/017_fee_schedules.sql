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
