'use strict';

/**
 * Pass 7 verification test — payer performance analytics (B.5).
 *
 * Runs the real Express app over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real keys, no real data.
 *
 * The analytics router is mounted on a small test app with the EXACT
 * line the coordinator must add to src/app.js:
 *   app.use('/api/clinics/:clinicId', require('./routes/analytics'));
 * It is not in src/app.js yet (the coordinator owns that wiring), and
 * the real app's /api 404 handler sits ahead of any later mount, so the
 * test mounts the router itself. Auth + clinic creation still run
 * through the real app (same in-memory DB, same JWT secret), so the
 * session cookie from the real app is valid on the analytics app.
 *
 * Seeds with direct inserts (no demo loader): two clinics with known
 * claims/denials, plus one empty clinic. Asserts the rate math exactly
 * (1 denied of 4 claims = 25%), clinic scoping (clinic B's claims
 * never appear in clinic A's analytics), the 401/403/404 guards, and
 * the empty-clinic case (zeros + "Not enough data yet").
 *
 * Run with: node test/pass7-analytics.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass5-only';
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const express = require('express');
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

  // Real app (auth, clinics) + analytics app (the router under test).
  const app = require('../src/index');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const analyticsApp = express();
  analyticsApp.use(express.json());
  // Coordinator wiring, verbatim (see header comment):
  analyticsApp.use('/api/clinics/:clinicId', require('../src/routes/analytics'));
  analyticsApp.use((err, req, res, next) => {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    console.error('[test-app error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server — please try again.' });
  });
  const analyticsServer = await new Promise((resolve) => {
    const s = analyticsApp.listen(0, () => resolve(s));
  });
  const analyticsBase = `http://127.0.0.1:${analyticsServer.address().port}`;

  async function req(method, path, body, useCookie, origin) {
    const h = { 'Content-Type': 'application/json' };
    if (useCookie) h.Cookie = useCookie;
    const r = await fetch((origin || base) + path, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  const areq = (method, path, body, cookie) => req(method, path, body, cookie, analyticsBase);

  // --- health unchanged ------------------------------------------------
  let r = await req('GET', '/health');
  check('health answers on the real app', r.status === 200 && r.json.ok && r.json.db === 'up');

  // --- bootstrap owner + clinics ---------------------------------------
  r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap register sets a session cookie', r.status === 201 && !!r.setCookie);
  const ownerCookie = r.setCookie;

  r = await req('POST', '/api/clinics', { name: 'Clinic A', state: 'TX' }, ownerCookie);
  check('platform owner creates clinic A', r.status === 201);
  const clinicA = r.json.clinic.id;
  r = await req('POST', '/api/clinics', { name: 'Clinic B', state: 'OH' }, ownerCookie);
  check('platform owner creates clinic B', r.status === 201);
  const clinicB = r.json.clinic.id;
  r = await req('POST', '/api/clinics', { name: 'Empty Clinic', state: 'FL' }, ownerCookie);
  check('platform owner creates empty clinic C', r.status === 201);
  const clinicC = r.json.clinic.id;

  // A clinic user in their OWN clinic (for the 403 scoping check).
  // Pass 8: signup no longer signs in — mark verified in the test DB
  // (the verify-code flow is covered by pass8-auth) and sign in.
  r = await req('POST', '/api/public/start-signup',
    { clinicName: 'Trial Clinic', name: 'Trial Owner', email: 'trial@brightsteps.com', password: 'Zenvy!2026-Secure' });
  check('paid signup creates a scoped user for the 403 check', r.status === 201);
  await memPool.query("UPDATE users SET email_verified = TRUE WHERE email = 'trial@brightsteps.com'");
  r = await req('POST', '/api/auth/login', { email: 'trial@brightsteps.com', password: 'Zenvy!2026-Secure' });
  check('clinic user signs in after verification', r.status === 200 && !!r.setCookie);
  const trialCookie = r.setCookie;

  // --- seed real rows with direct inserts ------------------------------
  // Clinic A: BCBS patient (4 claims, 1 denied = 25%), Aetna patient
  // (2 claims, 0 denied). Paid claims carry explicit updated_at so the
  // days-to-pay math is deterministic: DOS -> updated_at in days.
  const q = (text, params) => memPool.query(text, params);
  const mkPatient = async (clinicId, initials, payer) => (await q(
    'INSERT INTO patients (clinic_id, initials, payer, member_id) VALUES ($1, $2, $3, $4) RETURNING *',
    [clinicId, initials, payer, `M-${initials}`]
  )).rows[0];
  const mkClaim = async (clinicId, patientId, cpt, status, billed, paid, dos, updatedAt) => (await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units,
                         billed_amount, paid_amount, status, updated_at)
     VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8) RETURNING *`,
    [clinicId, patientId, dos, cpt, billed, paid, status, updatedAt]
  )).rows[0];

  const pBcbs = await mkPatient(clinicA, 'L.M.', 'BCBS');
  const pAetna = await mkPatient(clinicA, 'T.K.', 'Aetna');
  const pUhc = await mkPatient(clinicB, 'A.B.', 'UHC');

  // BCBS: denied 97153 $400; paid 97153 $300 (10 days); paid 97155 $200
  // (20 days); submitted 97153 $500. Totals: 4 claims, 1 denied, $1,400
  // billed, $500 recovered, 2 paid, avg 15.0 days to pay.
  const bcbsDenied = await mkClaim(clinicA, pBcbs.id, '97153', 'denied', 400, 0, '2026-11-01', '2026-11-01T00:00:00Z');
  await mkClaim(clinicA, pBcbs.id, '97153', 'paid', 300, 300, '2026-11-02', '2026-11-12T00:00:00Z');
  await mkClaim(clinicA, pBcbs.id, '97155', 'paid', 200, 200, '2026-11-02', '2026-11-22T00:00:00Z');
  await mkClaim(clinicA, pBcbs.id, '97153', 'submitted', 500, 0, '2026-11-05', '2026-11-05T00:00:00Z');
  // Aetna: paid 97153 $100 (5 days); draft 97154 $150.
  await mkClaim(clinicA, pAetna.id, '97153', 'paid', 100, 100, '2026-11-03', '2026-11-08T00:00:00Z');
  await mkClaim(clinicA, pAetna.id, '97154', 'draft', 150, 0, '2026-11-06', '2026-11-06T00:00:00Z');
  // Clinic B (must never leak into A): UHC denied 97153 $900; paid 97154 $100.
  await mkClaim(clinicB, pUhc.id, '97153', 'denied', 900, 0, '2026-11-01', '2026-11-01T00:00:00Z');
  await mkClaim(clinicB, pUhc.id, '97154', 'paid', 100, 100, '2026-11-02', '2026-11-09T00:00:00Z');

  // Two denial rows on the one denied BCBS claim (CO-97 + CO-197).
  await q(
    'INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status) VALUES ($1, $2, $3, $4, $5, $6)',
    [clinicA, bcbsDenied.id, pBcbs.id, 'CO-97', 'Benefit for service not covered', 'open']
  );
  await q(
    'INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status) VALUES ($1, $2, $3, $4, $5, $6)',
    [clinicA, bcbsDenied.id, pBcbs.id, 'CO-197', 'Precertification/authorization absent', 'open']
  );

  // --- guards ------------------------------------------------------------
  r = await areq('GET', `/api/clinics/${clinicA}/analytics/summary`);
  check('analytics requires sign-in (401 without a cookie)', r.status === 401);
  r = await areq('GET', '/api/clinics/99999/analytics/summary', undefined, ownerCookie);
  check('unknown clinic is 404', r.status === 404);
  r = await areq('GET', `/api/clinics/${clinicA}/analytics/summary`, undefined, trialCookie);
  check('scoped user from another clinic cannot read clinic A analytics (403)', r.status === 403);

  // --- /analytics/payers: exact rate math -------------------------------
  r = await areq('GET', `/api/clinics/${clinicA}/analytics/payers`, undefined, ownerCookie);
  check('payers answers', r.status === 200 && r.json.ok === true);
  check('payers is clinic-scoped (no UHC from clinic B)', r.status === 200
    && r.json.payers.length === 2 && !r.json.payers.some((p) => p.payer === 'UHC'));
  const bcbs = r.json.payers.find((p) => p.payer === 'BCBS');
  check('BCBS: 1 denied of 4 claims = 25% denial rate', bcbs
    && bcbs.totalClaims === 4 && bcbs.deniedClaims === 1 && bcbs.denialRate === 0.25);
  check('BCBS: $1,400 billed, $500 recovered, 2 paid, 15.0 avg days to pay', bcbs
    && bcbs.totalBilled === 1400 && bcbs.totalRecovered === 500
    && bcbs.paidClaims === 2 && bcbs.averageDaysToPay === 15);
  const aetna = r.json.payers.find((p) => p.payer === 'Aetna');
  check('Aetna: 2 claims, 0 denied, $250 billed, $100 recovered, 5.0 avg days', aetna
    && aetna.totalClaims === 2 && aetna.deniedClaims === 0 && aetna.denialRate === 0
    && aetna.totalBilled === 250 && aetna.totalRecovered === 100
    && aetna.paidClaims === 1 && aetna.averageDaysToPay === 5);
  check('payers carries the honest days-to-pay note', typeof r.json.daysToPayNote === 'string'
    && /approximate/i.test(r.json.daysToPayNote) && /updated_at/.test(r.json.daysToPayNote));
  check('payers hasData true with no empty note', r.json.hasData === true && r.json.note === null);

  // --- /analytics/cpt ----------------------------------------------------
  r = await areq('GET', `/api/clinics/${clinicA}/analytics/cpt`, undefined, ownerCookie);
  check('cpt answers', r.status === 200 && r.json.ok === true);
  const cpt97153 = r.json.cpt.find((c) => c.cptCode === '97153');
  check('CPT 97153: 1 denied of 4 claims = 25%', cpt97153
    && cpt97153.totalClaims === 4 && cpt97153.deniedClaims === 1 && cpt97153.denialRate === 0.25);
  const cpt97155 = r.json.cpt.find((c) => c.cptCode === '97155');
  check('CPT 97155: 1 claim, 0 denied = 0%', cpt97155
    && cpt97155.totalClaims === 1 && cpt97155.deniedClaims === 0 && cpt97155.denialRate === 0);
  const cpt97154 = r.json.cpt.find((c) => c.cptCode === '97154');
  check('CPT 97154: 1 claim, 0 denied = 0%', cpt97154
    && cpt97154.totalClaims === 1 && cpt97154.deniedClaims === 0 && cpt97154.denialRate === 0);
  check('cpt has no clinic B rows (only 3 CPT codes in clinic A)', r.json.cpt.length === 3);

  // --- /analytics/reasons -------------------------------------------------
  r = await areq('GET', `/api/clinics/${clinicA}/analytics/reasons`, undefined, ownerCookie);
  check('reasons answers with 2 denial rows', r.status === 200 && r.json.ok === true && r.json.totalDenials === 2);
  const co97 = r.json.reasons.find((x) => x.denialCode === 'CO-97');
  check('CO-97: 1 of 2 denial rows = 50% share', co97 && co97.count === 1 && co97.rate === 0.5);
  const co197 = r.json.reasons.find((x) => x.denialCode === 'CO-197');
  check('CO-197: 1 of 2 denial rows = 50% share', co197 && co197.count === 1 && co197.rate === 0.5);

  // --- /analytics/summary --------------------------------------------------
  r = await areq('GET', `/api/clinics/${clinicA}/analytics/summary`, undefined, ownerCookie);
  check('summary answers', r.status === 200 && r.json.ok === true);
  const o = r.json.overall;
  check('summary overall: 6 claims, 1 denied (16.67%), $1,650 billed, $600 recovered', o
    && o.totalClaims === 6 && o.deniedClaims === 1 && o.denialRate === 0.1667
    && o.totalBilled === 1650 && o.totalRecovered === 600);
  check('summary overall: 3 paid, 11.7 avg days to pay, 2 denial rows', o
    && o.paidClaims === 3 && o.averageDaysToPay === 11.7 && o.totalDenials === 2);
  check('summary carries all three sections', Array.isArray(r.json.payers) && r.json.payers.length === 2
    && Array.isArray(r.json.cpt) && r.json.cpt.length === 3
    && Array.isArray(r.json.reasons) && r.json.reasons.length === 2);
  check('summary carries the days-to-pay note', typeof r.json.daysToPayNote === 'string'
    && /approximate/i.test(r.json.daysToPayNote));

  // --- scoping: clinic B sees only its own rows ---------------------------
  r = await areq('GET', `/api/clinics/${clinicB}/analytics/summary`, undefined, ownerCookie);
  check('clinic B summary is scoped (2 claims, 1 denied = 50%, UHC only)', r.status === 200
    && r.json.overall.totalClaims === 2 && r.json.overall.deniedClaims === 1
    && r.json.overall.denialRate === 0.5 && r.json.payers.length === 1
    && r.json.payers[0].payer === 'UHC');
  check('clinic B has no denial rows (its denied claim has none recorded)', r.json.overall.totalDenials === 0
    && r.json.reasons.length === 0);

  // --- empty clinic: zeros + not-enough-data note, never fake figures -----
  r = await areq('GET', `/api/clinics/${clinicC}/analytics/summary`, undefined, ownerCookie);
  check('empty clinic summary: zeros everywhere', r.status === 200
    && r.json.overall.totalClaims === 0 && r.json.overall.deniedClaims === 0
    && r.json.overall.denialRate === 0 && r.json.overall.totalBilled === 0
    && r.json.overall.totalRecovered === 0 && r.json.overall.paidClaims === 0
    && r.json.overall.averageDaysToPay === null && r.json.overall.totalDenials === 0);
  check('empty clinic summary: hasData false + "Not enough data yet" note', r.json.hasData === false
    && typeof r.json.note === 'string' && /Not enough data yet/.test(r.json.note));
  check('empty clinic summary: empty sections', r.json.payers.length === 0
    && r.json.cpt.length === 0 && r.json.reasons.length === 0);
  r = await areq('GET', `/api/clinics/${clinicC}/analytics/payers`, undefined, ownerCookie);
  check('empty clinic payers endpoint also returns zeros + the note', r.status === 200
    && r.json.hasData === false && r.json.payers.length === 0 && /Not enough data yet/.test(r.json.note || ''));

  server.close();
  analyticsServer.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
