'use strict';

/**
 * Self-service clinic connections (Pass 7 extension, workstream B.8).
 *
 * Mounted by the coordinator at:
 *   /api/clinics/:clinicId/connections
 * (mount BEFORE the /api 404 handler in src/app.js, next to the other
 * /api/clinics/:clinicId mounts).
 *
 * The clinic connects its own systems itself — zero manual work from
 * Zenvy per clinic, and Zenvy staff never handle a clinic's vendor
 * passwords. There is no manual onboarding step anywhere in this flow.
 *
 *   GET    / — any member of the clinic. All 10 vendors with per-clinic
 *          status (VENDORS metadata + connection row + hasCredentials).
 *          NEVER returns a credential value.
 *   POST   /:vendor/credentials { fields: { ... } } — clinic owner only,
 *          audited. Saves/replaces the vendor credentials, encrypted
 *          with AES-256-GCM (src/crypto-credentials.js). Fail closed:
 *          without a valid CREDENTIALS_ENCRYPTION_KEY the route answers
 *          503 and NOTHING is stored — plaintext is never a fallback.
 *   POST   /:vendor/test — clinic owner only, audited. "Test connection":
 *          decrypts the stored credentials and validates their FORMAT
 *          for that vendor only. It NEVER calls a vendor API, NEVER
 *          syncs real data, and NEVER claims a vendor call succeeded
 *          when none happened. Records last_test_at + result + reason.
 *   PATCH  /:vendor { sync_enabled, sync_sessions, sync_authorizations,
 *          sync_claims, sync_era } — clinic owner only, audited.
 *   DELETE /:vendor — clinic owner only, audited. Removes the saved
 *          credentials and resets the vendor to not_connected.
 *
 * Status semantics (see connectionStatusFor in src/integrations.js):
 *   connected     = credentials saved + test passed + sync enabled.
 *   not_connected = no credentials saved, or test not passed yet, or
 *                   sync still off (statusReason says which).
 *   error         = the last connection test failed; statusReason is the
 *                   plain-language reason.
 * A 'connected' row is still in Simulation mode — no live vendor data
 * has been synced — until a live vendor connection is approved.
 * Live mode stays refused for every vendor (src/integrations.js).
 */

const express = require('express');
const { query } = require('../db');
const { ApiError } = require('../util');
const { requireAuth, requireClinicOwner, loadClinic } = require('../middleware');
const { audit } = require('../audit');
const { VENDORS, VENDOR_ORDER, SPLIT, connectionStatusFor } = require('../integrations');
const { isEncryptionConfigured, encryptCredential, decryptCredential } = require('../crypto-credentials');
const { getClientIp } = require('../security');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic);

const BANNER = 'Simulation mode — no live vendor data has been synced.';

/** The single encrypted credential blob row for (clinic, vendor). */
const CREDENTIAL_NAME = 'credentials';

/** One row per (clinic, vendor); created on first use. */
async function ensureConnection(q, clinicId, vendor) {
  await q(
    `INSERT INTO clinic_vendor_connections (clinic_id, vendor) VALUES ($1, $2)
     ON CONFLICT (clinic_id, vendor) DO NOTHING`,
    [clinicId, vendor]
  );
  const { rows } = await q(
    'SELECT * FROM clinic_vendor_connections WHERE clinic_id = $1 AND vendor = $2',
    [clinicId, vendor]
  );
  return rows[0];
}

/** The stored credential row for (clinic, vendor), or null. */
async function loadCredentialRow(q, clinicId, vendor) {
  const { rows } = await q(
    `SELECT id, vendor, name, value FROM clinic_vendor_credentials
      WHERE clinic_id = $1 AND vendor = $2 AND name = $3`,
    [clinicId, vendor, CREDENTIAL_NAME]
  );
  return rows.length > 0 ? rows[0] : null;
}

/** Re-derive the status from the row's facts and persist it. */
async function refreshStatus(q, row, hasCredentials) {
  const { status } = connectionStatusFor({
    hasCredentials,
    lastTestResult: row.last_test_result,
    lastTestError: row.last_test_error,
    syncEnabled: row.sync_enabled,
  });
  const { rows } = await q(
    `UPDATE clinic_vendor_connections SET status = $1, updated_at = now()
      WHERE id = $2 RETURNING *`,
    [status, row.id]
  );
  return rows[0];
}

/** Public shape — metadata only. A credential value never appears here. */
function publicConnection(row, hasCredentials) {
  const meta = VENDORS[row.vendor];
  const { status, reason } = connectionStatusFor({
    hasCredentials,
    lastTestResult: row.last_test_result,
    lastTestError: row.last_test_error,
    syncEnabled: row.sync_enabled,
  });
  return {
    vendor: row.vendor,
    label: meta.label,
    kind: meta.kind,
    what: meta.what,
    edi: meta.edi,
    authKind: meta.authKind,
    credentialFields: meta.credentialFields,
    syncIn: meta.syncIn,
    syncOut: meta.syncOut,
    steps: meta.steps,
    status,
    statusReason: reason,
    syncEnabled: row.sync_enabled,
    syncSessions: row.sync_sessions,
    syncAuthorizations: row.sync_authorizations,
    syncClaims: row.sync_claims,
    syncEra: row.sync_era,
    hasCredentials,
    lastTestAt: row.last_test_at ? new Date(row.last_test_at).toISOString() : null,
    lastTestResult: row.last_test_result,
    lastTestError: row.last_test_error,
  };
}

