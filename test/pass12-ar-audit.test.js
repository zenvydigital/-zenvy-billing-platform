'use strict';

/**
 * Pass 12 verification test — Self-serve Free AR Audit (catalog #41).
 *
 * Runs the real routes over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real payments. The routes are
 * mounted in this test's own Express app (the coordinator wires them
 * into src/app.js); nothing else from src/app.js is relied on.
 *
 * Covers:
 *   Analyzer (unit):
 *   - aging buckets add up to totalAr; top payers in the right order;
 *     oldest items oldest-first; denied items listed with their total.
 *   - atRisk counts a denied 90+ claim ONCE (no double-count);
 *     actionable is the non-denied 0–90 day amount.
 *   - bad rows are reported with a reason and a sample — never a crash.
 *   - flexible headers (insurance / balance / dos / age_days) and a
 *     quoted-field / CRLF CSV parse correctly.
 *   - no recovery percentage or "recoverable $" figure is ever invented.
 *   Clinic routes:
 *   - POST upload (csvText and rows) returns the report for the clinic.
 *   - GET /live matches the clinic's own claims/denials/ERA (same
 *     totals as the equivalent upload); paid and draft claims excluded;
 *     unmatched ERA lines reported, not silently added to AR.
 *   - cross-clinic 403, unauthenticated 401, unsubscribed clinic 402.
 *   - upload + live are audited (entity 'ar_audit').
 *   - empty clinic: live report is $0 with a plain next action.
 *   Public route:
 *   - POST without auth returns the report; nothing is stored (audit
 *     log, claims, denials all unchanged); no email/clinic lookup.
 *   - empty body / non-array rows → 400; 10/hour per IP then 429.
 *
 * Run with: node test/pass12-ar-audit.test.js
 */

