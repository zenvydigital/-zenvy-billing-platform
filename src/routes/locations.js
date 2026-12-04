'use strict';

/**
 * Multi-location support (Pass 7).
 *
 * A clinic can have several physical locations. Patients, claims and
 * authorizations carry a nullable location_id — NULL means the clinic's
 * main location. Locations are managed here; assigning a location to an
 * existing patient / claim / authorization is done through POST /assign
 * so the patients and billing routes are never touched.
 *
 * Rules:
 *   - Every query is scoped to req.clinic (loadClinic).
 *   - Create / update / delete are clinic-owner only.
 *   - At most one primary location per clinic: setting one primary
 *     clears the flag on the clinic's other locations. The first
 *     location a clinic creates becomes its primary automatically.
 *   - The primary location cannot be deleted until another location
 *     is made primary. Deleting any other location unlinks its
 *     records (location_id -> NULL via the FK), it never deletes them.
 *   - Every mutation is audited.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow, applyMerge, toInt, OPEN_AR_SQL } = require('../util');
const { requireAuth, requireWrite, requireClinicOwner, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');
const { getClientIp } = require('../security');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

function cleanLocation(l) {
  return cleanRow(l);
}

/** Clear the primary flag on every other location of this clinic. */
async function clearOtherPrimaries(clinicId, keepId) {
  await query(
    'UPDATE locations SET is_primary = FALSE, updated_at = now() WHERE clinic_id = $1 AND id <> $2',
    [clinicId, keepId]
  );
}

async function loadLocation(req) {
  const { rows } = await query(
    'SELECT * FROM locations WHERE id = $1 AND clinic_id = $2',
    [toInt(req.params.id, -1), req.clinic.id]
  );
  if (rows.length === 0) throw new ApiError(404, 'Location not found.');
  return rows[0];
}

// ------------------------------------------------------------------- list

