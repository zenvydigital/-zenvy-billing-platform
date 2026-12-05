'use strict';

/**
 * Pass 7 verification test — provider credentialing tracker (B.1).
 *
 * Runs the credentialing router (plus the real auth / public / clinics
 * routers it depends on for sessions) over HTTP against an in-memory
 * Postgres (pg-mem). No live DB, no network, no real data.
 *
 * Covers: CRUD on /api/clinics/:clinicId/credentials; status computed
 * server-side (valid / expiring within 90 days / lapsed) with days_left
 * on every row; list sorted expiry-soonest-first; the /expiring bands
 * (90/60/30 + lapsed) for the dashboard and the email digest hook;
 * clinic scoping (clinic B cannot see, create in, edit or delete in
 * clinic A); viewer accounts are read-only; unauthenticated requests
 * are rejected; validation (name + expiry_date required, bad date
 * rejected); renew = PATCH with a new expiry_date; every mutation is
 * audit-logged (entity 'provider').
 *
 * NOTE: src/app.js wiring is the coordinator's job (this workstream may
 * not touch it), so the router is mounted here on a small test Express
 * app at the same path the coordinator will use:
 *   /api/clinics/:clinicId  ->  src/routes/credentialing.js
 * Once the coordinator wires it into src/app.js, the same checks should
 * also pass against the full app.
 *
 * Run with: node test/pass7-credentialing.test.js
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

  // Test app: same mount paths as src/app.js will use (coordinator wires
  // the real one); same error handler (ApiError -> status + plain message,
  // constraint failures -> plain language, never raw SQL).
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/public', require('../src/routes/public'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use('/api/clinics/:clinicId/subscription', require('../src/routes/subscriptions'));
  app.use('/api/clinics/:clinicId', require('../src/routes/credentialing'));
  app.use((err, req, res, next) => {
    if (err && err.status) {
      return res.status(err.status).json({ ok: false, error: err.message });
    }
    if (err && err.code === '23505') {
      return res.status(400).json({ ok: false, error: 'That record already exists — check for a duplicate and try again.' });
    }
    if (err && err.code === '23503') {
      return res.status(409).json({ ok: false, error: 'That record is still linked to other records — remove the links first.' });
    }
    console.error('[error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server — please try again.' });
  });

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
  const d = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const auditCount = async (action) => {
    const { rows } = await memPool.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE entity = 'provider' AND action = $1", [action]
    );
    return rows[0].n;
  };

  // --- setup: owner + clinic A, clinic B (paid signup), viewer in clinic A ----
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;

  r = await req('POST', '/api/clinics', { name: 'Clinic A', state: 'TX' }, ownerCookie);
  check('platform owner creates clinic A', r.status === 201);
  const clinicA = r.json.clinic.id;
  // Pass 11 gate: activate clinic A so the viewer in it can read.
  r = await req('POST', `/api/clinics/${clinicA}/subscription/activate`, {}, ownerCookie);
  check('clinic A activated', r.status === 200 && r.json.subscription.status === 'active');

  r = await req('POST', '/api/public/start-signup',
    { clinicName: 'Clinic B', name: 'Bee Owner', email: 'trial@clinicb.com', password: 'Zenvy!2026-Secure' },
    null);
  check('paid signup creates clinic B', r.status === 201);
  const clinicB = r.json.clinic.id;
  // Pass 8: a signup no longer signs the user in — the account
  // starts unverified. Mark it verified directly in the test DB (the
  // verify-code flow itself is covered by pass8-auth) and sign in.
  await memPool.query("UPDATE users SET email_verified = TRUE WHERE email = 'trial@clinicb.com'");
  r = await req('POST', '/api/auth/login', { email: 'trial@clinicb.com', password: 'Zenvy!2026-Secure' });
  check('clinic B user signs in after verification', r.status === 200 && !!r.setCookie);
  const trialCookie = r.setCookie;
  // Pass 11 gate: clinic B is status 'none' until it subscribes —
  // activate it so its own-clinic credentialing checks can run.
  r = await req('POST', `/api/clinics/${clinicB}/subscription/activate`, {}, trialCookie);
  check('clinic B activates its subscription', r.status === 200 && r.json.subscription.status === 'active');

  r = await req('POST', '/api/auth/register',
    { name: 'Vera Viewer', email: 'viewer@clinica.com', password: 'password123', role: 'viewer', clinic_id: clinicA },
    ownerCookie);
  check('owner creates a viewer in clinic A', r.status === 201 && r.json.user.role === 'viewer');
  r = await req('POST', '/api/auth/login', { email: 'viewer@clinica.com', password: 'password123' });
  check('viewer can log in', r.status === 200 && !!r.setCookie);
  const viewerCookie = r.setCookie;

  // --- auth guard ------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/credentials`);
  check('unauthenticated list rejected (401)', r.status === 401);

  // --- create: one provider per status band ---------------------------
  const seed = [
    { name: 'Lapsed Lucy', role: 'BCBA', credential_number: 'BCBA-L1', payer: 'BCBS', expiry_date: d(-5), expect: 'lapsed' },
    { name: 'Soon Sam', role: 'RBT', credential_number: 'RBT-S1', payer: 'Aetna', expiry_date: d(10), expect: 'expiring' },
    { name: 'Mid Mike', role: 'BCaBA', credential_number: 'BCABA-M1', payer: null, expiry_date: d(45), expect: 'expiring' },
    { name: 'Far Farah', role: 'BCBA', credential_number: 'BCBA-F1', payer: 'UHC', expiry_date: d(75), expect: 'expiring' },
    { name: 'Safe Sam', role: 'RBT', credential_number: 'RBT-S2', payer: null, expiry_date: d(200), expect: 'valid' },
  ];
  const ids = {};
  for (const s of seed) {
    r = await req('POST', `/api/clinics/${clinicA}/credentials`, s, ownerCookie);
    check(`create ${s.name} (${s.expect})`, r.status === 201 && r.json.credential.id
      && r.json.credential.status === s.expect && typeof r.json.credential.days_left === 'number');
    ids[s.name] = r.json.credential.id;
  }
  check('create audit-logged (5 creates)', (await auditCount('create')) === 5);

  // --- list: sorted expiry-soonest-first, days_left + status ---------
  r = await req('GET', `/api/clinics/${clinicA}/credentials`, undefined, ownerCookie);
  check('list returns all 5', r.status === 200 && r.json.credentials.length === 5);
  const order = r.json.credentials.map((c) => c.name);
  check('list sorted expiry soonest first', JSON.stringify(order) === JSON.stringify(['Lapsed Lucy', 'Soon Sam', 'Mid Mike', 'Far Farah', 'Safe Sam']));
  const byName = Object.fromEntries(r.json.credentials.map((c) => [c.name, c]));
  check('lapsed: days_left -5', byName['Lapsed Lucy'].days_left === -5 && byName['Lapsed Lucy'].status === 'lapsed');
  check('expiring 10 days out', byName['Soon Sam'].days_left === 10 && byName['Soon Sam'].status === 'expiring');
  check('expiring 45 days out', byName['Mid Mike'].days_left === 45 && byName['Mid Mike'].status === 'expiring');
  check('expiring 75 days out', byName['Far Farah'].days_left === 75 && byName['Far Farah'].status === 'expiring');
  check('valid 200 days out', byName['Safe Sam'].days_left === 200 && byName['Safe Sam'].status === 'valid');
  check('nullable payer stays null', byName['Mid Mike'].payer === null && byName['Safe Sam'].payer === null);

  // --- expiring bands (dashboard + digest hook) -----------------------
  r = await req('GET', `/api/clinics/${clinicA}/credentials/expiring`, undefined, ownerCookie);
  check('expiring endpoint answers', r.status === 200 && r.json.ok === true);
  check('summary counts', r.json.summary.lapsed === 1 && r.json.summary.within_30 === 1
    && r.json.summary.within_60 === 2 && r.json.summary.within_90 === 3 && r.json.summary.total === 5);
  check('within_30 band holds only Soon Sam', r.json.bands.within_30.length === 1 && r.json.bands.within_30[0].name === 'Soon Sam');
  check('within_60 band holds Soon Sam + Mid Mike', r.json.bands.within_60.length === 2);
  check('within_90 band holds Soon Sam + Mid Mike + Far Farah', r.json.bands.within_90.length === 3);
  check('lapsed band holds only Lapsed Lucy', r.json.bands.lapsed.length === 1 && r.json.bands.lapsed[0].name === 'Lapsed Lucy');

  // --- clinic scoping: clinic B cannot touch clinic A ----------------
  r = await req('GET', `/api/clinics/${clinicA}/credentials`, undefined, trialCookie);
  check('clinic B cannot list clinic A credentials (403)', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicA}/credentials/expiring`, undefined, trialCookie);
  check('clinic B cannot read clinic A expiring bands (403)', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/credentials`, { name: 'Sneaky', expiry_date: d(30) }, trialCookie);
  check('clinic B cannot create in clinic A (403)', r.status === 403);
  r = await req('PATCH', `/api/clinics/${clinicA}/credentials/${ids['Safe Sam']}`, { notes: 'sneaky' }, trialCookie);
  check('clinic B cannot edit in clinic A (403)', r.status === 403);
  r = await req('DELETE', `/api/clinics/${clinicA}/credentials/${ids['Safe Sam']}`, undefined, trialCookie);
  check('clinic B cannot delete in clinic A (403)', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicB}/credentials`, undefined, trialCookie);
  check('clinic B sees its own (empty) list', r.status === 200 && r.json.credentials.length === 0);
  r = await req('POST', `/api/clinics/${clinicB}/credentials`, { name: 'Bee Provider', role: 'BCBA', expiry_date: d(60) }, trialCookie);
  check('clinic B can create in its own clinic', r.status === 201 && r.json.credential.status === 'expiring');
  r = await req('GET', `/api/clinics/${clinicA}/credentials`, undefined, ownerCookie);
  check('clinic B create did not leak into clinic A', r.json.credentials.length === 5);

  // --- viewer: read-only ----------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/credentials`, undefined, viewerCookie);
  check('viewer CAN read the list', r.status === 200 && r.json.credentials.length === 5);
  r = await req('POST', `/api/clinics/${clinicA}/credentials`, { name: 'Nope', expiry_date: d(30) }, viewerCookie);
  check('viewer cannot create (403)', r.status === 403);
  r = await req('PATCH', `/api/clinics/${clinicA}/credentials/${ids['Safe Sam']}`, { notes: 'nope' }, viewerCookie);
  check('viewer cannot edit (403)', r.status === 403);
  r = await req('DELETE', `/api/clinics/${clinicA}/credentials/${ids['Safe Sam']}`, undefined, viewerCookie);
  check('viewer cannot delete (403)', r.status === 403);

  // --- validation ------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/credentials`, { expiry_date: d(30) }, ownerCookie);
  check('missing name rejected (400)', r.status === 400 && /name/i.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/credentials`, { name: 'No Date' }, ownerCookie);
  check('missing expiry_date rejected (400)', r.status === 400 && /expir/i.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/credentials`, { name: 'Bad Date', expiry_date: 'not-a-date' }, ownerCookie);
  check('bad expiry_date rejected (400)', r.status === 400 && /date/i.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/credentials`, { name: '   ', expiry_date: d(30) }, ownerCookie);
  check('blank name rejected (400)', r.status === 400);
  r = await req('PATCH', `/api/clinics/${clinicA}/credentials/99999`, { notes: 'ghost' }, ownerCookie);
  check('patch on missing id is 404', r.status === 404);
  r = await req('DELETE', `/api/clinics/${clinicA}/credentials/99999`, undefined, ownerCookie);
  check('delete on missing id is 404', r.status === 404);

  // --- edit + renew ----------------------------------------------------
  r = await req('PATCH', `/api/clinics/${clinicA}/credentials/${ids['Lapsed Lucy']}`,
    { expiry_date: d(120), notes: 'Renewed — new license on file.' }, ownerCookie);
  check('renew moves lapsed to valid', r.status === 200 && r.json.credential.status === 'valid' && r.json.credential.days_left === 120);
  check('renew keeps the name (merge, not blank)', r.json.credential.name === 'Lapsed Lucy' && r.json.credential.role === 'BCBA');
  r = await req('PATCH', `/api/clinics/${clinicA}/credentials/${ids['Safe Sam']}`, { payer: 'BCBS' }, ownerCookie);
  check('edit payer only, other fields untouched', r.status === 200 && r.json.credential.payer === 'BCBS'
    && r.json.credential.name === 'Safe Sam' && r.json.credential.days_left === 200);
  check('updates audit-logged (2 updates)', (await auditCount('update')) === 2);
  r = await req('GET', `/api/clinics/${clinicA}/credentials/expiring`, undefined, ownerCookie);
  check('after renew, lapsed band is empty and within_90 is 3', r.json.summary.lapsed === 0 && r.json.summary.within_90 === 3);

  // --- delete ----------------------------------------------------------
  r = await req('DELETE', `/api/clinics/${clinicA}/credentials/${ids['Mid Mike']}`, undefined, ownerCookie);
  check('delete answers ok', r.status === 200 && r.json.deleted === true);
  check('delete audit-logged', (await auditCount('delete')) === 1);
  r = await req('GET', `/api/clinics/${clinicA}/credentials`, undefined, ownerCookie);
  check('deleted provider is gone from the list', r.json.credentials.length === 4
    && !r.json.credentials.some((c) => c.name === 'Mid Mike'));

  server.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
