'use strict';

/**
 * Clinics: CRUD + owner-only flags + dashboard / AR / reports / audit read.
 *
 * Flags (owner-only to change): baa_signed, alerts_enabled, alert_email.
 * A biller may update contact details only.
 * Only a Zenvy platform owner (clinic_id NULL) may create or delete clinics.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow, applyMerge, toMoney, isoDate, daysUntil, OPEN_AR_SQL } = require('../util');
const { requireAuth, requireWrite, requirePlatformOwner, requireClinicOwner, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');
const { authUsageAlerts } = require('../auth-units');

const router = express.Router();
router.use(requireAuth);

const GENERAL_FIELDS = ['name', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'phone', 'timezone', 'contact_name', 'contact_email', 'status'];
const FLAG_FIELDS = ['baa_signed', 'alerts_enabled', 'alert_email'];

function cleanClinic(c) {
  return cleanRow(c, [], ['trial_ends_at']);
}

/** List clinics: Zenvy owner sees all; clinic users see only their own. */
router.get('/', async (req, res, next) => {
  try {
    let rows;
    if (req.user.clinic_id === null) {
      // Pass 21 — an agency user (role 'agency') sees ONLY their own
      // agency's clinics (the clinic-switcher list). The platform
      // owner (role 'owner', clinic_id NULL) still sees everything.
      if (req.user.role === 'agency') {
        rows = (await query(
          `SELECT c.* FROM clinics c JOIN agencies a ON a.id = c.agency_id
            WHERE a.owner_user_id = $1 ORDER BY c.name`,
          [req.user.id]
        )).rows;
      } else {
        rows = (await query('SELECT * FROM clinics ORDER BY name')).rows;
      }
    } else {
      rows = (await query('SELECT * FROM clinics WHERE id = $1', [req.user.clinic_id])).rows;
    }
    res.json({ ok: true, clinics: rows.map(cleanClinic) });
  } catch (err) {
    next(err);
  }
});

