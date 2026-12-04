'use strict';

/**
 * Session revocation — "sign out everywhere".
 *
 *   POST /api/auth/sessions/revoke-all  (clinic owner only, audited)
 *
 * Sessions are stateless JWTs, so there is no server-side session row
 * to delete. Revocation works through a token version instead:
 * db/migrations/013_security.sql adds `users.token_version`
 * (default 0); this endpoint bumps it by 1 for EVERY user of the
 * clinic, and src/security.js `checkTokenVersion` (wired into
 * requireAuth by the coordinator — see NOTES-security.md) rejects
 * any token issued before the bump. The caller's own session is
 * revoked too, so the response also clears their session cookie.
 *
 * Clinic scoping: a clinic owner (role 'owner' or 'clinic' with a
 * clinic_id) revokes their own clinic. The Zenvy platform owner
 * (role 'owner', clinic_id NULL) has no clinic of their own, so they
 * must name one: { clinic_id } in the body, which must exist.
 * Nobody can revoke another clinic's sessions by guessing: a scoped
 * user can only ever touch their own clinic_id.
 *
 * Mount (coordinator, src/app.js, next to the auth mount):
 *   app.use('/api/auth/sessions', require('./routes/sessions'));
 */

const express = require('express');
const { query } = require('../db');
const { ApiError } = require('../util');
const { requireAuth, requireClinicOwner } = require('../middleware');
const {checkTokenVersion, getClientIp} = require('../security');
const { clearSessionCookie } = require('../auth');
const { audit } = require('../audit');

const router = express.Router();
router.use(requireAuth, checkTokenVersion, requireClinicOwner);

router.post('/revoke-all', async (req, res, next) => {
  try {
    let clinicId;
    if (req.user.clinic_id !== null) {
      clinicId = req.user.clinic_id;
    } else {
      const wanted = Number(req.body && req.body.clinic_id);
      if (!Number.isInteger(wanted) || wanted <= 0) {
        throw new ApiError(400, 'Choose the clinic whose sessions to revoke — send its clinic_id.');
      }
      const found = await query('SELECT id FROM clinics WHERE id = $1', [wanted]);
      if (found.rows.length === 0) throw new ApiError(404, 'Clinic not found.');
      clinicId = wanted;
    }

    const { rows } = await query(
      'UPDATE users SET token_version = token_version + 1 WHERE clinic_id = $1 RETURNING id',
      [clinicId]
    );
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user,
      clinicId,
      entity: 'session',
      entityId: null,
      action: 'revoke-all',
      detail: { users_revoked: rows.length },
    });
    // The caller's own token is now dead too — drop the cookie so the
    // browser stops sending it.
    clearSessionCookie(res);
    res.json({
      ok: true,
      clinic_id: clinicId,
      users_revoked: rows.length,
      message: 'Signed out everywhere for this clinic — every user must sign in again.',
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
