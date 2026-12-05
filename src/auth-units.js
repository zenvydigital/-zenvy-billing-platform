'use strict';

/**
 * Authorization unit tracker (Pass 20).
 *
 * The stored `authorizations.units_used` is what the biller maintains
 * by hand (and what the scrubber's auth-units check enforces). It goes
 * stale — a claim or a session is created and nobody bumps the
 * counter. These helpers compute the LIVE usage from the records
 * themselves, so the 80%/90% alerts fire on the honest number:
 *
 *   used = units on claims linked to the auth (any status except
 *          'denied' — a denied claim did not consume the auth)
 *        + units on completed, still-unclaimed sessions linked to
 *          the auth (they will become claims; counting them now
 *          stops the clinic promising the same units twice)
 *
 * A session whose claim already exists is counted once, through the
 * claim (claim_id IS NOT NULL sessions are excluded from the
 * session sum). This is the same committed + pending shape the
 * Timesheet Converter already uses for its daily 97153 cap
 * (src/routes/timesheet.js).
 *
 * Thresholds are named constants, not magic numbers:
 *   80% — warning ("Authorization at 80% — X units left")
 *   90% — urgent  ("Authorization at 90% — URGENT, X units left")
 * An auth with total_units 0 (or no total) has no percentage and
 * never alerts — there is nothing to measure against.
 *
 * Query budget: computeUsageByAuth() is ONE query for the whole
 * clinic, so the dashboard and the authorizations list never pay one
 * query per auth. computeAuthUsage() is built on it (also 1 query).
 */

const AUTH_USAGE_WARN_PCT = 80;
const AUTH_USAGE_URGENT_PCT = 90;

function usageFor(total, used) {
  const remaining = total - used;
  const pct = total > 0 ? Math.round((used / total) * 100) : null;
  const level = pct === null ? 'ok' : pct >= AUTH_USAGE_URGENT_PCT ? 'urgent' : pct >= AUTH_USAGE_WARN_PCT ? 'warning' : 'ok';
  return { total, used, remaining, pct, level };
}

/**
 * Live usage for EVERY authorization in the clinic, in one query.
 * Returns a Map of auth id -> { total, used, remaining, pct, level }.
 */
async function computeUsageByAuth(q, clinicId) {
  const { rows } = await q(
    `SELECT a.id AS auth_id, a.total_units,
            COALESCE(c.units_claims, 0) AS claim_units,
            COALESCE(s.units_sessions, 0) AS session_units
       FROM authorizations a
       LEFT JOIN (
         SELECT authorization_id, COALESCE(SUM(units), 0) AS units_claims
           FROM claims
          WHERE clinic_id = $1 AND authorization_id IS NOT NULL AND status <> 'denied'
          GROUP BY authorization_id
       ) c ON c.authorization_id = a.id
       LEFT JOIN (
         SELECT authorization_id, COALESCE(SUM(units), 0) AS units_sessions
           FROM sessions
          WHERE clinic_id = $1 AND authorization_id IS NOT NULL
            AND status = 'completed' AND claim_id IS NULL
          GROUP BY authorization_id
       ) s ON s.authorization_id = a.id
      WHERE a.clinic_id = $1`,
    [clinicId]
  );
  const byAuth = new Map();
  for (const r of rows) {
    byAuth.set(r.auth_id, usageFor(Number(r.total_units) || 0, Number(r.claim_units) + Number(r.session_units)));
  }
  return byAuth;
}

/**
 * Live usage for one authorization row (or id).
 * Returns { total, used, remaining, pct, level } where pct is null
 * when total is 0, and level is 'ok' | 'warning' | 'urgent'.
 */
async function computeAuthUsage(q, clinicId, auth) {
  const authRow = typeof auth === 'number' || typeof auth === 'string'
    ? (await q('SELECT * FROM authorizations WHERE id = $1 AND clinic_id = $2', [Number(auth), clinicId])).rows[0]
    : auth;
  if (!authRow) return null;
  const byAuth = await computeUsageByAuth(q, clinicId);
  return byAuth.get(authRow.id) || usageFor(Number(authRow.total_units) || 0, 0);
}

/**
 * The exact alert message for a computed usage. Null when the auth
 * is below the warning threshold (no alert).
 */
function authUsageMessage(auth, usage) {
  if (!usage || usage.pct === null) return null;
  if (usage.level === 'urgent') {
    return `Authorization ${auth.auth_number} is at ${usage.pct}% — URGENT, ${usage.remaining} unit(s) left. Renew it before the units run out.`;
  }
  if (usage.level === 'warning') {
    return `Authorization ${auth.auth_number} is at ${usage.pct}% — ${usage.remaining} unit(s) left.`;
  }
  return null;
}

/**
 * Every active/expiring authorization in the clinic that is at or
 * past 80% usage, most-used first. Each entry carries the auth, the
 * computed usage, the level and the exact message. Two queries total:
 * the auth list + the batched usage — never one per auth.
 */
async function authUsageAlerts(q, clinicId) {
  const { rows } = await q(
    `SELECT a.*, p.initials AS patient_initials FROM authorizations a
      JOIN patients p ON p.id = a.patient_id
     WHERE a.clinic_id = $1 AND a.status IN ('active', 'expiring')
     ORDER BY a.end_date ASC NULLS LAST`,
    [clinicId]
  );
  const byAuth = await computeUsageByAuth(q, clinicId);
  const alerts = [];
  for (const auth of rows) {
    const usage = byAuth.get(auth.id) || usageFor(Number(auth.total_units) || 0, 0);
    const message = authUsageMessage(auth, usage);
    if (!message) continue;
    alerts.push({
      auth_id: auth.id,
      auth_number: auth.auth_number,
      patient_initials: auth.patient_initials,
      total_units: usage.total,
      used_units: usage.used,
      remaining_units: usage.remaining,
      usage_pct: usage.pct,
      level: usage.level,
      message,
    });
  }
  // Urgent first, then highest usage.
  alerts.sort((a, b) => (a.level === b.level ? b.usage_pct - a.usage_pct : a.level === 'urgent' ? -1 : 1));
  return alerts;
}

module.exports = {
  AUTH_USAGE_WARN_PCT,
  AUTH_USAGE_URGENT_PCT,
  computeAuthUsage,
  computeUsageByAuth,
  authUsageMessage,
  authUsageAlerts,
};
