'use strict';

/**
 * Test Pass (Pass 18) — strict 1-to-3-day access, no standard free trial.
 *
 * The ONLY trial-like access is a 24-hour (1-day) or 72-hour (3-day)
 * Test Pass granted by the Zenvy platform owner. There is no 7/14/30-day
 * free trial anywhere, and the words "Free Trial" never appear in
 * user-facing copy — it is always a "Test Pass" / "Test Access".
 *
 * State machine (clinics.access_status):
 *   test_pass — a live Test Pass (test_pass_expires_at in the future)
 *   paid      — full paid access (Paddle, or owner-activated)
 *   expired   — the Test Pass ran out (set by the daily sweep)
 *   locked    — manually locked, or never had access (no pass, no payment)
 * A clinic whose access_status is 'test_pass' but has NO expiry has
 * never actually been granted a pass (fresh public signup) — it is
 * "none", not live. A paying clinic (subscription_status 'active') is
 * always 'paid', whatever access_status says (the Paddle webhook does
 * not write access_status).
 *
 * Auto-lock: a Test Pass whose expiry has passed is treated as locked
 * for WRITES (see middleware.requireActiveSubscription) — the clinic
 * can still READ its own data, but creating/submitting anything new
 * gets a 402 pointing at the paid plan. The daily sweep
 * (sweepExpiredTestPasses, wired into runDailySweep) flips expired
 * passes to 'expired' so the admin overview stays truthful even
 * between requests; the gate itself also computes expiry live, so a
 * pass locks the moment it runs out, sweep or no sweep.
 */

const { ApiError } = require('./util');

const TEST_PASS_DURATIONS = [24, 72];
const TEST_PASS_EXPIRED_MESSAGE =
  'Your 1-to-3-day test pass has expired — upgrade to the paid $500/month plan to continue using your data.';

function isValidDuration(hours) {
  return hours === 24 || hours === 72;
}

/** Live state of a clinic's Test Pass, computed from the row. */
function testPassState(clinic, nowMs) {
  if (!clinic) return 'none';
  // Paying clinics are paid, whatever access_status says — the Paddle
  // webhook sets subscription_status only.
  if (clinic.subscription_status === 'active') return 'paid';
  const s = clinic.access_status;
  if (s === 'paid') return 'paid';
  if (s === 'locked') return 'locked';
  if (s === 'expired') return 'expired';
  if (s === 'test_pass') {
    if (!clinic.test_pass_expires_at) return 'none';
    return new Date(clinic.test_pass_expires_at).getTime() > (nowMs || Date.now()) ? 'test_pass' : 'expired';
  }
  // Legacy 'trial' rows (pre-Pass-18) that the migration backfill has
  // not converted yet: a future trial_ends_at reads as a live pass, a
  // past one as expired. No NEW trial can start — this is back-compat
  // only (migration 029 backfills the stored rows).
  if (clinic.subscription_status === 'trial' && clinic.trial_ends_at) {
    return String(clinic.trial_ends_at).slice(0, 10) >= new Date(nowMs || Date.now()).toISOString().slice(0, 10) ? 'test_pass' : 'expired';
  }
  return 'none';
}

/** Hours remaining on a live Test Pass (fractional, null when none). */
function testPassHoursRemaining(clinic, nowMs) {
  if (!clinic || !clinic.test_pass_expires_at) return null;
  // Only a LIVE pass has hours remaining — a paid clinic (or an
  // expired one) never shows a countdown, even if a stale expiry is
  // still stored on the row.
  if (testPassState(clinic, nowMs) !== 'test_pass') return null;
  const ms = new Date(clinic.test_pass_expires_at).getTime() - (nowMs || Date.now());
  return Math.max(0, ms / 3600000);
}