process.env.JWT_SECRET = 'test-jwt-secret-for-pass12-ar-audit';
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

  // --- analyzer unit tests (no HTTP) ----------------------------------
  const { parseCsv, analyzeAging, analyzeItems } = require('../src/ar-audit');

  const unitRows = [
    { payer: 'Aetna', claim: 'C1', amount: 400, age_days: 100, denied: false },
    { payer: 'Aetna', claim: 'C2', amount: 150, age_days: 70, denied: false },
    { payer: 'BCBS', claim: 'C3', amount: 300, age_days: 40, denied: true },
    { payer: 'BCBS', claim: 'C4', amount: 500, age_days: 120, denied: true },
    { payer: 'UHC', claim: 'C5', amount: 50, age_days: 10, denied: false },
  ];
  const unit = analyzeAging(unitRows, 'upload');
  check('analyzer: buckets add up to totalAr (1400)',
    unit.totalAr === 1400
    && unit.bucketTotals['0-30'] + unit.bucketTotals['31-60'] + unit.bucketTotals['61-90'] + unit.bucketTotals['90+'] === unit.totalAr
    && unit.bucketTotals['0-30'] === 50 && unit.bucketTotals['31-60'] === 300
    && unit.bucketTotals['61-90'] === 150 && unit.bucketTotals['90+'] === 900);
  check('analyzer: top payers in order (Aetna 550, BCBS 800, UHC 50) — BCBS first by amount',
    unit.topPayers.length === 3 && unit.topPayers[0].payer === 'BCBS' && unit.topPayers[0].amount === 800
    && unit.topPayers[1].payer === 'Aetna' && unit.topPayers[1].amount === 550 && unit.topPayers[1].count === 2
    && unit.topPayers[2].payer === 'UHC' && unit.topPayers[2].amount === 50);
  check('analyzer: oldest items oldest-first (C4 120d, C1 100d)',
    unit.oldestItems.length === 5 && unit.oldestItems[0].claim === 'C4' && unit.oldestItems[0].ageDays === 120
    && unit.oldestItems[1].claim === 'C1' && unit.oldestItems[1].ageDays === 100);
  check('analyzer: denied items listed with their total ($800, 2 claims)',
    unit.deniedItems.length === 2 && unit.deniedCount === 2 && unit.deniedTotal === 800);
  check('analyzer: atRisk counts a denied 90+ claim ONCE (900 + 300 = 1200, not 1700)',
    unit.atRisk === 1200);
  check('analyzer: actionable is the non-denied 0–90 amount ($200)',
    unit.actionable === 200);
  check('analyzer: next actions are plain oldest-first strings',
    Array.isArray(unit.nextActions) && unit.nextActions.length >= 3
    && unit.nextActions[0].startsWith('1. Follow up first') && unit.nextActions[0].includes('C4')
    && unit.nextActions.some((s) => s.includes('90+')));
  check('analyzer: never invents a recovery percentage or recoverable figure',
    !JSON.stringify(unit).match(/recoverable|recovery rate|% recover|will recover/i));

  const mixedRows = [
    { Insurance: 'Aetna', 'Claim ID': 'X1', Balance: '$1,200.50', DOS: '2026-08-01' },
    { payer: 'BCBS', claim: 'X2', amount: 'not-a-number', age_days: 20 },
    { payer: 'UHC', claim: 'X3', amount: 100 },
    { payer: 'UHC', claim: 'X4', amount: 0, age_days: 5 },
    { payer: 'UHC', claim: 'X5', amount: 75, age_days: 45, status: 'denied' },
  ];
  const mixed = analyzeAging(mixedRows, 'upload');
  check('analyzer: flexible headers work (insurance/balance/dos → $1200.50)',
    mixed.totalAr === 1275.50 && mixed.rowsReceived === 5 && mixed.rowsAnalyzed === 2);
  check('analyzer: bad rows reported, not crashed (3 bad: bad amount, no age, $0)',
    mixed.badRows.count === 3 && mixed.badRows.sample.length === 3
    && mixed.badRows.sample.every((b) => typeof b.reason === 'string' && b.reason.length > 0));
  check('analyzer: denied-by-status row is flagged (X5, $75)',
    mixed.deniedItems.length === 1 && mixed.deniedItems[0].claim === 'X5' && mixed.deniedTotal === 75);

  const csvText = 'payer,claim,patient,balance,date_of_service,denied\r\n'
    + '"Aetna, Inc.",Q1,L.M.,"$2,000.00",2026-09-01,\r\n'
    + 'BCBS,Q2,A.B.,250,09/15/2026,yes\r\n';
  const parsed = parseCsv(csvText);
  check('csv parser: quoted commas, $ amounts and CRLF parse',
    parsed.length === 2 && parsed[0].payer === 'Aetna, Inc.' && parsed[0].balance === '$2,000.00'
    && parsed[1].date_of_service === '09/15/2026');
  const csvReport = analyzeAging(parsed, 'upload');
  check('csv report: $2000 + $250 = $2250, BCBS row denied',
    csvReport.totalAr === 2250 && csvReport.deniedTotal === 250 && csvReport.rowsAnalyzed === 2);
  const empty = analyzeItems([], 'upload');
  check('analyzer: empty input is a plain $0 report, not a crash',
    empty.totalAr === 0 && empty.nextActions.length === 1 && /No open AR/.test(empty.nextActions[0]));

  // --- test app: only the routes this feature needs --------------------
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use('/api/clinics/:clinicId/ar-audit', require('../src/routes/ar-audit'));
  app.use('/api/public/ar-audit', require('../src/routes/ar-audit').publicRouter);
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

  // --- bootstrap ------------------------------------------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('owner login works', r.status === 200 && !!cookie);
  const ownerCookie = cookie;

  r = await req('POST', '/api/clinics', { name: 'Audit Clinic A', city: 'Columbus', state: 'OH' }, ownerCookie);
  check('clinic A created', r.status === 201);
  const clinicA = r.json.clinic.id;
  r = await req('POST', '/api/clinics', { name: 'Audit Clinic B', city: 'Austin', state: 'TX' }, ownerCookie);
  check('clinic B created', r.status === 201);
  const clinicB = r.json.clinic.id;
  r = await req('POST', '/api/clinics', { name: 'Audit Clinic C (empty)', city: 'Dallas', state: 'TX' }, ownerCookie);
  check('clinic C created (empty)', r.status === 201);
  const clinicC = r.json.clinic.id;
  await memPool.query("UPDATE clinics SET subscription_status = 'active' WHERE id IN ($1, $2, $3)", [clinicA, clinicB, clinicC]);
  r = await req('POST', '/api/clinics', { name: 'Audit Clinic D (unsubscribed)', city: 'Miami', state: 'FL' }, ownerCookie);
  check('clinic D created (status none)', r.status === 201);
  const clinicD = r.json.clinic.id;

  const hash = await bcrypt.hash('password123', 10);
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic B Owner', 'b-owner@example.com', $2, 'owner', TRUE)",
    [clinicB, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic D Owner', 'd-owner@example.com', $2, 'owner', TRUE)",
    [clinicD, hash]
  );
  r = await req('POST', '/api/auth/login', { email: 'b-owner@example.com', password: 'password123' });
  check('clinic B owner login works', r.status === 200 && !!r.setCookie);
  const bCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'd-owner@example.com', password: 'password123' });
  check('clinic D owner login works', r.status === 200 && !!r.setCookie);
  const dCookie = r.setCookie;

  // --- seed clinic A: live AR mirrors the unit fixture -----------------
  const [patLM] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'L.M.', 'Aetna', 'active') RETURNING *", [clinicA]);
  const [patAB] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'A.B.', 'BCBS', 'active') RETURNING *", [clinicA]);
  const [claim1] = await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, '97153', 4, 400, 0, 'submitted') RETURNING *`,
    [clinicA, patLM.id, d(-100)]);
  const [claim2] = await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, '97153', 4, 200, 50, 'partial') RETURNING *`,
    [clinicA, patLM.id, d(-70)]);
  await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, '97153', 4, 300, 300, 'paid') RETURNING *`,
    [clinicA, patAB.id, d(-10)]);
  await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, '97153', 4, 150, 0, 'draft') RETURNING *`,
    [clinicA, patAB.id, d(-5)]);
  const [claim5] = await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, '97153', 4, 300, 0, 'denied') RETURNING *`,
    [clinicA, patAB.id, d(-40)]);
  await q(
    `INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline)
     VALUES ($1, $2, $3, 'CO-97', 'Included in another payment.', 'open', $4) RETURNING *`,
    [clinicA, claim5.id, patAB.id, d(10)]);
  await q(
    `INSERT INTO era_lines (clinic_id, claim_id, payer_claim_number, patient_initials, date_of_service, cpt_code, paid_amount, status)
     VALUES ($1, NULL, 'ERA-UNMATCHED-1', 'X.Y.', $2, '97153', 75, 'unmatched')`,
    [clinicA, d(-2)]);
  // Clinic B: one open claim, for scoping proof.
  const [patB] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'B.B.', 'UHC', 'active') RETURNING *", [clinicB]);
  await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, '97153', 4, 900, 0, 'submitted') RETURNING *`,
    [clinicB, patB.id, d(-40)]);

  // --- auth + scoping ---------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/ar-audit/live`, undefined, '');
  check('live without a session is 401', r.status === 401);
  r = await req('GET', `/api/clinics/${clinicA}/ar-audit/live`, undefined, bCookie);
  check('clinic B user gets 403 on clinic A live report', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/ar-audit`, { rows: [{ payer: 'Aetna', amount: 10, age_days: 5 }] }, bCookie);
  check('clinic B user gets 403 on clinic A upload', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicD}/ar-audit/live`, undefined, dCookie);
  check('unsubscribed clinic D gets 402 on live report', r.status === 402);
  r = await req('POST', `/api/clinics/${clinicD}/ar-audit`, { rows: [{ payer: 'Aetna', amount: 10, age_days: 5 }] }, dCookie);
  check('unsubscribed clinic D gets 402 on upload', r.status === 402);

  // --- clinic upload (CSV text, mirrors the live rows) ------------------
  const uploadCsv = [
    'payer,claim,patient,amount,date_of_service,denied',
    `Aetna,${claim1.id},L.M.,400,${d(-100)},`,
    `Aetna,${claim2.id},L.M.,150,${d(-70)},`,
    `BCBS,${claim5.id},A.B.,300,${d(-40)},yes`,
    'BCBS,BAD-1,A.B.,not-a-number,2026-01-01,',
  ].join('\n');
  r = await req('POST', `/api/clinics/${clinicA}/ar-audit`, { csvText: uploadCsv }, ownerCookie);
  check('upload CSV returns 200 with source upload', r.status === 200 && r.json.ok === true && r.json.report.source === 'upload');
  const up = r.json.report;
  check('upload: totalAr $850, buckets 0/300/150/400',
    up.totalAr === 850 && up.bucketTotals['0-30'] === 0 && up.bucketTotals['31-60'] === 300
    && up.bucketTotals['61-90'] === 150 && up.bucketTotals['90+'] === 400);
  check('upload: top payers Aetna $550 (2), BCBS $300 (1)',
    up.topPayers[0].payer === 'Aetna' && up.topPayers[0].amount === 550 && up.topPayers[0].count === 2
    && up.topPayers[1].payer === 'BCBS' && up.topPayers[1].amount === 300);
  check('upload: oldest item is claim #1 (100 days, $400)',
    up.oldestItems[0].claim === String(claim1.id) && up.oldestItems[0].ageDays === 100 && up.oldestItems[0].amount === 400);
  check('upload: denied $300, atRisk $700 (400 + 300), actionable $150',
    up.deniedTotal === 300 && up.deniedCount === 1 && up.atRisk === 700 && up.actionable === 150);
  check('upload: bad row reported (1 of 4 received), good rows still analysed',
    up.rowsReceived === 4 && up.rowsAnalyzed === 3 && up.badRows.count === 1
    && up.badRows.sample[0].reason.includes('not a number'));
  check('upload: next actions are oldest-first plain strings',
    up.nextActions[0].includes(String(claim1.id)) && up.nextActions[0].includes('400.00'));

  // --- clinic upload (JSON rows) + validation ---------------------------
  r = await req('POST', `/api/clinics/${clinicA}/ar-audit`, { rows: [{ payer: 'Aetna', amount: 100, age_days: 5 }] }, ownerCookie);
  check('upload JSON rows works', r.status === 200 && r.json.report.totalAr === 100);
  r = await req('POST', `/api/clinics/${clinicA}/ar-audit`, {}, ownerCookie);
  check('upload with no csvText/rows is 400', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicA}/ar-audit`, { rows: 'not-an-array' }, ownerCookie);
  check('upload with non-array rows is 400', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicA}/ar-audit`, { rows: [] }, ownerCookie);
  check('upload with empty rows is 400', r.status === 400);

  // --- live report -------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/ar-audit/live`, undefined, ownerCookie);
  check('live returns 200 with source live', r.status === 200 && r.json.ok === true && r.json.report.source === 'live');
  const live = r.json.report;
  check('live: same totals as the equivalent upload (totalAr $850, buckets 0/300/150/400)',
    live.totalAr === 850 && live.bucketTotals['0-30'] === 0 && live.bucketTotals['31-60'] === 300
    && live.bucketTotals['61-90'] === 150 && live.bucketTotals['90+'] === 400);
  check('live: paid ($300) and draft ($150) claims are NOT in AR',
    live.rowsAnalyzed === 3 && live.totalAr === 850);
  check('live: denied claim carries its real denial code CO-97',
    live.deniedItems.length === 1 && live.deniedItems[0].denialCode === 'CO-97' && live.deniedTotal === 300);
  check('live: atRisk $700, actionable $150 — same as upload',
    live.atRisk === 700 && live.actionable === 150);
  check('live: unmatched ERA line reported ($75, 1 line), not added to AR',
    live.unmatchedEraLines === 1 && live.unmatchedEraTotal === 75 && live.totalAr === 850
    && live.nextActions.some((s) => s.includes('unmatched ERA')));
  check('live: clinic B data never leaks ($900 / UHC absent)',
    !JSON.stringify(live).includes('900') && !JSON.stringify(live).includes('UHC'));

  r = await req('GET', `/api/clinics/${clinicB}/ar-audit/live`, undefined, bCookie);
  check('live for clinic B shows only clinic B ($900, UHC)',
    r.status === 200 && r.json.report.totalAr === 900
    && r.json.report.topPayers[0].payer === 'UHC' && r.json.report.rowsAnalyzed === 1);
  r = await req('GET', `/api/clinics/${clinicC}/ar-audit/live`, undefined, ownerCookie);
  check('live for an empty clinic is a plain $0 report',
    r.status === 200 && r.json.report.totalAr === 0 && r.json.report.rowsAnalyzed === 0
    && r.json.report.nextActions[0].includes('No open AR'));

  // --- audit rows -----------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/audit?limit=500`, undefined, ownerCookie);
  check('audit has ar_audit upload rows', r.json.audit.some((a) => a.entity === 'ar_audit' && a.action === 'upload'));
  check('audit has ar_audit live rows', r.json.audit.some((a) => a.entity === 'ar_audit' && a.action === 'live'));

  // --- public endpoint ------------------------------------------------------
  const countsBefore = {
    audit: (await q('SELECT count(*)::int AS n FROM audit_log'))[0].n,
    claims: (await q('SELECT count(*)::int AS n FROM claims'))[0].n,
    denials: (await q('SELECT count(*)::int AS n FROM denials'))[0].n,
  };
  let publicCalls = 0;
  async function publicReq(body) {
    publicCalls += 1;
    return req('POST', '/api/public/ar-audit', body, '');
  }
  r = await publicReq({ csvText: uploadCsv });
  check('public: no-auth upload returns the same $850 report',
    r.status === 200 && r.json.ok === true && r.json.report.totalAr === 850
    && r.json.report.source === 'upload' && typeof r.json.note === 'string');
  check('public: stores nothing (audit, claims, denials unchanged)',
    (await q('SELECT count(*)::int AS n FROM audit_log'))[0].n === countsBefore.audit
    && (await q('SELECT count(*)::int AS n FROM claims'))[0].n === countsBefore.claims
    && (await q('SELECT count(*)::int AS n FROM denials'))[0].n === countsBefore.denials);
  check('public: response never mentions an email or whether a clinic exists',
    !/email|clinic exists|account exists|no such clinic/i.test(JSON.stringify(r.json)));
  r = await publicReq({});
  check('public: empty body is 400', r.status === 400);
  r = await publicReq({ rows: [{ payer: 'Aetna', amount: 50, age_days: 3 }] });
  check('public: JSON rows work without auth', r.status === 200 && r.json.report.totalAr === 50);

  // --- public rate limit: 10/hour per IP, then 429 --------------------------
  // publicCalls so far: 3. Fill up to 10 with valid calls, then one more.
  while (publicCalls < 10) {
    r = await publicReq({ rows: [{ payer: 'Aetna', amount: 1, age_days: 1 }] });
    check(`public rate limit: call ${publicCalls} of 10 still allowed`, r.status === 200);
  }
  r = await publicReq({ rows: [{ payer: 'Aetna', amount: 1, age_days: 1 }] });
  check('public rate limit: 11th call in the hour is 429',
    r.status === 429 && /Too many free audits/.test(r.json.error || ''));

  server.close();
  global.fetch = realFetch;
  console.log(`\n[pass12] ar-audit: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  global.fetch = realFetch;
  process.exit(1);
});
