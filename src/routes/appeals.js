'use strict';

/**
 * Appeal drafts (Pass 4).
 *
 *   POST /denials/:denialId/appeal-draft
 *        — generate a payer-specific draft from the denial (template
 *          picked by payer + denial code; generic fallback).
 *   GET  /appeal-drafts            — list drafts for this clinic
 *   GET  /appeal-drafts/:id       — one draft
 *   GET  /appeal-drafts/:id/download — the letter as a .txt download
 *   PATCH /appeal-drafts/:id      — edit the text (merge), or mark ready
 *   POST /appeal-drafts/:id/file  — mark filed → denial becomes 'appealing'
 *   DELETE /appeal-drafts/:id     — delete the draft only, never the denial
 *
 * A draft is a starting point, not a legal letter — the biller edits it
 * before filing. Drafts are clinic-scoped and audited like everything else.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow, applyMerge } = require('../util');
const { requireAuth, requireWrite, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');
const { createAppealDraftForDenial } = require('../appeals');
const { getClientIp } = require('../security');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

function cleanDraft(d) {
  return cleanRow(d, [], []);
}

router.post('/denials/:denialId/appeal-draft', requireWrite, async (req, res, next) => {
  try {
    // Shared code path with the Zenvy Agent 'appeal-letter' action —
    // see createAppealDraftForDenial in src/appeals.js.
    const made = await createAppealDraftForDenial(query, req.clinic, Number(req.params.denialId), req.user);
    res.status(201).json({ ok: true, draft: made.draft, template: made.template, templateLabel: made.templateLabel });
  } catch (err) {
    next(err);
  }
});

router.get('/appeal-drafts', async (req, res, next) => {
  try {
    // Pass 13.3, issue 4 — these stay INNER JOINs, deliberately. An
    // orphan draft (denial / claim / patient gone, draft left) cannot
    // occur, checked against every delete path in the app:
    //   - appeal_drafts.denial_id and .claim_id are REFERENCES ...
    //     ON DELETE RESTRICT, and claims.patient_id is too
    //     (db/migrations/002_billing.sql) — Postgres itself refuses
    //     to delete a denial, claim or patient a draft points at.
    //   - The single-row deletes check first and refuse with 409:
    //     DELETE /claims/:id blocks while denials exist (a draft
    //     always implies a denial), DELETE /patients/:id blocks
    //     while claims or denials exist (src/routes/billing.js,
    //     src/routes/patients.js).
    //   - All three bulk deletes (platform demo remove, clinic demo
    //     remove, clinic delete) delete appeal_drafts BEFORE
    //     denials / claims / patients (src/routes/demo.js,
    //     src/routes/clinics.js).
    //   - No other DELETE FROM denials / claims / patients exists.
    // A LEFT JOIN would not help anyway: drafts carry no clinic_id
    // of their own, so an orphan could not be attributed to a clinic
    // for scoping (the WHERE below keys off the claim). If a future
    // delete path ever breaks the invariant above, the draft would
    // disappear from this list rather than leak across clinics —
    // the safe failure. See test/pass13-3-appeals.test.js, which
    // pins the 409 guards and the full draft lifecycle.
    const { rows } = await query(
      `SELECT ad.*, d.denial_code, d.status AS denial_status, d.appeal_deadline,
              c.date_of_service, c.cpt_code, p.initials AS patient_initials
         FROM appeal_drafts ad
         JOIN denials d ON d.id = ad.denial_id
         JOIN claims c ON c.id = ad.claim_id
         JOIN patients p ON p.id = c.patient_id
        WHERE c.clinic_id = $1
        ORDER BY ad.created_at DESC`,
      [req.clinic.id]
    );
    res.json({ ok: true, drafts: rows.map((r) => cleanRow(r, [], ['appeal_deadline', 'date_of_service'])) });
  } catch (err) {
    next(err);
  }
});

/**
 * Combined Appeals tab read (Pass 13.4) — ONE call for the whole
 * render. renderAppeals() used to fire GET /appeal-drafts AND GET
 * /denials in parallel: two serverless invocations, each with its
 * own auth + clinic load + cold start, for two single-query reads.
 * The tab showed skeletons for 10–25s live on its second visit.
 * This endpoint runs the SAME two SELECTs as the canonical list
 * endpoints below / in src/routes/billing.js (GET /denials) in one
 * invocation and returns both lists together. The old endpoints are
 * untouched and keep working — if either list query changes, change
 * it here too.
 */