function requireVendor(req) {
  const vendor = String(req.params.vendor || '').trim();
  if (!VENDORS[vendor]) throw new ApiError(404, `Unknown vendor: ${vendor}.`);
  return vendor;
}

/**
 * Format-only validation of decrypted credential fields. This checks
 * that every field the vendor needs is present and shaped like a
 * credential — it does NOT call the vendor and does NOT prove the
 * credentials work. Minimum lengths are generic shape checks only
 * (a real key/secret is never 3 characters); no vendor-specific format
 * is assumed. The reason never echoes a credential value.
 */
function validateCredentialFormat(vendor, fields) {
  const meta = VENDORS[vendor];
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return { ok: false, error: `No credentials were saved for ${meta.label} — enter them and try again.` };
  }
  for (const f of meta.credentialFields) {
    const value = fields[f.key];
    if (typeof value !== 'string' || !value.trim()) {
      return { ok: false, error: `The ${f.label} for ${meta.label} is missing — enter it and try again.` };
    }
    const secretLike = /secret|token|password|api_key/.test(f.key);
    const minLength = secretLike ? 8 : 4;
    if (value.trim().length < minLength) {
      return {
        ok: false,
        error: `The ${f.label} for ${meta.label} looks too short to be a real credential (at least ${minLength} characters) — check it and try again.`,
      };
    }
  }
  return { ok: true, error: null };
}

