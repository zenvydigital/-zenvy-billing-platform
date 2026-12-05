'use strict';

/**
 * Clinic sample data — the same clearly-labelled set everywhere it is
 * loaded (Pass 2 platform demo loader, Pass 5 clinic-scoped loader,
 * Pass 5 follow-up #2 auto-load on public signup):
 *   - 3 sample patients (initials only): L.M., T.K., A.B.
 *   - 2 authorizations (one expiring in 9 days), 3 verifications
 *   - 2 completed sessions, 4 claims (one clean, one the scrubber
 *     catches, one paid, one denied with an open appeal deadline)
 *   - 1 open denial (CO-97), 1 sample referral (L.M., from a pediatrician)
 *   - 1 demo ERA line for the paid claim (posted, $240, is_demo) so the
 *     ERA screen's "collected" agrees with the dashboard's "recovered"
 *     — the reconciliation rule is that every dollar is accounted for:
 *     total billed $1,120 = recovered $240 + open AR $160 + draft
 *     claims awaiting submission $720.
 * Real ERA lines are financial records with no delete path; the demo
 * ERA line is the ONLY exception (is_demo = TRUE) and only the
 * demo-remove path deletes it — see db/migrations/014_reconciliation.sql.
 *
 * Every patient and claim is marked is_demo; verifications,
 * authorizations, sessions and denials are tied to the sample
 * patients/claims, so the remove path finds them through those.
 * The clinic's BAA flag is NOT touched: sample data is not real
 * patient data, and the hard BAA gate still blocks real patient entry
 * until the BAA is recorded.
 *
 * q is a query function bound to a transaction client:
 *   (text, params) => client.query(text, params)
 * The caller owns the transaction (BEGIN/COMMIT/ROLLBACK) and the
 * 409 "already loaded" guard — this function only inserts.
 *
 * Pass 22 — loadMagicSignupDemoData(): the wizard's pre-loaded ABA
 * Demo Environment (Step 2 of the Magic NPI signup). A smaller,
 * cleaner set than the standard loader: 5 sample patients, 2
 * authorizations (97153 + 97155), 2 completed sessions with signed
 * notes (Pass 20: a session without one blocks its claim at scrub
 * time), 3 claims (two clean, one draft to scrub and submit). Every
 * row is is_demo (patients/claims) or tied to a demo patient, so the
 * existing 1-click demo remove (POST /clinics/:id/demo/remove)
 * clears all of it and nothing else — no new remove path.
 */

function daysFromNow(n) {
  return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
}

