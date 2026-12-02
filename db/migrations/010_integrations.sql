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
