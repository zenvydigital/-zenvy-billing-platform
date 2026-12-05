-- 028_patient_demographics.sql — patient demographics for a valid 837P (Pass 17 fix).
--
-- A valid 837P REQUIRES the subscriber's identity in Loop 2000B: first
-- name + last name (NM1*IL, entity type 1 = person), date of birth +
-- gender (DMG), and address (N3 + N4) — because SBR02 = 18 means the
-- patient IS the subscriber. The patients table stored initials only,
-- so Stedi rejected every submission with three data errors ("The
-- patient's date of birth and gender are both missing", "Missing First
-- Name", "Missing subscriber address and/or demographics") even though
-- the X12 structure itself was valid. These columns let the clinic
-- record the demographics the payer requires. The app still shows
-- initials everywhere in lists and reports — full names appear only
-- inside the 837P file itself, which is the payer's document.
-- Existing patients are unaffected (all nullable); a claim for a
-- patient without demographics is refused with a plain message naming
-- the patient and the missing fields, instead of sending a file Stedi
-- will reject.
--
ALTER TABLE patients ADD COLUMN IF NOT EXISTS first_name TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS last_name TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS date_of_birth DATE;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS gender TEXT CHECK (gender IS NULL OR gender IN ('M', 'F', 'U'));
ALTER TABLE patients ADD COLUMN IF NOT EXISTS address_line1 TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS address_line2 TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS state TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS zip TEXT;
