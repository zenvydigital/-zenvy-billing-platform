'use strict';

/**
 * Agency / multi-clinic mode (Pass 21).
 *
 * Mounted at /api/agencies (see src/app.js). An ABA billing agency
 * manages many clinics under one master login (one agency = 10–20
 * clinics). The agency's owner is a users row with role 'agency'
 * (clinic_id NULL — they own no single clinic, they own the agency).
 *
 *   POST /agencies
 *        { name } → creates the agency; the caller becomes
 *        owner_user_id. Platform owner or any signed-in user may
 *        create one (an agency user creates their own).
 *   POST /agencies/:agencyId/clinics/:clinicId/link
 *        → links a clinic to the agency (clinics.agency_id). The
 *        caller must be the platform owner or the agency's owner,
 *        and the clinic must already exist with an owner account.
 *   GET  /agencies/:agencyId/clinics
 *        → the agency's clinics (the clinic-switcher list). The
 *        caller must be the platform owner or the agency's owner —
 *        an agency user can NEVER list another agency's clinics.
 *
 * Data stays isolated per clinic_id in every query (the existing
 * multi-tenant rule): loadClinic refuses an agency user on a clinic
 * outside their agencies (see src/middleware.js), and GET
 * /api/clinics returns only the agency's clinics for an agency user.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow } = require('../util');
const { requireAuth } = require('../middleware');
const { audit } = require('../audit');

const router = express.Router();
router.use(requireAuth);

/** The agency row, or a 404. */
async function loadAgency(req, res, next) {
  const id = Number(req.params.agencyId);
  const { rows } = await query('SELECT * FROM agencies WHERE id = $1', [id]);
  if (rows.length === 0) return next(new ApiError(404, 'Agency not found.'));
  req.agency = rows[0];
  return next();
}

/** The caller must own this agency — or be the Zenvy platform owner. */
function requireAgencyOwner(req, res, next) {
  if (req.user.role === 'owner' && req.user.clinic_id === null) return next();
  if (req.agency && Number(req.agency.owner_user_id) === Number(req.user.id)) return next();
  return next(new ApiError(403, 'Only the agency owner can do this.'));
}

/** POST /agencies — create an agency (the caller becomes its owner). */
router.post('/', async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) throw new ApiError(400, 'Agency name is required.');
    const ins = await query(
      `INSERT INTO agencies (name, owner_user_id) VALUES ($1, $2) RETURNING *`,
      [name, req.user.id]
    );
    const agency = ins.rows[0];
    await audit(query, {
      actor: req.user, clinicId: null, entity: 'agency', entityId: agency.id,
      action: 'create', detail: { name },
    });
    res.status(201).json({ ok: true, agency: cleanRow(agency) });
  } catch (err) {
    next(err);
  }
});

/** POST /agencies/:agencyId/clinics/:clinicId/link — link a clinic. */
router.post('/:agencyId/clinics/:clinicId/link', loadAgency, requireAgencyOwner, async (req, res, next) => {
  try {
    const clinicId = Number(req.params.clinicId);
    const clinic = (await query('SELECT * FROM clinics WHERE id = $1', [clinicId])).rows[0];
    if (!clinic) throw new ApiError(404, 'Clinic not found.');
    // The clinic's owner must already exist (a clinic with no owner
    // account cannot be handed to an agency — there is nobody on the
    // clinic side to answer for it).
    const owner = (await query(
      `SELECT id FROM users WHERE clinic_id = $1 AND role IN ('clinic', 'owner') LIMIT 1`,
      [clinicId]
    )).rows[0];
    if (!owner) throw new ApiError(400, 'That clinic has no owner account yet — a clinic can only join an agency once its owner exists.');
    const updated = (await query(
      `UPDATE clinics SET agency_id = $2, updated_at = now() WHERE id = $1 RETURNING *`,
      [clinicId, req.agency.id]
    )).rows[0];
    await audit(query, {
      actor: req.user, clinicId, entity: 'agency', entityId: req.agency.id,
      action: 'link-clinic', detail: { clinicId, agencyId: req.agency.id, agencyName: req.agency.name },
    });
    res.json({ ok: true, clinic: cleanRow(updated), agency: cleanRow(req.agency) });
  } catch (err) {
    next(err);
  }
});

/** GET /agencies/:agencyId/clinics — the agency's clinics (switcher list). */
router.get('/:agencyId/clinics', loadAgency, requireAgencyOwner, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT * FROM clinics WHERE agency_id = $1 ORDER BY name`,
      [req.agency.id]
    );
    res.json({ ok: true, agency: cleanRow(req.agency), clinics: rows.map((c) => cleanRow(c)) });
  } catch (err) {
    next(err);
  }
});

module.exports = { router, requireAgencyOwner, loadAgency };
