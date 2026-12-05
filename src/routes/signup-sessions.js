'use strict';

/**
 * Super Admin Signup Control Panel (Pass 22) — the Signup & Risk
 * Queue + Abandonment Recovery for the Magic NPI wizard.
 *
 * Mounted at /api/admin (see src/app.js). Every route is
 * requirePlatformOwner (role 'owner' + clinic_id NULL) — clinic
 * users can never reach these.
 *
 *   GET  /api/admin/signup-sessions
 *        → every wizard session, newest first, with the linked
 *          clinic's pass state + a computed time-remaining, and the
 *          abandonment list alongside it. ?status= filters by
 *          session status; ?abandoned=1 returns only abandoned rows.
 *   POST /api/admin/signup-sessions/:id/extend { hours }
 *        → extends the linked clinic's LIVE Test Pass by 24h or 72h,
 *          up to a TOTAL of 3 days from the pass start. A 3-day pass
 *          cannot be extended further (400). Only a live pass can be
 *          extended — an expired one needs a fresh grant from the
 *          Test Passes tab.
 *   POST /api/admin/signup-sessions/:id/freeze
 *        → Freeze/Ban: the session parks at 'frozen' and the clinic
 *          flips to access_status 'locked' + is_frozen (reads stay
 *          open, writes are refused — see src/middleware.js). A live
 *          pass ends now (its expiry is set to now), so the existing
 *          expired-pass behaviour applies too. The owner's unfreeze
 *          path is re-granting a Test Pass or activating paid
 *          (src/test-pass.js clears is_frozen on both).
 *   POST /api/admin/signup-sessions/:id/approve-live
 *        → runs the Pass 21 unlock check (NPI verified + paid +
 *          wallet topped up + BAA signed) and unlocks live Stedi
 *          when all three pass; otherwise 409 naming the missing
 *          gates — never a partial unlock.
 *
 * Abandonment is COMPUTED, never stored: status step1/otp_pending
 * with last_step_at more than 1 hour old (the clinic entered its NPI
 * in Step 1 and never finished Step 2).
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow } = require('../util');
const { requireAuth, requirePlatformOwner } = require('../middleware');
const { audit } = require('../audit');
const { testPassState, testPassHoursRemaining } = require('../test-pass');
const { checkLiveStediUnlocked, GATE_LABELS } = require('../npi');

const router = express.Router();
router.use(requireAuth, requirePlatformOwner);

const ABANDONED_AFTER_MS = 60 * 60 * 1000; // 1 hour

/** True when the session is abandoned: Step 1/OTP pending, untouched for over an hour. */
function isAbandoned(session, nowMs) {
  if (!session) return false;
  if (session.status !== 'step1' && session.status !== 'otp_pending') return false;
  if (!session.last_step_at) return false;
  return (nowMs || Date.now()) - new Date(session.last_step_at).getTime() > ABANDONED_AFTER_MS;
}

/** A session row for the admin list: the wizard fields + the linked clinic's pass state. */
function cleanSession(s, clinic) {
  // cleanRow with NO date fields: last_step_at / created_at /
  // otp_expires_at are full TIMESTAMPTZ datetimes and must stay that
  // way (the queue computes "2 hours ago" from last_step_at — a
  // date-only value would break it). The joined c_* columns are
  // stripped — they are only the clinic lookup, not session fields.
  const out = cleanRow(s, [], []);
  for (const k of Object.keys(out)) if (k.startsWith('c_')) delete out[k];
  out.emailType = s.email_type;
  out.preferredDurationHours = s.preferred_duration_hours;
  out.otpVerified = s.otp_verified;
  // The NPI was verified live via NPPES in Step 1 — a session only
  // exists because the lookup passed. The linked clinic carries the
  // stored verification (the admin can still un-verify it by hand).
  out.npiStatus = clinic && clinic.npi_verified === false ? 'failed' : 'verified';
  out.abandoned = isAbandoned(s);
  out.clinicName = s.clinic_name;
  out.clinicId = s.clinic_id;
  if (clinic) {
    out.clinicAccessStatus = clinic.access_status;
    out.testPassState = testPassState(clinic);
    const hours = testPassHoursRemaining(clinic);
    out.timeRemainingHours = hours;
    out.liveStediUnlocked = clinic.live_stedi_unlocked === true;
  } else {
    out.clinicAccessStatus = null;
    out.testPassState = null;
    out.timeRemainingHours = null;
    out.liveStediUnlocked = false;
  }
  return out;
}

