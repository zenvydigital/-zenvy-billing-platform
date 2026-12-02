'use strict';

/**
 * Pass 7 verification test — copay collection + multi-location support.
 *
 * Runs the real route modules over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real keys, no real data.
 *
 * The locations and copay routers are NOT yet mounted in src/app.js
 * (that file belongs to the coordinator) — so this test mounts them on
 * a small test-only Express app at exactly the paths the coordinator
 * will use: /api/clinics/:clinicId/locations and
 * /api/clinics/:clinicId/copay. The auth, patients and billing routers
 * are mounted too, so test data is created through the real API; the
 * copay_amount column is set by SQL because the authorizations route
 * does not accept it yet (see NOTES-copay-locations.md).
 *
 * Covers: locations CRUD + first-location-is-primary + one-primary
 * rule + primary-delete block + clinic scoping + owner-only writes +
 * viewer block + assign (patient / claim / authorization, set + clear,
 * cross-clinic rejection) + summary math (per-location claim count,
 * billed, recovered, open AR, unassigned bucket); copay due math
 * (auth copay minus payments, floored at 0) + payment recording +
 * validation (amount > 0, patient in this clinic, claim belongs to
 * the patient) + history newest-first + scoping + audit entries.
 *
 * Run with: node test/pass7-copay-locations.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass7-only';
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

  // Test-only app: same mount paths the coordinator will use in src/app.js.
  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use('/api/clinics/:clinicId/subscription', require('../src/routes/subscriptions'));
  app.use('/api/clinics/:clinicId', require('../src/routes/patients'));
  app.use('/api/clinics/:clinicId', require('../src/routes/billing'));
  app.use('/api/clinics/:clinicId/locations', require('../src/routes/locations'));
  app.use('/api/clinics/:clinicId/copay', require('../src/routes/copay'));
  app.use((err, req, res, next) => {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    if (err && err.code === '23505') return res.status(400).json({ ok: false, error: 'That record already exists.' });
    if (err && err.code === '23503') return res.status(409).json({ ok: false, error: 'That record is still linked to other records.' });
    console.error('[test-app error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server.' });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const cookies = {};
  async function req(method, path, body, as) {
    const headers = { 'Content-Type': 'application/json' };
    if (as && cookies[as]) headers.Cookie = cookies[as];
    const r = await fetch(base + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie && as) cookies[as] = setCookie.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* empty body */ }
    return { status: r.status, json };
  }
  async function sql(text, params) {
    return memPool.query(text, params || []);
  }

  // --- bootstrap: owner + two clinics ----------------------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' }, 'owner');
  check('bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');

  r = await req('POST', '/api/clinics', { name: 'Test Clinic A', city: 'Columbus', state: 'OH' }, 'owner');
  check('clinic A created', r.status === 201);
  const clinicA = r.json.clinic.id;

  r = await req('POST', '/api/clinics', { name: 'Test Clinic B', city: 'Austin', state: 'TX' }, 'owner');
  check('clinic B created', r.status === 201);
  const clinicB = r.json.clinic.id;

  r = await req('PATCH', `/api/clinics/${clinicA}`, { baa_signed: true }, 'owner');
  check('BAA signed on clinic A', r.status === 200 && r.json.clinic.baa_signed === true);
  // Pass 11 gate: activate clinic A so staff-role checks see the role
  // error (403), not the subscription gate (402).
  r = await req('POST', `/api/clinics/${clinicA}/subscription/activate`, {}, 'owner');
  check('clinic A activated', r.status === 200 && r.json.subscription.status === 'active');

  // Staff accounts inside clinic A: a biller (can write, not owner) and
  // a viewer (read-only).
  r = await req('POST', '/api/auth/register', { name: 'Ben Biller', email: 'biller@testclinic.example', password: 'password123', role: 'biller', clinic_id: clinicA }, 'owner');
  check('biller created in clinic A', r.status === 201 && r.json.user.role === 'biller');
  r = await req('POST', '/api/auth/login', { email: 'biller@testclinic.example', password: 'password123' }, 'biller');
  check('biller login works', r.status === 200 && !!cookies.biller);

  r = await req('POST', '/api/auth/register', { name: 'Vera Viewer', email: 'viewer@testclinic.example', password: 'password123', role: 'viewer', clinic_id: clinicA }, 'owner');
  check('viewer created in clinic A', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'viewer@testclinic.example', password: 'password123' }, 'viewer');
  check('viewer login works', r.status === 200 && !!cookies.viewer);

  // --- patients + authorizations + claims (real API) --------------------
  r = await req('POST', `/api/clinics/${clinicA}/patients`, { initials: 'T.K.', payer: 'Aetna', member_id: 'M-1' }, 'owner');
  check('patient T.K. created in clinic A', r.status === 201);
  const tkId = r.json.patient.id;

  r = await req('POST', `/api/clinics/${clinicA}/patients`, { initials: 'L.M.', payer: 'BCBS', member_id: 'M-2' }, 'owner');
  check('patient L.M. created in clinic A', r.status === 201);
  const lmId = r.json.patient.id;

  r = await req('POST', `/api/clinics/${clinicB}/patients`, { initials: 'B.B.', payer: 'UHC', member_id: 'M-9' }, 'owner');
  check('BAA gate still blocks clinic B (no BAA there)', r.status === 403);

  // Authorizations via the API, copay_amount via SQL (the authorizations
  // route does not accept copay_amount yet — coordinator wiring, see NOTES).
  async function makeAuth(patientId, authNumber, copay) {
    const res = await req('POST', `/api/clinics/${clinicA}/authorizations`, {
      patient_id: patientId, auth_number: authNumber, payer: 'Aetna',
      cpt_codes: '97153,97155', total_units: 100, units_used: 0,
    }, 'owner');
    assert.equal(res.status, 201, `auth ${authNumber} creates`);
    if (copay !== null) {
      await sql('UPDATE authorizations SET copay_amount = $1 WHERE id = $2', [copay, res.json.authorization.id]);
    }
    return res.json.authorization.id;
  }
  const authTk1 = await makeAuth(tkId, 'AUTH-TK-1', 25);
  const authTk2 = await makeAuth(tkId, 'AUTH-TK-2', 30);
  const authLm1 = await makeAuth(lmId, 'AUTH-LM-1', null);
  check('authorizations created (T.K. copays $25 + $30, L.M. none)', true);

  async function makeClaim(patientId, authId, billed, paid) {
    const res = await req('POST', `/api/clinics/${clinicA}/claims`, {
      patient_id: patientId, authorization_id: authId, date_of_service: '2026-11-20',
      cpt_code: '97153', units: 4, billed_amount: billed,
    }, 'owner');
    assert.equal(res.status, 201, 'claim creates');
    if (paid) await sql('UPDATE claims SET paid_amount = $1, status = $2 WHERE id = $3', [paid, paid >= billed ? 'paid' : 'partial', res.json.claim.id]);
    return res.json.claim.id;
  }
  const claimTk1 = await makeClaim(tkId, authTk1, 200, 50);   // partial: open AR 150
  const claimTk2 = await makeClaim(tkId, authTk2, 100, 100);  // paid in full
  const claimLm1 = await makeClaim(lmId, authLm1, 300, 0);    // unpaid
  // claimLm1 is created as a draft; a draft is NOT open AR (no payer owes
  // anything until the claim goes out), so submit it — now it is open AR.
  await sql('UPDATE claims SET status = $1 WHERE id = $2', ['submitted', claimLm1]);
  check('claims created for summary math', true);

  // ============================================================ LOCATIONS
  const locBase = `/api/clinics/${clinicA}/locations`;

  r = await req('GET', locBase, undefined, 'owner');
  check('locations list starts empty', r.status === 200 && r.json.locations.length === 0);

  r = await req('POST', locBase, { name: 'Downtown', city: 'Columbus', state: 'OH' }, 'owner');
  check('first location created and auto-primary', r.status === 201 && r.json.location.is_primary === true);
  const locDowntown = r.json.location.id;

  r = await req('POST', locBase, { name: 'Westside', city: 'Hilliard', state: 'OH', timezone: 'America/New_York' }, 'owner');
  check('second location created, not primary', r.status === 201 && r.json.location.is_primary === false);
  const locWestside = r.json.location.id;

  r = await req('GET', locBase, undefined, 'owner');
  check('locations list returns both, primary first', r.status === 200 && r.json.locations.length === 2
    && r.json.locations[0].id === locDowntown && r.json.locations[0].is_primary === true);

  // One-primary rule: making Westside primary clears Downtown.
  r = await req('PATCH', `${locBase}/${locWestside}`, { is_primary: true }, 'owner');
  check('PATCH is_primary moves the primary flag', r.status === 200 && r.json.location.is_primary === true);
  r = await req('GET', `${locBase}/${locDowntown}`, undefined, 'owner');
  check('old primary lost its flag', r.status === 200 && r.json.location.is_primary === false);

  // Owner-only writes: biller and viewer cannot create locations.
  r = await req('POST', locBase, { name: 'North', city: 'Dublin', state: 'OH' }, 'biller');
  check('biller cannot create a location (owner only)', r.status === 403);
  r = await req('POST', locBase, { name: 'North', city: 'Dublin', state: 'OH' }, 'viewer');
  check('viewer cannot create a location', r.status === 403);
  r = await req('POST', locBase, { name: '' }, 'owner');
  check('location without a name is rejected', r.status === 400);

  // Clinic scoping: clinic B sees none of clinic A's locations.
  r = await req('GET', `/api/clinics/${clinicB}/locations`, undefined, 'owner');
  check('clinic B location list is empty (scoped)', r.status === 200 && r.json.locations.length === 0);
  r = await req('GET', `/api/clinics/${clinicB}/locations/${locDowntown}`, undefined, 'owner');
  check('clinic A location is 404 from clinic B', r.status === 404);
  r = await req('GET', locBase, undefined, undefined);
  check('locations list needs a login', r.status === 401);

  // Assign: patient, claim, authorization — then clear one again.
  r = await req('POST', `${locBase}/assign`, { entity: 'patient', id: tkId, location_id: locDowntown }, 'owner');
  check('patient assigned to Downtown', r.status === 200 && r.json.location_id === locDowntown);
  r = await req('POST', `${locBase}/assign`, { entity: 'claim', id: claimTk1, location_id: locDowntown }, 'owner');
  check('claim assigned to Downtown', r.status === 200 && r.json.location_id === locDowntown);
  r = await req('POST', `${locBase}/assign`, { entity: 'claim', id: claimTk2, location_id: locWestside }, 'owner');
  check('claim assigned to Westside', r.status === 200 && r.json.location_id === locWestside);
  r = await req('POST', `${locBase}/assign`, { entity: 'authorization', id: authTk1, location_id: locDowntown }, 'owner');
  check('authorization assigned to Downtown', r.status === 200 && r.json.location_id === locDowntown);
  r = await req('POST', `${locBase}/assign`, { entity: 'authorization', id: authTk1, location_id: null }, 'owner');
  check('assign with null clears the location', r.status === 200 && r.json.location_id === null);
  r = await req('POST', `${locBase}/assign`, { entity: 'patient', id: tkId, location_id: 99999 }, 'owner');
  check('assign to a missing location is 404', r.status === 404);
  r = await req('POST', `${locBase}/assign`, { entity: 'session', id: tkId, location_id: locDowntown }, 'owner');
  check('assign rejects an unknown entity', r.status === 400);
  r = await req('POST', `${locBase}/assign`, { entity: 'patient', id: 99999, location_id: locDowntown }, 'owner');
  check('assign of a missing patient is 404', r.status === 404);
  r = await req('POST', `${locBase}/assign`, { entity: 'patient', id: tkId, location_id: locDowntown }, 'viewer');
  check('viewer cannot assign a location', r.status === 403);

  // Summary math: Downtown has claimTk1 ($200 billed, $50 paid, $150 open);
  // Westside has claimTk2 ($100 billed, $100 paid, $0 open); claimLm1 is
  // unassigned ($300 billed, $0 paid, $300 open — submitted, so open AR).
  r = await req('GET', `${locBase}/summary`, undefined, 'owner');
  check('summary answers', r.status === 200 && Array.isArray(r.json.summary));
  const byName = new Map(r.json.summary.map((s) => [s.location_name, s]));
  const downtown = byName.get('Downtown');
  const westside = byName.get('Westside');
  const unassigned = byName.get('Main location (unassigned)');
  check('summary: Downtown 1 claim, $200 billed, $50 recovered, $150 open AR',
    downtown && downtown.claim_count === 1 && downtown.billed === 200 && downtown.recovered === 50 && downtown.open_ar === 150);
  check('summary: Westside 1 claim, $100 billed, $100 recovered, $0 open AR',
    westside && westside.claim_count === 1 && westside.billed === 100 && westside.recovered === 100 && westside.open_ar === 0);
  check('summary: unassigned bucket 1 claim, $300 billed, $0 recovered, $300 open AR',
    unassigned && unassigned.claim_count === 1 && unassigned.billed === 300 && unassigned.recovered === 0 && unassigned.open_ar === 300);

  // Delete: primary is blocked; deleting Westside unlinks its claim.
  r = await req('DELETE', `${locBase}/${locWestside}`, undefined, 'owner');
  check('primary location cannot be deleted', r.status === 409 && /primary/i.test(r.json.error));
  r = await req('PATCH', `${locBase}/${locDowntown}`, { is_primary: true }, 'owner');
  check('Downtown made primary again', r.status === 200 && r.json.location.is_primary === true);
  r = await req('DELETE', `${locBase}/${locWestside}`, undefined, 'owner');
  check('non-primary location deletes', r.status === 200 && r.json.deleted === true);
  const unlinked = await sql('SELECT location_id FROM claims WHERE id = $1', [claimTk2]);
  check('deleted location unlinks its claims (location_id NULL)', unlinked.rows[0].location_id === null);
  r = await req('GET', locBase, undefined, 'owner');
  check('one location left after delete', r.json.locations.length === 1);

  // ================================================================ COPAY
  const copayBase = `/api/clinics/${clinicA}/copay`;

  r = await req('GET', `${copayBase}/due`, undefined, 'owner');
  check('copay due lists T.K. at $55 (auths $25 + $30) and not L.M.',
    r.status === 200 && r.json.due.length === 1
    && r.json.due[0].initials === 'T.K.' && r.json.due[0].copay_total === 55
    && r.json.due[0].paid_total === 0 && r.json.due[0].due === 55);

  r = await req('GET', `${copayBase}/payments`, undefined, 'owner');
  check('payment history starts empty', r.status === 200 && r.json.payments.length === 0);

  // Validation first: bad amounts, missing/other-clinic patient, wrong claim.
  r = await req('POST', `${copayBase}/payments`, { patient_id: tkId, amount: 0, method: 'phone' }, 'owner');
  check('zero payment rejected', r.status === 400);
  r = await req('POST', `${copayBase}/payments`, { patient_id: tkId, amount: -10, method: 'cash' }, 'owner');
  check('negative payment rejected', r.status === 400);
  r = await req('POST', `${copayBase}/payments`, { amount: 25, method: 'cash' }, 'owner');
  check('payment without a patient rejected', r.status === 400);
  r = await req('POST', `${copayBase}/payments`, { patient_id: 99999, amount: 25, method: 'cash' }, 'owner');
  check('payment for a missing patient is 404', r.status === 404);
  r = await req('POST', `${copayBase}/payments`, { patient_id: tkId, claim_id: claimLm1, amount: 25, method: 'cash' }, 'owner');
  check("payment linked to another patient's claim is 404", r.status === 404);
  r = await req('POST', `${copayBase}/payments`, { patient_id: tkId, amount: 25, method: 'bitcoin' }, 'owner');
  check('unknown payment method rejected', r.status === 400);
  r = await req('POST', `${copayBase}/payments`, { patient_id: tkId, amount: 25, method: 'phone' }, 'viewer');
  check('viewer cannot record a payment', r.status === 403);

  // Record: $25 by phone against claimTk1, then $40 cash, no claim.
  r = await req('POST', `${copayBase}/payments`, { patient_id: tkId, claim_id: claimTk1, amount: 25, method: 'phone', notes: 'Paid by phone' }, 'biller');
  check('biller records a $25 phone payment', r.status === 201 && r.json.payment.amount === 25
    && r.json.payment.method === 'phone' && r.json.payment.patient_initials === 'T.K.'
    && r.json.payment.recorded_by === 'Ben Biller');
  const pay1 = r.json.payment.id;

  r = await req('GET', `${copayBase}/due`, undefined, 'owner');
  check('due drops to $30 after the $25 payment', r.status === 200 && r.json.due.length === 1 && r.json.due[0].due === 30 && r.json.due[0].paid_total === 25);

  r = await req('POST', `${copayBase}/payments`, { patient_id: tkId, amount: 40, method: 'cash' }, 'owner');
  check('second payment ($40 cash) records', r.status === 201 && r.json.payment.amount === 40);
  const pay2 = r.json.payment.id;

  r = await req('GET', `${copayBase}/due`, undefined, 'owner');
  check('overpayment floors due at $0 (paid $65 vs copay $55)',
    r.status === 200 && r.json.due[0].due === 0 && r.json.due[0].paid_total === 65 && r.json.due[0].copay_total === 55);

  r = await req('GET', `${copayBase}/payments`, undefined, 'owner');
  check('history newest first, both payments, initials shown',
    r.status === 200 && r.json.payments.length === 2
    && r.json.payments[0].id === pay2 && r.json.payments[1].id === pay1
    && r.json.payments.every((p) => p.patient_initials === 'T.K.'));

  // Scoping: clinic B has no copay data; unauthenticated calls fail.
  r = await req('GET', `/api/clinics/${clinicB}/copay/due`, undefined, 'owner');
  check('clinic B copay due is empty (scoped)', r.status === 200 && r.json.due.length === 0);
  r = await req('GET', `${copayBase}/due`, undefined, undefined);
  check('copay due needs a login', r.status === 401);
  r = await req('POST', `/api/clinics/${clinicB}/copay/payments`, { patient_id: tkId, amount: 10, method: 'cash' }, 'owner');
  check('payment for a clinic A patient from clinic B is 404', r.status === 404);

  // Audit: location create + copay payment were recorded.
  const auditRows = await sql(
    "SELECT entity, action FROM audit_log WHERE clinic_id = $1 AND entity IN ('location', 'copay_payment', 'patient') ORDER BY id",
    [clinicA]
  );
  check('audit log holds location + copay_payment entries',
    auditRows.rows.some((a) => a.entity === 'location' && a.action === 'create')
    && auditRows.rows.some((a) => a.entity === 'copay_payment' && a.action === 'create')
    && auditRows.rows.some((a) => a.entity === 'patient' && a.action === 'assign-location'));

  server.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
