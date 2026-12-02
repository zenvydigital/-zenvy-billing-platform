-- 012_branding.sql — clinic branding / white-label
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so the migration also runs in the pg-mem smoke test.
--
-- Each clinic can brand the software as its own (name, tagline, accent
-- colour, logo) while Zenvy stays honestly credited with a small
-- "Powered by Zenvy Digitals" footer line. The clinic name already lives
-- in clinics.name — it is NOT duplicated here.
--
-- The logo is stored as a data URL (TEXT) in the database, not as a file
-- on disk: the app runs on Vercel serverless where the filesystem is
-- ephemeral, so a file upload would vanish on the next deploy. A
-- DB-stored logo survives deploys. Logos are capped at 200KB decoded
-- (PNG or JPEG only) — enforced in the API, see src/routes/branding.js.

ALTER TABLE clinics ADD COLUMN IF NOT EXISTS logo_data TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS tagline TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS accent_color TEXT;
