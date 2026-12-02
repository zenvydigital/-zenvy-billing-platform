'use strict';

/**
 * Pass 12 verification test — Zenvy Agent task-run model (Worker F).
 *
 * Runs the real agent router over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real keys, no real data. The
 * agent router is mounted in this test's own Express app (auth +
 * clinics + agent), like the other Pass 12 feature tests.
 *
 * Covers:
 *   - intent parsing (unit): every kind from plain words + unknown
 *     input (never hallucinates an action — it says what it did not
 *     understand and lists what it CAN do).
 *   - task starts 202 and completes with steps recorded (queued →
 *     running → done) via polling, for every kind: appeal-letter,
 *     batch-eligibility, weekly-report, scrub-claims, ar-follow-up,
 *     auth-renewals, brief, unknown.
 *   - background status transitions visible on GET /tasks and
 *     GET /tasks/:id (list newest first, progress "step X of Y").
 *   - resume of a stale running task: a task reset to 'running'
 *     with a 10-minute-old updated_at resumes on the next poll and
 *     finishes WITHOUT repeating a side effect (no second appeal
 *     draft); a fresh running task is NOT resumed.
 *   - cross-clinic 403, unauthenticated 401, unsubscribed clinic
 *     402, viewer 403 on starting a task; empty / too-long message
 *     400; unknown task id 404.
 *   - audit rows for task start + completion (entity 'agent_task').
 *   - guardrails: no real submission / payment / delete happens —
 *     appeal draft stays 'draft', denial stays open, no payer call
 *     is made, no email is sent, nothing is deleted, clinic B is
 *     untouched.
 *
 * Run with: node test/pass12-agent-tasks.test.js
 */

process.env.JWT_SECRET = 'test-jwt-secret-for-pass12-agent-tasks';
process.env.NODE_ENV = 'test';
delete process.env.GEMINI_API_KEY;

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { newDb } = require('pg-mem');
const express = require('express');

const realFetch = global.fetch;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