async function loadSession(id) {
  const found = await query('SELECT * FROM signup_sessions WHERE id = $1', [id]);
  if (found.rows.length === 0) throw new ApiError(404, 'Signup session not found.');
  return found.rows[0];
}

/** GET /signup-sessions — the queue + the abandonment list. */
router.get('/signup-sessions', async (req, res, next) => {
  try {
    const status = String(req.query.status || '').trim();
    const abandonedOnly = String(req.query.abandoned || '') === '1';
    const { rows } = await query(
      `SELECT s.*, c.access_status AS c_access_status, c.test_pass_started_at AS c_started_at,
         c.test_pass_expires_at AS c_expires_at, c.subscription_status AS c_sub_status,
         c.npi_verified AS c_npi_verified, c.live_stedi_unlocked AS c_live_unlocked
       FROM signup_sessions s LEFT JOIN clinics c ON c.id = s.clinic_id
       ORDER BY s.created_at DESC`
    );
    const sessions = rows.map((r) => cleanSession(r, r.clinic_id ? {
      access_status: r.c_access_status,
      test_pass_started_at: r.c_started_at,
      test_pass_expires_at: r.c_expires_at,
      subscription_status: r.c_sub_status,
      npi_verified: r.c_npi_verified,
      live_stedi_unlocked: r.c_live_unlocked,
    } : null));
    const abandoned = sessions.filter((s) => s.abandoned);
    const counts = { total: sessions.length, abandoned: abandoned.length };
    for (const s of sessions) counts[s.status] = (counts[s.status] || 0) + 1;
    let list = sessions;
    if (abandonedOnly) list = abandoned;
    else if (status) list = sessions.filter((s) => s.status === status);
    res.json({ ok: true, sessions: list, abandoned, counts });
  } catch (err) {
    next(err);
  }
});

/** POST /signup-sessions/:id/extend — extend the live pass, max 3 days total. */
router.post('/signup-sessions/:id/extend', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const hours = Number(req.body.hours ?? req.body.durationHours ?? req.body.duration);
    if (hours !== 24 && hours !== 72) {
      throw new ApiError(400, 'Extend by 24 hours (1 day) or 72 hours (3 days) only.');
    }
    const session = await loadSession(id);
    if (!session.clinic_id) throw new ApiError(400, 'This signup has no clinic yet — the clinic is created when the email is verified.');
    const clinicRows = await query('SELECT * FROM clinics WHERE id = $1', [session.clinic_id]);
    if (clinicRows.rows.length === 0) throw new ApiError(404, 'Clinic not found.');
    const clinic = clinicRows.rows[0];
    if (testPassState(clinic) !== 'test_pass') {
      throw new ApiError(400, 'This clinic has no live test pass to extend — grant a new one from the Test Passes tab.');
    }
    const started = new Date(clinic.test_pass_started_at).getTime();
    const currentExpiry = new Date(clinic.test_pass_expires_at).getTime();
    const newExpiry = currentExpiry + hours * 3600000;
    // The hard cap: the pass may total at most 3 days from its start.
    // A 3-day pass cannot be extended further, under any circumstances.
    if (newExpiry - started > 72 * 3600000) {
      throw new ApiError(400, 'A test pass can be extended to at most 3 days in total — this clinic is already at the maximum.');
    }
    const updated = (await query(
      `UPDATE clinics SET test_pass_expires_at = $2, updated_at = now() WHERE id = $1 RETURNING *`,
      [clinic.id, new Date(newExpiry).toISOString()]
    )).rows[0];
    await query(`UPDATE signup_sessions SET last_step_at = now() WHERE id = $1`, [session.id]);
    await audit(query, {
      actor: req.user, clinicId: clinic.id, entity: 'signup_session', entityId: session.id,
      action: 'signup-extend', detail: { hours, newExpiresAt: updated.test_pass_expires_at },
    });
    res.json({ ok: true, clinic: cleanRow(updated, [], ['trial_ends_at']), session: cleanSession({ ...session, last_step_at: new Date().toISOString() }, updated) });
  } catch (err) {
    next(err);
  }
});

