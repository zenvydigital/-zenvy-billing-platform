-- 024_google_themes.sql — Pass 14 (Google colours: Light / Dark only)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so the migration also runs in the pg-mem smoke test.
--
-- The theme system is now exactly two modes: 'light' (Google Day) and
-- 'dark' (Google Night). The old presets are gone: 'dark' stays 'dark',
-- EVERYTHING else ('zenvy', 'purple', 'teal', 'custom', anything) becomes
-- 'light', and the column default becomes 'light'. This SUPERSEDES
-- migration 023 (Purple default) — 023 must NOT be run on its own.
-- The CHECK constraint from 021 only allowed the old preset ids, so it
-- is dropped and re-added for ('light', 'dark') BEFORE the UPDATE —
-- otherwise updating rows to 'light' would violate the old CHECK.
-- Two DROP statements, because the two engines name the original inline
-- CHECK differently (same convention as 006_pass5.sql / 010_integrations.sql):
-- real Postgres calls it clinics_theme_preset_check (its
-- <table>_<column>_check convention), while pg-mem (test only) calls it
-- clinics_constraint_3. Each DROP is IF EXISTS, so on either engine the
-- name that does not exist is a harmless no-op.
-- theme_sidebar / theme_accent / theme_mode are KEPT (nullable, unused):
-- no columns are dropped.

ALTER TABLE clinics DROP CONSTRAINT IF EXISTS clinics_theme_preset_check;
ALTER TABLE clinics DROP CONSTRAINT IF EXISTS clinics_constraint_3;
ALTER TABLE clinics ALTER COLUMN theme_preset SET DEFAULT 'light';
UPDATE clinics SET theme_preset = 'light' WHERE theme_preset <> 'dark';
ALTER TABLE clinics ADD CONSTRAINT clinics_theme_preset_check CHECK (theme_preset IN ('light', 'dark'));
