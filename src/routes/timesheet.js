'use strict';

/**
 * Timesheet Converter (Pass 15, feature 3 of 3).
 *
 *   POST /api/clinics/:clinicId/timesheet/convert   (write role)
 *
 * Body: patient_id, role (RBT/BCaBA/BCBA), session_type
 * (assessment/direct/supervision/family), date (YYYY-MM-DD),
 * start_time / end_time (HH:MM), location (home/clinic/school/
 * telehealth), authorization_id (optional), modifier_override
 * (optional, e.g. "HP" or "HN, 95" — HN/HO/HP/95 only; replaces the
 * auto-mapped modifiers when given), create (boolean, default false).
 *
 * Preview (create=false): returns the computed minutes / units /
 * leftover / CPT / modifiers / POS / rate / billed amount plus the
 * checks list (scrubber errors/warnings + converter-only checks) and
 * canCreate (true when no error-severity check blocks it). Nothing is
 * stored.
 *
 * Create (create=true): when canCreate is false the route answers 409
 * with the blocking checks and creates NOTHING. When canCreate it
 * inserts one 'completed' session whose notes carry the structured
 * converter line, audits it (entity 'session', action 'create',
 * detail.via 'timesheet-converter'), and returns the session plus the
 * same computed fields and a nextStep pointing at
 * POST /sessions/:id/create-claim.
 *
 * The billed amount is NOT a session blocker: when no fee-schedule
 * rate exists for the patient's payer + CPT the amount is null, the
 * scrubber's 'amount' error is removed from the checks, and an info
 * note tells the biller to add the rate in Fee Schedules before
 * creating the claim. No rate is ever invented.
 *
 * Mount (coordinator, src/app.js, same base as billing.js):
 *   app.use('/api/clinics/:clinicId', require('./routes/timesheet'));
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow, isoDate } = require('../util');
const { requireAuth, requireWrite, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');
const { runScrub } = require('../scrub');
const { getClientIp } = require('../security');
const {
  ROLES,
  SESSION_TYPES,
  LOCATIONS,
  minutesBetween,
  unitsForMinutes,
  modifierFor,
  cptForSessionType,
  posForLocation,
  roleFitsCpt,
} = require('../timesheet');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

const ALLOWED_MODIFIERS = ['HN', 'HO', 'HP', '95'];
const DAILY_CAP_97153 = 32;

/** Parse + validate the modifier override; null when none was given. */
function parseModifierOverride(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const mods = String(raw).split(',').map((m) => m.trim().toUpperCase()).filter(Boolean);
  const bad = mods.filter((m) => !ALLOWED_MODIFIERS.includes(m));
  if (bad.length > 0) {
    throw new ApiError(400, `Modifier override must only use ${ALLOWED_MODIFIERS.join(', ')} — "${bad[0]}" is not allowed.`);
  }
  return [...new Set(mods)];
}

function isValidDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
}

