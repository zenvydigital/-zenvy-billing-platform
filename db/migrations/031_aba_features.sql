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
