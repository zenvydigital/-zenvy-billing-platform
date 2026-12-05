'use strict';

/**
 * Super Admin "AI Knowledge & Chat Logs" panel (Pass 23).
 *
 * Mounted at /api/admin (see src/app.js). Zenvy platform owner only
 * (requirePlatformOwner) — clinic users get 403, exactly like the
 * Test Passes admin routes.
 *
 *   GET    /ai/knowledge?category=&q= — list entries (newest first)
 *   POST   /ai/knowledge              — create { title, content, category }
 *   PATCH  /ai/knowledge/:id          — edit title/content/category/is_active
 *   DELETE /ai/knowledge/:id          — delete an entry
 *   GET    /ai/settings               — { widgetEnabled }
 *   POST   /ai/settings               — { widgetEnabled: true|false } (kill switch)
 *   GET    /ai/chat-logs?limit=&offset=&escalated=&clinicId=
 *                                      — past conversations, newest first
 *   GET    /ai/chat-logs/:id          — one conversation with messages
 *   GET    /ai/most-asked             — [{ question, count }] best first
 *   GET    /ai/tickets?status=        — support tickets, newest first
 *   PATCH  /ai/tickets/:id            — { status: open|in_progress|resolved }
 *
 * Editing knowledge here changes what the assistant may say — the
 * assistant only ever answers from active ai_knowledge rows (plus
 * the clinic's own read-only data), so this panel IS the assistant's
 * brain. No code change, no redeploy.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow } = require('../util');
const { requireAuth, requirePlatformOwner } = require('../middleware');
const { audit } = require('../audit');
const {
  getWidgetEnabled,
  setWidgetEnabled,
  mostAskedQuestions,
} = require('../support-chat');

const router = express.Router();
router.use(requireAuth, requirePlatformOwner);

const CATEGORIES = ['howto', 'cpt', 'stedi', 'pricing', 'policy'];

function cleanText(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

/* ------------------------------------------------------------------ */
/* Knowledge base CRUD                                                 */
/* ------------------------------------------------------------------ */

