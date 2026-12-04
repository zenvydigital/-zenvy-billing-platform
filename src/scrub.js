'use strict';

/**
 * Automatic claim scrubber (scrubclaim).
 *
 * Checks, in order:
 *   1. CPT validity — must be an ABA code 97151–97158.
 *   2. Billed amount — must be greater than $0.
 *   3. Eligibility — latest verification must be 'eligible'. Missing or
 *      'ineligible' is an ERROR; 'pending' is a WARNING (does not fail
 *      the scrub on its own).
 *   4. Authorization — must be linked, active, cover the CPT and the
 *      date of service, and have enough units remaining.
 *   5. Duplicates — same clinic + patient + date of service + CPT + units.
 *   6. Payer-specific rules (Pass 12, #43) — the clinic's own per-payer
 *      rules (modifier-required, units-max, auth-required, cpt-allowed,
 *      note). No payer rule is ever invented by Zenvy; a clinic with no
 *      rules configured gets no extra checks here.
 *
 * A claim CANNOT be marked submitted until scrub passes (enforced in the
 * submit route, not just the UI). Scrub results are stored on the claim
 * (scrub_status + scrub_errors JSONB) so the biller can see exactly why.
 */

const { isValidCpt, isValidCptForDate, isDeletedCpt2027, cptReplacement2027, ABA_CPT_ADDONS_2027, CPT_2027_EFFECTIVE, isoDate, daysUntil } = require('./util');
const { runPayerRules } = require('./payer-rules');

