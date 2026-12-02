'use strict';

/**
 * Pass 7 verification test — ERA auto-posting + batch eligibility.
 *
 * Runs the real Express app over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real data, no live payer check.
 *
 * Covers:
 *   ERA import with auto_post: matched lines post immediately (payment
 *   applied to the claim, claim paid/partial), unmatched lines are NEVER
 *   auto-posted and stay in the review queue, posted lines cannot be
 *   posted twice (409), import summary carries autoPosted + matchRate,
 *   GET /era/summary counts by status with collected from POSTED lines
 *   only and matchRate math, manual match/post still works as the
 *   fallback, and clinic scoping throughout.
 *   Batch eligibility: POST /verifications/batch creates one pending
 *   verification per selected patient (payer copied from the patient),
 *   skips patients who already have a pending verification, rejects
 *   patients from another clinic / bad input, results are recorded via
 *   the existing PATCH /verifications/:id (eligible / ineligible with
 *   coverage dates; "needs info" stays pending + a note — it is not a
 *   stored status), and everything is clinic-scoped and audited.
 *
 * NOTE: src/app.js does not mount the batch route yet — the coordinator
 * adds `app.use('/api/clinics/:clinicId',
 * require('./routes/batch-eligibility'))`. This test mounts it the same
 * way so the route is exercised exactly as it will run in production.
 *
 * Run with: node test/pass7-era-batch.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass7-only';
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const { newDb } = require('pg-mem');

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

  const app = require('../src/index');
  // Mount under test exactly as the coordinator will mount it in src/app.js.
  // app.js registers its '/api' 404 handler after the mounts, so a mount
  // added here would land behind it — move our layer ahead of the 404
  // handler (the error handler is the 4-arity layer at the very end).
  app.use('/api/clinics/:clinicId', require('../src/routes/batch-eligibility'));
  const stack = app._router.stack;
  const mine = stack.pop();
  const errIdx = stack.findIndex((l) => l.handle && l.handle.length === 4);
  stack.splice(errIdx - 1, 0, mine);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function req(method, path, body, useCookie) {
    const h = { 'Content-Type': 'application/json' };
    if (useCookie) h.Cookie = useCookie;
    const r = await fetch(base + path, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }

  // --- setup: owner + two clinics (BAA signed so real patients can enter) --
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;

  r = await req('POST', '/api/clinics', { name: 'Bright Steps ABA', state: 'OH' }, ownerCookie);
  check('clinic A created', r.status === 201);
  const clinicA = r.json.clinic.id;
  r = await req('PATCH', `/api/clinics/${clinicA}`, { baa_signed: true }, ownerCookie);
  check('clinic A BAA signed', r.status === 200 && r.json.clinic.baa_signed === true);

  r = await req('POST', '/api/clinics', { name: 'Other Clinic', state: 'TX' }, ownerCookie);
  check('clinic B created', r.status === 201);
  const clinicB = r.json.clinic.id;
  r = await req('PATCH', `/api/clinics/${clinicB}`, { baa_signed: true }, ownerCookie);
  check('clinic B BAA signed', r.status === 200 && r.json.clinic.baa_signed === true);

  // --- setup: patients + eligible verifications + auths + submitted claims --
  async function makePatient(clinicId, initials, payer) {
    const p = await req('POST', `/api/clinics/${clinicId}/patients`, { initials, payer }, ownerCookie);
    assert.equal(p.status, 201, `create patient ${initials}: ${JSON.stringify(p.json)}`);
    return p.json.patient.id;
  }
  async function makeSubmittableClaim(clinicId, patientId, initials, dos, billed) {
    const v = await req('POST', `/api/clinics/${clinicId}/verifications`, { patient_id: patientId, status: 'eligible' }, ownerCookie);
    assert.equal(v.status, 201, `eligible verification for ${initials}`);
    const a = await req('POST', `/api/clinics/${clinicId}/authorizations`, {
      patient_id: patientId, auth_number: `AUTH-${initials}`, cpt_codes: '97153',
      total_units: 10, start_date: '2026-01-01', end_date: '2027-12-31',
    }, ownerCookie);
    assert.equal(a.status, 201, `authorization for ${initials}: ${JSON.stringify(a.json)}`);
    const c = await req('POST', `/api/clinics/${clinicId}/claims`, {
      patient_id: patientId, authorization_id: a.json.authorization.id,
      date_of_service: dos, cpt_code: '97153', units: 2, billed_amount: billed,
    }, ownerCookie);
    assert.equal(c.status, 201, `claim for ${initials}`);
    const s = await req('POST', `/api/clinics/${clinicId}/claims/${c.json.claim.id}/submit`, {}, ownerCookie);
    assert.equal(s.status, 200, `submit claim for ${initials}: ${JSON.stringify(s.json)}`);
    assert.ok(s.json.claim.payer_claim_number, 'submit assigns a payer claim number');
    return { claimId: c.json.claim.id, payerClaim: s.json.claim.payer_claim_number };
  }

  const patAB = await makePatient(clinicA, 'A.B.', 'BCBS');
  const patCD = await makePatient(clinicA, 'C.D.', 'Aetna');
  const patEF = await makePatient(clinicA, 'E.F.', 'UHC');
  const patGH = await makePatient(clinicB, 'G.H.', 'BCBS');

  const claimA = await makeSubmittableClaim(clinicA, patAB, 'A.B.', '2026-06-01', 200);
  const claimC = await makeSubmittableClaim(clinicA, patCD, 'C.D.', '2026-06-02', 100);
  const claimE = await makeSubmittableClaim(clinicA, patEF, 'E.F.', '2026-06-03', 150);
  check('three submitted claims with payer claim numbers', !!claimA.payerClaim && !!claimC.payerClaim && !!claimE.payerClaim);

  // --- ERA: import with auto_post -----------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/era/import`, {
    auto_post: true,
    rows: [
      { payer_claim_number: claimA.payerClaim, paid_amount: 120 },
      { patient_initials: 'C.D.', date_of_service: '2026-06-02', cpt_code: '97153', paid_amount: 100 },
      { payer_claim_number: 'NOPE-1', paid_amount: 50 },
    ],
  }, ownerCookie);
  check('auto-post import accepted', r.status === 201);
  check('auto-post summary: 3 total, 2 matched, 1 unmatched, 2 auto-posted',
    r.json.summary.total === 3 && r.json.summary.matched === 2
    && r.json.summary.unmatched === 1 && r.json.summary.autoPosted === 2);
  check('auto-post matchRate is matched/total (2/3 = 0.67)', r.json.summary.matchRate === 0.67);
  const postedLineA = r.json.imported.find((l) => l.payer_claim_number === claimA.payerClaim);
  const postedLineC = r.json.imported.find((l) => l.patient_initials === 'C.D.');
  const unmatchedLine = r.json.imported.find((l) => l.payer_claim_number === 'NOPE-1');
  check('line matched by payer claim number auto-posted', postedLineA && postedLineA.status === 'posted');
  check('line matched by initials + DOS + CPT auto-posted', postedLineC && postedLineC.status === 'posted');
  check('unmatched line is NEVER auto-posted', unmatchedLine && unmatchedLine.status === 'unmatched');

  // Payments actually applied to the claims.
  r = await req('GET', `/api/clinics/${clinicA}/claims/${claimA.claimId}`, undefined, ownerCookie);
  check('partial payment applied: claim A paid $120, status partial', r.json.claim.paid_amount === 120 && r.json.claim.status === 'partial');
  r = await req('GET', `/api/clinics/${clinicA}/claims/${claimC.claimId}`, undefined, ownerCookie);
  check('full payment applied: claim C paid $100, status paid', r.json.claim.paid_amount === 100 && r.json.claim.status === 'paid');

  // --- ERA: summary --------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/era/summary`, undefined, ownerCookie);
  check('summary counts: total 3, matched 0, unmatched 1, posted 2',
    r.json.summary.total === 3 && r.json.summary.matched === 0
    && r.json.summary.unmatched === 1 && r.json.summary.posted === 2);
  check('summary collected comes from posted lines only ($120 + $100 = $220)', r.json.summary.collected === 220);
  check('summary matchRate is (matched + posted) / total (2/3 = 0.67)', r.json.summary.matchRate === 0.67);

  // --- ERA: no double-post -------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/era/${postedLineA.id}/post`, {}, ownerCookie);
  check('posting an already-posted line is rejected (409)', r.status === 409 && /already posted/.test(r.json.error || ''));
  r = await req('GET', `/api/clinics/${clinicA}/claims/${claimA.claimId}`, undefined, ownerCookie);
  check('claim A unchanged after the rejected double-post', r.json.claim.paid_amount === 120);

  // --- ERA: manual match/post still works (auto_post off = default) --------
  r = await req('POST', `/api/clinics/${clinicA}/era/import`, {
    rows: [{ payer_claim_number: claimE.payerClaim, paid_amount: 150 }],
  }, ownerCookie);
  check('import without auto_post defaults to matched, not posted',
    r.status === 201 && r.json.summary.autoPosted === 0 && r.json.imported[0].status === 'matched');
  const lineE = r.json.imported[0];
  r = await req('GET', `/api/clinics/${clinicA}/claims/${claimE.claimId}`, undefined, ownerCookie);
  check('claim E untouched before manual post', r.json.claim.paid_amount === 0 && r.json.claim.status === 'submitted');
  r = await req('POST', `/api/clinics/${clinicA}/era/${lineE.id}/post`, {}, ownerCookie);
  check('manual post works and pays the claim in full', r.status === 200 && r.json.claimStatus === 'paid' && r.json.claimPaid === 150);

  // Unmatched lines are the review queue.
  r = await req('GET', `/api/clinics/${clinicA}/era?status=unmatched`, undefined, ownerCookie);
  check('review queue lists the one unmatched line', r.json.era.length === 1 && r.json.era[0].id === unmatchedLine.id);
  r = await req('GET', `/api/clinics/${clinicA}/era/summary`, undefined, ownerCookie);
  check('summary after manual post: 4 total, 3 posted, $370 collected, matchRate 0.75',
    r.json.summary.total === 4 && r.json.summary.posted === 3
    && r.json.summary.collected === 370 && r.json.summary.matchRate === 0.75);

  // --- ERA: clinic scoping + auth ------------------------------------------
  r = await req('GET', `/api/clinics/${clinicB}/era/summary`, undefined, ownerCookie);
  check('clinic B summary is empty (no cross-clinic leakage)',
    r.json.summary.total === 0 && r.json.summary.collected === 0 && r.json.summary.matchRate === 0);
  r = await req('POST', `/api/clinics/${clinicB}/era/import`, {
    auto_post: true,
    rows: [{ payer_claim_number: claimA.payerClaim, paid_amount: 120 }],
  }, ownerCookie);
  check('clinic A claim number does NOT match inside clinic B (unmatched, not posted)',
    r.status === 201 && r.json.summary.matched === 0 && r.json.summary.autoPosted === 0
    && r.json.imported[0].status === 'unmatched');
  r = await req('POST', `/api/clinics/${clinicB}/era/${postedLineA.id}/post`, {}, ownerCookie);
  check('cross-clinic post is rejected (404)', r.status === 404);
  r = await req('GET', `/api/clinics/${clinicA}/era/summary`);
  check('ERA summary requires sign-in (401)', r.status === 401);

  // --- Batch eligibility ----------------------------------------------------
  const patIJ = await makePatient(clinicA, 'I.J.', 'BCBS');
  const patKL = await makePatient(clinicA, 'K.L.', 'Aetna');
  const patMN = await makePatient(clinicA, 'M.N.', 'UHC');

  r = await req('POST', `/api/clinics/${clinicA}/verifications/batch`, { patient_ids: [patIJ, patKL] }, ownerCookie);
  check('batch creates one pending verification per patient', r.status === 201
    && r.json.summary.requested === 2 && r.json.summary.created === 2 && r.json.summary.skipped === 0);
  check('batch rows are pending with the patient payer copied',
    r.json.created.every((v) => v.status === 'pending')
    && r.json.created.find((v) => v.patient_id === patIJ).payer === 'BCBS'
    && r.json.created.find((v) => v.patient_id === patKL).payer === 'Aetna');
  const verIJ = r.json.created.find((v) => v.patient_id === patIJ).id;
  const verKL = r.json.created.find((v) => v.patient_id === patKL).id;

  r = await req('POST', `/api/clinics/${clinicA}/verifications/batch`, { patient_ids: [patIJ, patKL, patIJ] }, ownerCookie);
  check('re-running the batch skips patients with a pending verification (no duplicates)',
    r.status === 201 && r.json.summary.created === 0 && r.json.summary.skipped === 2);
  r = await req('GET', `/api/clinics/${clinicA}/verifications`, undefined, ownerCookie);
  check('no duplicate pending rows after the re-run',
    r.json.verifications.filter((v) => v.patient_id === patIJ && v.status === 'pending').length === 1);

  r = await req('POST', `/api/clinics/${clinicA}/verifications/batch`, { patient_ids: [patGH] }, ownerCookie);
  check('batch rejects a patient from another clinic (404)', r.status === 404);
  r = await req('POST', `/api/clinics/${clinicA}/verifications/batch`, { patient_ids: [99999] }, ownerCookie);
  check('batch rejects an unknown patient (404)', r.status === 404);
  r = await req('POST', `/api/clinics/${clinicA}/verifications/batch`, { patient_ids: [] }, ownerCookie);
  check('batch rejects an empty list (400)', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicA}/verifications/batch`, { patient_ids: 'not-an-array' }, ownerCookie);
  check('batch rejects a non-array (400)', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicA}/verifications/batch`, { patient_ids: [patIJ] });
  check('batch requires sign-in (401)', r.status === 401);

  // --- Batch results: recorded via the existing PATCH (never auto-checked) ---
  r = await req('PATCH', `/api/clinics/${clinicA}/verifications/${verIJ}`, {
    status: 'eligible', coverage_start: '2026-01-01', coverage_end: '2026-12-31',
  }, ownerCookie);
  check('eligible result recorded with coverage dates', r.status === 200
    && r.json.verification.status === 'eligible'
    && r.json.verification.coverage_start === '2026-01-01'
    && r.json.verification.coverage_end === '2026-12-31');
  r = await req('PATCH', `/api/clinics/${clinicA}/verifications/${verKL}`, {
    status: 'ineligible', notes: 'Payer says no ABA benefit.',
  }, ownerCookie);
  check('not-eligible result recorded (stored as ineligible)', r.status === 200
    && r.json.verification.status === 'ineligible'
    && /no ABA benefit/.test(r.json.verification.notes || ''));
  r = await req('PATCH', `/api/clinics/${clinicA}/verifications/${verIJ}`, { status: 'needs_info' }, ownerCookie);
  check('"needs info" is not a stored status (400) — it stays pending + a note', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicA}/verifications/batch`, { patient_ids: [patMN] }, ownerCookie);
  const verMN = r.json.created[0].id;
  r = await req('PATCH', `/api/clinics/${clinicA}/verifications/${verMN}`, {
    status: 'pending', notes: 'Needs info — waiting on the payer.',
  }, ownerCookie);
  check('needs-info recorded as pending with a note', r.status === 200
    && r.json.verification.status === 'pending'
    && /Needs info/.test(r.json.verification.notes || ''));
  r = await req('PATCH', `/api/clinics/${clinicB}/verifications/${verIJ}`, { status: 'eligible' }, ownerCookie);
  check('cross-clinic verification update is rejected (404)', r.status === 404);
  r = await req('GET', `/api/clinics/${clinicB}/verifications`, undefined, ownerCookie);
  check('clinic B sees none of clinic A batch rows', r.json.verifications.length === 0);

  // --- Audit ----------------------------------------------------------------
  // ORDER BY id: pg-mem does not guarantee insertion order for an
  // unordered SELECT, and several batch_create rows exist — the first
  // one (the 2-patient batch) is the one this check is about.
  const auditRows = await memPool.query(
    "SELECT action, detail FROM audit_log WHERE clinic_id = $1 AND action IN ('import', 'batch_create') ORDER BY id ASC",
    [clinicA]
  );
  const asJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  const batchAudit = auditRows.rows.find((a) => a.action === 'batch_create');
  const importAudit = auditRows.rows.find((a) => a.action === 'import' && asJson(a.detail).auto_post === true);
  check('batch creation is audited', !!batchAudit && asJson(batchAudit.detail).created === 2);
  check('auto-post import is audited with the auto-posted count',
    !!importAudit && asJson(importAudit.detail).auto_posted === 2);

  server.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
