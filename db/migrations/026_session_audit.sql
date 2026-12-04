-- 026_session_audit.sql — Pass 17 (completeness).
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions, no triggers)
-- so the migration also runs in the pg-mem smoke test.
--
-- Two additions:
--   1. users.last_activity_at — supports the 15-minute idle session timeout
--      (HIPAA standard). It is updated only by real user activity
--      (POST /api/auth/touch, throttled client-side) and by login — never
--      by background polling — so an unattended browser really does time
--      out. NULL (pre-migration users) is seeded on first sight and never
--      treated as expired.
--   2. audit_log.ip_address — the client IP for each audited action
--      (first X-Forwarded-For entry, else req.ip; see getClientIp in
--      src/security.js). Nullable: system/background actions that have no
--      request record NULL. The audit_log trigger still blocks UPDATE /
--      DELETE, so the IP can never be rewritten after the fact.

ALTER TABLE users ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS ip_address TEXT;
CREATE INDEX IF NOT EXISTS idx_users_last_activity ON users(last_activity_at);
CREATE INDEX IF NOT EXISTS idx_audit_ip ON audit_log(ip_address);
