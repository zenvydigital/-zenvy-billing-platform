'use strict';

/**
 * Self-serve Free AR Audit routes (Pass 12, catalog #41).
 *
 * Clinic-scoped (mount at /api/clinics/:clinicId/ar-audit):
 *   POST /        — analyse an uploaded aging report
 *                   { csvText } or { rows: [...] } → { ok, report }
 *   GET  /live    — the same report from the clinic's own live data
 *                   (claims + denials + ERA) → { ok, report }
 *   Both are behind requireAuth + loadClinic + requireActiveSubscription
 *   (same gate as the agent and billing screens), clinic-scoped (403 on
 *   another clinic), and audited (entity 'ar_audit'). Uploading a report
 *   changes nothing in the clinic — it is analysed in memory and
 *   discarded — so viewers may run it too, like any other read.
 *
 * Public (mount at /api/public/ar-audit):
 *   POST /        — the same upload analysis, no login, for outreach
 *                   prospects. Ephemeral: NOTHING is stored, no audit
 *                   row (there is no clinic), no email is accepted and
 *                   no lookup is ever done — so the response can never
 *                   reveal whether an email or clinic exists. Rate
 *                   limited to 10/hour per IP (same in-memory pattern
 *                   as routes/public.js).
 *
 * The report never invents numbers: no recovery percentage, no
 * "recoverable $" figure — every figure is computed from the rows
 * supplied or stored (see src/ar-audit.js).
 */

const express = require('express');
const { query } = require('../db');
const { ApiError } = require('../util');
const { requireAuth, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');
const { parseCsv, analyzeAging, analyzeLiveData, MAX_ROWS } = require('../ar-audit');
const { getClientIp } = require('../security');

const MAX_CSV_BYTES = 1024 * 1024; // 1 MB of CSV text.

/** Accept { csvText } or { rows: [...] } and return raw row objects. */
function rowsFromBody(body) {
  if (body && typeof body.csvText === 'string') {
    if (!body.csvText.trim()) {
      throw new ApiError(400, 'Send csvText with your aging report, or rows as a JSON array.');
    }
    if (body.csvText.length > MAX_CSV_BYTES) {
      throw new ApiError(400, 'That file is too large — send at most 1 MB of CSV text.');
    }
    return parseCsv(body.csvText);
  }
  if (body && Array.isArray(body.rows)) return body.rows;
  throw new ApiError(400, 'Send csvText with your aging report, or rows as a JSON array.');
}

/* ------------------------------------------------------------------ */
/* Clinic-scoped routes.                                               */
/* ------------------------------------------------------------------ */

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

/** Analyse an uploaded aging report (CSV text or JSON rows). */
router.post('/', async (req, res, next) => {
  try {
    const rawRows = rowsFromBody(req.body);
    const report = analyzeAging(rawRows, 'upload');
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'ar_audit', entityId: null,
      action: 'upload',
      detail: {
        source: 'upload', rows_received: report.rowsReceived, rows_analyzed: report.rowsAnalyzed,
        bad_rows: report.badRows.count, total_ar: report.totalAr,
      },
    });
    res.json({ ok: true, report });
  } catch (err) {
    next(err);
  }
});

/** The same report from the clinic's own live claims/denials/ERA. */
router.get('/live', async (req, res, next) => {
  try {
    const report = await analyzeLiveData(query, req.clinic.id);
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'ar_audit', entityId: null,
      action: 'live',
      detail: {
        source: 'live', rows_analyzed: report.rowsAnalyzed,
        bad_rows: report.badRows.count, total_ar: report.totalAr,
        unmatched_era_lines: report.unmatchedEraLines,
      },
    });
    res.json({ ok: true, report });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ */
/* Public route (no login, ephemeral, rate-limited).                   */
/* ------------------------------------------------------------------ */

const publicRouter = express.Router();

const PUBLIC_LIMIT_MAX = 10; // 10 free audits per hour per IP.
const PUBLIC_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const attemptsByIp = new Map(); // ip -> [timestamps]

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.ip || 'unknown';
}

function publicRateLimited(ip) {
  const now = Date.now();
  const list = (attemptsByIp.get(ip) || []).filter((t) => now - t < PUBLIC_LIMIT_WINDOW_MS);
  if (list.length >= PUBLIC_LIMIT_MAX) return true;
  list.push(now);
  attemptsByIp.set(ip, list);
  return false;
}

publicRouter.post('/', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    if (publicRateLimited(ip)) {
      throw new ApiError(429, 'Too many free audits from this address — please try again in an hour.');
    }
    const rawRows = rowsFromBody(req.body);
    const report = analyzeAging(rawRows, 'upload');
    // Ephemeral by design: nothing is stored, no audit row, no lookup.
    res.json({
      ok: true,
      report,
      note: 'This report was computed from the file you just sent and nothing was saved. To run it on your live billing data, create a clinic account and use the AR Audit tab.',
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.publicRouter = publicRouter;
module.exports.MAX_ROWS = MAX_ROWS;
