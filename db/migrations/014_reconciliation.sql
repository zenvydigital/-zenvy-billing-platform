-- 014_reconciliation.sql — Pass 7 reconciliation fix.
--
-- ERA lines are financial records with NO delete path for real rows.
-- The one exception is SAMPLE (is_demo) ERA lines created by the demo
-- loader: the clinic-scoped demo-remove path deletes ONLY those rows,
-- so a trial clinic can load and remove its sample set cleanly.
-- Real ERA lines (is_demo FALSE) are never deleted by any route.
-- pg-mem compatible (plain ALTER TABLE, no plpgsql).

ALTER TABLE era_lines ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_era_lines_demo ON era_lines(is_demo);
