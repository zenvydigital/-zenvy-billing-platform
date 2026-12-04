'use strict';

/**
 * Underpayment detection routes (Pass 12, catalog #39).
 *
 *   GET /api/clinics/:clinicId/underpayments
 *
 * Returns { underpaid: [...], noRate: [...], totals: { underpaidCount,
 * totalShortfall } } — see src/underpayments.js for the rules. Read-only:
 * any clinic role may view it; clinic scoping and the subscription gate
 * come from the shared router middleware, exactly like the rest of the
 * app (403 on any other clinic).
 */

const express = require('express');
const { query } = require('../db');
const { requireAuth, loadClinic, requireActiveSubscription } = require('../middleware');
const { findUnderpayments } = require('../underpayments');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

router.get('/underpayments', async (req, res, next) => {
  try {
    const result = await findUnderpayments(query, req.clinic.id);
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
