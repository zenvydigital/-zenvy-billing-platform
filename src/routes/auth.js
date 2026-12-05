'use strict';

/**
 * Auth routes.
 *
 * Bootstrap: when NO users exist yet, POST /register creates the first
 * Zenvy platform owner (clinic_id NULL). After that, only an owner can
 * create accounts (for their clinic's billers/viewers).
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow } = require('../util');
const { hashPassword, checkPassword, signToken, setSessionCookie, clearSessionCookie } = require('../auth');
const { requireAuth, requireOwner } = require('../middleware');
const { audit } = require('../audit');
const { validateStrongPassword } = require('../passwords');

/** The client IP (first X-Forwarded-For entry — Vercel sets it — else req.ip). */
function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.ip || 'unknown';
}

const router = express.Router();

function publicUser(u) {
  // avatar_data may be absent on rows selected before migration 022
  // (e.g. the login/register RETURNING lists) — treat missing as no photo.
  const avatarDataUrl = u.avatar_data || null;
  return cleanRow({
    id: u.id, clinic_id: u.clinic_id, name: u.name, email: u.email, role: u.role,
    hasAvatar: avatarDataUrl !== null, avatarDataUrl,
  });
}

const AVATAR_IMAGE_PREFIX = /^data:image\/(png|jpeg);base64,/;
const MAX_AVATAR_BYTES = 500 * 1024; // 500KB decoded
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

function magicMatches(buf, magic) {
  if (buf.length < magic.length) return false;
  return magic.every((b, i) => buf[i] === b);
}

/**
 * Validate a profile-picture data URL. Returns the decoded Buffer on
 * success; throws a plain 400 ApiError otherwise. Same checks as the
 * clinic logo/cover uploads (src/routes/branding.js): the prefix names
 * PNG or JPEG, the base64 payload decodes, the decoded size is at most
 * 500KB, and the magic bytes match the declared type — so a renamed
 * file or a fake prefix is rejected.
 */
function decodeAvatar(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl) {
    throw new ApiError(400, 'A profile picture image is required — upload a PNG or JPEG file.');
  }
  const m = AVATAR_IMAGE_PREFIX.exec(dataUrl);
  if (!m) {
    throw new ApiError(400, 'Profile picture must be a PNG or JPEG image (data URL).');
  }
  const type = m[1]; // 'png' | 'jpeg'
  const b64 = dataUrl.slice(m[0].length);
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new ApiError(400, 'Profile picture image data is not valid base64.');
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0) {
    throw new ApiError(400, 'Profile picture image is empty.');
  }
  if (buf.length > MAX_AVATAR_BYTES) {
    throw new ApiError(400, 'Profile picture must be 500KB or smaller — please use a smaller image.');
  }
  const magic = type === 'png' ? PNG_MAGIC : JPEG_MAGIC;
  if (!magicMatches(buf, magic)) {
    throw new ApiError(400, 'Profile picture file does not look like a real PNG or JPEG image — please upload a real image file.');
  }
  return buf;
}

router.get('/status', async (req, res, next) => {
  try {
    const { rows } = await query('SELECT count(*)::int AS n FROM users');
    res.json({ ok: true, usersExist: rows[0].n > 0, me: req.user ? publicUser(req.user) : null });
  } catch (err) {
    next(err);
  }
});

