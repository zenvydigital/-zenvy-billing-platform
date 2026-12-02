-- 013_security.sql — session revocation (token_version on users)
-- Zenvy Digitals Billing Platform. Plain Postgres DDL (no extensions,
-- no triggers) so the migration also runs in the pg-mem smoke test.
--
-- Sessions are stateless JWTs, so "sign out everywhere" cannot delete
-- a server-side session row — there is none. Revocation works through
-- a token version instead: POST /api/auth/sessions/revoke-all
-- (src/routes/sessions.js) bumps token_version by 1 for every user of
-- a clinic, and src/security.js checkTokenVersion rejects any token
-- whose `tv` claim (the version it was issued at) no longer matches
-- the user's current token_version. New tokens are issued at the
-- current version (src/auth.js signToken must carry
-- `tv: user.token_version ?? 0` — coordinator wiring, see
-- NOTES-security.md). Default 0 keeps every existing session valid
-- until the first revoke-all for its clinic.

ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD CONSTRAINT users_token_version_check CHECK (token_version >= 0);
