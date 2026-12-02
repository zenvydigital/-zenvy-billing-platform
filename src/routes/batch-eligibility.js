'use strict';

/**
 * Batch eligibility — intake only, NOT a live payer check.
 *
 * There is no live payer API (no Availity 270/271 connection yet), so this
 * route never claims a patient is eligible. It only creates one PENDING
 * verification row per selected patient, so the biller can work through
 * the list, call / check each payer, and record the payer's answer with
 * the existing PATCH /verifications/:id (status eligible / ineligible,
 * coverage dates, notes). A patient with a pending verification already
 * on file is skipped, never duplicated.
 *
 * Status vocabulary is the existing one (see the verifications CHECK
 * constraint): 'pending', 'eligible', 'ineligible'. "Needs info" is not
 * a stored status — record it as status 'pending' with a note
 * ("Needs info — ..."), which keeps the row in the biller's work queue.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow } = require('../util');
const { requireAuth, requireWrite, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

function cleanVerification(v) {
  return cleanRow(v, [], ['coverage_start', 'coverage_end']);
}

/**
 * Create one pending verification per selected patient — THE shared
 * code path used by both POST /verifications/batch and the Zenvy
 * Agent action 'batch-eligibility' (src/routes/agent.js).
 *
 * Guards (never bypassed): every patient must belong to this clinic
 * (404 otherwise); a patient with a pending verification already on
 * file is skipped, never duplicated. The rows are PENDING only —
 * this is intake, NOT a live payer check: the biller works through
 * the list, calls / checks each payer, and records the payer's
 * answer with the existing PATCH /verifications/:id.
 */
async function createBatchVerifications(q, clinic, patientIds, actor) {
  if (!Array.isArray(patientIds) || patientIds.length === 0) {
    throw new ApiError(400, 'Send patient_ids as a non-empty array of patient IDs.');
  }
  const uniqueIds = [...new Set(
    patientIds.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0)
  )];
  if (uniqueIds.length === 0) {
    throw new ApiError(400, 'patient_ids must contain at least one valid patient ID.');
  }
  // Validate every patient belongs to this clinic before creating anything.
  const patients = [];
  for (const pid of uniqueIds) {
    const { rows } = await q('SELECT * FROM patients WHERE id = $1 AND clinic_id = $2', [pid, clinic.id]);
    if (rows.length === 0) throw new ApiError(404, `Patient #${pid} not found in this clinic.`);
    patients.push(rows[0]);
  }
  const created = [];
  const skipped = [];
  for (const patient of patients) {
    const { rows: existing } = await q(
      "SELECT id FROM verifications WHERE clinic_id = $1 AND patient_id = $2 AND status = 'pending' LIMIT 1",
      [clinic.id, patient.id]
    );
    if (existing.length > 0) {
      skipped.push(patient.id);
      continue;
    }
    const ins = await q(
      `INSERT INTO verifications (clinic_id, patient_id, payer, status)
       VALUES ($1, $2, $3, 'pending') RETURNING *`,
      [clinic.id, patient.id, patient.payer || null]
    );
    created.push(cleanVerification(ins.rows[0]));
  }
  await audit(q, {
    actor, clinicId: clinic.id, entity: 'verification', entityId: null, action: 'batch_create',
    detail: { requested: uniqueIds.length, created: created.length, skipped: skipped.length, skipped_patient_ids: skipped },
  });
  return { created, skipped, summary: { requested: uniqueIds.length, created: created.length, skipped: skipped.length } };
}

/**
 * Create one pending verification per selected patient.
 * POST /api/clinics/:clinicId/verifications/batch { patient_ids: [...] }
 */
router.post('/verifications/batch', requireWrite, async (req, res, next) => {
  try {
    const made = await createBatchVerifications(query, req.clinic, req.body.patient_ids, req.user);
    res.status(201).json({ ok: true, created: made.created, skipped: made.skipped, summary: made.summary });
  } catch (err) {
    next(err);
  }
});

router.createBatchVerifications = createBatchVerifications;
module.exports = router;