router.get('/appeals', async (req, res, next) => {
  try {
    const [drafts, denials] = await Promise.all([
      query(
        `SELECT ad.*, d.denial_code, d.status AS denial_status, d.appeal_deadline,
                c.date_of_service, c.cpt_code, p.initials AS patient_initials
           FROM appeal_drafts ad
           JOIN denials d ON d.id = ad.denial_id
           JOIN claims c ON c.id = ad.claim_id
           JOIN patients p ON p.id = c.patient_id
          WHERE c.clinic_id = $1
          ORDER BY ad.created_at DESC`,
        [req.clinic.id]
      ),
      query(
        `SELECT d.*, p.initials AS patient_initials, c.date_of_service, c.cpt_code, c.billed_amount
           FROM denials d
           JOIN patients p ON p.id = d.patient_id
           JOIN claims c ON c.id = d.claim_id
          WHERE d.clinic_id = $1 ORDER BY d.appeal_deadline ASC NULLS LAST`,
        [req.clinic.id]
      ),
    ]);
    res.json({
      ok: true,
      drafts: drafts.rows.map((r) => cleanRow(r, [], ['appeal_deadline', 'date_of_service'])),
      denials: denials.rows.map((r) => cleanRow(r, ['billed_amount'], ['appeal_deadline', 'date_of_service'])),
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/appeal-drafts/:id', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT ad.* FROM appeal_drafts ad JOIN claims c ON c.id = ad.claim_id
        WHERE ad.id = $1 AND c.clinic_id = $2`,
      [req.params.id, req.clinic.id]
    );
    if (rows.length === 0) throw new ApiError(404, 'Appeal draft not found.');
    res.json({ ok: true, draft: cleanDraft(rows[0]) });
  } catch (err) {
    next(err);
  }
});

router.get('/appeal-drafts/:id/download', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT ad.* FROM appeal_drafts ad JOIN claims c ON c.id = ad.claim_id
        WHERE ad.id = $1 AND c.clinic_id = $2`,
      [req.params.id, req.clinic.id]
    );
    if (rows.length === 0) throw new ApiError(404, 'Appeal draft not found.');
    const draft = rows[0];
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="appeal-claim-${draft.claim_id}-draft-${draft.id}.txt"`);
    res.send(draft.draft_text);
  } catch (err) {
    next(err);
  }
});

router.patch('/appeal-drafts/:id', requireWrite, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT ad.* FROM appeal_drafts ad JOIN claims c ON c.id = ad.claim_id
        WHERE ad.id = $1 AND c.clinic_id = $2`,
      [req.params.id, req.clinic.id]
    );
    if (rows.length === 0) throw new ApiError(404, 'Appeal draft not found.');
    const draft = rows[0];
    if (draft.status === 'filed') {
      throw new ApiError(409, 'This draft was already filed — filed drafts cannot be edited.');
    }
    if (req.body.status !== undefined && !['draft', 'ready'].includes(req.body.status)) {
      throw new ApiError(400, "Status must be draft or ready (use the file action to mark a draft filed).");
    }
    const updated = await applyMerge(query, 'appeal_drafts', draft, ['draft_text', 'status'], req.body);
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity: 'appeal_draft', entityId: updated.id, action: 'update', detail: { changed: Object.keys(req.body) } });
    res.json({ ok: true, draft: cleanDraft(updated) });
  } catch (err) {
    next(err);
  }
});

/** Mark a draft filed — the denial moves to 'appealing'. */
router.post('/appeal-drafts/:id/file', requireWrite, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT ad.* FROM appeal_drafts ad JOIN claims c ON c.id = ad.claim_id
        WHERE ad.id = $1 AND c.clinic_id = $2`,
      [req.params.id, req.clinic.id]
    );
    if (rows.length === 0) throw new ApiError(404, 'Appeal draft not found.');
    const draft = rows[0];
    if (draft.status === 'filed') {
      throw new ApiError(409, 'This draft was already filed.');
    }
    const updated = await query(
      "UPDATE appeal_drafts SET status = 'filed', updated_at = now() WHERE id = $1 RETURNING *",
      [draft.id]
    );
    await query("UPDATE denials SET status = 'appealing', updated_at = now() WHERE id = $1 AND status IN ('open', 'appealed')", [draft.denial_id]);
    const denial = (await query('SELECT * FROM denials WHERE id = $1', [draft.denial_id])).rows[0];
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'appeal_draft', entityId: draft.id,
      action: 'file', detail: { denial_id: draft.denial_id, denial_status: denial ? denial.status : null },
    });
    res.json({ ok: true, draft: cleanDraft(updated.rows[0]), denialStatus: denial ? denial.status : null });
  } catch (err) {
    next(err);
  }
});

/** Delete a draft — the denial itself is never deleted with it. */
router.delete('/appeal-drafts/:id', requireWrite, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT ad.* FROM appeal_drafts ad JOIN claims c ON c.id = ad.claim_id
        WHERE ad.id = $1 AND c.clinic_id = $2`,
      [req.params.id, req.clinic.id]
    );
    if (rows.length === 0) throw new ApiError(404, 'Appeal draft not found.');
    await query('DELETE FROM appeal_drafts WHERE id = $1', [rows[0].id]);
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity: 'appeal_draft', entityId: rows[0].id, action: 'delete', detail: { denial_id: rows[0].denial_id } });
    res.json({ ok: true, deleted: true, note: 'The denial itself was kept — only the draft was deleted.' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