router.get('/', async (req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT * FROM locations WHERE clinic_id = $1 ORDER BY is_primary DESC, id ASC',
      [req.clinic.id]
    );
    res.json({ ok: true, locations: rows.map(cleanLocation) });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------- create

router.post('/', requireWrite, requireClinicOwner, async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) throw new ApiError(400, 'A location name is required (e.g. "Downtown Clinic").');
    // The clinic's first location is its primary location automatically.
    const existing = await query('SELECT count(*)::int AS n FROM locations WHERE clinic_id = $1', [req.clinic.id]);
    const isPrimary = existing.rows[0].n === 0 || req.body.is_primary === true;
    const ins = await query(
      `INSERT INTO locations (clinic_id, name, city, state, timezone, is_primary)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [
        req.clinic.id,
        name,
        req.body.city || null,
        req.body.state || null,
        req.body.timezone || 'America/New_York',
        isPrimary,
      ]
    );
    const location = ins.rows[0];
    if (isPrimary) await clearOtherPrimaries(req.clinic.id, location.id);
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity: 'location', entityId: location.id, action: 'create', detail: { name, is_primary: isPrimary } });
    res.status(201).json({ ok: true, location: cleanLocation(location) });
  } catch (err) {
    next(err);
  }
});

// ------------------------------------------------------------------- read

router.get('/summary', async (req, res, next) => {
  try {
    const { rows: locs } = await query(
      'SELECT * FROM locations WHERE clinic_id = $1 ORDER BY is_primary DESC, id ASC',
      [req.clinic.id]
    );
    // One aggregate query per location (plus the unassigned bucket) —
    // locations per clinic are few, and this stays pg-mem-safe.
    async function aggregate(locationId) {
      const where = locationId === null
        ? 'clinic_id = $1 AND location_id IS NULL'
        : 'clinic_id = $1 AND location_id = $2';
      const params = locationId === null ? [req.clinic.id] : [req.clinic.id, locationId];
      const { rows } = await query(
        `SELECT count(*)::int AS claim_count,
                COALESCE(SUM(billed_amount), 0) AS billed,
                COALESCE(SUM(paid_amount), 0) AS recovered,
                COALESCE(SUM(CASE WHEN ${OPEN_AR_SQL} THEN billed_amount - paid_amount ELSE 0 END), 0) AS open_ar
           FROM claims WHERE ${where}`,
        params
      );
      const r = rows[0];
      return {
        claim_count: r.claim_count,
        billed: Number(r.billed),
        recovered: Number(r.recovered),
        open_ar: Number(r.open_ar),
      };
    }
    const summary = [];
    for (const loc of locs) {
      summary.push({
        location_id: loc.id,
        location_name: loc.name,
        is_primary: loc.is_primary,
        ...(await aggregate(loc.id)),
      });
    }
    // Claims with no location yet belong to the main location.
    const unassigned = await aggregate(null);
    if (unassigned.claim_count > 0 || locs.length === 0) {
      summary.push({
        location_id: null,
        location_name: 'Main location (unassigned)',
        is_primary: locs.length === 0,
        ...unassigned,
      });
    }
    res.json({ ok: true, summary });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    res.json({ ok: true, location: cleanLocation(await loadLocation(req)) });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------- update

router.patch('/:id', requireWrite, requireClinicOwner, async (req, res, next) => {
  try {
    const location = await loadLocation(req);
    if (req.body.name !== undefined && !String(req.body.name).trim()) {
      throw new ApiError(400, 'A location name is required (e.g. "Downtown Clinic").');
    }
    const updated = await applyMerge(
      query, 'locations', location,
      ['name', 'city', 'state', 'timezone'],
      req.body
    );
    // Setting a location primary clears the flag on the clinic's others.
    if (req.body.is_primary === true && !updated.is_primary) {
      await query('UPDATE locations SET is_primary = TRUE, updated_at = now() WHERE id = $1', [updated.id]);
      await clearOtherPrimaries(req.clinic.id, updated.id);
      updated.is_primary = true;
    }
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity: 'location', entityId: updated.id, action: 'update', detail: { changed: Object.keys(req.body) } });
    res.json({ ok: true, location: cleanLocation(updated) });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------- delete

router.delete('/:id', requireWrite, requireClinicOwner, async (req, res, next) => {
  try {
    const location = await loadLocation(req);
    if (location.is_primary) {
      throw new ApiError(
        409,
        'The primary location cannot be deleted — set another location as primary first. Patients, claims and authorizations at this location keep working as unassigned (main location) records.'
      );
    }
    await query('DELETE FROM locations WHERE id = $1', [location.id]);
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity: 'location', entityId: location.id, action: 'delete', detail: { name: location.name } });
    res.json({ ok: true, deleted: true });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------- assign
//
// POST /assign { entity: 'patient'|'claim'|'authorization', id, location_id }
// Sets (or clears, with location_id null) the location on one record
// without editing the patients / billing routes. Clinic-scoped + audited.

const ASSIGNABLE = {
  patient: 'patients',
  claim: 'claims',
  authorization: 'authorizations',
};

router.post('/assign', requireWrite, async (req, res, next) => {
  try {
    const entity = req.body.entity;
    const table = ASSIGNABLE[entity];
    if (!table) throw new ApiError(400, "Entity must be 'patient', 'claim' or 'authorization'.");
    const id = toInt(req.body.id, -1);
    if (id <= 0) throw new ApiError(400, 'A record id is required.');
    let locationId = null;
    if (req.body.location_id !== null && req.body.location_id !== undefined) {
      locationId = toInt(req.body.location_id, -1);
      if (locationId <= 0) throw new ApiError(400, 'location_id must be a location id, or null to clear it.');
      const loc = await query('SELECT id FROM locations WHERE id = $1 AND clinic_id = $2', [locationId, req.clinic.id]);
      if (loc.rows.length === 0) throw new ApiError(404, 'Location not found in this clinic.');
    }
    const { rows } = await query(
      `UPDATE ${table} SET location_id = $1, updated_at = now()
        WHERE id = $2 AND clinic_id = $3 RETURNING *`,
      [locationId, id, req.clinic.id]
    );
    if (rows.length === 0) throw new ApiError(404, `${entity === 'authorization' ? 'Authorization' : entity === 'claim' ? 'Claim' : 'Patient'} not found in this clinic.`);
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity, entityId: id, action: 'assign-location', detail: { location_id: locationId } });
    res.json({ ok: true, entity, id, location_id: locationId });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
