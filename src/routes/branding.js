'use strict';

/**
 * Clinic branding / white-label.
 *
 *   GET    /api/clinics/:clinicId/branding        — the clinic's own branding
 *   PATCH  /api/clinics/:clinicId/branding        — clinic owner only, audited
 *   POST   /api/clinics/:clinicId/branding/logo   — clinic owner only, audited
 *   DELETE /api/clinics/:clinicId/branding/logo   — clinic owner only, audited
 *   POST   /api/clinics/:clinicId/branding/cover  — clinic owner only, audited
 *   DELETE /api/clinics/:clinicId/branding/cover  — clinic owner only, audited
 *
 * Branding shape (every read/write returns it under `branding`):
 *   { name, tagline, accentColor, hasLogo, logoDataUrl,
 *     themePreset, themeSidebar, themeAccent, themeMode,
 *     hasCover, coverDataUrl, theme, themes }
 *
 * Clinic-scoped (loadClinic): a clinic user only ever sees or changes
 * their own clinic's branding — clinic B can never read or change
 * clinic A's branding, logo or cover included. The Zenvy platform owner
 * (clinic_id NULL) may read/change any clinic's branding, like every
 * other clinic setting.
 *
 * PATCH: name is required and non-empty (it is the clinic's display
 * name, also stored in clinics.name); tagline is at most 120 chars;
 * accentColor must be a 6-digit hex colour (#rrggbb). tagline /
 * accentColor may be sent as null to clear them. Omitted fields keep
 * their stored value (merge, never blank).
 *
 * Theme (Pass 14 — Google colours): themePreset must be 'light'
 * (Google Day) or 'dark' (Google Night); there are no other presets.
 * themeSidebar / themeAccent / themeMode are still accepted and stored
 * (the columns are kept, nullable) but no longer used by the theme
 * system — the Custom/manual preset was removed with the old presets.
 *
 * Logo upload: JSON { logoDataUrl } — a PNG or JPEG data URL only,
 * decoded size at most 500KB. Cover upload: JSON { coverDataUrl } —
 * a PNG or JPEG data URL only, decoded size at most 1MB. Both the
 * data-URL prefix AND the image magic bytes are checked (PNG 89 50 4E
 * 47, JPEG FF D8 FF), so a renamed file or a fake prefix is rejected.
 * Logo and cover are stored as data URLs in clinics.logo_data /
 * clinics.cover_data (not files on disk): the app runs on Vercel
 * serverless where the filesystem is ephemeral — a DB-stored image
 * survives deploys.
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
const { getClientIp } = require('../security');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic);

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const MAX_TAGLINE = 120;
const MAX_LOGO_BYTES = 500 * 1024; // 500KB decoded
const MAX_COVER_BYTES = 1024 * 1024; // 1MB decoded
const IMAGE_PREFIX = /^data:image\/(png|jpeg);base64,/;

const THEME_PRESETS = ['light', 'dark'];
const THEME_MODES = ['light', 'dark'];

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

function magicMatches(buf, magic) {
  if (buf.length < magic.length) return false;
  return magic.every((b, i) => buf[i] === b);
}

function formatBytes(n) {
  return n >= 1024 * 1024 ? `${Math.round(n / (1024 * 1024))}MB` : `${Math.round(n / 1024)}KB`;
}

/**
 * Validate an image data URL. Returns the decoded Buffer on success;
 * throws a plain 400 ApiError otherwise. Checks, in order: it is a
 * string, the prefix names PNG or JPEG, the base64 payload decodes,
 * the decoded size is within maxBytes, and the magic bytes match the
 * declared type. `label` ('Logo' / 'Cover photo') is used in messages.
 */
function decodeImage(dataUrl, maxBytes, label) {
  if (typeof dataUrl !== 'string' || !dataUrl) {
    throw new ApiError(400, `A ${label.toLowerCase()} image is required — upload a PNG or JPEG file.`);
  }
  const m = IMAGE_PREFIX.exec(dataUrl);
  if (!m) {
    throw new ApiError(400, `${label} must be a PNG or JPEG image (data URL).`);
  }
  const type = m[1]; // 'png' | 'jpeg'
  const b64 = dataUrl.slice(m[0].length);
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new ApiError(400, `${label} image data is not valid base64.`);
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0) {
    throw new ApiError(400, `${label} image is empty.`);
  }
  if (buf.length > maxBytes) {
    throw new ApiError(400, `${label} must be ${formatBytes(maxBytes)} or smaller — please use a smaller image.`);
  }
  const magic = type === 'png' ? PNG_MAGIC : JPEG_MAGIC;
  if (!magicMatches(buf, magic)) {
    throw new ApiError(400, `${label} file does not look like a real PNG or JPEG image — please upload a real image file.`);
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
  // Theme (Pass 14 — Google colours: 'light' / 'dark' only). Omitted
  // fields keep their stored value; null clears a custom colour / mode.
  // themeSidebar / themeAccent / themeMode are stored but unused now
  // that the Custom preset is gone.
  let themePreset = body.themePreset;
  if (themePreset !== undefined && themePreset !== null) {
    if (typeof themePreset !== 'string' || !THEME_PRESETS.includes(themePreset.trim())) {
      throw new ApiError(400, "Theme must be 'light' or 'dark'.");
    }
    themePreset = themePreset.trim();
  }
  let themeSidebar = body.themeSidebar;
  if (themeSidebar !== undefined && themeSidebar !== null) {
    if (typeof themeSidebar !== 'string' || !HEX_COLOR.test(themeSidebar.trim())) {
      throw new ApiError(400, 'Theme sidebar colour must be a 6-digit hex colour, e.g. #1a73e8.');
    }
    themeSidebar = themeSidebar.trim();
  }
  let themeAccent = body.themeAccent;
  if (themeAccent !== undefined && themeAccent !== null) {
    if (typeof themeAccent !== 'string' || !HEX_COLOR.test(themeAccent.trim())) {
      throw new ApiError(400, 'Theme accent colour must be a 6-digit hex colour, e.g. #8ab4f8.');
    }
    themeAccent = themeAccent.trim();
  }
  let themeMode = body.themeMode;
  if (themeMode !== undefined && themeMode !== null) {
    if (typeof themeMode !== 'string' || !THEME_MODES.includes(themeMode.trim())) {
      throw new ApiError(400, "Theme mode must be 'light' or 'dark'.");
    }
    themeMode = themeMode.trim();
  }
  return { name, tagline, accentColor, themePreset, themeSidebar, themeAccent, themeMode };
}