/** POST /signup-sessions/:id/freeze — Freeze/Ban. */
router.post('/signup-sessions/:id/freeze', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const session = await loadSession(id);
    if (session.status === 'frozen') throw new ApiError(409, 'This signup is already frozen.');
    const updated = (await query(
      `UPDATE signup_sessions SET status = 'frozen', last_step_at = now() WHERE id = $1 RETURNING *`,
      [id]
    )).rows[0];
    let clinic = null;
    if (session.clinic_id) {
      const clinicRows = await query('SELECT * FROM clinics WHERE id = $1', [session.clinic_id]);
      if (clinicRows.rows.length > 0) {
        clinic = clinicRows.rows[0];
        // A live pass ends NOW when frozen (its expiry is set to now),
        // so the existing expired-pass behaviour applies too: reads
        // stay open, writes are refused.
        const nowIso = new Date().toISOString();
        const hasLivePass = clinic.access_status === 'test_pass' && clinic.test_pass_expires_at
          && new Date(clinic.test_pass_expires_at).getTime() > Date.now();
        clinic = (await query(
          `UPDATE clinics SET access_status = 'locked', is_frozen = TRUE,
             test_pass_expires_at = ${hasLivePass ? '$2' : 'test_pass_expires_at'}, updated_at = now()
           WHERE id = $1 RETURNING *`,
          hasLivePass ? [clinic.id, nowIso] : [clinic.id]
        )).rows[0];
      }
    }
    await audit(query, {
      actor: req.user, clinicId: session.clinic_id || null, entity: 'signup_session', entityId: session.id,
      action: 'signup-freeze', detail: { email: session.work_email, npi: session.npi, clinicId: session.clinic_id || null },
    });
    res.json({
      ok: true,
      session: cleanSession(updated, clinic),
      clinic: clinic ? cleanRow(clinic, [], ['trial_ends_at']) : null,
      note: 'Signup frozen — the clinic is locked (reads stay open, writes are refused). Re-grant a Test Pass or activate paid to unfreeze.',
    });
  } catch (err) {
    next(err);
  }
});

/** POST /signup-sessions/:id/approve-live — the three-gate unlock, or 409 naming what is missing. */
router.post('/signup-sessions/:id/approve-live', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const session = await loadSession(id);
    if (!session.clinic_id) throw new ApiError(400, 'This signup has no clinic yet — the clinic is created when the email is verified.');
    const clinicRows = await query('SELECT * FROM clinics WHERE id = $1', [session.clinic_id]);
    if (clinicRows.rows.length === 0) throw new ApiError(404, 'Clinic not found.');
    const fresh = clinicRows.rows[0];
    const { unlocked, missing } = await checkLiveStediUnlocked(query, fresh);
    if (!unlocked) {
      throw new ApiError(409, `Live Stedi cannot be unlocked yet — still missing: ${missing.map((m) => GATE_LABELS[m] || m).join('; ')}.`);
    }
    const updated = (await query(
      `UPDATE clinics SET live_stedi_unlocked = TRUE, updated_at = now() WHERE id = $1 RETURNING *`,
      [fresh.id]
    )).rows[0];
    await query(`UPDATE signup_sessions SET status = 'live', last_step_at = now() WHERE id = $1`, [session.id]);
    await audit(query, {
      actor: req.user, clinicId: fresh.id, entity: 'signup_session', entityId: session.id,
      action: 'signup-approve-live', detail: { npiVerified: true, paid: true, walletToppedUp: true, baaSigned: true },
    });
    res.json({
      ok: true,
      clinic: cleanRow(updated, [], ['trial_ends_at']),
      session: cleanSession({ ...session, status: 'live', last_step_at: new Date().toISOString() }, updated),
      note: 'Live Stedi unlocked — production submissions are now open for this clinic.',
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.isAbandoned = isAbandoned;
