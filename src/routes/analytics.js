'use strict';

/**
 * Payer performance analytics — READ ONLY.
 *
 * Computed from real claim / payment / denial rows for one clinic.
 * Nothing here is invented: with no claims a clinic gets zeros plus a
 * "Not enough data yet" note, never fake figures.
 *
 * Where "payer" comes from:
 *   Claims have NO payer column. The payer lives on the patient
 *   (patients.payer), so per-payer figures join claims -> patients.
 *   A claim whose patient has no payer recorded is grouped under
 *   "Unknown payer" — a label, not an invented number.
 *
 * Definitions (also in NOTES-analytics.md):
 *   - "Denied" = claim status 'denied'. Denial rate = denied / total.
 *   - "Recovered" = SUM(paid_amount) on the clinic's claims.
 *   - "Paid claim" for days-to-pay = claim status 'paid'.
 *   - Average days to pay is APPROXIMATE: updated_at minus
 *     date_of_service, because the platform stores no separate
 *     payment-received date. A claim edited after payment moves the
 *     figure. The response says this plainly in `daysToPayNote`.
 *   - Denial "reasons" come from the denials table (one row per denial
 *     record); a claim can have zero or several denial rows, so the
 *     denial-row total can differ from the denied-claim count. The
 *     reason rate is a row's share of ALL denial rows in the clinic.
 *
 * All queries are scoped to req.clinic.id (loadClinic) and the router
 * requires a signed-in user (requireAuth). No mutations, so no audit
 * entries are written — reads only.
 *
 * Mounted by the coordinator under /api/clinics/:clinicId:
 *   GET /analytics/payers   — per payer
 *   GET /analytics/cpt      — denial rate by CPT code
 *   GET /analytics/reasons  — denial counts + rates by denial code/reason
 *   GET /analytics/summary  — all three sections plus overall totals
 *   GET /analytics/revenue  — recovered revenue by month, last 6 months
 *     (Pass 13: feeds the dashboard revenue chart; paid + partial claims
 *     only, grouped by UTC month of updated_at, months with no payments
 *     are 0 — never an invented figure)
 */

const express = require('express');
const { query } = require('../db');
const { requireAuth, loadClinic, requireActiveSubscription } = require('../middleware');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

const UNKNOWN_PAYER = 'Unknown payer';
const EMPTY_NOTE = 'Not enough data yet — add claims to this clinic and payer performance will appear here. Nothing is shown until there are real claims to measure.';
const DAYS_TO_PAY_NOTE = 'Average days to pay is approximate: it is measured from the date of service to the claim\u2019s last update (updated_at), because the platform does not store a separate payment-received date. A claim edited after payment can shift the figure.';

