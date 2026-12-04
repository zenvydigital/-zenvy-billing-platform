'use strict';

/**
 * Pass 12 verification test — underpayment detection (catalog #39).
 *
 * Runs the underpayments route in a minimal Express app of this test's
 * own (auth + underpayments only — it does NOT rely on src/app.js
 * mounting) against an in-memory Postgres (pg-mem). No live DB, no
 * network, no real data.
 *
 * Setup: clinic A has fee schedule Aetna / 97153 = $100/unit.
 *   claim1  paid,    4 units, paid $300  -> expected $400, shortfall $100 (flagged)
 *   claim2  paid,    4 units, paid $400  -> expected $400 (paid in full, NOT flagged)
 *   claim3  partial, 2 units, paid $150  -> expected $200, shortfall $50 (flagged)
 *   claim4  paid,    BCBS 97153, paid $50 -> no rate on file (noRate, NOT underpaid)
 *   claim5  submitted, paid $0           -> not checked at all (neither list)
 *   claim6  paid,    4 units, paid $399.99 -> 1-cent tolerance (NOT flagged)
 *   claim7  paid,    1 unit,  paid $90   -> expected $100, shortfall $10 (flagged)
 *   claim8  paid,    Aetna 97154, paid $10 -> rate exists but is_active FALSE (noRate)
 *
 * Covers:
 *   - a paid claim below rate*units is flagged with the exact shortfall.
 *   - a claim paid in full is NOT flagged (incl. the 1-cent tolerance).
 *   - a claim with no rate on file appears under noRate, not underpaid.
 *   - inactive rates do not count (claim goes to noRate).
 *   - totals: underpaidCount + totalShortfall are exact.
 *   - cross-clinic GET returns 403; the other clinic sees empty lists.
 *   - unauthenticated GET is 401; unsubscribed clinic gets 402.
 *
 * Run with: node test/pass12-underpayments.test.js
 */

