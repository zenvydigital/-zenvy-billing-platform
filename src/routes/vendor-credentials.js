'use strict';

/**
 * Per-clinic vendor credentials (Pass 7 / workstream B.8).
 *
 * Mounted by the coordinator at:
 *   /api/clinics/:clinicId/vendor-credentials
 * (mount BEFORE the /api 404 handler in src/app.js, next to the other
 * /api/clinics/:clinicId mounts).
 *
 *   GET    / — clinic owner only. Lists this clinic's stored credentials
 *          as metadata ONLY: id, vendor, vendorLabel, name, hasValue,
 *          createdAt. NO endpoint ever returns a credential value.
 *   POST   / { vendor, name, value } — clinic owner only, audited.
 *          Stores (or replaces) one credential for this clinic. The
 *          value is ENCRYPTED at rest (AES-256-GCM, key from
 *          CREDENTIALS_ENCRYPTION_KEY) and is never returned. Without
 *          a configured key the endpoint answers 503 and stores nothing.
 *   DELETE /:id — clinic owner only, audited. Deletes one credential.
 *
 * Clinic scoping: loadClinic confines every call to the caller's own
 * clinic (platform owners may access any clinic). A credential id from
 * another clinic simply does not exist for this caller (404).
 *
 * These credentials do NOT turn any connection live — setConnectionMode
 * still refuses 'live' for every vendor until the real vendor account,
 * credentials and approvals exist (see src/integrations.js).
 */

const express = require('express');
const { query } = require('../db');
const { ApiError } = require('../util');
const { requireAuth, requireClinicOwner, loadClinic } = require('../middleware');
const { audit } = require('../audit');
const { VENDORS } = require('../integrations');
const { encryptCredential, isEncryptionConfigured } = require('../crypto-credentials');
const { getClientIp } = require('../security');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireClinicOwner);

/** Metadata-only view of a stored credential — the value never leaves the server. */
function publicCredential(row) {
  return {
    id: row.id,
    vendor: row.vendor,
    vendorLabel: VENDORS[row.vendor] ? VENDORS[row.vendor].label : row.vendor,
    name: row.name,
    hasValue: true,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

/** List this clinic's stored credentials (metadata only, never values). */
router.get('/', async (req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT id, clinic_id, vendor, name, created_at FROM clinic_vendor_credentials WHERE clinic_id = $1 ORDER BY vendor, name',
      [req.clinic.id]
    );
    res.json({ ok: true, clinicId: req.clinic.id, credentials: rows.map(publicCredential) });
  } catch (err) {
    next(err);
  }
});

/**
 * Store a credential (write-only). Same (clinic, vendor, name) twice
 * replaces the stored value — rotating a key re-uses the same name.
 * The value is ENCRYPTED at rest (AES-256-GCM, key from
 * CREDENTIALS_ENCRYPTION_KEY) before it is stored, exactly like the
 * self-service connections route — plaintext is never a fallback.
 * Without a configured key the endpoint answers 503 and stores nothing.
 * The response carries metadata only; the value is never echoed back.
 */
router.post('/', async (req, res, next) => {
  try {
    const vendor = String(req.body.vendor || '').trim();
    const name = String(req.body.name || '').trim();
    const value = req.body.value;
    if (!VENDORS[vendor]) throw new ApiError(400, 'Unknown vendor — use one of the 10 vendors listed on the Integrations page.');
    if (!name) throw new ApiError(400, 'A credential name is required (e.g. "API key").');
    if (name.length > 100) throw new ApiError(400, 'Credential name must be 100 characters or fewer.');
    if (typeof value !== 'string' || !value.trim()) throw new ApiError(400, 'A credential value is required.');
    if (value.length > 4000) throw new ApiError(400, 'Credential value is too long (4000 characters maximum).');
    if (!isEncryptionConfigured()) {
      throw new ApiError(503, 'Credential encryption is not configured — ask the Zenvy owner to set CREDENTIALS_ENCRYPTION_KEY before saving credentials.');
    }
    const stored = encryptCredential(value);

    // One row per (clinic, vendor, name): replace on re-store.
    const existing = await query(
      'SELECT id FROM clinic_vendor_credentials WHERE clinic_id = $1 AND vendor = $2 AND name = $3',
      [req.clinic.id, vendor, name]
    );
    let row;
    let action;
    if (existing.rows.length > 0) {
      const updated = await query(
        'UPDATE clinic_vendor_credentials SET value = $1 WHERE id = $2 RETURNING id, clinic_id, vendor, name, created_at',
        [stored, existing.rows[0].id]
      );
      row = updated.rows[0];
      action = 'update';
    } else {
      const inserted = await query(
        'INSERT INTO clinic_vendor_credentials (clinic_id, vendor, name, value) VALUES ($1, $2, $3, $4) RETURNING id, clinic_id, vendor, name, created_at',
        [req.clinic.id, vendor, name, stored]
      );
      row = inserted.rows[0];
      action = 'create';
    }
    // Audit records vendor + name ONLY — never the credential value.
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'vendor_credential', entityId: row.id, action,
      detail: { vendor, name },
    });
    res.status(201).json({ ok: true, credential: publicCredential(row) });
  } catch (err) {
    next(err);
  }
});

/** Delete one credential (clinic-scoped: another clinic's id is a 404). */
router.delete('/:id', async (req, res, next) => {
  try {
    const { rows } = await query(
      'DELETE FROM clinic_vendor_credentials WHERE id = $1 AND clinic_id = $2 RETURNING id, vendor, name',
      [req.params.id, req.clinic.id]
    );
    if (rows.length === 0) throw new ApiError(404, 'Credential not found.');
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'vendor_credential', entityId: rows[0].id, action: 'delete',
      detail: { vendor: rows[0].vendor, name: rows[0].name },
    });
    res.json({ ok: true, deleted: rows[0].id });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
