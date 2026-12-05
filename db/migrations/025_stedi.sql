-- 025_stedi.sql — Stedi clearinghouse (live EDI) tracking columns (Pass 17).
--
-- Stedi is the first REAL clearinghouse: a clinic submits its 837P via
-- Stedi's raw-X12 endpoint and Stedi routes it to the payer. These
-- columns record the submission so the claim row can show it and the
-- later 277CA / 835 can be correlated. Nothing here stores payer
-- enrolment, a payer ID, or an API key — the key lives only in the
-- encrypted vendor credential (clinic_vendor_credentials).
--
--   stedi_submission_id — Stedi claimReference.correlationId (the id
--     to correlate the 277CA and the 835 with).
--   stedi_environment   — 'sandbox' (test key, mock responses) or
--     'production' (real payer routing). Never invented; set from the
--     connection's stored environment at submit time.
--   stedi_status        — last known Stedi state, verbatim from Stedi
--     (e.g. 'ACCEPTED', 'REJECTED', 'PAID') or 'submitted' right after
--     a successful submit. Never a guessed payer outcome.
--   stedi_submitted_at  — when the 837P was handed to Stedi.
-- Existing claims are unaffected (all four columns nullable).
-- The 837P download path does not touch these columns.
--
-- Vendor CHECKs: three tables carry a vendor CHECK listing the ten
-- vendors that existed before Stedi (connections, clinic_vendor_
-- connections, clinic_vendor_credentials). All three are widened here
-- to include 'stedi' — otherwise saving a Stedi credential, listing
-- its connection, or turning its platform mode off would violate the
-- CHECK. Two DROP statements per table, because the two engines name
-- the original inline CHECK differently (same convention as
-- 010_integrations.sql / 024_google_themes.sql): real Postgres calls
-- it <table>_vendor_check, pg-mem (test only) calls it
-- <table>_constraint_1. Each DROP is IF EXISTS, so on either engine
-- the name that does not exist is a harmless no-op. 'twilio' stays in
-- every list — it is a legacy value, kept, not removed.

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
