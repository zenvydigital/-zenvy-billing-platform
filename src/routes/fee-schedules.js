'use strict';

/**
 * Payer fee schedules (Pass 12, catalog #40).
 *
 *   GET    /api/clinics/:clinicId/fee-schedules       — list (any clinic role)
 *   POST   /api/clinics/:clinicId/fee-schedules       — create (clinic owner only)
 *   PATCH  /api/clinics/:clinicId/fee-schedules/:id   — update (clinic owner only)
 *   DELETE /api/clinics/:clinicId/fee-schedules/:id   — delete (clinic owner only)
 *
 * Every route is behind requireAuth + loadClinic +
 * requireActiveSubscription, exactly like the rest of the app: a clinic
 * user only ever touches their own clinic (403 on any other clinic).
 * Writes are clinic-owner only (requireClinicOwner + requireWrite):
 * billers and viewers get 403. Every write is audited via the existing
 * audit helper (entity 'fee_schedule').
 *
 * Validation: payer must be non-empty, cpt_code must be a valid ABA code
 * (97151-97158, isValidCpt), rate must be a number > 0. One rate per
 * (clinic, payer, cpt_code) — a duplicate is a plain 409, never raw SQL.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow, applyMerge, isValidCptAny } = require('../util');
const { requireAuth, requireWrite, requireClinicOwner, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');
const { getClientIp } = require('../security');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

function cleanFeeSchedule(row) {
  return cleanRow(row, ['rate'], ['effective_from']);
}

function validatePayer(payer) {
  if (typeof payer !== 'string' || !payer.trim()) {
    throw new ApiError(400, 'Payer is required — enter the payer name exactly as it appears on the patient (e.g. Aetna).');
  }
  return payer.trim();
}

function validateCpt(cptCode) {
  // Fee schedules have no date of service, so the UNION of the 2026 and
  // 2027 sets applies — a clinic may set 2027 rates in advance (Pass 17).
  if (!isValidCptAny(cptCode)) {
    throw new ApiError(400, 'CPT code must be a valid ABA code (97151–97158, or a 2027 code: 97148, 97149, 97159, 97160, 97173, 97180).');
  }
  return String(cptCode).trim();
}

function validateRate(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ApiError(400, 'Rate must be a number greater than 0 (the contracted dollars per unit).');
  }
  return n;
}

function validateEffectiveFrom(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new ApiError(400, 'effective_from must be a date in YYYY-MM-DD format.');
  }
  return value;
}

/** Map a Postgres unique-violation on (clinic, payer, cpt) to a plain 409. */
function isDuplicate(err) {
  return err && (err.code === '23505' || /duplicate key|unique constraint/i.test(err.message || ''));
}

/** List this clinic's fee schedules, newest first. Optional ?payer= filter. */
router.get('/fee-schedules', async (req, res, next) => {
  try {
    const params = [req.clinic.id];
    let sql = 'SELECT * FROM fee_schedules WHERE clinic_id = $1';
    if (typeof req.query.payer === 'string' && req.query.payer.trim()) {
      sql += ' AND payer = $2';
      params.push(req.query.payer.trim());
    }
    sql += ' ORDER BY payer ASC, cpt_code ASC';
    const { rows } = await query(sql, params);
    res.json({ ok: true, feeSchedules: rows.map(cleanFeeSchedule) });
  } catch (err) {
    next(err);
  }
});

/** Create a contracted rate. Clinic owner only. */
router.post('/fee-schedules', requireClinicOwner, requireWrite, async (req, res, next) => {
  try {
    const payer = validatePayer(req.body && req.body.payer);
    const cptCode = validateCpt(req.body && req.body.cpt_code);
    const rate = validateRate(req.body && req.body.rate);
    const effectiveFrom = validateEffectiveFrom(req.body && req.body.effective_from);
    let isActive = true;
    if (req.body && req.body.is_active !== undefined) {
      if (typeof req.body.is_active !== 'boolean') throw new ApiError(400, 'is_active must be true or false.');
      isActive = req.body.is_active;
    }
    let ins;
    try {
      ins = await query(
        `INSERT INTO fee_schedules (clinic_id, payer, cpt_code, rate, effective_from, is_active)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [req.clinic.id, payer, cptCode, rate, effectiveFrom, isActive]
      );
    } catch (err) {
      if (isDuplicate(err)) {
        throw new ApiError(409, `A rate for ${payer} / ${cptCode} already exists in this clinic — edit that rate instead of adding a second one.`);
      }
      throw err;
    }
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'fee_schedule', entityId: ins.rows[0].id,
      action: 'create', detail: { payer, cpt_code: cptCode, rate },
    });
    res.status(201).json({ ok: true, feeSchedule: cleanFeeSchedule(ins.rows[0]) });
  } catch (err) {
    next(err);
  }
});

/** Update a rate (merge — omitted fields keep their stored values). Clinic owner only. */
router.patch('/fee-schedules/:id', requireClinicOwner, requireWrite, async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM fee_schedules WHERE id = $1 AND clinic_id = $2', [req.params.id, req.clinic.id]);
    if (rows.length === 0) throw new ApiError(404, 'Fee schedule not found in this clinic.');
    const body = { ...(req.body || {}) };
    if (body.payer !== undefined) body.payer = validatePayer(body.payer);
    if (body.cpt_code !== undefined) body.cpt_code = validateCpt(body.cpt_code);
    if (body.rate !== undefined) body.rate = validateRate(body.rate);
    if (body.effective_from !== undefined) body.effective_from = validateEffectiveFrom(body.effective_from);
    if (body.is_active !== undefined && typeof body.is_active !== 'boolean') {
      throw new ApiError(400, 'is_active must be true or false.');
    }
    let updated;
    try {
      updated = await applyMerge(query, 'fee_schedules', rows[0], ['payer', 'cpt_code', 'rate', 'effective_from', 'is_active'], body);
    } catch (err) {
      if (isDuplicate(err)) {
        throw new ApiError(409, 'A rate for that payer / CPT code already exists in this clinic — edit that rate instead.');
      }
      throw err;
    }
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'fee_schedule', entityId: updated.id,
      action: 'update', detail: { changed: Object.keys(body), payer: updated.payer, cpt_code: updated.cpt_code, rate: Number(updated.rate) },
    });
    res.json({ ok: true, feeSchedule: cleanFeeSchedule(updated) });
  } catch (err) {
    next(err);
  }
});

/** Delete a rate. Clinic owner only. */
router.delete('/fee-schedules/:id', requireClinicOwner, requireWrite, async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM fee_schedules WHERE id = $1 AND clinic_id = $2', [req.params.id, req.clinic.id]);
    if (rows.length === 0) throw new ApiError(404, 'Fee schedule not found in this clinic.');
    const row = rows[0];
    await query('DELETE FROM fee_schedules WHERE id = $1', [row.id]);
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'fee_schedule', entityId: row.id,
      action: 'delete', detail: { payer: row.payer, cpt_code: row.cpt_code, rate: Number(row.rate) },
    });
    res.json({ ok: true, deleted: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