process.env.JWT_SECRET = 'test-jwt-secret-for-pass12-underpayments';
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const express = require('express');
const { newDb } = require('pg-mem');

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

  // Minimal app: auth (login only) + the underpayments router under test.
  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/clinics/:clinicId', require('../src/routes/underpayments'));
  app.use((err, req, res, next) => {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    console.error('[error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server — please try again.' });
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
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;
  const d = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

  // --- bootstrap ----------------------------------------------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('owner login works', r.status === 200 && !!cookie);
  const ownerCookie = cookie;

  const [clinicA] = await q(
    "INSERT INTO clinics (name, city, state, subscription_status) VALUES ('Underpay Clinic A', 'Columbus', 'OH', 'active') RETURNING id");
  const [clinicB] = await q(
    "INSERT INTO clinics (name, city, state, subscription_status) VALUES ('Underpay Clinic B', 'Austin', 'TX', 'active') RETURNING id");
  const [clinicD] = await q(
    "INSERT INTO clinics (name, city, state, subscription_status) VALUES ('Underpay Clinic D (unsubscribed)', 'Miami', 'FL', 'none') RETURNING id");
  const clinicAId = clinicA.id;
  const clinicBId = clinicB.id;
  const clinicDId = clinicD.id;

  const hash = await bcrypt.hash('password123', 10);
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic B Owner', 'b-owner@example.com', $2, 'owner', TRUE)",
    [clinicBId, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic D Owner', 'd-owner@example.com', $2, 'owner', TRUE)",
    [clinicDId, hash]
  );
  r = await req('POST', '/api/auth/login', { email: 'b-owner@example.com', password: 'password123' });
  check('clinic B owner login works', r.status === 200 && !!r.setCookie);
  const bCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'd-owner@example.com', password: 'password123' });
  check('clinic D owner login works', r.status === 200 && !!r.setCookie);
  const dCookie = r.setCookie;

  // --- seed clinic A ------------------------------------------------------
  const [patLM] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'L.M.', 'Aetna', 'active') RETURNING *", [clinicAId]);
  const [patAB] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'A.B.', 'BCBS', 'active') RETURNING *", [clinicAId]);
  await q(
    "INSERT INTO fee_schedules (clinic_id, payer, cpt_code, rate, is_active) VALUES ($1, 'Aetna', '97153', 100, TRUE)",
    [clinicAId]);
  await q(
    "INSERT INTO fee_schedules (clinic_id, payer, cpt_code, rate, is_active) VALUES ($1, 'Aetna', '97154', 50, FALSE)",
    [clinicAId]);
  const mkClaim = async (patientId, cpt, units, billed, paid, status) => (await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [clinicAId, patientId, d(-10), cpt, units, billed, paid, status]))[0];
  const claim1 = await mkClaim(patLM.id, '97153', 4, 400, 300, 'paid');
  const claim2 = await mkClaim(patLM.id, '97153', 4, 400, 400, 'paid');
  const claim3 = await mkClaim(patLM.id, '97153', 2, 200, 150, 'partial');
  const claim4 = await mkClaim(patAB.id, '97153', 1, 100, 50, 'paid');
  const claim5 = await mkClaim(patLM.id, '97153', 4, 400, 0, 'submitted');
  const claim6 = await mkClaim(patLM.id, '97153', 4, 400, 399.99, 'paid');
  const claim7 = await mkClaim(patLM.id, '97153', 1, 100, 90, 'paid');
  const claim8 = await mkClaim(patLM.id, '97154', 1, 50, 10, 'paid');

  // --- auth + scoping + subscription gate ----------------------------------
  r = await req('GET', `/api/clinics/${clinicAId}/underpayments`, undefined, '');
  check('underpayments without a session is 401', r.status === 401);
  r = await req('GET', `/api/clinics/${clinicAId}/underpayments`, undefined, bCookie);
  check('clinic B user gets 403 on clinic A underpayments', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicDId}/underpayments`, undefined, dCookie);
  check('unsubscribed clinic D gets 402', r.status === 402);

  // --- the report ------------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicAId}/underpayments`, undefined, ownerCookie);
  check('underpayments returns 200', r.status === 200 && r.json.ok === true);
  const byId = (list, id) => list.find((x) => x.claim_id === id);

  const u1 = byId(r.json.underpaid, claim1.id);
  check('paid claim below rate*units is flagged with the exact shortfall ($100)',
    !!u1 && u1.payer === 'Aetna' && u1.cpt_code === '97153' && u1.units === 4
    && Number(u1.billed_amount) === 400 && Number(u1.paid_amount) === 300
    && Number(u1.expected_amount) === 400 && Number(u1.shortfall) === 100);
  const u3 = byId(r.json.underpaid, claim3.id);
  check('partial claim below rate*units is flagged (expected $200, shortfall $50)',
    !!u3 && Number(u3.expected_amount) === 200 && Number(u3.shortfall) === 50);
  const u7 = byId(r.json.underpaid, claim7.id);
  check('1-unit claim paid $90 is flagged (expected $100, shortfall $10)',
    !!u7 && Number(u7.expected_amount) === 100 && Number(u7.shortfall) === 10);
  check('claim paid in full ($400 = 4 x $100) is NOT flagged',
    !byId(r.json.underpaid, claim2.id) && !byId(r.json.noRate, claim2.id));
  check('claim paid $399.99 is NOT flagged (1-cent tolerance)',
    !byId(r.json.underpaid, claim6.id) && !byId(r.json.noRate, claim6.id));
  check('submitted $0 claim is in neither list (not an underpayment)',
    !byId(r.json.underpaid, claim5.id) && !byId(r.json.noRate, claim5.id));

  const n4 = byId(r.json.noRate, claim4.id);
  check('claim with no rate on file is under noRate, not underpaid',
    !!n4 && n4.payer === 'BCBS' && Number(n4.paid_amount) === 50
    && n4.expected_amount === null && n4.shortfall === null
    && !byId(r.json.underpaid, claim4.id));
  const n8 = byId(r.json.noRate, claim8.id);
  check('claim whose only rate is inactive is under noRate (inactive rates never count)',
    !!n8 && n8.cpt_code === '97154' && !byId(r.json.underpaid, claim8.id));

  check('totals are exact: 3 underpaid, $160 total shortfall',
    r.json.totals.underpaidCount === 3 && Number(r.json.totals.totalShortfall) === 160);
  check('underpaid list has exactly the 3 flagged claims',
    r.json.underpaid.length === 3);
  check('noRate list has exactly the 2 no-rate claims',
    r.json.noRate.length === 2);

  // --- clinic B sees only its own (empty) data -------------------------------
  r = await req('GET', `/api/clinics/${clinicBId}/underpayments`, undefined, bCookie);
  check('clinic B report is empty with zero totals',
    r.status === 200 && r.json.underpaid.length === 0 && r.json.noRate.length === 0
    && r.json.totals.underpaidCount === 0 && Number(r.json.totals.totalShortfall) === 0);

  // --- unit-level check of the helper (no invented numbers) -------------------
  const { findUnderpayments } = require('../src/underpayments');
  const direct = await findUnderpayments((text, params) => memPool.query(text, params), clinicAId);
  check('findUnderpayments() directly gives the same 3 / $160 result',
    direct.underpaid.length === 3 && direct.totals.totalShortfall === 160 && direct.noRate.length === 2);

  server.close();
  global.fetch = realFetch;
  console.log(`\n[pass12] underpayments: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  global.fetch = realFetch;
  process.exit(1);
});