router.post('/timesheet/convert', requireWrite, async (req, res, next) => {
  try {
    const body = req.body || {};

    // --- patient (must belong to this clinic) -------------------------
    const patientId = Number(body.patient_id);
    if (!Number.isInteger(patientId) || patientId <= 0) {
      throw new ApiError(400, 'Choose a patient for this session.');
    }
    const patRes = await query('SELECT * FROM patients WHERE id = $1 AND clinic_id = $2', [patientId, req.clinic.id]);
    if (patRes.rows.length === 0) throw new ApiError(404, 'Patient not found in this clinic.');
    const patient = patRes.rows[0];

    // --- role / session type / location --------------------------------
    if (!ROLES.includes(body.role)) {
      throw new ApiError(400, `Role must be one of: ${ROLES.join(', ')}.`);
    }
    if (!SESSION_TYPES.some((s) => s.key === body.session_type)) {
      throw new ApiError(400, `Session type must be one of: ${SESSION_TYPES.map((s) => s.key).join(', ')}.`);
    }
    if (!LOCATIONS.some((l) => l.key === body.location)) {
      throw new ApiError(400, `Location must be one of: ${LOCATIONS.map((l) => l.key).join(', ')}.`);
    }

    // --- date / times ----------------------------------------------------
    if (!isValidDate(body.date)) {
      throw new ApiError(400, 'Date must be a valid date in YYYY-MM-DD format.');
    }
    const date = body.date;
    let minutes;
    try {
      minutes = minutesBetween(body.start_time, body.end_time);
    } catch (err) {
      throw new ApiError(400, err.message);
    }
    let units;
    let leftoverMinutes;
    try {
      ({ units, leftoverMinutes } = unitsForMinutes(minutes));
    } catch (err) {
      throw new ApiError(400, err.message);
    }

    // --- authorization (optional, must belong to this clinic+patient) ---
    let auth = null;
    let authorizationId = null;
    if (body.authorization_id !== undefined && body.authorization_id !== null && String(body.authorization_id) !== '') {
      authorizationId = Number(body.authorization_id);
      if (!Number.isInteger(authorizationId) || authorizationId <= 0) {
        throw new ApiError(400, 'That authorization does not exist in this clinic.');
      }
      const authRes = await query(
        'SELECT * FROM authorizations WHERE id = $1 AND clinic_id = $2 AND patient_id = $3',
        [authorizationId, req.clinic.id, patient.id]
      );
      if (authRes.rows.length === 0) {
        throw new ApiError(400, 'That authorization does not exist for this patient in this clinic.');
      }
      auth = authRes.rows[0];
    }

    // --- computed conversion ---------------------------------------------
    const cpt = cptForSessionType(body.session_type);
    const override = parseModifierOverride(body.modifier_override);
    const modifiers = override || modifierFor(body.role, body.location);
    const pos = posForLocation(body.location);
    const locationLabel = LOCATIONS.find((l) => l.key === body.location).label;
    const sessionTypeLabel = SESSION_TYPES.find((s) => s.key === body.session_type).label;

    // --- fee schedule: rate for the patient's payer + CPT (or null) -----
    let rate = null;
    if (patient.payer) {
      const rateRes = await query(
        `SELECT rate FROM fee_schedules
          WHERE clinic_id = $1 AND payer = $2 AND cpt_code = $3 AND is_active = TRUE
          ORDER BY id DESC LIMIT 1`,
        [req.clinic.id, patient.payer, cpt]
      );
      if (rateRes.rows.length > 0) rate = Number(rateRes.rows[0].rate);
    }
    const billedAmount = rate === null ? null : rate * units;

    // --- scrubber on the prospective claim (id: 0 so the duplicate -----
    // --- check still finds real duplicates) ------------------------------
    const scrub = await runScrub(query, req.clinic.id, {
      id: 0,
      patient_id: patient.id,
      authorization_id: authorizationId,
      date_of_service: date,
      cpt_code: cpt,
      units,
      billed_amount: billedAmount || 0,
      modifiers,
    });
    let checks = [...scrub.errors];
    if (billedAmount === null) {
      // The amount is not a session blocker — the session carries no
      // amount. Drop the scrubber's amount error, add an info note.
      checks = checks.filter((c) => c.code !== 'amount');
      checks.push({
        code: 'amount-not-set',
        severity: 'info',
        message: 'Billed amount is not set — add the rate in Fee Schedules before creating the claim.',
      });
    }

    // --- converter-only checks -------------------------------------------
    // (a) role-fit (2027: 97173 / 97180 are QHP-only — a BCBA, not a BCaBA)
    if (!roleFitsCpt(body.role, cpt)) {
      const need = (cpt === '97173' || cpt === '97180') ? 'a BCBA (the QHP)' : 'a BCBA/BCaBA';
      checks.push({
        code: 'role-cpt-fit',
        severity: 'error',
        message: `${body.role} cannot bill CPT ${cpt} — ${sessionTypeLabel} needs ${need}.`,
      });
    }
    // (a2) 97180 is a WEEKLY code — one claim line per week, aggregating
    // the prior 7 days. Warn, never block: the biller decides the week.
    if (cpt === '97180') {
      checks.push({
        code: 'cpt-97180-weekly',
        severity: 'warning',
        message: '97180 is reported once a week — aggregate the prior 7 days of non-face-to-face QHP work into one claim line.',
      });
    }
    // (b) BCBA must carry HO
    if (body.role === 'BCBA' && !modifiers.includes('HO')) {
      checks.push({
        code: 'modifier-ho-missing',
        severity: 'error',
        message: 'Missing HO modifier for BCBA — a BCBA session must carry modifier HO.',
      });
    }
    // (c) daily 32-unit cap on 97153 (claims not denied + completed,
    //     unclaimed sessions that day)
    if (cpt === '97153') {
      const claimSum = await query(
        `SELECT COALESCE(SUM(units), 0)::int AS total FROM claims
          WHERE clinic_id = $1 AND patient_id = $2 AND date_of_service = $3
            AND cpt_code = '97153' AND status <> 'denied'`,
        [req.clinic.id, patient.id, date]
      );
      const sessionSum = await query(
        `SELECT COALESCE(SUM(units), 0)::int AS total FROM sessions
          WHERE clinic_id = $1 AND patient_id = $2 AND session_date = $3
            AND cpt_code = '97153' AND status = 'completed' AND claim_id IS NULL`,
        [req.clinic.id, patient.id, date]
      );
      const existing = Number(claimSum.rows[0].total) + Number(sessionSum.rows[0].total);
      if (existing + units > DAILY_CAP_97153) {
        checks.push({
          code: 'daily-cap-97153',
          severity: 'error',
          message: `97153 exceeds the daily 32-unit limit — ${existing} unit(s) already billed that day, this session adds ${units}.`,
        });
      }
    }
    // (d) authorization units — the scrubber already checks this, but
    // with "claim" wording; the converter states it for the session,
    // so replace the scrubber's entry (same code) instead of duplicating.
    if (auth) {
      const remaining = (auth.total_units || 0) - (auth.units_used || 0);
      if (units > remaining) {
        checks = checks.filter((c) => c.code !== 'auth-units');
        checks.push({
          code: 'auth-units',
          severity: 'error',
          message: `Authorization ${auth.auth_number} has ${remaining} unit(s) left, but this session needs ${units}.`,
        });
      }
    }

    const canCreate = !checks.some((c) => c.severity === 'error');
    const computed = {
      minutes, units, leftoverMinutes, cpt, modifiers, pos, rate, billedAmount, checks, canCreate,
    };

    // --- create ------------------------------------------------------------
    if (body.create === true) {
      if (!canCreate) {
        const blocking = checks.filter((c) => c.severity === 'error');
        return res.status(409).json({
          ok: false,
          error: 'This session cannot be created — fix the blocking checks first.',
          checks: blocking,
          ...computed,
        });
      }
      const notes = `Timesheet Converter: ${body.role}, ${locationLabel}, ${minutes} min, ${units} units, CPT ${cpt}, Modifier ${modifiers.join(', ')}, POS ${pos}`;
      const ins = await query(
        `INSERT INTO sessions (clinic_id, patient_id, authorization_id, session_date, cpt_code, units, duration_min, status, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed', $8) RETURNING *`,
        [req.clinic.id, patient.id, authorizationId, date, cpt, units, minutes, notes]
      );
      const session = cleanRow(ins.rows[0], [], ['session_date']);
      await audit(query, {
        ip: getClientIp(req),
        actor: req.user, clinicId: req.clinic.id, entity: 'session', entityId: session.id,
        action: 'create', detail: { via: 'timesheet-converter', cpt_code: cpt, units },
      });
      return res.status(201).json({
        ok: true,
        session,
        ...computed,
        nextStep: 'Create the draft claim from this session (POST /sessions/:id/create-claim), then set the billed amount.',
      });
    }

    return res.json({ ok: true, ...computed });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