/** Create a clinic — Zenvy platform owner only. */
router.post('/', requirePlatformOwner, async (req, res, next) => {
  try {
    if (req.user.clinic_id !== null) {
      throw new ApiError(403, 'Only the Zenvy platform owner can create clinics.');
    }
    const name = String(req.body.name || '').trim();
    if (!name) throw new ApiError(400, 'Clinic name is required.');
    const ins = await query(
      `INSERT INTO clinics (name, address_line1, address_line2, city, state, zip, phone, timezone, contact_name, contact_email)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [
        name,
        req.body.address_line1 || null,
        req.body.address_line2 || null,
        req.body.city || null,
        req.body.state || null,
        req.body.zip || null,
        req.body.phone || null,
        req.body.timezone || 'America/New_York',
        req.body.contact_name || null,
        req.body.contact_email || null,
      ]
    );
    const clinic = ins.rows[0];
    await audit(query, { actor: req.user, clinicId: clinic.id, entity: 'clinic', entityId: clinic.id, action: 'create', detail: { name } });
    res.status(201).json({ ok: true, clinic: cleanClinic(clinic) });
  } catch (err) {
    next(err);
  }
});

router.get('/:clinicId', loadClinic, (req, res) => {
  res.json({ ok: true, clinic: cleanClinic(req.clinic) });
});

/** Update a clinic — merge, never blank omitted fields; flags are owner-only. */
router.patch('/:clinicId', loadClinic, requireWrite, async (req, res, next) => {
  try {
    const wantsFlags = FLAG_FIELDS.some((f) => req.body[f] !== undefined);
    if (wantsFlags && req.user.role !== 'owner' && req.user.role !== 'clinic') {
      throw new ApiError(403, 'Only the clinic owner can change BAA or alert settings.');
    }
    if (req.body.status !== undefined && !['active', 'paused'].includes(req.body.status)) {
      throw new ApiError(400, 'Status must be active or paused.');
    }
    const updated = await applyMerge(query, 'clinics', req.clinic, [...GENERAL_FIELDS, ...FLAG_FIELDS], req.body);
    await audit(query, { actor: req.user, clinicId: updated.id, entity: 'clinic', entityId: updated.id, action: 'update', detail: { changed: Object.keys(req.body) } });
    // A BAA signing is a sensitive event in its own right — record it as
    // its own audit entry, not just as a generic "update".
    if (req.body.baa_signed === true && req.clinic.baa_signed !== true) {
      await audit(query, { actor: req.user, clinicId: updated.id, entity: 'clinic', entityId: updated.id, action: 'baa-signed', detail: { baa_signed: true } });
    }
    res.json({ ok: true, clinic: cleanClinic(updated) });
  } catch (err) {
    next(err);
  }
});

/** Delete a clinic — only when it holds no REAL billing data (plain message otherwise).
 * Sample (is_demo) rows never block a delete: a clinic whose only data is the
 * auto-loaded sample set deletes cleanly, and its sample rows are purged with it.
 * Real rows are identified through the is_demo flag where the table has one
 * (patients, claims, referrals, era_lines) and through their sample patient/claim otherwise
 * (sessions, authorizations, verifications hang off the patient; denials off the
 * claim). Real ERA lines block a delete; demo ERA lines (is_demo) do not. */
router.delete('/:clinicId', loadClinic, requirePlatformOwner, async (req, res, next) => {
  try {
    if (req.user.clinic_id !== null) {
      throw new ApiError(403, 'Only the Zenvy platform owner can delete clinics.');
    }
    const cid = req.clinic.id;
    const counts = {};
    const countSql = async (label, sql) => {
      const r = await query(sql, [cid]);
      if (r.rows[0].n > 0) counts[label] = r.rows[0].n;
    };
    await countSql('referrals', `SELECT count(*)::int AS n FROM referrals WHERE clinic_id = $1 AND is_demo IS NOT TRUE`);
    await countSql('patients', `SELECT count(*)::int AS n FROM patients WHERE clinic_id = $1 AND is_demo IS NOT TRUE`);
    await countSql('claims', `SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1 AND is_demo IS NOT TRUE`);
    await countSql('sessions', `SELECT count(*)::int AS n FROM sessions WHERE clinic_id = $1 AND patient_id NOT IN (SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE)`);
    await countSql('authorizations', `SELECT count(*)::int AS n FROM authorizations WHERE clinic_id = $1 AND patient_id NOT IN (SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE)`);
    await countSql('verifications', `SELECT count(*)::int AS n FROM verifications WHERE clinic_id = $1 AND patient_id NOT IN (SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE)`);
    await countSql('denials', `SELECT count(*)::int AS n FROM denials WHERE clinic_id = $1 AND patient_id NOT IN (SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE) AND claim_id NOT IN (SELECT id FROM claims WHERE clinic_id = $1 AND is_demo = TRUE)`);
    await countSql('ERA lines', `SELECT count(*)::int AS n FROM era_lines WHERE clinic_id = $1 AND is_demo IS NOT TRUE`);
    if (Object.keys(counts).length > 0) {
      const list = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ');
      throw new ApiError(409, `This clinic still holds data (${list}). Remove or move that data first — clinics with billing records cannot be deleted.`);
    }
    // No real billing data: purge any sample rows (dependency order), then its
    // users and the clinic itself.
    for (const sql of [
      `DELETE FROM agent_tasks WHERE clinic_id = $1`,
      `DELETE FROM payer_calls WHERE clinic_id = $1`,
      `DELETE FROM payer_call_queue WHERE clinic_id = $1`,
      `DELETE FROM appeal_drafts WHERE claim_id IN (SELECT id FROM claims WHERE clinic_id = $1)`,
      `DELETE FROM era_lines WHERE clinic_id = $1`,
      `DELETE FROM denials WHERE clinic_id = $1`,
      `DELETE FROM claims WHERE clinic_id = $1`,
      `DELETE FROM sessions WHERE clinic_id = $1`,
      `DELETE FROM authorizations WHERE clinic_id = $1`,
      `DELETE FROM verifications WHERE clinic_id = $1`,
      `DELETE FROM referrals WHERE clinic_id = $1`,
      `DELETE FROM patients WHERE clinic_id = $1`,
    ]) await query(sql, [cid]);
    await query('DELETE FROM users WHERE clinic_id = $1', [cid]);
    await query('DELETE FROM clinics WHERE id = $1', [cid]);
    await audit(query, { actor: req.user, clinicId: null, entity: 'clinic', entityId: cid, action: 'delete', detail: { name: req.clinic.name } });
    res.json({ ok: true, deleted: true });
  } catch (err) {
    next(err);
  }
});

/** Users inside a clinic (the clinic's owner only). */
router.get('/:clinicId/users', loadClinic, requireClinicOwner, async (req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT id, clinic_id, name, email, role, created_at FROM users WHERE clinic_id = $1 ORDER BY name',
      [req.clinic.id]
    );
    res.json({ ok: true, users: rows.map((u) => cleanRow(u)) });
  } catch (err) {
    next(err);
  }
});

router.delete('/:clinicId/users/:userId', loadClinic, requireClinicOwner, async (req, res, next) => {
  try {
    if (Number(req.params.userId) === req.user.id) {
      throw new ApiError(400, 'You cannot remove your own account.');
    }
    const { rows } = await query('SELECT * FROM users WHERE id = $1 AND clinic_id = $2', [req.params.userId, req.clinic.id]);
    if (rows.length === 0) throw new ApiError(404, 'User not found in this clinic.');
    await query('DELETE FROM users WHERE id = $1', [req.params.userId]);
    await audit(query, { actor: req.user, clinicId: req.clinic.id, entity: 'user', entityId: Number(req.params.userId), action: 'delete', detail: { email: rows[0].email } });
    res.json({ ok: true, deleted: true });
  } catch (err) {
    next(err);
  }
});

/** Dashboard — leads with "Recovered this month". */
router.get('/:clinicId/dashboard', loadClinic, requireActiveSubscription, async (req, res, next) => {
  try {
    const cid = req.clinic.id;
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const q = async (sql, params) => (await query(sql, params)).rows;

    // Draft / ready claims are NOT open AR (no payer owes anything until
    // the claim goes out) — but their money must still be visible, so
    // the dashboard reports it separately. Total billed = recovered +
    // open AR + draft balance; nothing disappears.
    // Pass 13.4 — ONE aggregate query, not six sequential awaits.
    // The dashboard used to await recovered, open AR, drafts, open
    // denials, expiring auths and the counts one after another: six
    // sequential Vercel→Supabase round-trips through the pool of 1
    // before the sections even started. They are all single-row
    // aggregates over this clinic only, so they are one SELECT with
    // scalar subselects now (the same pattern as the counts query).
    const [agg] = await q(
      `SELECT
         (SELECT COALESCE(SUM(paid_amount), 0) FROM claims WHERE clinic_id = $1 AND status IN ('paid', 'partial') AND updated_at >= $2) AS recovered_total,
         (SELECT count(*)::int FROM claims WHERE clinic_id = $1 AND status IN ('paid', 'partial') AND updated_at >= $2) AS recovered_n,
         (SELECT COALESCE(SUM(billed_amount - paid_amount), 0) FROM claims WHERE clinic_id = $1 AND ${OPEN_AR_SQL}) AS open_ar_total,
         (SELECT count(*)::int FROM claims WHERE clinic_id = $1 AND ${OPEN_AR_SQL}) AS open_ar_n,
         (SELECT COALESCE(SUM(billed_amount - paid_amount), 0) FROM claims WHERE clinic_id = $1 AND status IN ('draft', 'ready')) AS draft_total,
         (SELECT count(*)::int FROM claims WHERE clinic_id = $1 AND status IN ('draft', 'ready')) AS draft_n,
         (SELECT count(*)::int FROM denials WHERE clinic_id = $1 AND status = 'open') AS open_denials,
         (SELECT count(*)::int FROM authorizations WHERE clinic_id = $1 AND status IN ('active', 'expiring') AND end_date <= $3) AS expiring_n,
         (SELECT count(*)::int FROM claims WHERE clinic_id = $1) AS claims,
         (SELECT count(*)::int FROM patients WHERE clinic_id = $1 AND status = 'active') AS patients,
         (SELECT count(*)::int FROM sessions WHERE clinic_id = $1 AND status = 'completed') AS sessions,
         (SELECT count(*)::int FROM authorizations WHERE clinic_id = $1) AS auths,
         (SELECT count(*)::int FROM patients WHERE clinic_id = $1 AND is_demo = TRUE) AS sample_patients`,
      [cid, monthStart, new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10)]
    );
    const recovered = [{ total: agg.recovered_total, n: agg.recovered_n }];
    const openAr = [{ total: agg.open_ar_total, n: agg.open_ar_n }];
    const draft = [{ total: agg.draft_total, n: agg.draft_n }];
    const openDenials = [{ n: agg.open_denials }];
    const expiring = [{ n: agg.expiring_n }];
    const counts = [{
      claims: agg.claims,
      patients: agg.patients,
      sessions: agg.sessions,
      auths: agg.auths,
      sample_patients: agg.sample_patients,
    }];
    const dashboard = {
      recoveredThisMonth: toMoney(recovered[0].total),
      paidClaimsThisMonth: Number(recovered[0].n),
      openAr: toMoney(openAr[0].total),
      openArClaims: Number(openAr[0].n),
      draftBalance: toMoney(draft[0].total),
      draftClaims: Number(draft[0].n),
      openDenials: Number(openDenials[0].n),
      authsExpiring30d: Number(expiring[0].n),
      totalClaims: Number(counts[0].claims),
      activePatients: Number(counts[0].patients),
      completedSessions: Number(counts[0].sessions),
      totalAuths: Number(counts[0].auths),
      // Number() guards the counts: pg-mem returns subselect counts
      // as [n] arrays in tests (the merged aggregate query is ALL
      // subselects now); real Postgres returns plain ints. Either way
      // the API answers with a number.
      hasSampleData: Number(counts[0].sample_patients) > 0,
    };
    // Pass 13.3 — combined dashboard: the sections below used to be
    // 5 extra parallel calls from renderDashboard (alerts +
    // credentials/expiring + analytics/revenue + recent-activity +
    // AR aging, added in Pass 15).
    // Each call is a serverless invocation holding a pooler client,
    // so they now ride along in this ONE response. Each section is
    // computed independently with an empty fallback, so one failing
    // section never kills the dashboard — the frontend renders
    // without it. The old separate endpoints are untouched and keep
    // working.
    const safe = async (fn, fallback) => {
      try { return await fn(); } catch (e) { console.error('[dashboard] section failed:', e.message); return fallback; }
    };
    const date30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const date14 = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
    // Pass 13.4 — the five sections run concurrently (Promise.all),
    // not one after another: with the pool at 1 they still serialise
    // server-side, but issuing them together means no section waits
    // on another section's JS work, and the alerts section's two
    // reads run together too. Total dashboard queries: 1 aggregate
    // + 2 alerts + 1 credentials + 1 revenue + 1 activity + 1 aging = 7.
    const [alerts, credentialsExpiring, revenue, activity, aging] = await Promise.all([
      safe(async () => {
      const [auths, denials] = await Promise.all([
        query(
          `SELECT a.*, p.initials AS patient_initials FROM authorizations a
            JOIN patients p ON p.id = a.patient_id
           WHERE a.clinic_id = $1 AND a.status IN ('active', 'expiring')
             AND a.end_date <= $2
           ORDER BY a.end_date ASC`,
          [cid, date30]
        ),
        query(
          `SELECT d.*, c.date_of_service FROM denials d
            JOIN claims c ON c.id = d.claim_id
           WHERE d.clinic_id = $1 AND d.status = 'open'
             AND d.appeal_deadline <= $2
           ORDER BY d.appeal_deadline ASC`,
          [cid, date14]
        ),
      ]);
      // Pass 20: 80%/90% authorization-unit usage (computed live
      // from the sessions + claims linked to each auth).
      const authUsage = await authUsageAlerts(query, cid);
      return {
        authExpiries: auths.rows.map((a) => cleanRow({
          ...a,
          days_left: daysUntil(a.end_date),
          units_remaining: (a.total_units || 0) - (a.units_used || 0),
        }, [], ['start_date', 'end_date'])),
        appealDeadlines: denials.rows.map((d) => cleanRow({
          ...d, days_left: daysUntil(d.appeal_deadline),
        }, [], ['appeal_deadline', 'date_of_service'])),
        authUsage,
      };
    }, { authExpiries: [], appealDeadlines: [], authUsage: [] }),
    safe(async () => {
      // Same bands as GET /credentials/expiring (credentialing.js):
      // status is computed from expiry_date, never stored.
      const { rows } = await query(
        'SELECT * FROM providers WHERE clinic_id = $1 ORDER BY expiry_date ASC, id ASC',
        [cid]
      );
      const all = rows.map((p) => {
        const daysLeft = daysUntil(p.expiry_date);
        return { ...cleanRow(p, [], ['expiry_date']), days_left: daysLeft, status: daysLeft < 0 ? 'lapsed' : daysLeft <= 90 ? 'expiring' : 'valid' };
      });
      const bands = {
        lapsed: all.filter((p) => p.status === 'lapsed'),
        within_30: all.filter((p) => p.days_left >= 0 && p.days_left <= 30),
        within_60: all.filter((p) => p.days_left >= 0 && p.days_left <= 60),
        within_90: all.filter((p) => p.days_left >= 0 && p.days_left <= 90),
      };
      return {
        summary: {
          lapsed: bands.lapsed.length,
          within_30: bands.within_30.length,
          within_60: bands.within_60.length,
          within_90: bands.within_90.length,
          total: all.length,
        },
        bands,
      };
    }, { summary: { lapsed: 0, within_30: 0, within_60: 0, within_90: 0, total: 0 }, bands: { lapsed: [], within_30: [], within_60: [], within_90: [] } }),
    safe(async () => {
      // Same shape as GET /analytics/revenue: recovered revenue by
      // month, last 6 calendar months including this one (UTC), paid +
      // partial claims only, months with no payments are 0.
      const { rows } = await query(
        `SELECT updated_at, paid_amount FROM claims
          WHERE clinic_id = $1 AND status IN ('paid', 'partial')`,
        [cid]
      );
      const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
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
      for (const m of months) m.total = Math.round(m.total * 100) / 100;
      return { months, total: Math.round(months.reduce((sum, m) => sum + m.total, 0) * 100) / 100 };
    }, { months: [], total: 0 }),
    safe(async () => {
      // Same rows + text as GET /:clinicId/recent-activity below.
      const { rows } = await query(
        `SELECT id, action, entity, entity_id, detail, created_at FROM audit_log
          WHERE clinic_id = $1
          ORDER BY created_at DESC, id DESC LIMIT 5`,
        [cid]
      );
      return rows.map((r) => ({
        id: r.id,
        text: activityText(r),
        at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
      }));
    }, []),
    safe(async () => {
      // Pass 15 — AR aging buckets for the dashboard chart: the SAME
      // query + bucket logic as GET /:clinicId/ar above (same
      // OPEN_AR_SQL, same age buckets from date_of_service, same
      // balance = billed_amount - paid_amount), so the chart and the
      // AR screen always agree. Future dates of service count as
      // 0 days old. Shape: { buckets, total }.
      const { rows } = await query(
        `SELECT c.*, p.initials AS patient_initials
           FROM claims c JOIN patients p ON p.id = c.patient_id
          WHERE c.clinic_id = $1 AND c.${OPEN_AR_SQL}
          ORDER BY c.date_of_service ASC`,
        [cid]
      );
      const buckets = { '0-30': { count: 0, balance: 0 }, '31-60': { count: 0, balance: 0 }, '61-90': { count: 0, balance: 0 }, '90+': { count: 0, balance: 0 } };
      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      for (const r of rows) {
        const balance = toMoney(r.billed_amount) - toMoney(r.paid_amount);
        const ageDays = Math.floor((today.getTime() - new Date(isoDate(r.date_of_service)).getTime()) / 86400000);
        const bucket = ageDays <= 30 ? '0-30' : ageDays <= 60 ? '31-60' : ageDays <= 90 ? '61-90' : '90+';
        buckets[bucket].count += 1;
        buckets[bucket].balance += balance;
      }
      for (const b of Object.values(buckets)) b.balance = Math.round(b.balance * 100) / 100;
      const total = Math.round(Object.values(buckets).reduce((sum, b) => sum + b.balance, 0) * 100) / 100;
      return { buckets, total };
    }, { buckets: { '0-30': { count: 0, balance: 0 }, '31-60': { count: 0, balance: 0 }, '61-90': { count: 0, balance: 0 }, '90+': { count: 0, balance: 0 } }, total: 0 }),
    ]);
    // generatedAt (Pass 13.4): the server's wall-clock time for this
    // response, so a future live re-test can tell a fresh dashboard
    // from a stale one by comparing it with the clock — the stale
    // first load on 3 Dec could not be dated from the payload alone.
    res.json({ ok: true, dashboard, alerts, credentialsExpiring, revenue, activity, aging, generatedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
});

/** AR aging: buckets by date of service + follow-up list, oldest first.
 *  Uses the SAME Open AR definition as the dashboard (submitted /
 *  partial / denied) so the two screens always agree. */
router.get('/:clinicId/ar', loadClinic, requireActiveSubscription, async (req, res, next) => {
  try {
    const cid = req.clinic.id;
    const { rows } = await query(
      `SELECT c.*, p.initials AS patient_initials
         FROM claims c JOIN patients p ON p.id = c.patient_id
        WHERE c.clinic_id = $1 AND c.${OPEN_AR_SQL}
        ORDER BY c.date_of_service ASC`,
      [cid]
    );
    const buckets = { '0-30': { count: 0, balance: 0 }, '31-60': { count: 0, balance: 0 }, '61-90': { count: 0, balance: 0 }, '90+': { count: 0, balance: 0 } };
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const items = rows.map((r) => {
      const balance = toMoney(r.billed_amount) - toMoney(r.paid_amount);
      const ageDays = Math.floor((today.getTime() - new Date(isoDate(r.date_of_service)).getTime()) / 86400000);
      const bucket = ageDays <= 30 ? '0-30' : ageDays <= 60 ? '31-60' : ageDays <= 90 ? '61-90' : '90+';
      buckets[bucket].count += 1;
      buckets[bucket].balance += balance;
      return cleanRow({ ...r, balance, age_days: ageDays, bucket }, ['billed_amount', 'paid_amount', 'balance'], ['date_of_service']);
    });
    for (const b of Object.values(buckets)) b.balance = Math.round(b.balance * 100) / 100;
    res.json({ ok: true, ar: { buckets, items } });
  } catch (err) {
    next(err);
  }
});

/**
 * Weekly report numbers — THE shared code path used by both
 * GET /:clinicId/reports/weekly and the Zenvy Agent action
 * 'weekly-report' (src/routes/agent.js). Last 7 days + totals to
 * date, using the same Open AR definition as the dashboard. Read-only.
 */
async function getWeeklyReport(q, clinicId) {
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const rows = async (sql, params) => (await q(sql, params)).rows;
  const week = await rows(
    `SELECT
       (SELECT count(*)::int FROM claims WHERE clinic_id = $1 AND created_at >= $2) AS claims_created,
       (SELECT count(*)::int FROM claims WHERE clinic_id = $1 AND status = 'submitted' AND updated_at >= $2) AS claims_submitted,
       (SELECT count(*)::int FROM claims WHERE clinic_id = $1 AND status IN ('paid', 'partial') AND updated_at >= $2) AS claims_paid,
       (SELECT COALESCE(SUM(paid_amount), 0) FROM claims WHERE clinic_id = $1 AND status IN ('paid', 'partial') AND updated_at >= $2) AS recovered,
       (SELECT count(*)::int FROM denials WHERE clinic_id = $1 AND created_at >= $2) AS denials_opened`,
    [clinicId, weekAgo]
  );
  const totals = await rows(
    `SELECT
       (SELECT count(*)::int FROM claims WHERE clinic_id = $1) AS total_claims,
       (SELECT COALESCE(SUM(billed_amount), 0) FROM claims WHERE clinic_id = $1) AS total_billed,
       (SELECT COALESCE(SUM(paid_amount), 0) FROM claims WHERE clinic_id = $1 AND status IN ('paid', 'partial')) AS total_recovered,
       (SELECT count(*)::int FROM denials WHERE clinic_id = $1 AND status = 'open') AS open_denials,
       (SELECT COALESCE(SUM(billed_amount - paid_amount), 0) FROM claims WHERE clinic_id = $1 AND ${OPEN_AR_SQL}) AS open_ar`,
    [clinicId]
  );
  return {
    week: {
      claimsCreated: Number(week[0].claims_created),
      claimsSubmitted: Number(week[0].claims_submitted),
      claimsPaid: Number(week[0].claims_paid),
      recovered: toMoney(week[0].recovered),
      denialsOpened: Number(week[0].denials_opened),
    },
    totals: {
      totalClaims: Number(totals[0].total_claims),
      totalBilled: toMoney(totals[0].total_billed),
      totalRecovered: toMoney(totals[0].total_recovered),
      openDenials: Number(totals[0].open_denials),
      openAr: toMoney(totals[0].open_ar),
    },
  };
}

/** Weekly report: last 7 days + totals to date. */
router.get('/:clinicId/reports/weekly', loadClinic, async (req, res, next) => {
  try {
    res.json({ ok: true, report: await getWeeklyReport(query, req.clinic.id) });
  } catch (err) {
    next(err);
  }
});

router.getWeeklyReport = getWeeklyReport;

/** Alerts: auths expiring within 30 days + appeal deadlines within 14 days. */
router.get('/:clinicId/alerts', loadClinic, async (req, res, next) => {
  try {
    const cid = req.clinic.id;
    const auths = await query(
      `SELECT a.*, p.initials AS patient_initials FROM authorizations a
        JOIN patients p ON p.id = a.patient_id
       WHERE a.clinic_id = $1 AND a.status IN ('active', 'expiring')
         AND a.end_date <= $2
       ORDER BY a.end_date ASC`,
      [cid, new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10)]
    );
    const denials = await query(
      `SELECT d.*, c.date_of_service FROM denials d
        JOIN claims c ON c.id = d.claim_id
       WHERE d.clinic_id = $1 AND d.status = 'open'
         AND d.appeal_deadline <= $2
       ORDER BY d.appeal_deadline ASC`,
      [cid, new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10)]
    );
    // Pass 20: 80%/90% authorization-unit usage (computed live).
    const authUsage = await authUsageAlerts(query, cid);
    res.json({
      ok: true,
      alerts: {
        authExpiries: auths.rows.map((a) => cleanRow({
          ...a,
          days_left: daysUntil(a.end_date),
          units_remaining: (a.total_units || 0) - (a.units_used || 0),
        }, [], ['start_date', 'end_date'])),
        appealDeadlines: denials.rows.map((d) => cleanRow({
          ...d, days_left: daysUntil(d.appeal_deadline),
        }, [], ['appeal_deadline', 'date_of_service'])),
        authUsage,
      },
    });
  } catch (err) {
    next(err);
  }
});

/** Audit log — read-only, newest first. */
router.get('/:clinicId/audit', loadClinic, async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(toMoney(req.query.limit) || 100, 1), 500);
    const { rows } = await query(
      `SELECT * FROM audit_log WHERE clinic_id = $1 OR clinic_id IS NULL
        ORDER BY created_at DESC LIMIT $2`,
      [req.clinic.id, limit]
    );
    res.json({ ok: true, audit: rows.map((r) => cleanRow(r)) });
  } catch (err) {
    next(err);
  }
});

/**
 * Recent activity — the latest 5 audit_log rows for THIS clinic only
 * (clinic_id = $1; the clinic_id IS NULL platform rows the audit view
 * includes are NOT shown here), newest first, as plain human text.
 *
 * The text is built server-side from action + entity + entity_id only —
 * never detail invented from nowhere. Known combos get a fixed phrase
 * ("Claim #12 created", "Logo uploaded", "Signed in"); anything else
 * falls back to a plain humanized "{action} {entity}" (e.g. "Update
 * branding"). Empty -> [].
 */
const ACTIVITY_ENTITY_LABELS = {
  claim: 'Claim',
  patient: 'Patient',
  authorization: 'Authorization',
  session: 'Session',
  denial: 'Denial',
  referral: 'Referral',
  verification: 'Verification',
  provider: 'Provider',
  location: 'Location',
  fee_schedule: 'Fee schedule',
  payer_rule: 'Payer rule',
  payer_filing_limit: 'Filing limit',
  branding: 'Branding',
  clinic: 'Clinic',
  user: 'User',
  appeal_draft: 'Appeal draft',
  era: 'ERA',
  subscription: 'Subscription',
  demo: 'Demo data',
  agent_task: 'Agent task',
  agent: 'Agent',
  copay_payment: 'Copay payment',
  vendor_credential: 'Vendor credential',
  clinic_vendor_connection: 'Vendor connection',
  connection: 'Connection',
  automation_rule: 'Automation rule',
  alert_digest: 'Alert digest',
  ar_audit: 'AR audit',
  push_subscription: 'Push subscription',
  import: 'Import',
  export: 'Export',
};

function humanizeWords(s) {
  return String(s || '').replace(/[_-]+/g, ' ').trim();
}

function activityText(row) {
  const action = String(row.action || '');
  const entity = String(row.entity || '');
  const label = ACTIVITY_ENTITY_LABELS[entity] || (humanizeWords(entity)
    ? humanizeWords(entity).replace(/^./, (c) => c.toUpperCase())
    : '');
  const idSuffix = row.entity_id !== null && row.entity_id !== undefined ? ` #${row.entity_id}` : '';
  const fixed = {
    'logo-upload': 'Logo uploaded',
    'logo-delete': 'Logo removed',
    'cover-upload': 'Cover photo uploaded',
    'cover-delete': 'Cover photo removed',
    login: 'Signed in',
    logout: 'Signed out',
    signup: 'Signed up',
    'baa-signed': 'BAA signed',
    'password-change': 'Password changed',
    'password-reset': 'Password reset',
    // Zenvy Agent actions (Pass 13.2): the old fallback composed
    // "Watch Agent" / "Brief Agent" / "Chat Agent" from the raw
    // action + entity words — a clinic owner cannot tell what those
    // mean. Plain words describing what actually happened instead.
    // The watch checks the clinic for new denials, authorizations
    // about to expire and old unpaid claims.
    watch: 'Checked for new denials, expiring authorizations and unpaid claims',
    brief: 'Opened the daily billing brief',
    chat: 'Asked Zenvy Agent a question',
  };
  if (Object.prototype.hasOwnProperty.call(fixed, action)) return fixed[action];
  // Pass 14.1: a theme change reads "Theme changed to Dark / Light",
  // never the generic "Branding #<id> updated". The PATCH records
  // the new mode in the audit detail (see src/routes/branding.js).
  if (entity === 'branding' && action === 'update' && row.detail && typeof row.detail === 'object') {
    const mode = row.detail.themePreset;
    if (mode === 'dark' || mode === 'light') {
      return `Theme changed to ${mode === 'dark' ? 'Dark' : 'Light'}`;
    }
  }
  const verbs = { create: 'created', update: 'updated', delete: 'deleted', submit: 'submitted' };
  if (Object.prototype.hasOwnProperty.call(verbs, action) && label) {
    return `${label}${idSuffix} ${verbs[action]}`;
  }
  // Fallback: plain humanized "{action} {entity}" — nothing invented.
  const actionWords = humanizeWords(action).replace(/^./, (c) => c.toUpperCase());
  return [actionWords, label].filter(Boolean).join(' ');
}

router.get('/:clinicId/recent-activity', loadClinic, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT id, action, entity, entity_id, detail, created_at FROM audit_log
        WHERE clinic_id = $1
        ORDER BY created_at DESC, id DESC LIMIT 5`,
      [req.clinic.id]
    );
    res.json({
      ok: true,
      activity: rows.map((r) => ({
        id: r.id,
        text: activityText(r),
        at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
