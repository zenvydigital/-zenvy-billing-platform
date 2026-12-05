'use strict';

/**
 * Request guards: authentication, role enforcement, clinic scoping.
 *
 * Roles (server-enforced on every route):
 *   owner  — Zenvy platform owner (clinic_id NULL): everything, all clinics.
 *            A clinic-scoped user can also carry role 'owner' for their own
 *            clinic (created by the platform owner) — loadClinic still
 *            confines them to that clinic.
 *   clinic — clinic owner created by public paid signup (Pass 5, trial
 *            removed Pass 11): owns exactly one clinic, manages it fully,
 *            but never sees other clinics, Costs & Model, or platform
 *            administration.
 *   biller — works billing inside their own clinic
 *   viewer — read-only; every write is rejected with a plain message
 */

const { query } = require('./db');
const { ApiError, isoDate } = require('./util');
const { parseCookies, verifyToken, COOKIE_NAME } = require('./auth');
const { checkTokenVersion } = require('./security');
const { TEST_PASS_EXPIRED_MESSAGE, isTestPassExpired } = require('./test-pass');

/** Attach req.user from the session cookie; 401 when missing/invalid.
 *
 * Pass 13.4 — IDEMPOTENT per request. Every sub-router mounts
 * `router.use(requireAuth, loadClinic, ...)`, and Express runs a
 * router's middleware even when none of its routes match — so a
 * request to a late-mounted router (agent, appeals, fee-schedules,
 * …) used to pay the user lookup + token-version lookup + clinic
 * lookup ONCE PER EARLIER ROUTER that fell through: GET
 * /agent/watch ran 23 middleware queries before its handler ran a
 * single one (7 routers × 3), and GET /appeals paid ~20. That — not
 * the handler queries — is most of why Appeals took 10–25s and the
 * Agent tab ~20s live while the dashboard (first-mounted router,
 * 3 middleware queries) rendered in 3–5s. Once this request has
 * been authenticated, later routers reuse req.user instead of
 * re-querying; the check is the same request, the same cookie, the
 * same user, so nothing about the decision can change between runs.
 */
async function requireAuth(req, res, next) {
  if (req.user && req._authVerified) return next();
  try {
    const token = parseCookies(req)[COOKIE_NAME];
    if (!token) throw new ApiError(401, 'Please sign in to use the platform.');
    let payload;
    try {
      payload = verifyToken(token);
    } catch {
      throw new ApiError(401, 'Your session has expired — please sign in again.');
    }
    const { rows } = await query('SELECT id, clinic_id, name, email, role, token_version FROM users WHERE id = $1', [payload.uid]);
    if (rows.length === 0) throw new ApiError(401, 'Your account no longer exists — please sign in again.');
    req.user = rows[0];
    return checkTokenVersion(req, res, next);
  } catch (err) {
    next(err);
  }
}

/** Writes need owner or biller. Viewers get a plain-language refusal. */
function requireWrite(req, res, next) {
  if (req.user.role === 'viewer') {
    return next(new ApiError(403, 'Viewer accounts are read-only — ask your clinic owner for a Biller login to make changes.'));
  }
  return next();
}

/** Owner only (clinic flags, user management, demo data, settings). */
function requireOwner(req, res, next) {
  if (req.user.role !== 'owner') {
    return next(new ApiError(403, 'Only the clinic owner can do this.'));
  }
  return next();
}

/**
 * Zenvy platform owner only: role 'owner' AND clinic_id NULL. Clinic
 * users — including clinic-scoped owners (role 'owner' with a clinic_id,
 * and role 'clinic') — never pass this, so they can never create/delete
 * clinics, see Costs & Model, or touch platform administration.
 */
function requirePlatformOwner(req, res, next) {
  if (req.user.role !== 'owner' || req.user.clinic_id !== null) {
    return next(new ApiError(403, 'Only the Zenvy platform owner can do this.'));
  }
  return next();
}

/**
 * Owner of a clinic: role 'owner' or role 'clinic'. The clinic itself is
 * already confined by loadClinic (a scoped user only ever touches their
 * own clinic), so this is safe for clinic settings, subscription
 * management, user management inside the clinic, and alert digests.
 */
function requireClinicOwner(req, res, next) {
  if (req.user.role !== 'owner' && req.user.role !== 'clinic') {
    return next(new ApiError(403, 'Only the clinic owner can do this.'));
  }
  return next();
}

/**
 * Load :clinicId and check the caller may touch it. Zenvy owners
 * (clinic_id NULL) may access any clinic; clinic users only their own.
 * Pass 21 — an agency user (role 'agency', clinic_id NULL) may access
 * ONLY the clinics of the agencies they own (clinics.agency_id in an
 * agency whose owner_user_id is them). Anything else is a 403 — the
 * multi-tenant rule holds for agencies too.
 */
