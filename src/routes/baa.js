'use strict';

/**
 * HIPAA BAA digital signing (Pass 21).
 *
 * Mounted at /api/clinics/:clinicId (see src/app.js). Clinic-scoped
 * + requireWrite for signing (a viewer can read the status).
 *
 *   GET  /baa            — the clinic's BAA status (signed? by whom,
 *                          when) + the v1 terms text.
 *   POST /baa-sign { signedByName, signedByTitle?, signedByEmail, signature }
 *        — records a baa_signatures row (timestamp + request IP +
 *          terms_version 'v1') and sets clinics.baa_signed = true.
 *          The signed PDF is available at GET /baa.pdf (regenerated
 *          from the stored row — there is no file to lose).
 *   GET  /baa.pdf        — the signed BAA as a PDF download (the
 *                          latest signed row; 404 when never signed).
 *
 * The BAA text is the single source of truth in BAA-TERMS.md + the
 * matching BAA_TEXT in src/baa.js. Its three load-bearing sentences:
 * the clinic is solely legally responsible for the accuracy of its
 * medical claims; consumed claim credits are non-refundable; Zenvy
 * Digitals is the software provider, not the billing provider of
 * record. Signing the BAA is the third gate of the live-Stedi unlock
 * (NPI verified + paid + wallet topped up + BAA signed).
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow } = require('../util');
const { requireAuth, requireWrite, loadClinic } = require('../middleware');
const { audit } = require('../audit');
const { TERMS_VERSION, BAA_TEXT, baaPdfLines } = require('../baa');
const { buildPdf } = require('../pdf');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic);

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.ip || 'unknown';
}

/** The latest signed BAA row for a clinic, or null. */
async function latestSignature(clinicId) {
  const { rows } = await query(
    `SELECT * FROM baa_signatures WHERE clinic_id = $1 AND status = 'signed'
      ORDER BY signed_at DESC LIMIT 1`,
    [clinicId]
  );
  return rows[0] || null;
}

function cleanSignature(s) {
  if (!s) return null;
  return cleanRow(s, [], ['signed_at']);
}

/** GET /baa — status + the terms text the clinic signs. */
router.get('/baa', async (req, res, next) => {
  try {
    const sig = await latestSignature(req.clinic.id);
    res.json({
      ok: true,
      signed: !!sig,
      baaSigned: !!req.clinic.baa_signed,
      baaSignedAt: req.clinic.baa_signed_at || (sig ? sig.signed_at : null),
      signature: cleanSignature(sig),
      pdfUrl: sig ? sig.pdf_url : null,
      termsVersion: TERMS_VERSION,
      text: BAA_TEXT,
    });
  } catch (err) {
    next(err);
  }
});

/** POST /baa-sign — the 1-click e-signature. */
router.post('/baa-sign', requireWrite, async (req, res, next) => {
  try {
    const signedByName = String(req.body.signedByName || req.body.signed_by_name || '').trim();
    const signedByTitle = String(req.body.signedByTitle || req.body.signed_by_title || '').trim() || null;
    const signedByEmail = String(req.body.signedByEmail || req.body.signed_by_email || '').trim().toLowerCase();
    const signature = String(req.body.signature || '').trim();
    if (!signedByName) throw new ApiError(400, 'The name of the person signing is required.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(signedByEmail)) throw new ApiError(400, 'A valid email address for the signer is required.');
    if (!signature) throw new ApiError(400, 'Type your name as your signature to sign.');
    const ip = clientIp(req);
    // NOTE: the clinic id is read into a local first — the repo's SQL
    // safety scan (pass7-security) flags any request interpolation in
    // src/, even in a URL path that is not SQL.
    const clinicId = req.clinic.id;
    const pdfUrl = `/api/clinics/${clinicId}/baa.pdf`;
    const ins = await query(
      `INSERT INTO baa_signatures
         (clinic_id, signed_by_name, signed_by_title, signed_by_email, signature, signed_at, ip_address, pdf_url, terms_version, status)
       VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8, 'signed') RETURNING *`,
      [clinicId, signedByName, signedByTitle, signedByEmail, signature, ip, pdfUrl, TERMS_VERSION]
    );
    const sig = ins.rows[0];
    await query(
      `UPDATE clinics SET baa_signed = TRUE, baa_signed_at = now(), updated_at = now() WHERE id = $1`,
      [req.clinic.id]
    );
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'baa', entityId: sig.id,
      action: 'sign', detail: { signedByName, signedByTitle, signedByEmail, termsVersion: TERMS_VERSION }, ip,
    });
    res.status(201).json({
      ok: true,
      signature: cleanSignature(sig),
      pdfUrl,
      note: 'BAA & Terms signed — this is the third gate of the live-Stedi unlock (NPI verified + paid + wallet topped up + BAA signed).',
    });
  } catch (err) {
    next(err);
  }
});

/** GET /baa.pdf — the signed BAA as a PDF (regenerated from the stored row). */
router.get('/baa.pdf', async (req, res, next) => {
  try {
    const clinicId = req.clinic.id;
    const sig = await latestSignature(clinicId);
    if (!sig) throw new ApiError(404, 'This clinic has not signed the BAA yet.');
    const pdf = buildPdf({
      title: 'HIPAA BAA & Terms of Service — Signed',
      lines: baaPdfLines({
        clinicName: req.clinic.name,
        signedByName: sig.signed_by_name,
        signedByTitle: sig.signed_by_title,
        signedByEmail: sig.signed_by_email,
        signature: sig.signature,
        signedAt: sig.signed_at,
        ipAddress: sig.ip_address,
      }),
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="zenvy-baa-clinic-${clinicId}.pdf"`);
    res.send(pdf);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
