'use strict';

/**
 * Demo data loader — one clearly-labelled sample clinic so a new clinic
 * owner can see the platform working before importing real data.
 *
 * Demo clinic: "Demo Clinic — SAMPLE DATA" (is_demo, BAA signed because
 * it is sample data, never real patient data). Contains:
 *   - 3 sample patients (initials only): L.M., T.K., A.B.
 *   - 2 authorizations (one expiring in 9 days), 3 verifications
 *   - 2 completed sessions, 4 claims (one clean, one the scrubber
 *     catches, one paid, one denied with an open appeal deadline)
 *   - 1 open denial (CO-97), 1 sample referral, 1 demo ERA line
 *     (posted, $240 — the record of the paid claim's payment)
 * Real ERA lines are financial records with no delete path; demo ERA
 * lines (is_demo) are the only exception and only the remove path
 * below deletes them.
 *
 * One-click remove deletes the demo clinic and every record under it,
 * in dependency order. Only a Zenvy platform owner can load/remove.
 */

const express = require('express');
const { query, getPool } = require('../db');
const { ApiError, isoDate } = require('../util');
const { requireAuth, requireOwner, requireClinicOwner, loadClinic } = require('../middleware');
const { audit } = require('../audit');
const { loadClinicSampleData } = require('../sample-data');
const { getClientIp } = require('../security');

const router = express.Router();
router.use(requireAuth, requireOwner);

/* ------------------------------------------------------------------ */
/* Agent-task cleanup (Pass 13.3, issue 4).                           */
/*                                                                     */
/* The 2 Dec demo wipe deleted appeal_drafts + denials + claims but   */
/* left agent_tasks behind, so a Done task ("Appeal the oldest open   */
/* denial", 3 of 3 steps, result referencing draft #1) survived while */
/* its draft was gone — the task list showed a stale Done and Appeals */
/* correctly showed "No appeal drafts yet". Demo remove must delete   */
/* the tasks tied to the demo data it deletes, and nothing else.      */
/*                                                                     */
/* A task is tied to the deleted demo data when any id it references  */
/* — draftId / denialId / claimId (or claimIds) in its stored input,  */
/* its result, or any step detail — falls in the deleted sets. Ids    */
/* are matched PER KEY (draft ids, denial ids and claim ids live in   */
/* different tables and can collide numerically, so the three sets    */
/* are never merged). Only tasks in the clinic being cleaned are      */
/* ever considered, so an unrelated clinic's tasks can never match.   */
/* Steps are deleted explicitly (the FK cascades on real Postgres,    */
/* but the explicit delete keeps the remove working the same way in   */
/* the pg-mem harness, which does not enforce cascades).              */
/* ------------------------------------------------------------------ */

/** Collect every id a stored JSON value references, split by key. */
function collectTaskRefs(value, out) {
  if (value === null || value === undefined) return;
  let parsed = value;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { return; }
  }
  if (Array.isArray(parsed)) {
    for (const item of parsed) collectTaskRefs(item, out);
    return;
  }
  if (typeof parsed !== 'object') return;
  for (const [key, val] of Object.entries(parsed)) {
    if (key === 'draftId' && Number.isInteger(val)) out.draftIds.add(val);
    else if (key === 'denialId' && Number.isInteger(val)) out.denialIds.add(val);
    else if (key === 'claimId' && Number.isInteger(val)) out.claimIds.add(val);
    else if (key === 'claimIds' && Array.isArray(val)) {
      for (const id of val) if (Number.isInteger(id)) out.claimIds.add(id);
    } else {
      collectTaskRefs(val, out);
    }
  }
}

/**
 * Delete the agent tasks (and their steps) in this clinic whose
 * stored input / result / step details reference any of the deleted
 * demo ids. Returns the number of tasks deleted. `q` is the
 * transaction-bound query function of the surrounding remove.
 */
async function deleteTasksForDemoData(q, clinicId, deleted) {
  const { rows } = await q(
    `SELECT t.id, t.input, t.result, s.detail AS step_detail
       FROM agent_tasks t LEFT JOIN agent_task_steps s ON s.task_id = t.id
      WHERE t.clinic_id = $1`,
    [clinicId]
  );
  const byTask = new Map();
  for (const row of rows) {
    if (!byTask.has(row.id)) byTask.set(row.id, []);
    byTask.get(row.id).push(row);
  }
  let removed = 0;
  for (const [taskId, taskRows] of byTask) {
    const refs = { draftIds: new Set(), denialIds: new Set(), claimIds: new Set() };
    for (const row of taskRows) {
      collectTaskRefs(row.input, refs);
      collectTaskRefs(row.result, refs);
      collectTaskRefs(row.step_detail, refs);
    }
    const tied = [...refs.draftIds].some((id) => deleted.draftIds.has(id))
      || [...refs.denialIds].some((id) => deleted.denialIds.has(id))
      || [...refs.claimIds].some((id) => deleted.claimIds.has(id));
    if (!tied) continue;
    await q('DELETE FROM agent_task_steps WHERE task_id = $1', [taskId]);
    await q('DELETE FROM agent_tasks WHERE id = $1', [taskId]);
    removed += 1;
  }
  return removed;
}