async function loadClinic(req, res, next) {
  // Pass 13.4 — idempotent per request (see requireAuth above): an
  // earlier router on this request already loaded this clinic, so a
  // later router must not re-query it. The guard compares against
  // THIS request's :clinicId — a different clinic is never reused.
  if (req.clinic && Number(req.params.clinicId) === req.clinic.id) return next();
  try {
    const { rows } = await query('SELECT * FROM clinics WHERE id = $1', [req.params.clinicId]);
    if (rows.length === 0) throw new ApiError(404, 'Clinic not found.');
    const clinic = rows[0];
    if (req.user.clinic_id !== null && req.user.clinic_id !== clinic.id) {
      throw new ApiError(403, 'You can only access your own clinic’s data.');
    }
    if (req.user.role === 'agency' && req.user.clinic_id === null) {
      const agency = (await query(
        `SELECT 1 FROM agencies WHERE id = $1 AND owner_user_id = $2`,
        [clinic.agency_id, req.user.id]
      )).rows[0];
      if (!agency) {
        throw new ApiError(403, 'That clinic is not in your agency — you can only access your own agency’s clinics.');
      }
    }
    req.clinic = clinic;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Subscription gate (Pass 11 — the free trial ended 2026-12-02, so new
 * signups pay first; Pass 18 — the 1-to-3-day Test Pass replaces it as
 * the ONLY trial-like access). Run AFTER loadClinic on the billing-data
 * routes (patients, claims, ERA, analytics, credentialing, …). A clinic
 * may use those routes only while its access is live:
 *   - 'active' — always allowed.
 *   - 'trial' — LEGACY only: clinics that started a trial before the
 *     trial ended keep full access until their trial_ends_at; once
 *     that date passes they fall under the same gate.
 *   - a live Test Pass (access_status 'test_pass' with an expiry in
 *     the future) — full access until the expiry, then auto-locked.
 *   - anything else ('none', 'paused', 'cancelled', expired trial) —
 *     402 with a plain message pointing at the Subscribe screen.
 * Auto-lock (Pass 18): a clinic whose Test Pass has EXPIRED is locked
 * for WRITES — POST/PATCH/DELETE get a 402 naming the expired Test
 * Pass and the paid plan — but READS (GET) still pass, so the clinic
 * can see its own data (what it would lose) while it decides to
 * upgrade. A clinic that never had a pass ('none', no expiry) keeps
 * the old behaviour: every method gets the generic 402.
 * The Zenvy platform owner (clinic_id NULL) is exempt — they manage
 * clinics, they do not use them. Sign-in, email verification, the
 * Subscribe screen and Settings basics are NOT gated (they live on
 * routes that never mount this middleware), so an unsubscribed clinic
 * can always sign in and pay.
 */
function subscriptionActive(clinic) {
  if (!clinic) return false;
  if (clinic.subscription_status === 'active') return true;
  if (clinic.subscription_status === 'trial' && clinic.trial_ends_at) {
    const today = new Date().toISOString().slice(0, 10);
    const ends = isoDate(clinic.trial_ends_at);
    return ends >= today;
  }
  // Pass 18 — a live Test Pass (24h or 72h, expiry in the future).
  // A 'test_pass' row with NO expiry has never actually been granted
  // a pass (fresh public signup) — it is not live.
  if (clinic.access_status === 'test_pass' && clinic.test_pass_expires_at) {
    return new Date(clinic.test_pass_expires_at).getTime() > Date.now();
  }
  return false;
}

function requireActiveSubscription(req, res, next) {
  if (req.user && req.user.clinic_id === null) return next();
  // Pass 22 — a FROZEN clinic (Super Admin Freeze/Ban) keeps READ
  // access (the clinic can see its own data) but every write is
  // refused. The check runs FIRST: a frozen PAID clinic must be
  // blocked too, and subscription_status 'active' alone would
  // otherwise sail straight through subscriptionActive below.
  if (req.clinic && req.clinic.is_frozen) {
    if (req.method === 'GET') return next();
    return next(new ApiError(402, 'This clinic is frozen — contact Zenvy to restore access.'));
  }
  if (subscriptionActive(req.clinic)) return next();
  // Pass 18 auto-lock: an expired Test Pass keeps READ access (the
  // clinic can see its own data) but blocks every write with the
  // Test Pass message. Never-had-access clinics ('none', no expiry)
  // are not expired passes — they keep the generic 402 on all methods.
  if (isTestPassExpired(req.clinic)) {
    if (req.method === 'GET') return next();
    return next(new ApiError(402, TEST_PASS_EXPIRED_MESSAGE));
  }
  return next(new ApiError(
    402,
    'Your subscription is not active — subscribe for $500/month to use the platform.'
  ));
}

module.exports = { requireAuth, requireWrite, requireOwner, requirePlatformOwner, requireClinicOwner, loadClinic, requireActiveSubscription, subscriptionActive };
