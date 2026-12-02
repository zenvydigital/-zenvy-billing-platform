-- 015_email_verification.sql — Pass 8.1 + 8.2 account security.
--
-- New public signups start UNVERIFIED and must confirm a 6-digit code
-- emailed to them before they can sign in (see src/email-codes.js and
-- src/routes/public.js). Password resets use the same code mechanism.
--
-- Grandfathering: every account that already exists is marked verified
-- immediately — those accounts were created by the platform owner or
-- are already in use, so blocking them would lock out real users.
-- Only NEW public signups start unverified.
-- pg-mem compatible (plain ALTER TABLE / CREATE TABLE, no plpgsql).

ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE users SET email_verified = TRUE;

CREATE TABLE IF NOT EXISTS email_codes (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('signup_verify', 'password_reset')),
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_email_codes_lookup ON email_codes(email, purpose, created_at);