/** "47 Hours 12 Minutes Remaining" / "32 Minutes Remaining" / "0 Minutes Remaining". */
function formatTestPassRemaining(clinic, nowMs) {
  const hours = testPassHoursRemaining(clinic, nowMs);
  if (hours === null) return null;
  const totalMinutes = Math.floor(hours * 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h <= 0) return `${m} Minute${m === 1 ? '' : 's'} Remaining`;
  if (m === 0) return `${h} Hour${h === 1 ? '' : 's'} Remaining`;
  return `${h} Hour${h === 1 ? '' : 's'} ${m} Minute${m === 1 ? '' : 's'} Remaining`;
}

/** True when the clinic actually HAD a Test Pass and it has run out
 *  (not merely "never had access" — a 'none' clinic has no expiry and
 *  must keep the generic subscribe message + blocked reads). */
function isTestPassExpired(clinic, nowMs) {
  if (!clinic) return false;
  if (!clinic.test_pass_expires_at) return false;
  const expired = new Date(clinic.test_pass_expires_at).getTime() <= (nowMs || Date.now());
  if (!expired) return false;
  return clinic.access_status === 'test_pass'
    || clinic.access_status === 'expired'
    || clinic.access_status === 'locked';
}

/**
 * Grant (or re-grant / extend) a Test Pass for a clinic.
 * started_at = now, expires_at = now + duration. Returns the clinic row.
 * Pass 22 — re-granting a pass also clears a freeze (is_frozen): the
 * owner's unfreeze path is re-granting a pass or activating paid.
 */
async function grantTestPass(q, clinicId, durationHours, grantedBy) {
  if (!isValidDuration(durationHours)) {
    throw new ApiError(400, 'Test pass duration must be 24 hours (1 day) or 72 hours (3 days).');
  }
  const now = new Date();
  const expires = new Date(now.getTime() + durationHours * 3600000);
  const { rows } = await q(
    `UPDATE clinics SET access_status = 'test_pass', test_pass_started_at = $2,
       test_pass_expires_at = $3, test_pass_duration_hours = $4,
       test_pass_granted_by = $5, is_frozen = FALSE, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [clinicId, now.toISOString(), expires.toISOString(), durationHours, grantedBy || null]
  );
  if (rows.length === 0) throw new ApiError(404, 'Clinic not found.');
  return rows[0];
}

/**
 * Activate full paid access for a clinic (owner fallback for a clinic
 * that paid another way — the Paddle webhook is the normal path).
 * Clears the Test Pass expiry and marks the subscription active, so
 * every existing gate treats the clinic as paid.
 * Pass 22 — activating paid also clears a freeze (is_frozen).
 */
async function activatePaid(q, clinicId) {
  const { rows } = await q(
    `UPDATE clinics SET access_status = 'paid', subscription_status = 'active',
       test_pass_started_at = NULL, test_pass_expires_at = NULL,
       test_pass_duration_hours = NULL, is_frozen = FALSE, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [clinicId]
  );
  if (rows.length === 0) throw new ApiError(404, 'Clinic not found.');
  return rows[0];
}

/**
 * Daily sweep: flip Test Passes whose expiry has passed to 'expired'.
 * Returns { expired: n, clinicIds: [...] }. Safe to run often — it
 * only touches live passes that are already past their expiry.
 * The gate computes expiry live too, so a pass locks the moment it
 * runs out even if this sweep has not run yet; the sweep exists so
 * the admin overview and the stored state stay truthful.
 */
async function sweepExpiredTestPasses(q, now) {
  const at = (now instanceof Date ? now : new Date()).toISOString();
  const { rows } = await q(
    `UPDATE clinics SET access_status = 'expired', updated_at = now()
     WHERE access_status = 'test_pass'
       AND test_pass_expires_at IS NOT NULL
       AND test_pass_expires_at <= $1
     RETURNING id, name`,
    [at]
  );
  return { expired: rows.length, clinicIds: rows.map((r) => r.id) };
}

module.exports = {
  TEST_PASS_DURATIONS,
  TEST_PASS_EXPIRED_MESSAGE,
  isValidDuration,
  testPassState,
  testPassHoursRemaining,
  formatTestPassRemaining,
  isTestPassExpired,
  grantTestPass,
  activatePaid,
  sweepExpiredTestPasses,
};
