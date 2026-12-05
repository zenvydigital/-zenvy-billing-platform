'use strict';

/**
 * One-Click AI Appeal PDF (Pass 20).
 *
 *   POST /api/clinics/:clinicId/claims/:claimId/appeal-pdf (write role)
 *        — a 1-page PDF appeal letter for a DENIED claim, downloaded
 *          as a file. The letter is saved as an appeal_draft too
 *          (template 'appeal-pdf'), so the biller can edit/file it
 *          from the Denials tab afterwards.
 *
 * Only a denied claim can be appealed (anything else is a plain
 * 400). The PDF never fails because the AI is down — the template
 * letter stands on its own when Gemini is unavailable.
 */

const express = require('express');
const { query } = require('../db');
const { requireAuth, requireWrite, loadClinic, requireActiveSubscription } = require('../middleware');
const { generateAppealPdf } = require('../appeal-pdf');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

router.post('/claims/:claimId/appeal-pdf', requireWrite, async (req, res, next) => {
  try {
    const result = await generateAppealPdf(query, req.clinic, Number(req.params.claimId), req.user);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    res.setHeader('X-Appeal-Draft-Id', String(result.draft.id));
    res.setHeader('X-Appeal-AI-Paragraph', result.aiParagraph ? 'yes' : 'no');
    res.send(result.pdf);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
