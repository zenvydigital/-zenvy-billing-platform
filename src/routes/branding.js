'use strict';

/**
 * Clinic branding / white-label.
 *
 *   GET    /api/clinics/:clinicId/branding        — the clinic's own branding
 *   PATCH  /api/clinics/:clinicId/branding        — clinic owner only, audited
 *   POST   /api/clinics/:clinicId/branding/logo   — clinic owner only, audited
 *   DELETE /api/clinics/:clinicId/branding/logo   — clinic owner only, audited
 *
 * Branding shape (every read/write returns it under `branding`):
 *   { name, tagline, accentColor, hasLogo, logoDataUrl }
 *
 * Clinic-scoped (loadClinic): a clinic user only ever sees or changes
 * their own clinic's branding — clinic B can never read or change
 * clinic A's branding, logo included. The Zenvy platform owner
 * (clinic_id NULL) may read/change any clinic's branding, like every
 * other clinic setting.
 *
 * PATCH: name is required and non-empty (it is the clinic's display
 * name, also stored in clinics.name); tagline is at most 120 chars;
 * accentColor must be a 6-digit hex colour (#rrggbb). tagline /
 * accentColor may be sent as null to clear them. Omitted fields keep
 * their stored value (merge, never blank).
 *
 * Logo upload: JSON { logoDataUrl } — a PNG or JPEG data URL only,
 * decoded size at most 200KB. Both the data-URL prefix AND the image
 * magic bytes are checked (PNG 89 50 4E 47, JPEG FF D8 FF), so a
 * renamed file or a fake prefix is rejected. The logo is stored as a
 * data URL in clinics.logo_data (not a file on disk): the app runs on
 * Vercel serverless where the filesystem is ephemeral — a DB-stored
 * logo survives deploys.
 *
 * The login page keeps the Zenvy brand: pre-auth the app cannot know
 * which clinic is signing in, so per-clinic login branding is not
 * attempted. Wherever the clinic brand appears, a small
 * "Powered by Zenvy Digitals" footer line stays with it.
 *
 * Mounted by the coordinator at /api/clinics/:clinicId/branding
 * (see NOTES-branding.md).
 */

const express = require('express');
const { query } = require('../db');
const { ApiError } = require('../util');
const { requireAuth, requireClinicOwner, loadClinic } = require('../middleware');
const { audit } = require('../audit');
const { brandingFor } = require('../branding');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic);

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const MAX_TAGLINE = 120;
const MAX_LOGO_BYTES = 200 * 1024; // 200KB decoded
const LOGO_PREFIX = /^data:image\/(png|jpeg);base64,/;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

function magicMatches(buf, magic) {
  if (buf.length < magic.length) return false;
  return magic.every((b, i) => buf[i] === b);
}

/**
 * Validate a logo data URL. Returns the decoded Buffer on success;
 * throws a plain 400 ApiError otherwise. Checks, in order: it is a
 * string, the prefix names PNG or JPEG, the base64 payload decodes,
 * the decoded size is within 200KB, and the magic bytes match the
 * declared type.
 */
function decodeLogo(logoDataUrl) {
  if (typeof logoDataUrl !== 'string' || !logoDataUrl) {
    throw new ApiError(400, 'A logo image is required — upload a PNG or JPEG file.');
  }
  const m = LOGO_PREFIX.exec(logoDataUrl);
  if (!m) {
    throw new ApiError(400, 'Logo must be a PNG or JPEG image (data URL).');
  }
  const type = m[1]; // 'png' | 'jpeg'
  const b64 = logoDataUrl.slice(m[0].length);
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new ApiError(400, 'Logo image data is not valid base64.');
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0) {
    throw new ApiError(400, 'Logo image is empty.');
  }
  if (buf.length > MAX_LOGO_BYTES) {
    throw new ApiError(400, 'Logo must be 200KB or smaller — please use a smaller image.');
  }
  const magic = type === 'png' ? PNG_MAGIC : JPEG_MAGIC;
  if (!magicMatches(buf, magic)) {
    throw new ApiError(400, 'Logo file does not look like a real PNG or JPEG image — please upload a real image file.');
  }
  return buf;
}

