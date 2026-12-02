'use strict';

/**
 * Underpayment detection (Pass 12, catalog #39).
 *
 * A claim is underpaid when the payer paid less than the contracted rate
 * for that payer + CPT (catalog #40, fee_schedules) times the claim's
 * units. Every figure comes from the claim row + the fee schedule row —
 * no rate is ever invented.
 *
 *   findUnderpayments(q, clinicId) -> { underpaid, noRate, totals }
 *
 *   - Only claims with status 'paid' or 'partial' AND paid_amount > 0
 *     are checked (a $0 payment is a non-payment / denial matter, not
 *     an underpayment).
 *   - Payer is resolved via claim.patient_id -> patients.payer (claims
 *     carry no payer column).
 *   - Only ACTIVE fee schedules count. One rate per (clinic, payer,
 *     cpt_code) is enforced by a UNIQUE constraint, so at most one
 *     active rate can match.
 *   - expected = rate * units; underpaid when paid < expected - 0.01
 *     (1-cent tolerance, so rounding never flags a full payment).
 *   - Claims with NO rate on file are listed separately as 'noRate' —
 *     never treated as underpaid, never given an invented rate.
 *   - Money is rounded to 2 decimals at every step (cents, not floats).
 */

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/**
 * @param {Function} q - query function (text, params) => Promise<{ rows }>
 *   (the shared `query` from src/db, same shape the audit helper takes).
 * @param {number} clinicId
 * @returns {Promise<{ underpaid: Array, noRate: Array, totals: { underpaidCount: number, totalShortfall: number } }>}
 */
async function findUnderpayments(q, clinicId) {
  const { rows: claims } = await q(
    `SELECT c.id AS claim_id, c.cpt_code, c.units, c.billed_amount, c.paid_amount,
            c.date_of_service, p.payer, p.initials AS patient_initials
       FROM claims c
       JOIN patients p ON p.id = c.patient_id
      WHERE c.clinic_id = $1
        AND c.status IN ('paid', 'partial')
        AND c.paid_amount > 0
      ORDER BY c.date_of_service DESC, c.id DESC`,
    [clinicId]
  );
  const { rows: schedules } = await q(
    `SELECT payer, cpt_code, rate FROM fee_schedules
      WHERE clinic_id = $1 AND is_active = TRUE`,
    [clinicId]
  );
  const rateByKey = new Map();
  for (const s of schedules) {
    rateByKey.set(`${s.payer}\u0000${s.cpt_code}`, Number(s.rate));
  }

  const underpaid = [];
  const noRate = [];
  for (const c of claims) {
    const base = {
      claim_id: c.claim_id,
      payer: c.payer,
      cpt_code: c.cpt_code,
      units: Number(c.units),
      billed_amount: round2(c.billed_amount),
      paid_amount: round2(c.paid_amount),
      patient_initials: c.patient_initials,
      date_of_service: c.date_of_service ? String(c.date_of_service).slice(0, 10) : null,
    };
    const rate = rateByKey.get(`${c.payer}\u0000${c.cpt_code}`);
    if (rate === undefined) {
      noRate.push({ ...base, rate: null, expected_amount: null, shortfall: null });
      continue;
    }
    const expected = round2(rate * Number(c.units));
    if (round2(c.paid_amount) < round2(expected - 0.01)) {
      underpaid.push({ ...base, rate, expected_amount: expected, shortfall: round2(expected - Number(c.paid_amount)) });
    }
    // Paid in full (within the 1-cent tolerance): not flagged anywhere.
  }

  const totalShortfall = round2(underpaid.reduce((sum, r) => sum + r.shortfall, 0));
  return {
    underpaid,
    noRate,
    totals: { underpaidCount: underpaid.length, totalShortfall },
  };
}

module.exports = { findUnderpayments, round2 };
