'use strict';

/**
 * Provider credentialing tracker (B.1).
 *
 *   GET    /api/clinics/:clinicId/credentials           — list, expiry soonest first
 *   POST   /api/clinics/:clinicId/credentials           — add a provider credential
 *   GET    /api/clinics/:clinicId/credentials/expiring  — 90/60/30-day bands + lapsed
 *   PATCH  /api/clinics/:clinicId/credentials/:id       — edit, or renew (new expiry_date)
 *   DELETE /api/clinics/:clinicId/credentials/:id       — remove
 *
 * Status is computed server-side from expiry_date (never stored):
 *   lapsed   — expiry_date has passed (days_left < 0)
 *   expiring — expires within 90 days (0 <= days_left <= 90)
 *   valid    — more than 90 days left
 *
 * Clinic-scoped (loadClinic): a clinic sees only its own providers.
 * Mutations need requireWrite (viewers are read-only). Every mutation is
 * audit-logged (entity 'provider'). The BAA gate does NOT apply here:
 * providers hold staff names and license numbers, never patient data.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow, applyMerge, daysUntil, isoDate } = require('../util');
const { requireAuth, requireWrite, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');
const { getClientIp } = require('../security');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

/** Days from today (UTC) until expiry, and the computed status. */
function credentialStatus(expiryDate) {
  const daysLeft = daysUntil(expiryDate);
  const status = daysLeft < 0 ? 'lapsed' : daysLeft <= 90 ? 'expiring' : 'valid';
  return { days_left: daysLeft, status };
}

function cleanProvider(p) {
  const row = cleanRow(p, [], ['expiry_date']);
  return { ...row, ...credentialStatus(row.expiry_date) };
}

function validateCredential(body, { requireAll }) {
  const name = body.name === undefined ? undefined : String(body.name).trim();
  if (requireAll && !name) {
    throw new ApiError(400, 'Provider name is required.');
  }
  if (name !== undefined && !name) {
    throw new ApiError(400, 'Provider name cannot be blank.');
  }
  const expiry = body.expiry_date === undefined ? undefined : String(body.expiry_date).trim();
  if (requireAll && !expiry) {
    throw new ApiError(400, 'Expiry date is required — every credential needs an expiry date to track.');
  }
  if (expiry !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || Number.isNaN(Date.parse(`${expiry}T00:00:00Z`))) {
      throw new ApiError(400, 'Expiry date must be a valid date (YYYY-MM-DD).');
    }
  }
  return { name, expiry };
}

async function loadProvider(req) {
  const { rows } = await query(
    'SELECT * FROM providers WHERE id = $1 AND clinic_id = $2',
    [req.params.id, req.clinic.id]
  );
  if (rows.length === 0) throw new ApiError(404, 'Provider credential not found.');
  return rows[0];
}

// ------------------------------------------------------------------- list

router.get('/credentials', async (req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT * FROM providers WHERE clinic_id = $1 ORDER BY expiry_date ASC, id ASC',
      [req.clinic.id]
    );
    res.json({ ok: true, credentials: rows.map(cleanProvider) });
  } catch (err) {
    next(err);
  }
});

// --------------------------------------------------------------- expiring
// Registered BEFORE /credentials/:id so 'expiring' is never read as an id.

router.get('/credentials/expiring', async (req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT * FROM providers WHERE clinic_id = $1 ORDER BY expiry_date ASC, id ASC',
      [req.clinic.id]
    );
    const all = rows.map(cleanProvider);
    // Bands are cumulative: within_30 is inside within_60 is inside within_90.
    const bands = {
      lapsed: all.filter((p) => p.status === 'lapsed'),
      within_30: all.filter((p) => p.days_left >= 0 && p.days_left <= 30),
      within_60: all.filter((p) => p.days_left >= 0 && p.days_left <= 60),
      within_90: all.filter((p) => p.days_left >= 0 && p.days_left <= 90),
    };
    res.json({
      ok: true,
      summary: {
        lapsed: bands.lapsed.length,
        within_30: bands.within_30.length,
        within_60: bands.within_60.length,
        within_90: bands.within_90.length,
        total: all.length,
      },
      bands,
    });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------- create

router.post('/credentials', requireWrite, async (req, res, next) => {
  try {
    const { name, expiry } = validateCredential(req.body, { requireAll: true });
    const ins = await query(
      `INSERT INTO providers (clinic_id, name, role, credential_number, payer, expiry_date, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        req.clinic.id,
        name,
        req.body.role ? String(req.body.role).trim() : null,
        req.body.credential_number ? String(req.body.credential_number).trim() : null,
        req.body.payer ? String(req.body.payer).trim() : null,
        expiry,
        req.body.notes ? String(req.body.notes).trim() : null,
      ]
    );
    const provider = ins.rows[0];
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'provider', entityId: provider.id,
      action: 'create', detail: { name: provider.name, role: provider.role, expiry_date: isoDate(provider.expiry_date) },
    });
    res.status(201).json({ ok: true, credential: cleanProvider(provider) });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------- edit / renew
// Renewal is an edit: PATCH with a new expiry_date. Partial updates merge
// with stored values — an omitted field is never blanked (applyMerge).

router.patch('/credentials/:id', requireWrite, async (req, res, next) => {
  try {
    const provider = await loadProvider(req);
    const { name, expiry } = validateCredential(req.body, { requireAll: false });
    const body = { ...req.body };
    if (name !== undefined) body.name = name;
    if (expiry !== undefined) body.expiry_date = expiry;
    for (const f of ['role', 'credential_number', 'payer', 'notes']) {
      if (body[f] !== undefined && body[f] !== null) body[f] = String(body[f]).trim();
    }
    const updated = await applyMerge(
      query, 'providers', provider,
      ['name', 'role', 'credential_number', 'payer', 'expiry_date', 'notes'],
      body
    );
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'provider', entityId: updated.id,
      action: 'update',
      detail: {
        changed: Object.keys(req.body),
        ...(expiry !== undefined ? { renewed_to: expiry } : {}),
      },
    });
    res.json({ ok: true, credential: cleanProvider(updated) });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------- delete

router.delete('/credentials/:id', requireWrite, async (req, res, next) => {
  try {
    const provider = await loadProvider(req);
    await query('DELETE FROM providers WHERE id = $1', [provider.id]);
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'provider', entityId: provider.id,
      action: 'delete', detail: { name: provider.name, role: provider.role },
    });
    res.json({ ok: true, deleted: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
