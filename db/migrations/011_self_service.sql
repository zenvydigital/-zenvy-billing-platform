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