function validateBrandingPatch(body) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) {
    throw new ApiError(400, 'Clinic name is required.');
  }
  let tagline = body.tagline;
  if (tagline !== undefined && tagline !== null) {
    if (typeof tagline !== 'string') {
      throw new ApiError(400, 'Tagline must be text.');
    }
    tagline = tagline.trim();
    if ([...tagline].length > MAX_TAGLINE) {
      throw new ApiError(400, 'Tagline must be 120 characters or fewer.');
    }
  }
  let accentColor = body.accentColor;
  if (accentColor !== undefined && accentColor !== null) {
    if (typeof accentColor !== 'string' || !HEX_COLOR.test(accentColor.trim())) {
      throw new ApiError(400, 'Accent colour must be a 6-digit hex colour, e.g. #1a73e8.');
    }
    accentColor = accentColor.trim();
  }
  return { name, tagline, accentColor };
}

/** The clinic's own branding only — never another clinic's. */
router.get('/', (req, res) => {
  res.json({ ok: true, branding: brandingFor(req.clinic) });
});

/** Update name / tagline / accent colour — clinic owner only, audited. */
router.patch('/', requireClinicOwner, async (req, res, next) => {
  try {
    const { name, tagline, accentColor } = validateBrandingPatch(req.body || {});
    const sets = ['name = $2'];
    const params = [req.clinic.id, name];
    let i = 3;
    if (tagline !== undefined) {
      sets.push(`tagline = $${i}`);
      params.push(tagline === null ? null : tagline);
      i += 1;
    }
    if (accentColor !== undefined) {
      sets.push(`accent_color = $${i}`);
      params.push(accentColor === null ? null : accentColor);
      i += 1;
    }
    sets.push('updated_at = now()');
    const { rows } = await query(
      `UPDATE clinics SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
      params
    );
    const updated = rows[0];
    await audit(query, {
      actor: req.user,
      clinicId: updated.id,
      entity: 'branding',
      entityId: updated.id,
      action: 'update',
      detail: { changed: Object.keys(req.body || {}) },
    });
    res.json({ ok: true, branding: brandingFor(updated) });
  } catch (err) {
    next(err);
  }
});

/** Upload a logo — clinic owner only, audited. PNG/JPEG, max 200KB decoded. */
router.post('/logo', requireClinicOwner, async (req, res, next) => {
  try {
    const logoDataUrl = (req.body || {}).logoDataUrl;
    const logoBuf = decodeLogo(logoDataUrl); // throws a plain 400 on anything invalid
    const { rows } = await query(
      'UPDATE clinics SET logo_data = $2, updated_at = now() WHERE id = $1 RETURNING *',
      [req.clinic.id, logoDataUrl]
    );
    const updated = rows[0];
    await audit(query, {
      actor: req.user,
      clinicId: updated.id,
      entity: 'branding',
      entityId: updated.id,
      action: 'logo-upload',
      detail: { bytes: logoBuf.length },
    });
    res.json({ ok: true, branding: brandingFor(updated) });
  } catch (err) {
    next(err);
  }
});

/** Remove the logo — clinic owner only, audited. */
router.delete('/logo', requireClinicOwner, async (req, res, next) => {
  try {
    const { rows } = await query(
      'UPDATE clinics SET logo_data = NULL, updated_at = now() WHERE id = $1 RETURNING *',
      [req.clinic.id]
    );
    const updated = rows[0];
    await audit(query, {
      actor: req.user,
      clinicId: updated.id,
      entity: 'branding',
      entityId: updated.id,
      action: 'logo-delete',
      detail: {},
    });
    res.json({ ok: true, deleted: true, branding: brandingFor(updated) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