router.get('/ai/knowledge', async (req, res, next) => {
  try {
    const category = String(req.query.category || '').trim();
    const q = String(req.query.q || '').trim();
    const where = [];
    const params = [];
    if (category && CATEGORIES.includes(category)) {
      params.push(category);
      where.push(`category = $${params.length}`);
    }
    if (q) {
      params.push(`%${q.toLowerCase()}%`);
      where.push(`(LOWER(title) LIKE $${params.length} OR LOWER(content) LIKE $${params.length})`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const { rows } = await query(
      `SELECT * FROM ai_knowledge ${whereSql} ORDER BY id ASC`,
      params
    );
    res.json({ ok: true, knowledge: rows.map((r) => cleanRow(r)) });
  } catch (err) {
    next(err);
  }
});

router.post('/ai/knowledge', async (req, res, next) => {
  try {
    const title = cleanText(req.body && req.body.title, 300);
    const content = cleanText(req.body && req.body.content, 20000);
    const category = String((req.body && req.body.category) || '').trim();
    if (!title) throw new ApiError(400, 'Give the knowledge entry a title.');
    if (!content) throw new ApiError(400, 'Give the knowledge entry its answer text.');
    if (!CATEGORIES.includes(category)) {
      throw new ApiError(400, `Category must be one of: ${CATEGORIES.join(', ')}.`);
    }
    const { rows } = await query(
      `INSERT INTO ai_knowledge (title, content, category, is_active, updated_by)
       VALUES ($1, $2, $3, TRUE, $4) RETURNING *`,
      [title, content, category, req.user.id]
    );
    await audit(query, {
      actor: req.user, clinicId: null, entity: 'ai_knowledge', entityId: rows[0].id,
      action: 'create', detail: { title, category },
    });
    res.status(201).json({ ok: true, entry: cleanRow(rows[0]) });
  } catch (err) {
    next(err);
  }
});

router.patch('/ai/knowledge/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'Send a valid knowledge entry ID.');
    const sets = [];
    const params = [];
    const title = req.body && req.body.title !== undefined ? cleanText(req.body.title, 300) : undefined;
    const content = req.body && req.body.content !== undefined ? cleanText(req.body.content, 20000) : undefined;
    const category = req.body && req.body.category !== undefined ? String(req.body.category).trim() : undefined;
    const isActive = req.body && req.body.is_active !== undefined ? req.body.is_active : undefined;
    if (title !== undefined) {
      if (!title) throw new ApiError(400, 'The title cannot be empty.');
      params.push(title);
      sets.push(`title = $${params.length}`);
    }
    if (content !== undefined) {
      if (!content) throw new ApiError(400, 'The answer text cannot be empty.');
      params.push(content);
      sets.push(`content = $${params.length}`);
    }
    if (category !== undefined) {
      if (!CATEGORIES.includes(category)) throw new ApiError(400, `Category must be one of: ${CATEGORIES.join(', ')}.`);
      params.push(category);
      sets.push(`category = $${params.length}`);
    }
    if (isActive !== undefined) {
      params.push(Boolean(isActive));
      sets.push(`is_active = $${params.length}`);
    }
    if (sets.length === 0) throw new ApiError(400, 'Nothing to update — send title, content, category or is_active.');
    params.push(req.user.id);
    sets.push(`updated_by = $${params.length}`);
    sets.push('updated_at = now()');
    params.push(id);
    const { rows } = await query(
      `UPDATE ai_knowledge SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params
    );
    if (rows.length === 0) throw new ApiError(404, 'Knowledge entry not found.');
    await audit(query, {
      actor: req.user, clinicId: null, entity: 'ai_knowledge', entityId: id,
      action: 'update', detail: { fields: sets.map((s) => s.split(' = ')[0]) },
    });
    res.json({ ok: true, entry: cleanRow(rows[0]) });
  } catch (err) {
    next(err);
  }
});

router.delete('/ai/knowledge/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'Send a valid knowledge entry ID.');
    const { rows } = await query('DELETE FROM ai_knowledge WHERE id = $1 RETURNING *', [id]);
    if (rows.length === 0) throw new ApiError(404, 'Knowledge entry not found.');
    await audit(query, {
      actor: req.user, clinicId: null, entity: 'ai_knowledge', entityId: id,
      action: 'delete', detail: { title: rows[0].title },
    });
    res.json({ ok: true, deleted: cleanRow(rows[0]) });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ */
/* Kill switch                                                         */
/* ------------------------------------------------------------------ */

router.get('/ai/settings', async (req, res, next) => {
  try {
    res.json({ ok: true, widgetEnabled: await getWidgetEnabled() });
  } catch (err) {
    next(err);
  }
});

router.post('/ai/settings', async (req, res, next) => {
  try {
    if (req.body === null || req.body === undefined || typeof req.body.widgetEnabled !== 'boolean') {
      throw new ApiError(400, 'Send widgetEnabled as true or false.');
    }
    const enabled = await setWidgetEnabled(req.body.widgetEnabled);
    await audit(query, {
      actor: req.user, clinicId: null, entity: 'ai_settings', entityId: null,
      action: 'widget-toggle', detail: { widget_enabled: enabled },
    });
    res.json({ ok: true, widgetEnabled: enabled });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ */
/* Chat logs + most-asked + tickets                                    */
/* ------------------------------------------------------------------ */

router.get('/ai/chat-logs', async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const escalated = req.query.escalated === 'true' ? true : req.query.escalated === 'false' ? false : null;
    const clinicId = req.query.clinicId !== undefined && req.query.clinicId !== ''
      ? Number(req.query.clinicId) : null;
    const where = [];
    const params = [];
    if (escalated !== null) {
      params.push(escalated);
      where.push(`escalated = $${params.length}`);
    }
    if (clinicId !== null && Number.isInteger(clinicId)) {
      params.push(clinicId);
      where.push(`clinic_id = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (await query(`SELECT COUNT(*)::int AS n FROM ai_chat_logs ${whereSql}`, params)).rows[0].n;
    const { rows } = await query(
      `SELECT * FROM ai_chat_logs ${whereSql} ORDER BY started_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );
    res.json({ ok: true, logs: rows.map((r) => cleanRow(r)), total, limit, offset });
  } catch (err) {
    next(err);
  }
});

router.get('/ai/chat-logs/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'Send a valid chat log ID.');
    const { rows } = await query('SELECT * FROM ai_chat_logs WHERE id = $1', [id]);
    if (rows.length === 0) throw new ApiError(404, 'Chat log not found.');
    res.json({ ok: true, log: cleanRow(rows[0]) });
  } catch (err) {
    next(err);
  }
});

router.get('/ai/most-asked', async (req, res, next) => {
  try {
    res.json({ ok: true, mostAsked: await mostAskedQuestions(20) });
  } catch (err) {
    next(err);
  }
});

router.get('/ai/tickets', async (req, res, next) => {
  try {
    const status = String(req.query.status || '').trim();
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const where = [];
    const params = [];
    if (status && ['open', 'in_progress', 'resolved'].includes(status)) {
      params.push(status);
      where.push(`status = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (await query(`SELECT COUNT(*)::int AS n FROM ai_support_tickets ${whereSql}`, params)).rows[0].n;
    const { rows } = await query(
      `SELECT * FROM ai_support_tickets ${whereSql} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );
    res.json({ ok: true, tickets: rows.map((r) => cleanRow(r)), total, limit, offset });
  } catch (err) {
    next(err);
  }
});

router.patch('/ai/tickets/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'Send a valid ticket ID.');
    const status = String((req.body && req.body.status) || '').trim();
    if (!['open', 'in_progress', 'resolved'].includes(status)) {
      throw new ApiError(400, 'Status must be open, in_progress or resolved.');
    }
    const { rows } = await query(
      `UPDATE ai_support_tickets
          SET status = $1, resolved_at = CASE WHEN $1 = 'resolved' THEN now() ELSE resolved_at END
        WHERE id = $2 RETURNING *`,
      [status, id]
    );
    if (rows.length === 0) throw new ApiError(404, 'Ticket not found.');
    await audit(query, {
      actor: req.user, clinicId: null, entity: 'ai_support_ticket', entityId: id,
      action: 'ticket-status', detail: { status },
    });
    res.json({ ok: true, ticket: cleanRow(rows[0]) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
