'use strict';

/**
 * Timely filing deadline tracker (Pass 12, catalog #64).
 *
 * Every payer gives the clinic a filing window (90 / 180 / 365 days from
 * the date of service). Miss it and the denial is unrecoverable — so this
 * tracker alerts BEFORE a claim expires, not after.
 *
 * The clinic configures its own per-payer limit in payer_filing_limits.
 * A payer with no configured limit falls back to 365 days, labelled
 * 'default-365' in the output so a default is never mistaken for a real
 * payer rule.
 *
 * Per claim:
 *   deadline    = date_of_service + limit_days
 *   filedOnTime = submitted_at ? (submitted_at <= deadline) : null
 *                 (null = not filed yet — nothing to judge)
 *   daysLeft    = whole days from today until the deadline
 *   band        = 'ok' (>30) | 'due-soon' (15–30) | 'urgent' (8–14)
 *                 | 'expiring' (0–7) | 'expired' (<0, only when the
 *                 claim was NOT filed on time) | 'filed' (filed on time —
 *                 the deadline no longer threatens it)
 *
 * Only claims that can still be filed (or were filed late) are listed:
 * draft, ready, submitted, partial, denied. Paid claims are done.
 * Returned sorted by daysLeft ascending — the most urgent first.
 */

const { isoDate, daysUntil } = require('./util');

const TRACKED_STATUSES = ['draft', 'ready', 'submitted', 'partial', 'denied'];
const DEFAULT_LIMIT_DAYS = 365;

/** Add whole days to a 'YYYY-MM-DD' date, returning 'YYYY-MM-DD'. */
function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function bandFor(daysLeft, filedOnTime) {
  if (filedOnTime === true) return 'filed';
  if (daysLeft > 30) return 'ok';
  if (daysLeft >= 15) return 'due-soon';
  if (daysLeft >= 8) return 'urgent';
  if (daysLeft >= 0) return 'expiring';
  return 'expired';
}

async function getTimelyFiling(q, clinicId) {
  // Pass 13.4 — ONE query, not two: the per-payer limit rides along
  // as a LEFT JOIN (payer_filing_limits is UNIQUE (clinic_id, payer),
  // so a claim matches at most one limit row; a case-variant duplicate
  // would repeat a claim row, so the JS dedupe below keeps the first).
  // This matters because gatherClinicFacts() calls this on EVERY agent
  // render, and with the per-container pool capped at 1 every extra
  // query is another full Vercel→Supabase round-trip in series.
  const { rows } = await q(
    `SELECT c.*, p.initials AS patient_initials, p.payer AS payer,
            fl.limit_days AS configured_limit
       FROM claims c
       JOIN patients p ON p.id = c.patient_id
       LEFT JOIN payer_filing_limits fl
         ON fl.clinic_id = c.clinic_id AND lower(fl.payer) = lower(p.payer)
      WHERE c.clinic_id = $1 AND c.status IN ('draft', 'ready', 'submitted', 'partial', 'denied')
      ORDER BY c.date_of_service ASC`,
    [clinicId]
  );
  const seen = new Set();
  const deduped = rows.filter((r) => {
    if (seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });

  const items = deduped.map((claim) => {
    const payer = claim.payer || null;
    const configured = claim.configured_limit !== null && claim.configured_limit !== undefined
      ? Number(claim.configured_limit) : undefined;
    const limitDays = configured !== undefined ? configured : DEFAULT_LIMIT_DAYS;
    const limitSource = configured !== undefined ? 'configured' : 'default-365';
    const dos = isoDate(claim.date_of_service);
    const deadline = addDays(dos, limitDays);
    const submittedDate = claim.submitted_at ? isoDate(claim.submitted_at) : null;
    const filedOnTime = submittedDate ? submittedDate <= deadline : null;
    const daysLeft = daysUntil(deadline);
    return {
      claim_id: claim.id,
      patient_initials: claim.patient_initials,
      payer,
      status: claim.status,
      date_of_service: dos,
      cpt_code: claim.cpt_code,
      units: claim.units,
      billed_amount: claim.billed_amount !== null && claim.billed_amount !== undefined
        ? Number(claim.billed_amount) : null,
      deadline,
      limit_days: limitDays,
      limit_source: limitSource,
      submitted_at: claim.submitted_at ? new Date(claim.submitted_at).toISOString() : null,
      filed_on_time: filedOnTime,
      days_left: daysLeft,
      band: bandFor(daysLeft, filedOnTime),
    };
  });

  items.sort((a, b) => a.days_left - b.days_left);
  return items;
}

module.exports = { getTimelyFiling, TRACKED_STATUSES, DEFAULT_LIMIT_DAYS, bandFor };
