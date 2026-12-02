-- 021_themes.sql — Pass 13 (design + themes + clinic branding)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so the migration also runs in the pg-mem smoke test.
--
-- Each clinic picks a dashboard theme: one of four presets (zenvy navy+gold
-- default, purple, teal light, dark) or 'custom' with manual sidebar /
-- accent colours + light/dark mode. Custom values are stored even while a
-- preset is active, so returning to Custom restores them; the API only
-- resolves them when the preset is 'custom' (see src/themes.js).
-- The clinic may also upload a cover photo for the dashboard header,
-- stored as a data URL (TEXT) like the logo — the app runs on Vercel
-- serverless where the filesystem is ephemeral, so a file upload would
-- vanish on the next deploy. Cover images are capped at 1MB decoded
-- (PNG or JPEG only) — enforced in the API, see src/routes/branding.js.

ALTER TABLE clinics ADD COLUMN IF NOT EXISTS theme_preset TEXT NOT NULL DEFAULT 'zenvy'
  CHECK (theme_preset IN ('zenvy', 'purple', 'teal', 'dark', 'custom'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS theme_sidebar TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS theme_accent TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS theme_mode TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS cover_data TEXT;
