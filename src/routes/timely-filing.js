'use strict';

/**
 * Timely filing deadline tracker route (Pass 12, catalog #64).
 *
 *   GET /api/clinics/:clinicId/timely-filing
 *
 * Clinic-scoped (403 on any other clinic) behind the subscription gate,
 * exactly like the billing routes. Read-only — every clinic role may
 * view it. Returns the clinic's open claims (draft, ready, submitted,
 * partial, denied) with each claim's filing deadline, days left and
 * urgency band, most urgent first, plus a count per band.
 */

const express = require('express');
const { query } = require('../db');
const { requireAuth, loadClinic, requireActiveSubscription } = require('../middleware');
const { getTimelyFiling } = require('../timely-filing');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

router.get('/timely-filing', async (req, res, next) => {
  try {
    const items = await getTimelyFiling(query, req.clinic.id);
    const counts = { ok: 0, 'due-soon': 0, urgent: 0, expiring: 0, expired: 0, filed: 0 };
    for (const item of items) {
      if (counts[item.band] !== undefined) counts[item.band] += 1;
    }
    const attention = counts['due-soon'] + counts.urgent + counts.expiring + counts.expired;
    res.json({ ok: true, items, counts, attention });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