/** List all 10 vendors with this clinic's per-vendor connection state. */
router.get('/', async (req, res, next) => {
  try {
    const { rows: credRows } = await query(
      `SELECT vendor FROM clinic_vendor_credentials
        WHERE clinic_id = $1 AND name = $2`,
      [req.clinic.id, CREDENTIAL_NAME]
    );
    const hasCreds = new Set(credRows.map((r) => r.vendor));
    const connections = [];
    for (const vendor of VENDOR_ORDER) {
      const row = await ensureConnection(query, req.clinic.id, vendor);
      connections.push(publicConnection(row, hasCreds.has(vendor)));
    }
    res.json({
      ok: true,
      clinicId: req.clinic.id,
      simulation: true,
      banner: BANNER,
      split: SPLIT,
      connections,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Save / replace credentials (clinic owner only, audited, encrypted).
 * Body: { fields: { api_key: "...", ... } } — one entry per field in
 * the vendor's credentialFields. Saving new credentials resets the old
 * test result: it was for the previous credentials.
 */
router.post('/:vendor/credentials', requireClinicOwner, async (req, res, next) => {
  try {
    const vendor = requireVendor(req);
    const meta = VENDORS[vendor];
    if (!isEncryptionConfigured()) {
      throw new ApiError(
        503,
        'Credential encryption is not configured — ask the Zenvy owner to set CREDENTIALS_ENCRYPTION_KEY before saving credentials. Nothing was saved.'
      );
    }
    const raw = req.body && typeof req.body.fields === 'object' && req.body.fields !== null
      ? req.body.fields
      : req.body || {};
    const allowed = new Set(meta.credentialFields.map((f) => f.key));
    const unknown = Object.keys(raw).filter((k) => !allowed.has(k));
    if (unknown.length > 0) {
      throw new ApiError(400, `Unknown credential field(s) for ${meta.label}: ${unknown.join(', ')}. Expected: ${[...allowed].join(', ')}.`);
    }
    const fields = {};
    for (const f of meta.credentialFields) {
      const value = raw[f.key];
      if (typeof value !== 'string' || !value.trim()) {
        throw new ApiError(400, `The ${f.label} for ${meta.label} is required.`);
      }
      if (value.length > 4000) throw new ApiError(400, `The ${f.label} for ${meta.label} is too long (4000 characters maximum).`);
      fields[f.key] = value.trim();
    }
    // Encrypt BEFORE any database write — plaintext never reaches a row.
    const blob = encryptCredential(JSON.stringify(fields));
    const existing = await loadCredentialRow(query, req.clinic.id, vendor);
    let credRow;
    if (existing) {
      const updated = await query(
        'UPDATE clinic_vendor_credentials SET value = $1 WHERE id = $2 RETURNING id',
        [blob, existing.id]
      );
      credRow = updated.rows[0];
    } else {
      const inserted = await query(
        `INSERT INTO clinic_vendor_credentials (clinic_id, vendor, name, value)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [req.clinic.id, vendor, CREDENTIAL_NAME, blob]
      );
      credRow = inserted.rows[0];
    }
    let row = await ensureConnection(query, req.clinic.id, vendor);
    const updated = await query(
      `UPDATE clinic_vendor_connections
          SET credential_id = $1, last_test_at = NULL, last_test_result = NULL,
              last_test_error = NULL, updated_at = now()
        WHERE id = $2 RETURNING *`,
      [credRow.id, row.id]
    );
    row = await refreshStatus(query, updated.rows[0], true);
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'clinic_vendor_connection', entityId: row.id,
      action: 'credentials-saved', detail: { vendor, fields: Object.keys(fields) },
    });
    res.status(201).json({ ok: true, connection: publicConnection(row, true) });
  } catch (err) {
    next(err);
  }
});

/**
 * "Test connection" (clinic owner only, audited). Decrypts the stored
 * credentials and validates their format for this vendor. No vendor API
 * is called, no data is synced, and the result never claims otherwise.
 */
router.post('/:vendor/test', requireClinicOwner, async (req, res, next) => {
  try {
    const vendor = requireVendor(req);
    const meta = VENDORS[vendor];
    let row = await ensureConnection(query, req.clinic.id, vendor);
    const credRow = await loadCredentialRow(query, req.clinic.id, vendor);
    if (!credRow) {
      throw new ApiError(409, `No credentials saved for ${meta.label} yet — save them first, then test the connection.`);
    }
    let fields = null;
    let failure = null;
    try {
      const decrypted = decryptCredential(credRow.value);
      fields = JSON.parse(decrypted);
    } catch {
      failure = 'The saved credentials could not be read — please save them again.';
    }
    if (!failure) {
      const check = validateCredentialFormat(vendor, fields);
      if (!check.ok) failure = check.error;
    }
    const passed = !failure;
    const updated = await query(
      `UPDATE clinic_vendor_connections
          SET last_test_at = now(), last_test_result = $1, last_test_error = $2, updated_at = now()
        WHERE id = $3 RETURNING *`,
      [passed ? 'passed' : 'failed', passed ? null : failure, row.id]
    );
    row = await refreshStatus(query, updated.rows[0], true);
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'clinic_vendor_connection', entityId: row.id,
      action: 'connection-test', detail: { vendor, result: passed ? 'passed' : 'failed', reason: passed ? null : failure },
    });
    res.json({
      ok: true,
      vendor,
      testResult: passed ? 'passed' : 'failed',
      status: row.status,
      reason: passed
        ? 'Format check passed — the credentials look right. No vendor API was called and no data was synced.'
        : failure,
      simulation: true,
      simulationNote: 'Format check only — no vendor API was called and no data was synced. A passed test means the credentials are shaped correctly, not that the vendor has accepted them.',
      connection: publicConnection(row, true),
    });
  } catch (err) {
    next(err);
  }
});

/** Sync toggles (clinic owner only, audited). Partial updates allowed. */
router.patch('/:vendor', requireClinicOwner, async (req, res, next) => {
  try {
    const vendor = requireVendor(req);
    const allowed = ['sync_enabled', 'sync_sessions', 'sync_authorizations', 'sync_claims', 'sync_era'];
    const sets = [];
    const params = [];
    let i = 1;
    for (const f of allowed) {
      if (req.body[f] !== undefined) {
        if (typeof req.body[f] !== 'boolean') {
          throw new ApiError(400, `${f} must be true or false.`);
        }
        sets.push(`${f} = $${i}`);
        params.push(req.body[f]);
        i += 1;
      }
    }
    if (sets.length === 0) {
      throw new ApiError(400, 'Nothing to update — send sync_enabled and/or sync_sessions, sync_authorizations, sync_claims, sync_era (true/false).');
    }
    let row = await ensureConnection(query, req.clinic.id, vendor);
    sets.push('updated_at = now()');
    params.push(row.id);
    const updated = await query(
      `UPDATE clinic_vendor_connections SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
      params
    );
    const credRow = await loadCredentialRow(query, req.clinic.id, vendor);
    row = await refreshStatus(query, updated.rows[0], !!credRow);
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'clinic_vendor_connection', entityId: row.id,
      action: 'update', detail: { vendor, changed: allowed.filter((f) => req.body[f] !== undefined) },
    });
    res.json({ ok: true, connection: publicConnection(row, !!credRow) });
  } catch (err) {
    next(err);
  }
});

/** Remove credentials + reset to not_connected (clinic owner only, audited). */
router.delete('/:vendor', requireClinicOwner, async (req, res, next) => {
  try {
    const vendor = requireVendor(req);
    let row = await ensureConnection(query, req.clinic.id, vendor);
    await query(
      `DELETE FROM clinic_vendor_credentials
        WHERE clinic_id = $1 AND vendor = $2 AND name = $3`,
      [req.clinic.id, vendor, CREDENTIAL_NAME]
    );
    const updated = await query(
      `UPDATE clinic_vendor_connections
          SET credential_id = NULL, status = 'not_connected', sync_enabled = FALSE,
              sync_sessions = FALSE, sync_authorizations = FALSE, sync_claims = FALSE,
              sync_era = FALSE, last_test_at = NULL, last_test_result = NULL,
              last_test_error = NULL, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [row.id]
    );
    row = updated.rows[0];
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'clinic_vendor_connection', entityId: row.id,
      action: 'delete', detail: { vendor },
    });
    res.json({ ok: true, vendor, status: 'not_connected', connection: publicConnection(row, false) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
