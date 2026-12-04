'use strict';

/**
 * Copay collection (Pass 7) — clinic-staff screen, not a public link.
 *
 * A patient's copay due is DERIVED, never stored: the sum of copay_amount
 * across the patient's authorizations minus the sum of their recorded
 * copay payments. Recording a payment never edits an authorization or a
 * claim — it only appends a copay_payments row.
 *
 * There is NO online copay checkout here on purpose: the platform has
 * only the $500/month subscription Paddle price, no one-time copay
 * price. Families pay by phone (or cash / card / check in person) and
 * clinic staff record the payment manually. The screen says exactly
 * that — never a fake pay link. See NOTES-copay-locations.md for the
 * owner step needed before a live pay link can exist.
 *
 * Rules: every query is clinic-scoped; payments need amount > 0 and a
 * patient who belongs to this clinic; every mutation is audited;
 * patients are shown by initials only, as everywhere else.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow, toMoney, toInt } = require('../util');
const { requireAuth, requireWrite, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');
const { getClientIp } = require('../security');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

function cleanPayment(p) {
  const out = cleanRow(p, ['amount'], []);
  if (out.paid_at) out.paid_at = new Date(out.paid_at).toISOString();
  return out;
}

// ------------------------------------------------------------ due per patient
//
// GET /due — one row per patient who has a copay on any authorization or
// has ever paid one: copay_total (sum of copay_amount), paid_total (sum
// of payments), due = copay_total - paid_total, floored at 0 (an
// overpayment shows as paid_total above copay_total, never as a
// negative balance).

router.get('/due', async (req, res, next) => {
  try {
    const { rows: patients } = await query(
      'SELECT id, initials FROM patients WHERE clinic_id = $1 ORDER BY initials',
      [req.clinic.id]
    );
    const { rows: authSums } = await query(
      `SELECT patient_id, COALESCE(SUM(copay_amount), 0) AS copay_total
         FROM authorizations WHERE clinic_id = $1 AND copay_amount IS NOT NULL
        GROUP BY patient_id`,
      [req.clinic.id]
    );
    const { rows: paySums } = await query(
      `SELECT patient_id, COALESCE(SUM(amount), 0) AS paid_total
         FROM copay_payments WHERE clinic_id = $1
        GROUP BY patient_id`,
      [req.clinic.id]
    );
    const copayByPatient = new Map(authSums.map((r) => [r.patient_id, Number(r.copay_total)]));
    const paidByPatient = new Map(paySums.map((r) => [r.patient_id, Number(r.paid_total)]));
    const due = [];
    for (const p of patients) {
      const copayTotal = copayByPatient.get(p.id) || 0;
      const paidTotal = paidByPatient.get(p.id) || 0;
      if (copayTotal === 0 && paidTotal === 0) continue;
      due.push({
        patient_id: p.id,
        initials: p.initials,
        copay_total: copayTotal,
        paid_total: paidTotal,
        due: Math.max(0, copayTotal - paidTotal),
      });
    }
    res.json({ ok: true, due });
  } catch (err) {
    next(err);
  }
});

// ------------------------------------------------------------ payment history

router.get('/payments', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT cp.*, p.initials AS patient_initials
         FROM copay_payments cp
         JOIN patients p ON p.id = cp.patient_id
        WHERE cp.clinic_id = $1
        ORDER BY cp.paid_at DESC, cp.id DESC`,
      [req.clinic.id]
    );
    res.json({ ok: true, payments: rows.map(cleanPayment) });
  } catch (err) {
    next(err);
  }
});

// ------------------------------------------------------------ record a payment

router.post('/payments', requireWrite, async (req, res, next) => {
  try {
    const amount = toMoney(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new ApiError(400, 'Payment amount must be more than $0.');
    }
    const patientId = toInt(req.body.patient_id, -1);
    if (patientId <= 0) throw new ApiError(400, 'A patient is required.');
    const patient = await query(
      'SELECT id, initials FROM patients WHERE id = $1 AND clinic_id = $2',
      [patientId, req.clinic.id]
    );
    if (patient.rows.length === 0) throw new ApiError(404, 'Patient not found in this clinic.');
    let claimId = null;
    if (req.body.claim_id !== null && req.body.claim_id !== undefined && req.body.claim_id !== '') {
      claimId = toInt(req.body.claim_id, -1);
      if (claimId <= 0) throw new ApiError(400, 'claim_id must be a claim id, or left blank.');
      const claim = await query(
        'SELECT id FROM claims WHERE id = $1 AND clinic_id = $2 AND patient_id = $3',
        [claimId, req.clinic.id, patientId]
      );
      if (claim.rows.length === 0) {
        throw new ApiError(404, 'That claim does not belong to this patient in this clinic.');
      }
    }
    const method = String(req.body.method || 'phone').trim().toLowerCase();
    if (!['cash', 'card', 'phone', 'check'].includes(method)) {
      throw new ApiError(400, 'Payment method must be cash, card, phone or check.');
    }
    const paidAt = req.body.paid_at ? new Date(req.body.paid_at) : new Date();
    if (Number.isNaN(paidAt.getTime())) throw new ApiError(400, 'paid_at must be a valid date.');
    const ins = await query(
      `INSERT INTO copay_payments (clinic_id, patient_id, claim_id, amount, method, paid_at, recorded_by, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        req.clinic.id,
        patientId,
        claimId,
        amount,
        method,
        paidAt.toISOString(),
        req.user.name || null,
        req.body.notes || null,
      ]
    );
    const payment = ins.rows[0];
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user,
      clinicId: req.clinic.id,
      entity: 'copay_payment',
      entityId: payment.id,
      action: 'create',
      detail: { patient_id: patientId, patient_initials: patient.rows[0].initials, amount, method },
    });
    const withInitials = { ...cleanPayment(payment), patient_initials: patient.rows[0].initials };
    res.status(201).json({ ok: true, payment: withInitials });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