async function main() {
  const db = newDb();
  db.public.registerFunction({
    name: 'char_length', args: ['text'], returns: 'int',
    implementation: (s) => (s === null || s === undefined ? null : [...s].length),
  });
  db.public.registerFunction({
    name: 'length', args: ['text'], returns: 'int',
    implementation: (s) => (s === null || s === undefined ? null : [...s].length),
  });
  const { Pool } = db.adapters.createPg();
  const memPool = new Pool();
  const dbMod = require('../src/db');
  dbMod.setPool(memPool);
  const { migrate } = require('../src/migrate');
  await migrate();
  console.log('[test] migrations applied to in-memory DB');

  // --- intent parsing (unit, no HTTP) ----------------------------------
  const { parseIntent, CAPABILITIES } = require('../src/agent-tasks');
  let intent = parseIntent('appeal this denial');
  check('intent: "appeal this denial" → appeal-letter, no denial id yet',
    intent.kind === 'appeal-letter' && intent.action === 'appeal-letter' && !intent.params.denialId);
  intent = parseIntent('Please appeal denial 12 for me');
  check('intent: "appeal denial 12" → appeal-letter with denialId 12',
    intent.kind === 'appeal-letter' && intent.params.denialId === 12 && intent.title === 'Appeal denial #12');
  intent = parseIntent('check eligibility for these patients');
  check('intent: "check eligibility for these patients" → batch-eligibility',
    intent.kind === 'batch-eligibility' && intent.title === 'Check eligibility for active patients');
  intent = parseIntent('prepare my weekly report');
  check('intent: "prepare my weekly report" → weekly-report',
    intent.kind === 'weekly-report');
  intent = parseIntent('scrub my claims');
  check('intent: "scrub my claims" → scrub-claims',
    intent.kind === 'scrub-claims');
  intent = parseIntent('can you check claims before we submit?');
  check('intent: "check claims" → scrub-claims',
    intent.kind === 'scrub-claims');
  intent = parseIntent('follow up on old AR');
  check('intent: "follow up on old AR" → ar-follow-up',
    intent.kind === 'ar-follow-up');
  intent = parseIntent('chase the unpaid claims');
  check('intent: "chase the unpaid claims" → ar-follow-up',
    intent.kind === 'ar-follow-up');
  intent = parseIntent('which authorizations are expiring?');
  check('intent: "which authorizations are expiring?" → auth-renewals',
    intent.kind === 'auth-renewals');
  intent = parseIntent('how are we doing?');
  check('intent: "how are we doing?" → brief',
    intent.kind === 'brief');
  intent = parseIntent('give me a brief');
  check('intent: "give me a brief" → brief',
    intent.kind === 'brief');
  intent = parseIntent('book me a flight to Paris');
  check('intent: unknown input → kind unknown, never a made-up action',
    intent.kind === 'unknown' && intent.unknown === true && intent.action === null);
  check('intent: unknown input lists what the agent CAN do',
    Array.isArray(intent.capabilities) && intent.capabilities.length >= 7
    && intent.capabilities.some((c) => /appeal/i.test(c))
    && intent.capabilities.some((c) => /weekly report/i.test(c)));
  check('intent: CAPABILITIES export matches the unknown list',
    CAPABILITIES.length >= 7 && CAPABILITIES[0] === intent.capabilities[0]);

  // --- test app: only the routes this feature needs --------------------
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use('/api/clinics/:clinicId/agent', require('../src/routes/agent'));
  app.use((err, req, res, next) => {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    console.error('[error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server.' });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  let cookie = '';
  async function req(method, path, body, useCookie) {
    const headers = { 'Content-Type': 'application/json' };
    const c = useCookie !== undefined ? useCookie : cookie;
    if (c) headers.Cookie = c;
    const r = await realFetch(base + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  const d = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;

  /** Poll GET /tasks/:id until the task is done/failed (or timeout). */
  async function waitForTask(id, useCookie, timeoutMs = 10000) {
    const start = Date.now();
    let last = null;
    while (Date.now() - start < timeoutMs) {
      const r = await req('GET', `/api/clinics/${clinicA}/agent/tasks/${id}`, undefined, useCookie);
      last = r.json && r.json.task;
      if (r.status === 200 && last && (last.status === 'done' || last.status === 'failed')) return last;
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error(`task ${id} did not finish in ${timeoutMs}ms (last: ${JSON.stringify(last)})`);
  }
  async function startTask(message, useCookie) {
    const r = await req('POST', `/api/clinics/${clinicA}/agent/tasks`, { message }, useCookie);
    assert.equal(r.status, 202, `expected 202 starting "${message}", got ${r.status}: ${JSON.stringify(r.json)}`);
    assert.ok(r.json.task && r.json.task.id, '202 carries the task id');
    return r.json.task;
  }

  // --- bootstrap ------------------------------------------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('owner login works', r.status === 200 && !!cookie);
  const ownerCookie = cookie;

  r = await req('POST', '/api/clinics', { name: 'Tasks Clinic A', city: 'Columbus', state: 'OH' }, ownerCookie);
  check('clinic A created', r.status === 201);
  const clinicA = r.json.clinic.id;
  r = await req('POST', '/api/clinics', { name: 'Tasks Clinic B', city: 'Austin', state: 'TX' }, ownerCookie);
  check('clinic B created', r.status === 201);
  const clinicB = r.json.clinic.id;
  await memPool.query("UPDATE clinics SET subscription_status = 'active' WHERE id IN ($1, $2)", [clinicA, clinicB]);
  r = await req('POST', '/api/clinics', { name: 'Tasks Clinic D (unsubscribed)', city: 'Miami', state: 'FL' }, ownerCookie);
  check('clinic D created (status none)', r.status === 201);
  const clinicD = r.json.clinic.id;

  const hash = await bcrypt.hash('password123', 10);
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic B Owner', 'b-owner@example.com', $2, 'owner', TRUE)",
    [clinicB, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic A Viewer', 'a-viewer@example.com', $2, 'viewer', TRUE)",
    [clinicA, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic D Owner', 'd-owner@example.com', $2, 'owner', TRUE)",
    [clinicD, hash]
  );
  r = await req('POST', '/api/auth/login', { email: 'b-owner@example.com', password: 'password123' });
  check('clinic B owner login works', r.status === 200 && !!r.setCookie);
  const bCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'a-viewer@example.com', password: 'password123' });
  check('clinic A viewer login works', r.status === 200 && !!r.setCookie);
  const viewerCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'd-owner@example.com', password: 'password123' });
  check('clinic D owner login works', r.status === 200 && !!r.setCookie);
  const dCookie = r.setCookie;

  // --- seed clinic A (same shape as the Pass 11 agent fixture) --------
  const [patLM] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'L.M.', 'Aetna', 'active') RETURNING *", [clinicA]);
  const [patAB] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'A.B.', 'BCBS', 'active') RETURNING *", [clinicA]);
  const [authLM] = await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes, total_units, units_used, start_date, end_date, status)
     VALUES ($1, $2, 'AUTH-LM-1', 'Aetna', '97153,97155', 40, 30, $3, $4, 'active') RETURNING *`,
    [clinicA, patLM.id, d(-30), d(5)]);
  const [claim1] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 4, 400, 0, 'submitted') RETURNING *`,
    [clinicA, patLM.id, authLM.id, d(-100)]);
  const [claim2] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 4, 200, 50, 'partial') RETURNING *`,
    [clinicA, patLM.id, authLM.id, d(-70)]);
  const [claim3] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 4, 300, 300, 'paid') RETURNING *`,
    [clinicA, patAB.id, authLM.id, d(-10)]);
  const [claim4] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 4, 150, 0, 'draft') RETURNING *`,
    [clinicA, patAB.id, authLM.id, d(-5)]);
  const [claim5] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 2, 0, 0, 'draft') RETURNING *`,
    [clinicA, patLM.id, authLM.id, d(-3)]);
  const [denial1] = await q(
    `INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline)
     VALUES ($1, $2, $3, 'CO-97', 'Included in another payment.', 'open', $4) RETURNING *`,
    [clinicA, claim1.id, patLM.id, d(10)]);
  const [denial2] = await q(
    `INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline)
     VALUES ($1, $2, $3, 'CO-197', 'Authorization absent.', 'open', $4) RETURNING *`,
    [clinicA, claim2.id, patLM.id, d(3)]);

  // --- seed clinic B (scoping proof) -----------------------------------
  const [patB] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'B.B.', 'UHC', 'active') RETURNING *", [clinicB]);
  const [claimB] = await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, '97153', 4, 900, 0, 'submitted') RETURNING *`,
    [clinicB, patB.id, d(-40)]);
  const [denialB] = await q(
    `INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline)
     VALUES ($1, $2, $3, 'CO-16', 'Missing information.', 'open', $4) RETURNING *`,
    [clinicB, claimB.id, patB.id, d(12)]);

  // --- guards: auth, scoping, subscription, viewer, validation --------
  r = await req('POST', `/api/clinics/${clinicA}/agent/tasks`, { message: 'appeal this denial' }, '');
  check('starting a task without a session is 401', r.status === 401);
  r = await req('POST', `/api/clinics/${clinicA}/agent/tasks`, { message: 'appeal this denial' }, bCookie);
  check('clinic B user gets 403 starting a task on clinic A', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicD}/agent/tasks`, { message: 'appeal this denial' }, dCookie);
  check('unsubscribed clinic D gets 402 starting a task', r.status === 402);
  r = await req('GET', `/api/clinics/${clinicD}/agent/tasks`, undefined, dCookie);
  check('unsubscribed clinic D gets 402 listing tasks', r.status === 402);
  r = await req('POST', `/api/clinics/${clinicA}/agent/tasks`, { message: 'prepare my weekly report' }, viewerCookie);
  check('viewer gets 403 starting a task', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/agent/tasks`, { message: '   ' }, ownerCookie);
  check('empty message is 400', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicA}/agent/tasks`, { message: 'x'.repeat(2001) }, ownerCookie);
  check('message over 2000 chars is 400', r.status === 400);
  r = await req('GET', `/api/clinics/${clinicA}/agent/tasks/999999`, undefined, ownerCookie);
  check('unknown task id is 404', r.status === 404);
  r = await req('GET', `/api/clinics/${clinicA}/agent/tasks`, undefined, ownerCookie);
  check('task list starts empty', r.status === 200 && r.json.ok === true && Array.isArray(r.json.tasks) && r.json.tasks.length === 0);

  // --- task: appeal-letter ("appeal this denial" → oldest open) -------
  const draftsBefore = (await q('SELECT count(*)::int AS n FROM appeal_drafts'))[0].n;
  const appealTask = await startTask('appeal this denial', ownerCookie);
  check('appeal task starts 202 as queued/running with 3 steps',
    (appealTask.status === 'queued' || appealTask.status === 'running')
    && appealTask.kind === 'appeal-letter' && appealTask.stepsTotal === 3
    && appealTask.steps.length === 3 && appealTask.steps.every((s) => s.status === 'pending'));
  // The 202 response already shows the queued state; polling shows the
  // background transitions (queued → running → done).
  const appealDone = await waitForTask(appealTask.id, ownerCookie);
  check('appeal task completes as done via polling',
    appealDone.status === 'done' && appealDone.stepsDone === 3);
  check('appeal task recorded all 3 steps as done, in order',
    appealDone.steps.map((s) => s.name).join('|') === 'Find the denial|Draft the appeal letter|Prepare the completion report'
    && appealDone.steps.every((s) => s.status === 'done'));
  check('appeal task picked the OLDEST open denial first (CO-197, claim #2)',
    appealDone.steps[0].detail && appealDone.steps[0].detail.denialId === denial2.id
    && appealDone.result && appealDone.result.data && appealDone.result.data.denialId === denial2.id);
  check('appeal completion report: plain summary + checked + did + decision',
    typeof appealDone.result.summary === 'string' && /Appeal draft #\d+ is ready/.test(appealDone.result.summary)
    && Array.isArray(appealDone.result.checked) && appealDone.result.checked.length >= 1
    && Array.isArray(appealDone.result.did) && appealDone.result.did.length === 1
    && Array.isArray(appealDone.result.needsOwnerDecision) && appealDone.result.needsOwnerDecision.length === 1
    && /Nothing was sent to the payer/.test(appealDone.result.approvalNote || ''));
  check('appeal task created exactly one draft, still DRAFT (never filed)',
    (await q('SELECT count(*)::int AS n FROM appeal_drafts'))[0].n === draftsBefore + 1
    && (await q('SELECT status FROM appeal_drafts ORDER BY id DESC LIMIT 1'))[0].status === 'draft');
  check('appeal task left the denial OPEN',
    (await q("SELECT status FROM denials WHERE id = $1", [denial2.id]))[0].status === 'open');
  r = await req('GET', `/api/clinics/${clinicA}/agent/tasks/${appealTask.id}`, undefined, bCookie);
  check('clinic B user gets 403 on clinic A task detail', r.status === 403);

  // --- task: appeal with an explicit denial number ----------------------
  const appeal2 = await startTask(`appeal denial ${denial1.id}`, ownerCookie);
  const appeal2Done = await waitForTask(appeal2.id, ownerCookie);
  check('appeal with an explicit denial number targets that denial (CO-97)',
    appeal2Done.status === 'done' && appeal2Done.result.data.denialId === denial1.id);
  check('appeal with an explicit number created a second draft (one per denial)',
    (await q('SELECT count(*)::int AS n FROM appeal_drafts'))[0].n === draftsBefore + 2);

  // --- task: weekly-report ----------------------------------------------
  const digestsBefore = (await q('SELECT count(*)::int AS n FROM alert_emails'))[0].n;
  const weeklyTask = await startTask('prepare my weekly report', ownerCookie);
  const weeklyDone = await waitForTask(weeklyTask.id, ownerCookie);
  check('weekly-report task completes done with 2 steps',
    weeklyDone.status === 'done' && weeklyDone.stepsTotal === 2 && weeklyDone.stepsDone === 2);
  check('weekly-report result matches the weekly numbers (5 claims, $550 open AR)',
    weeklyDone.result.data.totals.totalClaims === 5 && weeklyDone.result.data.totals.openAr === 550
    && weeklyDone.result.data.week.claimsCreated === 5);
  check('weekly-report summary is plain friendly words with real numbers',
    /5 claims created/.test(weeklyDone.result.summary) && /550/.test(weeklyDone.result.summary));
  check('weekly-report sent NO email and created NO digest row',
    (await q('SELECT count(*)::int AS n FROM alert_emails'))[0].n === digestsBefore);

  // --- task: batch-eligibility -------------------------------------------
  const eligTask = await startTask('check eligibility for these patients', ownerCookie);
  const eligDone = await waitForTask(eligTask.id, ownerCookie);
  check('batch-eligibility task completes done',
    eligDone.status === 'done' && eligDone.stepsDone === 3);
  check('batch-eligibility created 2 pending verifications (never a live check)',
    eligDone.result.data.created === 2 && eligDone.result.data.skipped === 0
    && (await q("SELECT count(*)::int AS n FROM verifications WHERE clinic_id = $1 AND status = 'pending'", [clinicA]))[0].n === 2);

  // --- task: scrub-claims --------------------------------------------------
  const scrubTask = await startTask('scrub my claims', ownerCookie);
  const scrubDone = await waitForTask(scrubTask.id, ownerCookie);
  check('scrub-claims task completes done',
    scrubDone.status === 'done' && scrubDone.stepsDone === 3);
  check('scrub-claims checked the 2 draft claims: 1 passed, 1 failed',
    scrubDone.result.data.checked === 2 && scrubDone.result.data.passed === 1 && scrubDone.result.data.failed === 1);
  check('scrub-claims lists the fix for the owner (claim #5, $0 amount)',
    scrubDone.result.needsOwnerDecision.some((s) => s.includes(`#${claim5.id}`) && /amount/i.test(s)));
  check('scrub-claims moved the passing draft to READY, left the failed one draft',
    (await q("SELECT status FROM claims WHERE id = $1", [claim4.id]))[0].status === 'ready'
    && (await q("SELECT status FROM claims WHERE id = $1", [claim5.id]))[0].status === 'draft');

  // --- task: ar-follow-up ----------------------------------------------------
  const callsBefore = (await q('SELECT count(*)::int AS n FROM payer_calls'))[0].n;
  const arTask = await startTask('follow up on old AR', ownerCookie);
  const arDone = await waitForTask(arTask.id, ownerCookie);
  check('ar-follow-up task completes done',
    arDone.status === 'done' && arDone.stepsDone === 3);
  check('ar-follow-up prioritises the OLDEST claim first (#1, 100 days, $400)',
    arDone.result.data.oldestFirst === claim1.id
    && arDone.result.data.prioritized[0].claimId === claim1.id
    && arDone.result.data.draft.script.includes(`#${claim1.id}`)
    && arDone.result.data.draft.script.includes('400.00'));
  check('ar-follow-up made NO payer call and changed NO claim',
    (await q('SELECT count(*)::int AS n FROM payer_calls'))[0].n === callsBefore
    && (await q("SELECT status FROM claims WHERE id = $1", [claim1.id]))[0].status === 'submitted');

  // --- task: auth-renewals -----------------------------------------------------
  const authTask = await startTask('which authorizations are expiring?', ownerCookie);
  const authDone = await waitForTask(authTask.id, ownerCookie);
  check('auth-renewals task completes done',
    authDone.status === 'done' && authDone.stepsDone === 2);
  check('auth-renewals checklist names the real auth (AUTH-LM-1, 5 days, 10 units)',
    authDone.result.data.expiring === 1
    && authDone.result.data.checklists[0].authNumber === 'AUTH-LM-1'
    && authDone.result.data.checklists[0].daysLeft === 5
    && authDone.result.data.checklists[0].unitsRemaining === 10);
  check('auth-renewals changed NO authorization row',
    (await q("SELECT status FROM authorizations WHERE id = $1", [authLM.id]))[0].status === 'active');

  // --- task: brief ---------------------------------------------------------------
  const briefTask = await startTask('how are we doing?', ownerCookie);
  const briefDone = await waitForTask(briefTask.id, ownerCookie);
  check('brief task completes done with the real numbers in the summary',
    briefDone.status === 'done' && /2 open denial/.test(briefDone.result.summary) && /550/.test(briefDone.result.summary));
  check('brief result carries what was checked and the top actions for the owner',
    briefDone.result.checked.length >= 3 && briefDone.result.needsOwnerDecision.length >= 1);

  // --- task: unknown input ---------------------------------------------------------
  const draftsBeforeUnknown = (await q('SELECT count(*)::int AS n FROM appeal_drafts'))[0].n;
  const verifsBeforeUnknown = (await q("SELECT count(*)::int AS n FROM verifications WHERE clinic_id = $1", [clinicA]))[0].n;
  const unknownTask = await startTask('book me a flight to Paris', ownerCookie);
  const unknownDone = await waitForTask(unknownTask.id, ownerCookie);
  check('unknown task completes as done (not failed) with one step',
    unknownDone.status === 'done' && unknownDone.stepsTotal === 1 && unknownDone.stepsDone === 1);
  check('unknown task says plainly what it did NOT understand + lists what it CAN do',
    /didn't understand/.test(unknownDone.result.summary)
    && Array.isArray(unknownDone.result.capabilities) && unknownDone.result.capabilities.length >= 7
    && unknownDone.result.did.length === 0);
  check('unknown task did NOTHING — no draft, no verification, no claim changed',
    (await q('SELECT count(*)::int AS n FROM appeal_drafts'))[0].n === draftsBeforeUnknown
    && (await q("SELECT count(*)::int AS n FROM verifications WHERE clinic_id = $1", [clinicA]))[0].n === verifsBeforeUnknown);

  // --- task: appeal for a denial that does not exist → failed, plainly --------------
  const badTask = await startTask('appeal denial 999999', ownerCookie);
  const badDone = await waitForTask(badTask.id, ownerCookie);
  check('appeal for a missing denial fails with a plain error (task failed, step failed)',
    badDone.status === 'failed' && /not found in this clinic/.test(badDone.error || '')
    && badDone.steps[0].status === 'failed' && badDone.stepsDone === 0);

  // --- list: newest first, with progress ----------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/agent/tasks`, undefined, ownerCookie);
  check('task list returns 200 with newest first',
    r.status === 200 && r.json.tasks.length >= 9 && r.json.tasks[0].id === badTask.id);
  check('task list rows carry title, status pill data and step progress',
    r.json.tasks.every((t) => typeof t.title === 'string' && typeof t.status === 'string'
      && typeof t.stepsTotal === 'number' && typeof t.stepsDone === 'number'
      && Array.isArray(t.steps)));
  check('task list never shows clinic B tasks',
    !r.json.tasks.some((t) => t.title.includes('CO-16')));

  // --- resume: a stale running task resumes on poll, without repeating work ------------
  // Reset the first appeal task to 'running' with a 10-minute-old
  // updated_at and its steps back to pending — as if the instance
  // working it froze mid-task. The next poll must resume it, and the
  // appeal step must REUSE the existing draft (no second draft).
  const draftsBeforeResume = (await q('SELECT count(*)::int AS n FROM appeal_drafts'))[0].n;
  const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  await memPool.query(
    "UPDATE agent_tasks SET status = 'running', result = NULL, error = NULL, updated_at = $2 WHERE id = $1",
    [appealTask.id, staleAt]
  );
  await memPool.query(
    "UPDATE agent_task_steps SET status = 'pending', detail = NULL WHERE task_id = $1",
    [appealTask.id]
  );
  r = await req('GET', `/api/clinics/${clinicA}/agent/tasks/${appealTask.id}`, undefined, ownerCookie);
  check('polling a stale running task returns it (resume kicked off)',
    r.status === 200 && (r.json.task.status === 'running' || r.json.task.status === 'done'));
  const resumed = await waitForTask(appealTask.id, ownerCookie);
  check('stale task resumed and completed via polling',
    resumed.status === 'done' && resumed.stepsDone === 3);
  check('resumed appeal task did NOT create a second draft (idempotent reuse)',
    (await q('SELECT count(*)::int AS n FROM appeal_drafts'))[0].n === draftsBeforeResume
    && (await q('SELECT count(*)::int AS n FROM appeal_drafts WHERE denial_id = $1', [denial2.id]))[0].n === 1);

  // --- a FRESH running task is NOT resumed ----------------------------------------------
  await memPool.query(
    "UPDATE agent_tasks SET status = 'running', result = NULL, error = NULL, updated_at = now() WHERE id = $1",
    [briefTask.id]
  );
  await memPool.query(
    "UPDATE agent_task_steps SET status = 'pending', detail = NULL WHERE task_id = $1 AND name = 'Write the brief'",
    [briefTask.id]
  );
  r = await req('GET', `/api/clinics/${clinicA}/agent/tasks/${briefTask.id}`, undefined, ownerCookie);
  check('a fresh running task is NOT resumed by polling (still running)',
    r.status === 200 && r.json.task.status === 'running');
  // Tidy up so the guardrail counts below are not confused by the
  // artificially-stuck task.
  await memPool.query("UPDATE agent_tasks SET status = 'failed', error = 'test cleanup' WHERE id = $1", [briefTask.id]);

  // --- audit rows -------------------------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/audit?limit=500`, undefined, ownerCookie);
  check('audit has agent_task start rows',
    r.json.audit.some((a) => a.entity === 'agent_task' && a.action === 'task-started'));
  check('audit has agent_task completion rows (done + failed)',
    r.json.audit.some((a) => a.entity === 'agent_task' && a.action === 'task-completed' && a.detail && a.detail.status === 'done')
    && r.json.audit.some((a) => a.entity === 'agent_task' && a.action === 'task-completed' && a.detail && a.detail.status === 'failed'));
  check('audit start row names the kind (appeal-letter)',
    r.json.audit.some((a) => a.entity === 'agent_task' && a.action === 'task-started' && a.detail && a.detail.kind === 'appeal-letter'));

  // --- guardrail aggregate: nothing irreversible happened -------------------------------------
  check('guardrail: no claim was submitted by any task',
    (await q("SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1 AND status = 'submitted'", [clinicA]))[0].n === 1);
  check('guardrail: no payment was recorded (paid totals unchanged)',
    Number((await q("SELECT COALESCE(SUM(paid_amount),0) AS t FROM claims WHERE clinic_id = $1", [clinicA]))[0].t) === 350);
  check('guardrail: no appeal draft was filed',
    (await q("SELECT count(*)::int AS n FROM appeal_drafts WHERE status = 'filed'"))[0].n === 0);
  check('guardrail: nothing was deleted (5 claims, 2 denials, 2 patients in clinic A)',
    (await q("SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1", [clinicA]))[0].n === 5
    && (await q("SELECT count(*)::int AS n FROM denials WHERE clinic_id = $1", [clinicA]))[0].n === 2
    && (await q("SELECT count(*)::int AS n FROM patients WHERE clinic_id = $1", [clinicA]))[0].n === 2);
  check('guardrail: no denial changed status (2 still open)',
    (await q("SELECT count(*)::int AS n FROM denials WHERE clinic_id = $1 AND status = 'open'", [clinicA]))[0].n === 2);
  check('guardrail: clinic B untouched by clinic A tasks (still 1 claim, 1 denial, $900 AR)',
    (await q("SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1", [clinicB]))[0].n === 1
    && (await q("SELECT count(*)::int AS n FROM denials WHERE clinic_id = $1", [clinicB]))[0].n === 1
    && (await q("SELECT count(*)::int AS n FROM appeal_drafts WHERE denial_id = $1", [denialB.id]))[0].n === 0);

  server.close();
  global.fetch = realFetch;
  console.log(`\n[pass12] agent-tasks: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  global.fetch = realFetch;
  process.exit(1);
});
