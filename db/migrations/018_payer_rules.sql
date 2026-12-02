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
