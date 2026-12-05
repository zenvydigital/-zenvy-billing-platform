-- 033_audit_log_immutable.sql — append-only audit log (Pass 21).
--
-- REAL-POSTGRES-ONLY: pg-mem cannot run plpgsql or CREATE TRIGGER, so
-- this file is skipped in the test environment by the migration
-- runner (src/migrate.js) and the migration smoke test
-- (test/migrations.test.js) — both assert the DDL by reading this
-- file instead (it must contain CREATE TRIGGER, audit_log and
-- RAISE EXCEPTION). On real Postgres (Supabase) it applies normally.
--
-- The audit log is the HIPAA record of who did what: logins (with IP),
-- patient record access, claim submissions, BAA signings, admin
-- actions. It must be append-only — no UPDATE, no DELETE, ever. The
-- app never issues either (src/audit.js only INSERTs), and this
-- trigger is the database-level backstop: even a compromised or
-- mistaken session cannot rewrite history.
-- REAL-POSTGRES-ONLY

CREATE OR REPLACE FUNCTION forbid_audit_log_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only — entries are never updated or deleted';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_log_no_update ON audit_log;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_audit_log_change();

DROP TRIGGER IF EXISTS audit_log_no_delete ON audit_log;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_audit_log_change();
