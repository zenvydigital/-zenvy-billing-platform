-- 023_purple_default.sql — Pass 13.2 (Purple is the default theme)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so the migration also runs in the pg-mem smoke test.
--
-- Rza picked Design 4 (Purple) as the app's look, so Purple becomes the
-- default theme for every clinic. The Zenvy Navy + Gold preset (the logo
-- style) stays available as a one-tap choice — nothing is removed.
-- The theme feature is 1 day old and only the test clinic has used it
-- (switched to Purple, then back to Navy in the browser test), so no
-- clinic has an explicit navy choice to protect: every stored 'zenvy'
-- row moves to 'purple' with this migration.

ALTER TABLE clinics ALTER COLUMN theme_preset SET DEFAULT 'purple';
UPDATE clinics SET theme_preset = 'purple' WHERE theme_preset = 'zenvy';