async function runScrub(q, clinicId, claim) {
  const errors = [];
  const warnings = [];
  const dos = isoDate(claim.date_of_service);
  const is2027 = !!dos && dos >= CPT_2027_EFFECTIVE;

  // 1. CPT validity — date-aware (Pass 17, 2027 CPT readiness). The code
  // set that applies is decided by the DATE OF SERVICE: a claim for
  // 30 Dec 2026 uses the 2026 set (97151–97158); a claim for 2 Jan 2027
  // uses the 2027 set (14 codes). Deleted Category III codes get their
  // replacement named, never a bare "invalid".
  if (!isValidCptForDate(claim.cpt_code, dos)) {
    const code = String(claim.cpt_code || '(missing)').trim().toUpperCase();
    if (isDeletedCpt2027(code)) {
      errors.push({
        code: 'cpt-deleted-2027',
        severity: 'error',
        message: `CPT ${code} was deleted on 1 January 2027 — use ${cptReplacement2027(code)} instead.`,
      });
    } else {
      errors.push({
        code: 'cpt-invalid',
        severity: 'error',
        message: is2027
          ? `CPT ${claim.cpt_code || '(missing)'} is not a valid 2027 ABA code (97148, 97149, 97151–97160, 97173, 97180).`
          : `CPT ${claim.cpt_code || '(missing)'} is not a valid ABA code (97151–97158).`,
      });
    }
  }

  // 1b. 2027 warnings — the code is valid, but the biller must know what
  // changed, or the claim will be denied for the wrong reason.
  if (is2027 && isValidCptForDate(claim.cpt_code, dos)) {
    const code = String(claim.cpt_code).trim().toUpperCase();
    if (code === '97155') {
      warnings.push({
        code: 'cpt-97155-split',
        severity: 'warning',
        message: 'From 1 January 2027, 97155 means a QHP directing a technician with analysis only — if the QHP treated the patient directly, use 97173 instead.',
      });
    }
    if (code === '97180') {
      warnings.push({
        code: 'cpt-97180-weekly',
        severity: 'warning',
        message: '97180 is reported once a week — aggregate the prior 7 days of non-face-to-face QHP work into one claim line.',
      });
    }
    if (ABA_CPT_ADDONS_2027.has(code)) {
      warnings.push({
        code: 'cpt-addon',
        severity: 'warning',
        message: `${code} is an add-on code — bill it with its base code ${ABA_CPT_ADDONS_2027.get(code)}.`,
      });
    }
  }

  // 2. Billed amount
  if (!(Number(claim.billed_amount) > 0)) {
    errors.push({
      code: 'amount',
      severity: 'error',
      message: 'Billed amount must be greater than $0.',
    });
  }

  // 3. Eligibility (latest verification for the patient)
  const ver = await q(
    `SELECT * FROM verifications WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [claim.patient_id]
  );
  if (ver.rows.length === 0) {
    errors.push({
      code: 'eligibility-missing',
      severity: 'error',
      message: 'No eligibility verification is on file for this patient.',
    });
  } else if (ver.rows[0].status === 'ineligible') {
    errors.push({
      code: 'eligibility-ineligible',
      severity: 'error',
      message: `Eligibility check says this patient is ineligible with ${ver.rows[0].payer || 'the payer'}.`,
    });
  } else if (ver.rows[0].status === 'pending') {
    warnings.push({
      code: 'eligibility-pending',
      severity: 'warning',
      message: 'Eligibility is still pending — confirm coverage before submitting.',
    });
  }

  // 4. Authorization coverage + remaining units + dates
  if (!claim.authorization_id) {
    errors.push({
      code: 'auth-missing',
      severity: 'error',
      message: 'No authorization is linked to this claim.',
    });
  } else {
    const authRes = await q('SELECT * FROM authorizations WHERE id = $1', [claim.authorization_id]);
    if (authRes.rows.length === 0) {
      errors.push({
        code: 'auth-missing',
        severity: 'error',
        message: 'The linked authorization no longer exists.',
      });
    } else {
      const auth = authRes.rows[0];
      // 'active' and 'expiring' both cover a claim — an expiring auth has
      // not ended yet. 'expired' / 'exhausted' cannot cover anything.
      if (!['active', 'expiring'].includes(auth.status)) {
        errors.push({
          code: 'auth-status',
          severity: 'error',
          message: `Authorization ${auth.auth_number} is ${auth.status} — it cannot cover this claim.`,
        });
      }
      // Warning (never a fail): the auth ends soon — renew it.
      if (auth.end_date) {
        const daysLeft = daysUntil(auth.end_date);
        if (daysLeft !== null && daysLeft >= 0 && daysLeft <= 30) {
          warnings.push({
            code: 'auth-expiring',
            severity: 'warning',
            message: `Authorization ${auth.auth_number} ends in ${daysLeft} day(s) — renew it soon.`,
          });
        }
      }
      if (auth.cpt_codes) {
        const covered = auth.cpt_codes.split(',').map((s) => s.trim());
        if (isValidCptForDate(claim.cpt_code, dos) && !covered.includes(String(claim.cpt_code).trim())) {
          errors.push({
            code: 'auth-cpt',
            severity: 'error',
            message: `Authorization ${auth.auth_number} does not cover CPT ${claim.cpt_code}.`,
          });
        }
      }
      const remaining = (auth.total_units || 0) - (auth.units_used || 0);
      if ((claim.units || 0) > remaining) {
        errors.push({
          code: 'auth-units',
          severity: 'error',
          message: `Authorization ${auth.auth_number} has ${remaining} unit(s) left, but this claim needs ${claim.units}.`,
        });
      }
      // dos is already defined at the top of runScrub (Pass 17) — reuse it.
      if (auth.start_date && dos && dos < isoDate(auth.start_date)) {
        errors.push({
          code: 'auth-dates',
          severity: 'error',
          message: `Date of service ${dos} is before authorization ${auth.auth_number} starts (${isoDate(auth.start_date)}).`,
        });
      }
      if (auth.end_date && dos && dos > isoDate(auth.end_date)) {
        errors.push({
          code: 'auth-dates',
          severity: 'error',
          message: `Date of service ${dos} is after authorization ${auth.auth_number} ends (${isoDate(auth.end_date)}).`,
        });
      }
    }
  }

  // 5. Duplicates (same clinic + patient + DOS + CPT + units, another claim)
  const dup = await q(
    `SELECT id FROM claims
      WHERE clinic_id = $1 AND patient_id = $2 AND date_of_service = $3
        AND cpt_code = $4 AND units = $5 AND id <> $6
        AND status NOT IN ('denied')
      LIMIT 1`,
    [clinicId, claim.patient_id, claim.date_of_service, claim.cpt_code, claim.units, claim.id]
  );
  if (dup.rows.length > 0) {
    errors.push({
      code: 'duplicate',
      severity: 'error',
      message: `A claim already exists for this patient, date and CPT (claim #${dup.rows[0].id}).`,
    });
  }

  // 6. Payer-specific rules (Pass 12, #43) — the clinic's own rules for
  // this claim's payer. The payer lives on the patient, not the claim.
  let payer = null;
  if (claim.patient_id) {
    const pat = await q('SELECT payer FROM patients WHERE id = $1', [claim.patient_id]);
    if (pat.rows.length > 0) payer = pat.rows[0].payer;
  }
  const payerResult = await runPayerRules(q, clinicId, claim, payer);
  errors.push(...payerResult.errors);
  warnings.push(...payerResult.warnings);

  return { passed: errors.length === 0, errors: [...errors, ...warnings] };
}

module.exports = { runScrub };
