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

ALTER TABLE patients ADD COLUMN location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL;
ALTER TABLE claims ADD COLUMN location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL;
ALTER TABLE authorizations ADD COLUMN location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_patients_location ON patients(location_id);
CREATE INDEX IF NOT EXISTS idx_claims_location ON claims(location_id);
CREATE INDEX IF NOT EXISTS idx_auths_location ON authorizations(location_id);