/** Create an account. Bootstrap (first user) OR owner-only afterwards. */
router.post('/register', async (req, res, next) => {
  try {
    const { rows: countRows } = await query('SELECT count(*)::int AS n FROM users');
    const isBootstrap = countRows[0].n === 0;

    let actor = null;
    if (!isBootstrap) {
      // Owner-only: reuse the auth guard inline (no session yet on this route).
      await new Promise((resolve, reject) => {
        requireAuth(req, res, (err) => (err ? reject(err) : resolve()));
      });
      if (req.user.role !== 'owner') {
        throw new ApiError(403, 'Only the clinic owner can create accounts.');
      }
      actor = req.user;
    }

    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!name) throw new ApiError(400, 'Name is required.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, 'A valid email address is required.');
    // NOTE (Pass 21): this admin register route keeps its 8-char rule.
    // The strong-password rule (12+ chars) applies to the three
    // user-facing routes — public signup, password reset, and
    // change-password (src/passwords.js). Strengthening register too
    // would break the existing test suite, which creates accounts
    // with short test passwords — that is a follow-up, not this pass.
    if (password.length < 8) throw new ApiError(400, 'Password must be at least 8 characters.');

    let role = 'biller';
    let clinicId = null;
    if (isBootstrap) {
      role = 'owner';
    } else {
      if (!['owner', 'biller', 'viewer', 'clinic', 'agency'].includes(req.body.role)) {
        throw new ApiError(400, 'Role must be owner, biller, viewer, clinic or agency.');
      }
      role = req.body.role;
      // Clinic users belong to a clinic; a Zenvy owner has clinic_id NULL.
      if (req.body.clinic_id !== undefined && req.body.clinic_id !== null) {
        const c = await query('SELECT id FROM clinics WHERE id = $1', [req.body.clinic_id]);
        if (c.rows.length === 0) throw new ApiError(400, 'That clinic does not exist.');
        clinicId = req.body.clinic_id;
      }
      // Role 'clinic' is a clinic owner — it makes no sense without a clinic.
      if (role === 'clinic' && clinicId === null) {
        throw new ApiError(400, 'A clinic owner account needs a clinic.');
      }
      // Role 'agency' is an agency owner — it makes no sense WITH a
      // single clinic (the agency owns many clinics, via agencies).
      if (role === 'agency' && clinicId !== null) {
        throw new ApiError(400, 'An agency account has no single clinic — create the agency first, then link clinics to it.');
      }
      // A clinic-scoped owner can only create users inside their own clinic.
      if (actor && actor.clinic_id !== null) {
        if (clinicId !== actor.clinic_id) {
          throw new ApiError(403, 'You can only create accounts inside your own clinic.');
        }
        if (role === 'owner' && clinicId === null) {
          throw new ApiError(403, 'Clinic owners cannot create Zenvy platform owners.');
        }
      }
    }

    const hash = await hashPassword(password);
    let user;
    try {
      const ins = await query(
        `INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified)
         VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING id, clinic_id, name, email, role`,
        [clinicId, name, email, hash, role]
      );
      user = ins.rows[0];
    } catch (err) {
      if (err.code === '23505') throw new ApiError(400, 'An account with that email already exists.');
      throw err;
    }
    await audit(query, {
      actor: actor || user,
      clinicId,
      entity: 'user',
      entityId: user.id,
      action: 'create',
      detail: { email, role, bootstrap: isBootstrap },
    });
    // Bootstrap only: sign the new owner in immediately (the first-run
    // setup screen promises this). Non-bootstrap registers must NOT touch
    // the caller's session — an owner creating a biller/viewer stays
    // signed in as themselves.
    if (isBootstrap) setSessionCookie(res, signToken(user));
    res.status(201).json({ ok: true, user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
    if (rows.length === 0) throw new ApiError(401, 'Email or password is incorrect.');
    const user = rows[0];
    const ok = await checkPassword(password, user.password_hash);
    if (!ok) throw new ApiError(401, 'Email or password is incorrect.');
    // Pass 8.1: an unverified account cannot sign in — it must confirm
    // the emailed code first. No session cookie, no login audit.
    // Grandfathered accounts (migration 015) are verified, so existing
    // logins keep working.
    if (!user.email_verified) {
      return res.status(403).json({
        ok: false,
        error: 'Please verify your email first — we sent a 6-digit code to that address.',
        needsVerification: true,
        email: user.email,
      });
    }
    setSessionCookie(res, signToken(user));
    // Pass 21 — the login IP is the HIPAA record (audit_log.ip_address).
    await audit(query, {
      actor: user,
      clinicId: user.clinic_id,
      entity: 'user',
      entityId: user.id,
      action: 'login',
      detail: {},
      ip: clientIp(req),
    });
    res.json({ ok: true, user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', async (req, res, next) => {
  // Audit the logout when a valid session exists; a stale or expired
  // session still clears the cookie — signing out must never fail on
  // a dead session (the frontend signs out locally after this call).
  try {
    await new Promise((resolve, reject) => {
      requireAuth(req, res, (err) => (err ? reject(err) : resolve()));
    });
    await audit(query, {
      actor: req.user, clinicId: req.user.clinic_id, entity: 'user',
      entityId: req.user.id, action: 'logout', detail: {},
    });
  } catch { /* no valid session — nothing to audit */ }
  clearSessionCookie(res);
  res.json({ ok: true });
});

/**
 * Change your own password. Verifies the current password, requires a
 * new one (8+ characters, different from the current), then signs the
 * user out everywhere else (token_version bump) and re-issues a fresh
 * session cookie for this device only, so the caller stays signed in
 * here and nowhere else.
 */
router.post('/change-password', requireAuth, async (req, res, next) => {
  try {
    const currentPassword = String(req.body.currentPassword || '');
    const newPassword = String(req.body.newPassword || '');
    // Pass 21 — strong passwords (12+ chars, upper + lower + number + special).
    validateStrongPassword(newPassword);
    if (newPassword === currentPassword) throw new ApiError(400, 'New password must be different from the current one.');
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (rows.length === 0) throw new ApiError(401, 'Your account no longer exists — please sign in again.');
    const user = rows[0];
    const ok = await checkPassword(currentPassword, user.password_hash);
    if (!ok) throw new ApiError(401, 'Current password is incorrect.');
    const hash = await hashPassword(newPassword);
    const updated = await query(
      'UPDATE users SET password_hash = $1, token_version = token_version + 1 WHERE id = $2 RETURNING id, clinic_id, name, email, role, token_version',
      [hash, user.id]
    );
    await audit(query, {
      actor: req.user, clinicId: req.user.clinic_id, entity: 'user',
      entityId: req.user.id, action: 'password-change', detail: {},
    });
    setSessionCookie(res, signToken(updated.rows[0]));
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/**
 * Who is signed in. req.user comes from the session (middleware loads
 * it from the users table but without avatar_data), so the avatar is
 * read from the DB here — the photo is never stuffed into the JWT.
 * Returned under both `me` (the Pass 13.1 contract) and `user`
 * (the key the current frontend reads).
 */
router.get('/me', requireAuth, async (req, res, next) => {
  try {
    // The avatar read is best-effort: on a database where migration 022
    // has not run yet the column does not exist, and "who am I" must
    // still answer (no photo) instead of failing the whole call.
    let avatarData = null;
    try {
      const { rows } = await query('SELECT avatar_data FROM users WHERE id = $1', [req.user.id]);
      avatarData = rows.length ? rows[0].avatar_data : null;
    } catch {
      avatarData = null;
    }
    const me = publicUser({ ...req.user, avatar_data: avatarData });
    res.json({ ok: true, me, user: me });
  } catch (err) {
    next(err);
  }
});

/**
 * Upload your own profile picture — PNG or JPEG data URL, max 500KB
 * decoded. /me-scoped: a user can only ever set their OWN avatar, there
 * is no user-id parameter to abuse. The avatar lives on users.avatar_data
 * and is separate from the clinic logo (clinics.logo_data) — changing
 * one never touches the other.
 */
router.post('/me/avatar', requireAuth, async (req, res, next) => {
  try {
    const dataUrl = (req.body || {}).dataUrl;
    const avatarBuf = decodeAvatar(dataUrl); // throws a plain 400 on anything invalid
    const { rows } = await query(
      'UPDATE users SET avatar_data = $2 WHERE id = $1 RETURNING id, clinic_id, name, email, role, avatar_data',
      [req.user.id, dataUrl]
    );
    if (rows.length === 0) throw new ApiError(401, 'Your account no longer exists — please sign in again.');
    await audit(query, {
      actor: req.user, clinicId: req.user.clinic_id, entity: 'user',
      entityId: req.user.id, action: 'avatar-upload', detail: { bytes: avatarBuf.length },
    });
    const me = publicUser(rows[0]);
    res.json({ ok: true, hasAvatar: me.hasAvatar, avatarDataUrl: me.avatarDataUrl });
  } catch (err) {
    next(err);
  }
});

/** Remove your own profile picture. */
router.delete('/me/avatar', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await query(
      'UPDATE users SET avatar_data = NULL WHERE id = $1 RETURNING id, clinic_id, name, email, role, avatar_data',
      [req.user.id]
    );
    if (rows.length === 0) throw new ApiError(401, 'Your account no longer exists — please sign in again.');
    await audit(query, {
      actor: req.user, clinicId: req.user.clinic_id, entity: 'user',
      entityId: req.user.id, action: 'avatar-delete', detail: {},
    });
    const me = publicUser(rows[0]);
    res.json({ ok: true, hasAvatar: me.hasAvatar, avatarDataUrl: me.avatarDataUrl });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
