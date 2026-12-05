'use strict';

/**
 * Email verification / password-reset codes (Pass 8.1 + 8.2).
 *
 * No Express here — pure logic over the `email_codes` table
 * (migration 015). A code is a 6-digit number, emailed to the user;
 * only its bcrypt hash is ever stored. The plaintext code is returned
 * by requestCode() to its caller ONLY so it can be emailed, and is
 * never logged, never put in an API response, and never stored.
 *
 *   requestCode({ email, purpose }) — max 5 codes/hour per email
 *     (both purposes together). Invalidates previous unconsumed codes
 *     for that email+purpose, inserts a fresh code (30-minute expiry),
 *     returns the plaintext code.
 *   Pass 22 — the Magic NPI wizard reuses this same flow with a
 *     third purpose, 'magic_signup', and a 10-minute expiry
 *     (requestCode({ email, purpose, ttlMs })). One OTP system, one
 *     table, one verify path — the TTL is only a per-request expiry,
 *     and verifyCode reads expires_at from the row, so nothing else
 *     changes. The 10 minutes is the wizard spec; the account signup
 *     and password reset keep their 30 minutes.
 *   verifyCode({ email, purpose, code }) — checks the latest
 *     unconsumed code for email+purpose. Wrong codes count attempts;
 *     5 wrong attempts lock the code for 30 minutes. Every failure
 *     uses a generic message that never reveals whether a code exists.
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { query } = require('./db');
const { ApiError } = require('./util');

const CODE_TTL_MS = 30 * 60 * 1000; // codes live 30 minutes
const MAGIC_SIGNUP_CODE_TTL_MS = 10 * 60 * 1000; // the wizard code lives 10 minutes (Pass 22 spec)
const CODE_PURPOSES = new Set(['signup_verify', 'password_reset', 'magic_signup']);
const LOCKOUT_MS = 30 * 60 * 1000; // 5 wrong attempts → locked 30 minutes
const MAX_ATTEMPTS = 5;
const MAX_REQUESTS_PER_HOUR = 5;

const WRONG_CODE = 'That code is not correct or has expired.';
const TOO_MANY_ATTEMPTS = 'Too many attempts — try again in 30 minutes.';
const TOO_MANY_CODES = 'Too many codes sent to this email — please try again in an hour.';

/** 6 digits, as a string ('100000'–'999999'). */
function generateCode() {
  return String(crypto.randomInt(100000, 1000000));
}

async function hashCode(code) {
  return bcrypt.hash(String(code), 10);
}

async function checkCode(code, hash) {
  return bcrypt.compare(String(code), hash);
}

/**
 * Issue a fresh code for email+purpose. Throws ApiError 429 when this
 * email already got 5 codes in the last hour (both purposes counted
 * together). Returns the plaintext code (for emailing only).
 * Pass 22 — `ttlMs` overrides the expiry for one request (the wizard
 * passes 10 minutes); the default stays 30 minutes for every other
 * purpose. verifyCode needs no change: it reads expires_at.
 */
async function requestCode({ email, purpose, ttlMs }) {
  const addr = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) throw new ApiError(400, 'A valid email address is required.');
  if (!CODE_PURPOSES.has(purpose)) {
    throw new ApiError(400, 'Unknown code purpose.');
  }
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const { rows } = await query(
    'SELECT count(*)::int AS n FROM email_codes WHERE email = $1 AND created_at > $2',
    [addr, hourAgo.toISOString()]
  );
  if (rows[0].n >= MAX_REQUESTS_PER_HOUR) throw new ApiError(429, TOO_MANY_CODES);

  // Invalidate any previous unconsumed code for this email+purpose —
  // only the newest code ever works.
  await query(
    'UPDATE email_codes SET consumed_at = now() WHERE email = $1 AND purpose = $2 AND consumed_at IS NULL',
    [addr, purpose]
  );
  const code = generateCode();
  const codeHash = await hashCode(code);
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : CODE_TTL_MS;
  const expiresAt = new Date(Date.now() + ttl);
  await query(
    `INSERT INTO email_codes (email, purpose, code_hash, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [addr, purpose, codeHash, expiresAt.toISOString()]
  );
  return code;
}

/**
 * Check a code. Success consumes it and returns { ok: true }.
 * Every failure throws a generic ApiError (400 wrong/expired, 429
 * locked out) that never reveals whether a code exists for the email.
 */
async function verifyCode({ email, purpose, code }) {
  const addr = String(email || '').trim().toLowerCase();
  const { rows } = await query(
    `SELECT * FROM email_codes
      WHERE email = $1 AND purpose = $2 AND consumed_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [addr, purpose]
  );
  if (rows.length === 0) throw new ApiError(400, WRONG_CODE);
  const row = rows[0];
  const now = Date.now();
  if (row.locked_until && new Date(row.locked_until).getTime() > now) {
    throw new ApiError(429, TOO_MANY_ATTEMPTS);
  }
  if (new Date(row.expires_at).getTime() <= now) {
    throw new ApiError(400, WRONG_CODE);
  }
  const ok = await checkCode(code, row.code_hash);
  if (!ok) {
    const updated = await query(
      'UPDATE email_codes SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts',
      [row.id]
    );
    const attempts = updated.rows[0] ? updated.rows[0].attempts : row.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      const lockedUntil = new Date(now + LOCKOUT_MS);
      await query('UPDATE email_codes SET locked_until = $2 WHERE id = $1', [row.id, lockedUntil.toISOString()]);
    }
    throw new ApiError(400, WRONG_CODE);
  }
  await query('UPDATE email_codes SET consumed_at = now() WHERE id = $1', [row.id]);
  return { ok: true };
}

module.exports = { generateCode, hashCode, checkCode, requestCode, verifyCode, CODE_TTL_MS, MAGIC_SIGNUP_CODE_TTL_MS };