/** The clinic's own branding only — never another clinic's. */
router.get('/', (req, res) => {
  res.json({ ok: true, branding: brandingFor(req.clinic) });
});

/** Update name / tagline / accent colour / theme — clinic owner only, audited. */
router.patch('/', requireClinicOwner, async (req, res, next) => {
  try {
    const { name, tagline, accentColor, themePreset, themeSidebar, themeAccent, themeMode } =
      validateBrandingPatch(req.body || {});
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
    if (themePreset !== undefined) {
      sets.push(`theme_preset = $${i}`);
      // theme_preset is NOT NULL: a null clears back to the default preset.
      params.push(themePreset === null ? 'light' : themePreset);
      i += 1;
    }
    if (themeSidebar !== undefined) {
      sets.push(`theme_sidebar = $${i}`);
      params.push(themeSidebar === null ? null : themeSidebar);
      i += 1;
    }
    if (themeAccent !== undefined) {
      sets.push(`theme_accent = $${i}`);
      params.push(themeAccent === null ? null : themeAccent);
      i += 1;
    }
    if (themeMode !== undefined) {
      sets.push(`theme_mode = $${i}`);
      params.push(themeMode === null ? null : themeMode);
      i += 1;
    }
    sets.push('updated_at = now()');
    const { rows } = await query(
      `UPDATE clinics SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
      params
    );
    const updated = rows[0];
    const detail = { changed: Object.keys(req.body || {}) };
    // Pass 14.1: record the new mode on a theme change so Recent
    // Activity can say "Theme changed to Dark / Light" instead of
    // the generic "Branding #<id> updated".
    if (themePreset !== undefined) detail.themePreset = themePreset === null ? 'light' : themePreset;
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user,
      clinicId: updated.id,
      entity: 'branding',
      entityId: updated.id,
      action: 'update',
      detail,
    });
    res.json({ ok: true, branding: brandingFor(updated) });
  } catch (err) {
    // Pass 14.1: live Supabase still has migration 021's CHECK
    // (theme_preset IN ('zenvy','purple','teal','dark','custom'))
    // until migration 024 runs — saving 'light' hits that CHECK and
    // Postgres raises 23514. Report it plainly as a 400 (the
    // database update is missing), not the generic 500. The code
    // check is the real-Postgres path; the message check is the
    // pg-mem path (its QueryError carries no code). Safe here: the
    // theme_preset CHECK is the only CHECK this UPDATE can hit.
    if (err && (err.code === '23514' || /check constraint/i.test(err.message || ''))) {
      next(new ApiError(400, 'That theme cannot be saved yet — the database still needs the update for the new Light / Dark themes. Please run the database update and try again.'));
      return;
    }
    next(err);
  }
});

/** Upload a logo — clinic owner only, audited. PNG/JPEG, max 500KB decoded. */
router.post('/logo', requireClinicOwner, async (req, res, next) => {
  try {
    const logoDataUrl = (req.body || {}).logoDataUrl;
    const logoBuf = decodeImage(logoDataUrl, MAX_LOGO_BYTES, 'Logo'); // throws a plain 400 on anything invalid
    const { rows } = await query(
      'UPDATE clinics SET logo_data = $2, updated_at = now() WHERE id = $1 RETURNING *',
      [req.clinic.id, logoDataUrl]
    );
    const updated = rows[0];
    await audit(query, {
      ip: getClientIp(req),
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
      ip: getClientIp(req),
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

/** Upload a cover photo — clinic owner only, audited. PNG/JPEG, max 1MB decoded. */
router.post('/cover', requireClinicOwner, async (req, res, next) => {
  try {
    const coverDataUrl = (req.body || {}).coverDataUrl;
    const coverBuf = decodeImage(coverDataUrl, MAX_COVER_BYTES, 'Cover photo'); // throws a plain 400 on anything invalid
    const { rows } = await query(
      'UPDATE clinics SET cover_data = $2, updated_at = now() WHERE id = $1 RETURNING *',
      [req.clinic.id, coverDataUrl]
    );
    const updated = rows[0];
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user,
      clinicId: updated.id,
      entity: 'branding',
      entityId: updated.id,
      action: 'cover-upload',
      detail: { bytes: coverBuf.length },
    });
    res.json({ ok: true, branding: brandingFor(updated) });
  } catch (err) {
    next(err);
  }
});

/** Remove the cover photo — clinic owner only, audited. */
router.delete('/cover', requireClinicOwner, async (req, res, next) => {
  try {
    const { rows } = await query(
      'UPDATE clinics SET cover_data = NULL, updated_at = now() WHERE id = $1 RETURNING *',
      [req.clinic.id]
    );
    const updated = rows[0];
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user,
      clinicId: updated.id,
      entity: 'branding',
      entityId: updated.id,
      action: 'cover-delete',
      detail: {},
    });
    res.json({ ok: true, deleted: true, branding: brandingFor(updated) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
