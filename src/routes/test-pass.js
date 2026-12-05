'use strict';

/**
 * Test Pass administration (Pass 18) — Zenvy platform owner only.
 *
 * The Super Admin approves Test Pass requests, grants/extends passes
 * for existing clinics, activates paid access, and watches the whole
 * Test Pass population. Every route is requirePlatformOwner (role
 * 'owner' + clinic_id NULL) — clinic users can never reach these.
 *
 *   GET  /api/admin/test-pass-requests
 *        → pending + decided requests, newest first, with counts.
 *   POST /api/admin/test-pass-requests/:id/approve { durationHours }
 *        → creates the clinic (or links an existing clinic by email)
 *          + activates its Test Pass (24h or 72h). A second approve
 *          of the same request is refused (409); approving a second
 *          request for the same email reuses the same clinic (no
 *          duplicate clinic).
 *   POST /api/admin/test-pass-requests/:id/reject
 *        → marks the request rejected.
 *   POST /api/admin/clinics/:clinicId/test-pass { durationHours }
 *        → (re)grant or extend a Test Pass for an existing clinic.
 *   POST /api/admin/clinics/:clinicId/activate-paid
 *        → full paid access (clears the Test Pass expiry).
 *   GET  /api/admin/clinics/overview
 *        → active Test Pass clinics (hours remaining), expired/locked
 *          clinics, paid clinics, and counts.
 *
 * The strict rule lives in the shared helpers (src/test-pass.js):
 * duration is 24 or 72 hours only — nothing else, under any
 * circumstances. There is no standard free trial anywhere.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow } = require('../util');
const { requireAuth, requirePlatformOwner, loadClinic } = require('../middleware');
const { audit } = require('../audit');
const { grantTestPass, activatePaid, testPassHoursRemaining, isValidDuration } = require('../test-pass');
const { checkLiveStediUnlocked, GATE_LABELS } = require('../npi');
const { maybeCreditReferral } = require('../referrals');

const router = express.Router();
router.use(requireAuth, requirePlatformOwner);

function cleanRequest(r) {
  // created_at / decided_at stay full ISO datetimes (pg Date → JSON);
  // they must NOT go through isoDate (date-only) — the admin list
  // shows the request date via friendlyDate, which reads the YYYY-MM-DD
  // prefix of a full ISO string fine.
  return cleanRow(r, [], []);
}

function cleanClinicForAdmin(c) {
  // trial_ends_at is a DATE (date-only is correct). test_pass_started_at
  // / test_pass_expires_at are TIMESTAMPTZ and must stay FULL ISO
  // datetimes — the countdown needs the exact hour/minute, and isoDate
  // would strip the time to midnight. cleanRow copies them through
  // untouched (pg Date → JSON full ISO).
  const out = cleanRow(c, [], ['trial_ends_at']);
  // cleanRow converts the *_at timestamps to ISO strings; hours
  // remaining is computed from the stored expiry (null when no pass).
  out.testPassHoursRemaining = testPassHoursRemaining(c);
  return out;
}

function durationFromBody(req) {
  const d = Number(req.body.durationHours ?? req.body.duration_hours ?? req.body.duration);
  if (!isValidDuration(d)) {
    throw new ApiError(400, 'Test pass duration must be 24 hours (1 day) or 72 hours (3 days).');
  }
  return d;
}

/** List Test Pass requests — pending first, then decided, newest first. */
router.get('/test-pass-requests', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT * FROM test_pass_requests
        ORDER BY (status = 'pending') DESC, created_at DESC`
    );
    const counts = { pending: 0, approved: 0, rejected: 0 };
    for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
    res.json({ ok: true, requests: rows.map(cleanRequest), counts });
  } catch (err) {
    next(err);
  }
});

/** Approve a request: create (or link) the clinic + activate its Test Pass. */
router.post('/test-pass-requests/:id/approve', async (req, res, next) => {
  try {
    const durationHours = durationFromBody(req);
    const id = Number(req.params.id);
    const found = await query('SELECT * FROM test_pass_requests WHERE id = $1', [id]);
    if (found.rows.length === 0) throw new ApiError(404, 'Test pass request not found.');
    const request = found.rows[0];
    if (request.status !== 'pending') {
      throw new ApiError(409, `This request was already ${request.status} — it cannot be approved again.`);
    }
    // Link an existing clinic by email (a second request for the same
    // clinic reuses it — never a duplicate clinic for one email).
    const email = String(request.email || '').trim().toLowerCase();
    const existing = await query(
      'SELECT * FROM clinics WHERE lower(contact_email) = $1 ORDER BY id ASC LIMIT 1',
      [email]
    );
    let clinic;
    if (existing.rows.length > 0) {
      clinic = existing.rows[0];
    } else {
      clinic = (await query(
        `INSERT INTO clinics (name, contact_name, contact_email, phone, subscription_status, subscription_plan, access_status)
         VALUES ($1, $2, $3, $4, 'none', 'platform-500', 'test_pass') RETURNING *`,
        [request.clinic_name, request.doctor_name, email, request.phone]
      )).rows[0];
      await audit(query, {
        actor: req.user, clinicId: clinic.id, entity: 'clinic', entityId: clinic.id,
        action: 'create', detail: { name: request.clinic_name, source: 'test-pass-approve', requestId: request.id },
      });
    }
    clinic = await grantTestPass(query, clinic.id, durationHours, req.user.id);
    const decided = (await query(
      `UPDATE test_pass_requests SET status = 'approved', decided_at = now(),
         decided_by = $2, clinic_id = $3 WHERE id = $1 RETURNING *`,
      [id, req.user.id, clinic.id]
    )).rows[0];
    await audit(query, {
      actor: req.user, clinicId: clinic.id, entity: 'test_pass_request', entityId: request.id,
      action: 'approve', detail: { durationHours, clinicId: clinic.id, email },
    });
    res.json({ ok: true, request: cleanRequest(decided), clinic: cleanClinicForAdmin(clinic) });
  } catch (err) {
    next(err);
  }
});

/** Reject a request. */
router.post('/test-pass-requests/:id/reject', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const found = await query('SELECT * FROM test_pass_requests WHERE id = $1', [id]);
    if (found.rows.length === 0) throw new ApiError(404, 'Test pass request not found.');
    const request = found.rows[0];
    if (request.status !== 'pending') {
      throw new ApiError(409, `This request was already ${request.status} — it cannot be rejected again.`);
    }
    const decided = (await query(
      `UPDATE test_pass_requests SET status = 'rejected', decided_at = now(),
         decided_by = $2 WHERE id = $1 RETURNING *`,
      [id, req.user.id]
    )).rows[0];
    await audit(query, {
      actor: req.user, clinicId: request.clinic_id || null, entity: 'test_pass_request', entityId: request.id,
      action: 'reject', detail: { email: request.email },
    });
    res.json({ ok: true, request: cleanRequest(decided) });
  } catch (err) {
    next(err);
  }
});

/** (Re)grant or extend a Test Pass for an existing clinic. */
router.post('/clinics/:clinicId/test-pass', loadClinic, async (req, res, next) => {
  try {
    const durationHours = durationFromBody(req);
    const clinic = await grantTestPass(query, req.clinic.id, durationHours, req.user.id);
    await audit(query, {
      actor: req.user, clinicId: clinic.id, entity: 'clinic', entityId: clinic.id,
      action: 'test-pass-grant', detail: { durationHours, expiresAt: clinic.test_pass_expires_at },
    });
    res.json({ ok: true, clinic: cleanClinicForAdmin(clinic) });
  } catch (err) {
    next(err);
  }
});

/** Activate full paid access for a clinic (owner fallback — Paddle is the normal path). */
router.post('/clinics/:clinicId/activate-paid', loadClinic, async (req, res, next) => {
  try {
    const clinic = await activatePaid(query, req.clinic.id);
    // Pass 21 — a clinic that arrived with a referral link earns its
    // referrer $50 the moment it becomes paid (same hook as the
    // Paddle webhook; maybeCreditReferral is idempotent, so a clinic
    // activated twice can never credit twice).
    let referral = null;
    try { referral = await maybeCreditReferral(query, req.clinic.id); } catch { /* a referral failure must never block the activation */ }
    await audit(query, {
      actor: req.user, clinicId: clinic.id, entity: 'clinic', entityId: clinic.id,
      action: 'activate-paid', detail: { source: 'test-pass-admin', referralCredited: !!referral },
    });
    res.json({ ok: true, clinic: cleanClinicForAdmin(clinic), referralCredited: !!referral });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/admin/test-pass-requests/:id/verify-npi { status: 'verified'|'failed' }
 * Pass 21 — the Super Admin's manual NPI decision. Two cases: the
 * NPPES lookup failed (registry outage, or a name the registry spells
 * differently) and the owner verified the clinic by hand; or the NPI
 * is plainly fake and the owner marks it failed. A manual 'verified'
 * sets npi_verified on the linked clinic too (when the request
 * already has one) — it is the same gate the unlock checks.
 */
router.post('/test-pass-requests/:id/verify-npi', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const status = String(req.body.status || '').trim().toLowerCase();
    if (status !== 'verified' && status !== 'failed') {
      throw new ApiError(400, 'Status must be verified or failed.');
    }
    const found = await query('SELECT * FROM test_pass_requests WHERE id = $1', [id]);
    if (found.rows.length === 0) throw new ApiError(404, 'Test pass request not found.');
    const request = found.rows[0];
    const updated = (await query(
      `UPDATE test_pass_requests SET npi_verification_status = $2 WHERE id = $1 RETURNING *`,
      [id, status]
    )).rows[0];
    if (status === 'verified' && request.clinic_id) {
      await query(
        `UPDATE clinics SET npi_verified = TRUE, npi_verified_at = now(),
           npi = COALESCE(npi, $2), business_email = COALESCE(business_email, $3), updated_at = now()
         WHERE id = $1`,
        [request.clinic_id, request.npi || null, request.business_email || null]
      );
    }
    await audit(query, {
      actor: req.user, clinicId: request.clinic_id || null, entity: 'test_pass_request', entityId: request.id,
      action: 'verify-npi', detail: { status, npi: request.npi || null, manual: true },
    });
    res.json({ ok: true, request: cleanRequest(updated) });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/admin/clinics/:clinicId/unlock-live-stedi
 * Pass 21 — re-checks the three live-Stedi gates (NPI verified +
 * paid + wallet topped up + BAA signed) and unlocks the clinic when
 * all three pass. When a gate is still missing it answers 409 with
 * the exact missing gates (plain words), so the owner knows what is
 * left — it never unlocks partially.
 */
router.post('/clinics/:clinicId/unlock-live-stedi', loadClinic, async (req, res, next) => {
  try {
    const fresh = (await query('SELECT * FROM clinics WHERE id = $1', [req.clinic.id])).rows[0];
    const { unlocked, missing } = await checkLiveStediUnlocked(query, fresh);
    if (!unlocked) {
      throw new ApiError(409, `Live Stedi cannot be unlocked yet — still missing: ${missing.map((m) => GATE_LABELS[m] || m).join('; ')}.`);
    }
    const updated = (await query(
      `UPDATE clinics SET live_stedi_unlocked = TRUE, updated_at = now() WHERE id = $1 RETURNING *`,
      [req.clinic.id]
    )).rows[0];
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'clinic', entityId: req.clinic.id,
      action: 'unlock-live-stedi', detail: { npiVerified: true, paid: true, walletToppedUp: true, baaSigned: true },
    });
    res.json({ ok: true, clinic: cleanClinicForAdmin(updated), note: 'Live Stedi unlocked — production submissions are now open for this clinic.' });
  } catch (err) {
    next(err);
  }
});

/** Overview: active Test Passes (hours remaining), expired/locked, paid, counts. */
router.get('/clinics/overview', async (req, res, next) => {
  try {
    const now = new Date().toISOString();
    const active = (await query(
      `SELECT * FROM clinics WHERE access_status = 'test_pass'
         AND test_pass_expires_at IS NOT NULL AND test_pass_expires_at > $1
       ORDER BY test_pass_expires_at ASC`,
      [now]
    )).rows;
    // Expired/locked means "had a Test Pass and it ran out" — a clinic
    // that never had a pass (no expiry) is not listed here, it is just
    // unsubscribed. A live 'test_pass' row whose expiry already passed
    // (sweep not run yet) counts as expired too.
    const expired = (await query(
      `SELECT * FROM clinics WHERE
         (access_status = 'expired')
         OR (access_status = 'test_pass' AND test_pass_expires_at IS NOT NULL AND test_pass_expires_at <= $1)
         OR (access_status = 'locked' AND test_pass_expires_at IS NOT NULL)
       ORDER BY test_pass_expires_at DESC NULLS LAST`,
      [now]
    )).rows;
    const paid = (await query(
      `SELECT * FROM clinics WHERE access_status = 'paid' OR subscription_status = 'active'
       ORDER BY name ASC`
    )).rows;
    const pending = (await query(
      "SELECT count(*)::int AS n FROM test_pass_requests WHERE status = 'pending'"
    )).rows[0];
    res.json({
      ok: true,
      active: active.map(cleanClinicForAdmin),
      expired: expired.map(cleanClinicForAdmin),
      paid: paid.map(cleanClinicForAdmin),
      counts: {
        activeTestPass: active.length,
        expired: expired.length,
        paid: paid.length,
        pendingRequests: Number(pending.n),
      },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
