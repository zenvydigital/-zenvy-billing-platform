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
 *   7. "No Signed Note = No Bill" (Pass 20) — every session behind
 *      this claim must have a signed note. A claim with no sessions
 *      at all has no note to check (direct claims); the lock covers
 *      session-backed claims, which is the standard flow.
 *   8. Session overlap (Pass 20) — two sessions behind one claim for
 *      the same therapist at overlapping times is a billing error.
 *   9. CPT role + BCBA supervision (Pass 20) — the rendering role
 *      recorded on the session must be allowed to bill the CPT, and
 *      a non-BCBA rendering a supervision-required code (97153/97154)
 *      needs the supervising BCBA recorded. Sessions with no role
 *      recorded are skipped (the scrub never invents a role).
 *
 * A claim CANNOT be marked submitted until scrub passes (enforced in the
 * submit route, not just the UI). Scrub results are stored on the claim
 * (scrub_status + scrub_errors JSONB) so the biller can see exactly why.
 */

const { isValidCpt, isoDate, daysUntil } = require('./util');
const { runPayerRules } = require('./payer-rules');
const { getCpt, validateCptForRole, validateSupervision } = require('./cpt');
const { timesOverlap, timeToMinutes } = require('./session-overlap');

/**
 * The sessions behind a claim: the claim's own session_id plus any
 * session already linked to the claim (claim_id). A prospective
 * claim (id 0, from the Timesheet Converter) has none.
 */
async function loadLinkedSessions(q, clinicId, claim) {
  if (!claim || !claim.id) return [];
  const sessionId = Number(claim.session_id) || -1;
  const { rows } = await q(
    `SELECT * FROM sessions WHERE clinic_id = $1 AND (id = $2 OR claim_id = $3)`,
    [clinicId, sessionId, claim.id]
  );
  return rows;
}

async function runScrub(q, clinicId, claim) {
  const errors = [];
  const warnings = [];

  // 1. CPT validity
  if (!isValidCpt(claim.cpt_code)) {
    errors.push({
      code: 'cpt-invalid',
      severity: 'error',
      message: `CPT ${claim.cpt_code || '(missing)'} is not a valid ABA code (97151–97158).`,
    });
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
        if (isValidCpt(claim.cpt_code) && !covered.includes(claim.cpt_code)) {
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
      const dos = isoDate(claim.date_of_service);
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

  // 7. "No Signed Note = No Bill" + 8. overlap + 9. role/supervision.
  // These need the sessions behind the claim; a prospective claim
  // (Timesheet Converter, id 0) has none, so all three are skipped
  // there — the converter runs its own role check instead.
  const linkedSessions = await loadLinkedSessions(q, clinicId, claim);
  for (const s of linkedSessions) {
    // 7. Signed-note lock.
    if (!s.note_signed_at) {
      errors.push({
        code: 'signed-note',
        severity: 'error',
        message: `No Signed Note = No Bill — session on ${isoDate(s.session_date)} has no signed note. Sign the note before submitting.`,
      });
    }
    // 9. CPT role + BCBA supervision (only when the session records
    // who rendered it — without a role nothing can be checked).
    if (s.provider_role) {
      const roleCheck = validateCptForRole(claim.cpt_code, s.provider_role);
      if (!roleCheck.allowed) {
        errors.push({ code: 'cpt-role', severity: 'error', message: roleCheck.message });
      }
      const cpt = getCpt(claim.cpt_code);
      if (cpt && cpt.requires_supervision && s.provider_role !== 'BCBA' && !String(s.supervised_by || '').trim()) {
        const sup = validateSupervision(claim.cpt_code, null);
        errors.push({ code: 'cpt-supervision', severity: 'error', message: sup.message });
      }
    }
  }
  // 8. Overlapping sessions behind one claim (same therapist, same
  // date, overlapping times) — one therapist cannot bill the same
  // time twice.
  const timed = linkedSessions.filter((s) => s.therapist && s.start_time && s.end_time);
  for (let i = 0; i < timed.length; i += 1) {
    for (let j = i + 1; j < timed.length; j += 1) {
      const a = timed[i];
      const b = timed[j];
      if (String(a.therapist).trim() !== String(b.therapist).trim()) continue;
      if (isoDate(a.session_date) !== isoDate(b.session_date)) continue;
      if (timesOverlap(timeToMinutes(a.start_time), timeToMinutes(a.end_time), timeToMinutes(b.start_time), timeToMinutes(b.end_time))) {
        errors.push({
          code: 'session-overlap',
          severity: 'error',
          message: `Sessions for ${String(a.therapist).trim()} on ${isoDate(a.session_date)} overlap (${String(a.start_time).slice(0, 5)}–${String(a.end_time).slice(0, 5)} and ${String(b.start_time).slice(0, 5)}–${String(b.end_time).slice(0, 5)}) — one therapist cannot bill the same time twice.`,
        });
      }
    }
  }

  return { passed: errors.length === 0, errors: [...errors, ...warnings] };
}

module.exports = { runScrub, loadLinkedSessions };
