'use strict';

/**
 * Super Admin audit log (Pass 21).
 *
 * Mounted at /api/admin (see src/app.js). Zenvy platform owner only.
 *
 *   GET /audit-log?q=&action=&clinicId=&from=&to=&limit=&offset=
 *       — EVERY clinic's audit entries (not just one clinic's), newest
 *         first, with filters: free-text search (actor name, action,
 *         entity), an action filter, a clinic filter, and a date
 *         range. Paginated (limit default 100, max 500).
 *
 * The clinic-side audit view (GET /api/clinics/:clinicId/audit) is
 * unchanged — a clinic user still sees only their own clinic. This
 * endpoint is the owner's all-clinics view, and the Audit Log tab's
 * filter bar (platform owner only) reads it.
 */

const express = require('express');
const { query } = require('../db');
const { requireAuth, requirePlatformOwner } = require('../middleware');
const { cleanRow } = require('../util');

const router = express.Router();
router.use(requireAuth, requirePlatformOwner);

router.get('/audit-log', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const action = String(req.query.action || '').trim();
    const clinicId = req.query.clinicId !== undefined && req.query.clinicId !== ''
      ? Number(req.query.clinicId) : null;
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const where = [];
    const params = [];
    const add = (sql, value) => { params.push(value); where.push(sql.replace('$?', `$${params.length}`)); };
    if (q) {
      params.push(`%${q.toLowerCase()}%`);
      where.push(`(LOWER(actor_name) LIKE $${params.length} OR LOWER(action) LIKE $${params.length} OR LOWER(entity) LIKE $${params.length})`);
    }
    if (action) add('action = $?', action);
    if (clinicId !== null && Number.isInteger(clinicId)) add('clinic_id = $?', clinicId);
    if (from) add('created_at >= $?', from);
    if (to) add('created_at <= $?', to);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (await query(`SELECT COUNT(*)::int AS n FROM audit_log ${whereSql}`, params)).rows[0].n;
    const { rows } = await query(
      `SELECT * FROM audit_log ${whereSql} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );
    res.json({
      ok: true,
      audit: rows.map((r) => cleanRow(r)),
      total,
      limit,
      offset,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