function round(n, places) {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

/** Denial rate as a 0–1 decimal (e.g. 0.25 = 25%), 0 when there is nothing to divide. */
function denialRate(denied, total) {
  return total > 0 ? round(denied / total, 4) : 0;
}

function moneySum(rows, field) {
  return round(rows.reduce((sum, r) => sum + (Number(r[field]) || 0), 0), 2);
}

/**
 * Mean days from date_of_service to updated_at across paid claims.
 * Returns null when there are no paid claims — never a made-up number.
 */
function avgDaysToPay(paidRows) {
  if (paidRows.length === 0) return null;
  const total = paidRows.reduce((sum, c) => {
    const days = (new Date(c.updated_at).getTime() - new Date(c.date_of_service).getTime()) / 86400000;
    return sum + days;
  }, 0);
  return round(total / paidRows.length, 1);
}

function payerLabel(row) {
  const p = typeof row.payer === 'string' ? row.payer.trim() : '';
  return p || UNKNOWN_PAYER;
}

/**
 * One pass over the clinic's real claims + denial rows, producing every
 * section. Plain SELECTs + JS aggregation (keeps the SQL pg-mem-safe).
 */
async function computeAnalytics(clinicId) {
  const { rows: claims } = await query(
    `SELECT c.id, c.status, c.cpt_code, c.date_of_service, c.billed_amount,
            c.paid_amount, c.updated_at, p.payer AS payer
       FROM claims c
       LEFT JOIN patients p ON p.id = c.patient_id
      WHERE c.clinic_id = $1
      ORDER BY c.id`,
    [clinicId]
  );
  const { rows: denials } = await query(
    `SELECT d.id, d.denial_code, d.reason, c.cpt_code, p.payer AS payer
       FROM denials d
       JOIN claims c ON c.id = d.claim_id
       LEFT JOIN patients p ON p.id = c.patient_id
      WHERE d.clinic_id = $1
      ORDER BY d.id`,
    [clinicId]
  );

  const denied = claims.filter((c) => c.status === 'denied');
  const paid = claims.filter((c) => c.status === 'paid');
  const overall = {
    totalClaims: claims.length,
    deniedClaims: denied.length,
    denialRate: denialRate(denied.length, claims.length),
    totalBilled: moneySum(claims, 'billed_amount'),
    totalRecovered: moneySum(claims, 'paid_amount'),
    paidClaims: paid.length,
    averageDaysToPay: avgDaysToPay(paid),
    totalDenials: denials.length,
  };

  const byPayer = new Map();
  for (const c of claims) {
    const key = payerLabel(c);
    if (!byPayer.has(key)) byPayer.set(key, []);
    byPayer.get(key).push(c);
  }
  const payers = [...byPayer.entries()]
    .map(([payer, rows]) => {
      const d = rows.filter((c) => c.status === 'denied');
      const p = rows.filter((c) => c.status === 'paid');
      return {
        payer,
        totalClaims: rows.length,
        deniedClaims: d.length,
        denialRate: denialRate(d.length, rows.length),
        totalBilled: moneySum(rows, 'billed_amount'),
        totalRecovered: moneySum(rows, 'paid_amount'),
        paidClaims: p.length,
        averageDaysToPay: avgDaysToPay(p),
      };
    })
    .sort((a, b) => b.totalClaims - a.totalClaims || a.payer.localeCompare(b.payer));

  const byCpt = new Map();
  for (const c of claims) {
    if (!byCpt.has(c.cpt_code)) byCpt.set(c.cpt_code, []);
    byCpt.get(c.cpt_code).push(c);
  }
  const cpt = [...byCpt.entries()]
    .map(([cptCode, rows]) => {
      const d = rows.filter((c) => c.status === 'denied');
      return {
        cptCode,
        totalClaims: rows.length,
        deniedClaims: d.length,
        denialRate: denialRate(d.length, rows.length),
      };
    })
    .sort((a, b) => b.totalClaims - a.totalClaims || a.cptCode.localeCompare(b.cptCode));

  const byReason = new Map();
  for (const d of denials) {
    const key = `${d.denial_code || ''}|||${d.reason || ''}`;
    if (!byReason.has(key)) {
      byReason.set(key, { denialCode: d.denial_code || null, reason: d.reason || null, count: 0 });
    }
    byReason.get(key).count += 1;
  }
  const reasons = [...byReason.values()]
    .map((r) => ({
      ...r,
      // Share of ALL denial rows in the clinic (not of claims).
      rate: denials.length > 0 ? round(r.count / denials.length, 4) : 0,
    }))
    .sort((a, b) => b.count - a.count || String(a.denialCode).localeCompare(String(b.denialCode)));

  return { overall, payers, cpt, reasons };
}

function envelope(req, data) {
  return {
    ok: true,
    clinicId: req.clinic.id,
    hasData: data.overall.totalClaims > 0,
    note: data.overall.totalClaims > 0 ? null : EMPTY_NOTE,
  };
}

router.get('/analytics/payers', async (req, res, next) => {
  try {
    const data = await computeAnalytics(req.clinic.id);
    res.json({ ...envelope(req, data), daysToPayNote: DAYS_TO_PAY_NOTE, payers: data.payers });
  } catch (err) {
    next(err);
  }
});

router.get('/analytics/cpt', async (req, res, next) => {
  try {
    const data = await computeAnalytics(req.clinic.id);
    res.json({ ...envelope(req, data), cpt: data.cpt });
  } catch (err) {
    next(err);
  }
});

router.get('/analytics/reasons', async (req, res, next) => {
  try {
    const data = await computeAnalytics(req.clinic.id);
    res.json({
      ...envelope(req, data),
      totalDenials: data.overall.totalDenials,
      reasons: data.reasons,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/analytics/summary', async (req, res, next) => {
  try {
    const data = await computeAnalytics(req.clinic.id);
    res.json({
      ...envelope(req, data),
      daysToPayNote: DAYS_TO_PAY_NOTE,
      overall: data.overall,
      payers: data.payers,
      cpt: data.cpt,
      reasons: data.reasons,
    });
  } catch (err) {
    next(err);
  }
});

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Revenue by month — last 6 calendar months including the current month
 * (UTC, same month definition the dashboard uses: monthStart = UTC first
 * of the current month). Only claims with status 'paid' or 'partial'
 * count, grouped by the UTC month of updated_at; months with no payments
 * are 0. Bucketing is done in JS from a plain SELECT (no SQL date
 * functions — pg-mem gaps), oldest month first.
 */
router.get('/analytics/revenue', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT updated_at, paid_amount FROM claims
        WHERE clinic_id = $1 AND status IN ('paid', 'partial')`,
      [req.clinic.id]
    );
    const now = new Date();
    const months = [];
    for (let i = 5; i >= 0; i -= 1) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      months.push({ month: key, label: MONTH_LABELS[d.getUTCMonth()], total: 0 });
    }
    const byMonth = new Map(months.map((m) => [m.month, m]));
    for (const r of rows) {
      const d = new Date(r.updated_at);
      if (Number.isNaN(d.getTime())) continue;
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const bucket = byMonth.get(key);
      if (bucket) bucket.total += Number(r.paid_amount) || 0;
    }
    for (const m of months) m.total = round(m.total, 2);
    const total = round(months.reduce((sum, m) => sum + m.total, 0), 2);
    res.json({ ok: true, revenue: { months, total } });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
