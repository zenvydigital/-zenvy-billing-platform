'use strict';

/**
 * CPT reference (Pass 20) — read-only.
 *
 *   GET /api/reference/cpt — all 8 ABA codes + the 3 modifiers.
 *
 * The data comes from the cpt_codes / cpt_modifiers tables when they
 * exist (migration 031), and falls back to the static mirror in
 * src/cpt.js when they do not — the endpoint never 500s on a
 * missing table. Any signed-in user may read it; it is reference
 * data, not clinic data, so it is not clinic-scoped.
 */

const express = require('express');
const { query } = require('../db');
const { requireAuth } = require('../middleware');
const { loadCptCodes, loadModifiers } = require('../cpt');

const router = express.Router();
router.use(requireAuth);

router.get('/cpt', async (req, res, next) => {
  try {
    const [codes, modifiers] = await Promise.all([loadCptCodes(query), loadModifiers(query)]);
    res.json({ ok: true, codes, modifiers });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
