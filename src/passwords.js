'use strict';

/**
 * Strong passwords (Pass 21) — one shared validator for every place
 * a password is set: public signup, password reset, the admin
 * register route, and change-password.
 *
 * The rule: minimum 12 characters, at least one uppercase, one
 * lowercase, one number, and one special character. A failure names
 * the missing rule in plain words (never a generic "weak password"),
 * so the user knows exactly what to fix.
 */

const { ApiError } = require('./util');

const MIN_LENGTH = 12;

/** Returns null when the password is strong, or the missing rule as a plain message. */
function strongPasswordError(password) {
  const pw = String(password || '');
  if (pw.length < MIN_LENGTH) return 'Password must be at least 12 characters.';
  if (!/[A-Z]/.test(pw)) return 'Password must include at least one uppercase letter (A–Z).';
  if (!/[a-z]/.test(pw)) return 'Password must include at least one lowercase letter (a–z).';
  if (!/[0-9]/.test(pw)) return 'Password must include at least one number (0–9).';
  if (!/[^A-Za-z0-9]/.test(pw)) return 'Password must include at least one special character (for example !, @, #, or %).';
  return null;
}

/** Throws a 400 naming the missing rule when the password is not strong. */
function validateStrongPassword(password) {
  const err = strongPasswordError(password);
  if (err) throw new ApiError(400, err);
  return true;
}

module.exports = { MIN_LENGTH, strongPasswordError, validateStrongPassword };
