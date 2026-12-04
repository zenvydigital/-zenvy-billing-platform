-- 022_avatar.sql — Pass 13.1 (owner profile picture, separate from clinic logo)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so the migration also runs in the pg-mem smoke test.
--
-- The clinic owner's PROFILE picture is separate from the clinic LOGO
-- (branding, clinics.logo_data): the avatar belongs to the signed-in
-- user, not the clinic, so it lives on users.avatar_data. A clinic
-- owner changing their own photo must never change the clinic logo,
-- and a logo change must never touch the avatar.
-- Stored as a data URL (TEXT) like the logo/cover — the app runs on
-- Vercel serverless where the filesystem is ephemeral, so a file upload
-- would vanish on the next deploy. Avatars are capped at 500KB decoded
-- (PNG or JPEG only) — enforced in the API, see src/routes/auth.js.
-- No disk storage, no paid service.

ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_data TEXT;