async function loadClinicSampleData(q, clinicId) {
  const mkPatient = async (initials, payer, memberId) => (await q(
    `INSERT INTO patients (clinic_id, initials, payer, member_id, is_demo) VALUES ($1, $2, $3, $4, TRUE) RETURNING *`,
    [clinicId, initials, payer, memberId]
  )).rows[0];
  const lm = await mkPatient('L.M.', 'BCBS', 'M-1001');
  const tk = await mkPatient('T.K.', 'Aetna', 'M-1002');
  const ab = await mkPatient('A.B.', 'UHC', 'M-1003');

  await q(`INSERT INTO verifications (clinic_id, patient_id, payer, status) VALUES ($1, $2, 'BCBS', 'eligible')`, [clinicId, lm.id]);
  await q(`INSERT INTO verifications (clinic_id, patient_id, payer, status) VALUES ($1, $2, 'Aetna', 'pending')`, [clinicId, tk.id]);
  await q(`INSERT INTO verifications (clinic_id, patient_id, payer, status) VALUES ($1, $2, 'UHC', 'eligible')`, [clinicId, ab.id]);

  const auth1 = (await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes, total_units, units_used, start_date, end_date)
     VALUES ($1, $2, 'AUTH-DEMO-1', 'BCBS', '97153', 40, 8, $3, $4) RETURNING *`,
    [clinicId, lm.id, daysFromNow(-60), daysFromNow(9)]
  )).rows[0];
  const auth2 = (await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes, total_units, units_used, start_date, end_date)
     VALUES ($1, $2, 'AUTH-DEMO-2', 'Aetna', '97153,97155', 20, 18, $3, $4) RETURNING *`,
    [clinicId, tk.id, daysFromNow(-30), daysFromNow(60)]
  )).rows[0];

  // Pass 20: a completed session carries a signed note, a therapist and
  // a supervising BCBA — the "No Signed Note = No Bill" lock means a
  // sample session without one would block its claim at scrub time.
  const s1 = (await q(
    `INSERT INTO sessions (clinic_id, patient_id, authorization_id, session_date, cpt_code, units, duration_min, status,
       start_time, end_time, therapist, provider_role, supervised_by, note_text, note_signed_by, note_signed_at)
     VALUES ($1, $2, $3, $4, '97153', 4, 60, 'completed',
       '09:00', '10:00', 'Sara', 'RBT', 'Dr. Ana', 'Direct 1:1 session, protocol followed, parent present.', 'Sara', now()) RETURNING *`,
    [clinicId, lm.id, auth1.id, daysFromNow(-3)]
  )).rows[0];
  const s2 = (await q(
    `INSERT INTO sessions (clinic_id, patient_id, authorization_id, session_date, cpt_code, units, duration_min, status,
       start_time, end_time, therapist, provider_role, supervised_by, note_text, note_signed_by, note_signed_at)
     VALUES ($1, $2, $3, $4, '97153', 4, 60, 'completed',
       '09:00', '10:00', 'Omar', 'RBT', 'Dr. Ana', 'Direct 1:1 session, protocol followed.', 'Omar', now()) RETURNING *`,
    [clinicId, tk.id, auth2.id, daysFromNow(-4)]
  )).rows[0];

  // C1: clean claim — scrub passes.
  const c1 = (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, session_id, date_of_service, cpt_code, units, billed_amount, is_demo)
     VALUES ($1, $2, $3, $4, $5, '97153', 4, 240, TRUE) RETURNING *`,
    [clinicId, lm.id, auth1.id, s1.id, daysFromNow(-3)]
  )).rows[0];
  // C2: problem claim — needs 8 units, only 2 left on AUTH-DEMO-2.
  const c2 = (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, session_id, date_of_service, cpt_code, units, billed_amount, is_demo)
     VALUES ($1, $2, $3, $4, $5, '97153', 8, 480, TRUE) RETURNING *`,
    [clinicId, tk.id, auth2.id, s2.id, daysFromNow(-4)]
  )).rows[0];
  // C3: paid claim (recovered money on the dashboard).
  const c3 = (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status, scrub_status, is_demo)
     VALUES ($1, $2, $3, $4, '97153', 4, 240, 240, 'paid', 'passed', TRUE) RETURNING *`,
    [clinicId, lm.id, auth1.id, daysFromNow(-10)]
  )).rows[0];
  // Demo ERA line for the paid claim — posted, $240. This is the record
  // of the payment already on C3 (it does NOT change the claim: the
  // $240 is already in paid_amount). ERA "collected" now equals the
  // dashboard's "recovered this month" ($240). is_demo = TRUE so only
  // the demo-remove path can ever delete it; real ERA lines are never
  // deleted.
  await q(
    `INSERT INTO era_lines (clinic_id, claim_id, payer_claim_number, patient_initials, date_of_service, cpt_code, paid_amount, status, raw_ref, is_demo)
     VALUES ($1, $2, $3, 'L.M.', $4, '97153', 240, 'posted', 'DEMO-ERA-1', TRUE)`,
    [clinicId, c3.id, c3.payer_claim_number || null, daysFromNow(-10)]
  );
  // C4: denied claim with an open denial + appeal deadline in 10 days.
  const c4 = (await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, status, scrub_status, is_demo)
     VALUES ($1, $2, $3, '97155', 2, 160, 'denied', 'passed', TRUE) RETURNING *`,
    [clinicId, ab.id, daysFromNow(-13)]
  )).rows[0];
  await q(
    `INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline)
     VALUES ($1, $2, $3, 'CO-97', 'The benefit for this service is included in the payment for another service already adjudicated.', 'open', $4)`,
    [clinicId, c4.id, ab.id, daysFromNow(10)]
  );
  await q("UPDATE sessions SET claim_id = $1, status = 'billed' WHERE id = $2", [c1.id, s1.id]);
  await q("UPDATE sessions SET claim_id = $1, status = 'billed' WHERE id = $2", [c2.id, s2.id]);

  // One sample referral so the Referrals screen is not empty: L.M.
  // came in from a pediatrician and is already a patient (converted).
  await q(
    `INSERT INTO referrals (clinic_id, patient_id, referral_initials, source, notes, status, is_demo)
     VALUES ($1, $2, 'L.M.', 'Pediatrician', 'Sample referral — already converted to a patient.', 'converted', TRUE)`,
    [clinicId, lm.id]
  );

  return { patients: 3, verifications: 3, authorizations: 2, sessions: 2, claims: 4, denials: 1, referrals: 1, era_lines: 1 };
}