/** Read the ids of the demo rows a remove is about to delete (read first — the deletes below erase them). */
async function idsOf(q, sql, params) {
  return new Set((await q(sql, params)).rows.map((r) => r.id));
}

router.post('/load', async (req, res, next) => {
  try {
    if (req.user.clinic_id !== null) {
      throw new ApiError(403, 'Only the Zenvy platform owner can load demo data.');
    }
    const existing = await query("SELECT id FROM clinics WHERE is_demo = TRUE AND name = 'Demo Clinic — SAMPLE DATA' LIMIT 1");
    if (existing.rows.length > 0) {
      throw new ApiError(409, 'Demo data is already loaded. Remove it first if you want to reload it.');
    }
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const q = (t, p) => client.query(t, p);

      const clinic = (await q(
        `INSERT INTO clinics (name, city, state, timezone, baa_signed, alerts_enabled, is_demo)
         VALUES ('Demo Clinic — SAMPLE DATA', 'Sample City', 'OH', 'America/New_York', TRUE, TRUE, TRUE) RETURNING *`
      )).rows[0];
      const cid = clinic.id;

      await loadClinicSampleData(q, cid);

      await client.query('COMMIT');
      await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: cid, entity: 'demo', entityId: cid, action: 'load', detail: { clinic: 'Demo Clinic — SAMPLE DATA' } });
      res.status(201).json({
        ok: true,
        demo: {
          clinicId: cid,
          name: 'Demo Clinic — SAMPLE DATA',
          note: 'Sample data only — no real patients. Remove it any time from Demo Data.',
        },
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

/** Remove all demo data, in dependency order (ERA lines and appeal drafts
 *  exist too once the demo clinic has been used in an e2e run). */
router.post('/remove', async (req, res, next) => {
  try {
    if (req.user.clinic_id !== null) {
      throw new ApiError(403, 'Only the Zenvy platform owner can remove demo data.');
    }
    const demos = await query('SELECT id, name FROM clinics WHERE is_demo = TRUE');
    if (demos.rows.length === 0) {
      return res.json({ ok: true, removed: 0, note: 'No demo data to remove.' });
    }
    const pool = getPool();
    const client = await pool.connect();
    let removedClinics = 0;
    try {
      await client.query('BEGIN');
      const q = (t, p) => client.query(t, p);
      for (const demo of demos.rows) {
        const cid = demo.id;
        // Agent tasks tied to this demo data go first (Pass 13.3,
        // issue 4): a Done appeal task whose draft is deleted below
        // must not survive as a stale Done. The ids are read before
        // the deletes erase them.
        const deleted = {
          draftIds: await idsOf(q, 'SELECT id FROM appeal_drafts WHERE claim_id IN (SELECT id FROM claims WHERE clinic_id = $1)', [cid]),
          denialIds: await idsOf(q, 'SELECT id FROM denials WHERE clinic_id = $1', [cid]),
          claimIds: await idsOf(q, 'SELECT id FROM claims WHERE clinic_id = $1', [cid]),
        };
        await deleteTasksForDemoData(q, cid, deleted);
        // The demo clinic row itself is deleted below, and
        // agent_tasks.clinic_id is ON DELETE RESTRICT — so any task
        // still left in this clinic (e.g. a weekly report with no
        // demo references) must go too. Every task in a deleted demo
        // clinic is demo data by definition; tasks in other clinics
        // are never touched here.
        await q('DELETE FROM agent_task_steps WHERE task_id IN (SELECT id FROM agent_tasks WHERE clinic_id = $1)', [cid]);
        await q('DELETE FROM agent_tasks WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM payer_calls WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM payer_call_queue WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM appeal_drafts WHERE claim_id IN (SELECT id FROM claims WHERE clinic_id = $1)', [cid]);
        await q('DELETE FROM era_lines WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM denials WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM claims WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM sessions WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM authorizations WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM verifications WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM referrals WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM patients WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM users WHERE clinic_id = $1', [cid]);
        await q('DELETE FROM clinics WHERE id = $1', [cid]);
        removedClinics += 1;
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: null, entity: 'demo', entityId: null, action: 'remove', detail: { clinics_removed: removedClinics } });
    res.json({ ok: true, removed: removedClinics });
  } catch (err) {
    next(err);
  }
});

// ------------------------------------------------- clinic-scoped sample data
//
// Pass 5: a clinic owner loads sample data into THEIR OWN clinic
// (the platform demo loader above is Zenvy-owner-only and creates a
// separate demo clinic the clinic user must never see). Same sample set —
// 3 patients (initials only), 2 authorizations, 3 verifications,
// 2 sessions, 4 claims, 1 open denial, 1 sample referral, 1 demo ERA
// line — all marked is_demo, so the clinic's real data is never mixed
// with it. The clinic's BAA flag is NOT touched: sample data is not real
// patient data, and the hard BAA gate still blocks real patient entry
// until the BAA is recorded.
// Remove deletes ONLY the sample rows inside this clinic.

const clinicDemo = express.Router({ mergeParams: true });
clinicDemo.use(requireAuth, loadClinic, requireClinicOwner);

clinicDemo.post('/load', async (req, res, next) => {
  try {
    const cid = req.clinic.id;
    const existing = await query(
      'SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE LIMIT 1',
      [cid]
    );
    if (existing.rows.length > 0) {
      throw new ApiError(409, 'Sample data is already loaded in this clinic. Remove it first if you want to reload it.');
    }
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const q = (t, p) => client.query(t, p);

      await loadClinicSampleData(q, cid);

      await client.query('COMMIT');
      await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: cid, entity: 'demo', entityId: cid, action: 'load', detail: { clinic: req.clinic.name, scope: 'own-clinic' } });
      res.status(201).json({
        ok: true,
        demo: {
          clinicId: cid,
          name: req.clinic.name,
          note: 'Sample data only — no real patients. Remove it any time from the dashboard checklist.',
        },
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

clinicDemo.post('/remove', async (req, res, next) => {
  try {
    const cid = req.clinic.id;
    const pool = getPool();
    const client = await pool.connect();
    let removed = { patients: 0, claims: 0, tasks: 0 };
    try {
      await client.query('BEGIN');
      const q = (t, p) => client.query(t, p);
      // Demo rows are identified through the sample patients (verifications
      // and authorizations carry no is_demo flag) and the sample claims.
      // Demo ERA lines (is_demo) are the only ERA rows ever deleted;
      // real ERA lines have no delete path anywhere in the app.
      const demoPatients = `(SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE)`;
      const demoClaims = `(SELECT id FROM claims WHERE clinic_id = $1 AND is_demo = TRUE)`;
      // Agent tasks tied to the demo data go first (Pass 13.3,
      // issue 4) — same stale-Done trap as the platform remove. The
      // id sets below mirror the delete predicates that follow, so
      // only tasks referencing rows this remove actually deletes
      // are removed; an unrelated task in this clinic survives.
      const deleted = {
        draftIds: await idsOf(q, `SELECT id FROM appeal_drafts WHERE claim_id IN ${demoClaims}`, [cid]),
        denialIds: await idsOf(q, `SELECT id FROM denials WHERE clinic_id = $1 AND claim_id IN ${demoClaims}`, [cid]),
        claimIds: await idsOf(q,
          `SELECT id FROM claims WHERE clinic_id = $1 AND (is_demo = TRUE OR session_id IN (SELECT id FROM sessions WHERE clinic_id = $1 AND patient_id IN ${demoPatients}))`,
          [cid]),
      };
      removed.tasks = await deleteTasksForDemoData(q, cid, deleted);
      await q(`DELETE FROM era_lines WHERE clinic_id = $1 AND is_demo = TRUE`, [cid]);
      await q(`DELETE FROM payer_calls WHERE clinic_id = $1 AND claim_id IN ${demoClaims}`, [cid]);
      await q(`DELETE FROM appeal_drafts WHERE claim_id IN ${demoClaims}`, [cid]);
      await q(`DELETE FROM denials WHERE clinic_id = $1 AND claim_id IN ${demoClaims}`, [cid]);
      await q(`DELETE FROM payer_call_queue WHERE clinic_id = $1 AND claim_id IN ${demoClaims}`, [cid]);
      const claimsDel = await q(
        `DELETE FROM claims WHERE clinic_id = $1 AND (is_demo = TRUE OR session_id IN (SELECT id FROM sessions WHERE clinic_id = $1 AND patient_id IN ${demoPatients}))`,
        [cid]
      );
      removed.claims = claimsDel.rowCount || 0;
      await q(`DELETE FROM sessions WHERE clinic_id = $1 AND patient_id IN ${demoPatients}`, [cid]);
      await q(`DELETE FROM verifications WHERE clinic_id = $1 AND patient_id IN ${demoPatients}`, [cid]);
      await q(`DELETE FROM authorizations WHERE clinic_id = $1 AND patient_id IN ${demoPatients}`, [cid]);
      await q(`DELETE FROM referrals WHERE clinic_id = $1 AND is_demo = TRUE`, [cid]);
      const patientsDel = await q(`DELETE FROM patients WHERE clinic_id = $1 AND is_demo = TRUE`, [cid]);
      removed.patients = patientsDel.rowCount || 0;
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: cid, entity: 'demo', entityId: cid, action: 'remove', detail: { scope: 'own-clinic', ...removed } });
    res.json({ ok: true, removed });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.router = router;
module.exports.clinicDemo = clinicDemo;
