-- 027_clinic_billing_address.sql — billing address + phone for the clinic (Pass 17 fix).
--
-- A valid 837P REQUIRES the billing provider's address in Loop 2010AA
-- (N3 street + N4 city/state/ZIP). The clinics table had no street
-- address, no ZIP and no phone, so build837P emitted an invalid N1*PE
-- segment instead — Stedi's strict parser refused every submission
-- ("Unexpected segment N1: segment N3 is the next required segment",
-- Loop 2010AA). These columns let the clinic owner enter the real
-- billing address in Settings; the Stedi submit refuses with a plain
-- message until the address is complete, instead of sending a file
-- Stedi will reject. Existing clinics are unaffected (all nullable).
-- The 837P download path uses the same address when present.
--
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS address_line1 TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS address_line2 TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS zip TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS phone TEXT;