/**
 * Pass 22 — the Magic NPI wizard's pre-loaded ABA Demo Environment.
 * Exactly the spec's set: 5 sample ABA patients, sample
 * authorizations (97153 + 97155), 3 sample claims — all clearly
 * marked demo data (is_demo on patients/claims; sessions and auths
 * tied to demo patients). Two claims are clean (their sessions carry
 * signed notes, a therapist and a supervising BCBA, so the Pass 20
 * "No Signed Note = No Bill" lock never blocks them); the third is a
 * draft for the clinic to scrub and submit itself. Cleared by the
 * existing 1-click demo remove — no new remove path.
 */
async function loadMagicSignupDemoData(q, clinicId) {
  const mkPatient = async (initials, payer, memberId) => (await q(
    `INSERT INTO patients (clinic_id, initials, payer, member_id, is_demo) VALUES ($1, $2, $3, $4, TRUE) RETURNING *`,
    [clinicId, initials, payer, memberId]
  )).rows[0];
  const lm = await mkPatient('L.M.', 'BCBS', 'M-1001');
  const tk = await mkPatient('T.K.', 'Aetna', 'M-1002');
  const ab = await mkPatient('A.B.', 'UHC', 'M-1003');
  const jd = await mkPatient('J.D.', 'BCBS', 'M-1004');
  const sp = await mkPatient('S.P.', 'Cigna', 'M-1005');

  const auth1 = (await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes, total_units, units_used, start_date, end_date)
     VALUES ($1, $2, 'AUTH-MAGIC-1', 'BCBS', '97153', 40, 8, $3, $4) RETURNING *`,
    [clinicId, lm.id, daysFromNow(-60), daysFromNow(30)]
  )).rows[0];
  const auth2 = (await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes, total_units, units_used, start_date, end_date)
     VALUES ($1, $2, 'AUTH-MAGIC-2', 'Aetna', '97155', 20, 4, $3, $4) RETURNING *`,
    [clinicId, tk.id, daysFromNow(-30), daysFromNow(60)]
  )).rows[0];

  const s1 = (await q(
    `INSERT INTO sessions (clinic_id, patient_id, authorization_id, session_date, cpt_code, units, duration_min, status,
       start_time, end_time, therapist, provider_role, supervised_by, note_text, note_signed_by, note_signed_at)
     VALUES ($1, $2, $3, $4, '97153', 4, 60, 'completed',
       '09:00', '10:00', 'Sara', 'RBT', 'Dr. Ana', 'Direct 1:1 session, protocol followed, parent present.', 'Sara', now()) RETURNING *`,
    [clinicId, lm.id, auth1.id, daysFromNow(-3)]
  )).rows[0];
  const s2 = (await q(
    `INSERT INTO sessions (clinic_id, patient_id, authorization_id, session_date, cpt_code, units, duration_min, status,
       start_time, end_time, therapist, provider_role, supervised_by, note_text, note_signed_by, note_signed_at)
     VALUES ($1, $2, $3, $4, '97155', 2, 30, 'completed',
       '10:30', '11:00', 'Omar', 'RBT', 'Dr. Ana', 'Protocol modification session with BCBA supervision.', 'Omar', now()) RETURNING *`,
    [clinicId, tk.id, auth2.id, daysFromNow(-4)]
  )).rows[0];

  // C1: clean 97153 claim — scrub passes.
  const c1 = (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, session_id, date_of_service, cpt_code, units, billed_amount, is_demo)
     VALUES ($1, $2, $3, $4, $5, '97153', 4, 240, TRUE) RETURNING *`,
    [clinicId, lm.id, auth1.id, s1.id, daysFromNow(-3)]
  )).rows[0];
  // C2: clean 97155 claim — scrub passes.
  const c2 = (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, session_id, date_of_service, cpt_code, units, billed_amount, is_demo)
     VALUES ($1, $2, $3, $4, $5, '97155', 2, 160, TRUE) RETURNING *`,
    [clinicId, tk.id, auth2.id, s2.id, daysFromNow(-4)]
  )).rows[0];
  // C3: draft — the clinic's own first claim to scrub and submit.
  const c3 = (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, is_demo)
     VALUES ($1, $2, $3, $4, '97153', 4, 240, TRUE) RETURNING *`,
    [clinicId, ab.id, auth1.id, daysFromNow(-2)]
  )).rows[0];
  await q("UPDATE sessions SET claim_id = $1, status = 'billed' WHERE id = $2", [c1.id, s1.id]);
  await q("UPDATE sessions SET claim_id = $1, status = 'billed' WHERE id = $2", [c2.id, s2.id]);

  return { patients: 5, authorizations: 2, sessions: 2, claims: 3, demoClaimIds: [c1.id, c2.id, c3.id] };
}

module.exports = { loadClinicSampleData, loadMagicSignupDemoData, daysFromNow };
