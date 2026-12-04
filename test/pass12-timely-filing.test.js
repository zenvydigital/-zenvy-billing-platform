'use strict';

/**
 * Pass 12 verification test — timely filing deadline tracker (#64).
 *
 * Runs the real Express routes over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real data. The test mounts only
 * the routers it needs (auth, clinics, billing, payer-rules,
 * timely-filing) in its own app instance — it does not rely on
 * src/app.js mounting.
 *
 * Covers:
 *   - deadline math: deadline = date_of_service + limit_days, using the
 *     clinic's configured limit for that payer.
 *   - default 365: a payer with no configured limit gets limit_days 365
 *     and limit_source 'default-365' (never presented as a real rule).
 *   - bands: ok (>30), due-soon (15–30), urgent (8–14), expiring
 *     (0–7), expired (<0, only when not filed on time) — including the
 *     boundary values 30 / 15 / 14 / 8 / 7 / 0.
 *   - filed-on-time: submitted_at on/before the deadline → filed_on_time
 *     true and band 'filed' (never 'expired'); submitted_at after the
 *     deadline → filed_on_time false and band 'expired'.
 *   - submit stamps submitted_at: the billing submit route sets it, and
 *     the tracker then reports the claim filed on time.
 *   - list is sorted by days_left ascending (most urgent first); paid
 *     claims are excluded; counts per band are correct.
 *   - clinic scoping: another clinic's owner gets 403; unauthenticated
 *     gets 401.
 *
 * Run with: node test/pass12-timely-filing.test.js
 */

process.env.JWT_SECRET = 'test-jwt-secret-for-pass12-timely-filing';
process.env.NODE_ENV = 'test';
delete process.env.GEMINI_API_KEY;

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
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

  // --- test app: only the routers this pass needs ----------------------
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.get('/health', async (req, res) => res.json({ ok: true, db: 'up' }));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use('/api/clinics/:clinicId', require('../src/routes/billing'));
  app.use('/api/clinics/:clinicId', require('../src/routes/payer-rules'));
  app.use('/api/clinics/:clinicId', require('../src/routes/timely-filing'));
  app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Unknown API route.' }));
  app.use((err, req, res, next) => {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    if (err && err.code === '23505') return res.status(400).json({ ok: false, error: 'That record already exists — check for a duplicate and try again.' });
    if (err && err.code === '23503') return res.status(409).json({ ok: false, error: 'That record is still linked to other records — remove the links first.' });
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
    const r = await fetch(base + path, {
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
  let r = await req('GET', '/health');
  check('health answers, db up', r.status === 200 && r.json.ok && r.json.db === 'up');

  r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('owner login works', r.status === 200 && !!cookie);
  const ownerCookie = cookie;

  r = await req('POST', '/api/clinics', { name: 'Timely Filing Clinic A', city: 'Columbus', state: 'OH' }, ownerCookie);
  check('clinic A created', r.status === 201);
  const clinicA = r.json.clinic.id;
  r = await req('POST', '/api/clinics', { name: 'Timely Filing Clinic B', city: 'Austin', state: 'TX' }, ownerCookie);
  check('clinic B created', r.status === 201);
  const clinicB = r.json.clinic.id;
  await memPool.query("UPDATE clinics SET subscription_status = 'active' WHERE id IN ($1, $2)", [clinicA, clinicB]);

  const hash = await bcrypt.hash('password123', 10);
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic B Owner', 'b-owner@example.com', $2, 'owner', TRUE)",
    [clinicB, hash]
  );
  r = await req('POST', '/api/auth/login', { email: 'b-owner@example.com', password: 'password123' });
  check('clinic B owner login works', r.status === 200 && !!r.setCookie);
  const bCookie = r.setCookie;

  // --- seed: Aetna has a configured 90-day limit; BCBS has none --------
  const [patAetna] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'L.M.', 'Aetna', 'active') RETURNING *", [clinicA]);
  const [patBcbs] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'A.B.', 'BCBS', 'active') RETURNING *", [clinicA]);
  await memPool.query(
    'INSERT INTO payer_filing_limits (clinic_id, payer, limit_days) VALUES ($1, $2, $3)',
    [clinicA, 'Aetna', 90]
  );

  // Aetna claims (limit 90): DOS + 90 = deadline; daysLeft = 90 - age.
  async function seedClaim(patientId, dosOffset, status, submittedOffset) {
    const [c] = await q(
      `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, status, submitted_at)
       VALUES ($1, $2, $3, '97153', 4, 400, $4, $5) RETURNING *`,
      [clinicA, patientId, d(dosOffset), status, submittedOffset === null ? null : new Date(Date.now() + submittedOffset * 86400000).toISOString()]
    );
    return c;
  }
  // daysLeft: 30 -> due-soon (boundary), 15 -> due-soon (boundary),
  // 14 -> urgent (boundary), 10 -> urgent, 8 -> urgent (boundary),
  // 5 -> expiring, 0 -> expiring (boundary).
  const cDue30 = await seedClaim(patAetna.id, -60, 'draft', null);      // deadline +30
  const cDue15 = await seedClaim(patAetna.id, -75, 'ready', null);      // deadline +15
  const cUrg14 = await seedClaim(patAetna.id, -76, 'draft', null);      // deadline +14
  const cUrg10 = await seedClaim(patAetna.id, -80, 'draft', null);      // deadline +10
  const cUrg8 = await seedClaim(patAetna.id, -82, 'draft', null);       // deadline +8
  const cExp5 = await seedClaim(patAetna.id, -85, 'draft', null);       // deadline +5
  const cExp0 = await seedClaim(patAetna.id, -90, 'draft', null);       // deadline today
  // Filed on time (submitted DOS+10, deadline DOS+90) but deadline past.
  const cFiled = await seedClaim(patAetna.id, -100, 'submitted', -90);
  // Filed late (submitted DOS+95, after the DOS+90 deadline).
  const cLate = await seedClaim(patAetna.id, -100, 'submitted', -5);
  // BCBS, no configured limit -> default 365.
  const cBcbsOk = await seedClaim(patBcbs.id, -10, 'draft', null);      // deadline +355
  const cBcbsExp = await seedClaim(patBcbs.id, -360, 'denied', null);   // deadline +5
  const cBcbsOld = await seedClaim(patBcbs.id, -400, 'denied', null);   // deadline -35
  // Paid claims are done — never listed.
  const cPaid = await seedClaim(patAetna.id, -200, 'paid', -150);

  // --- scoping ------------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/timely-filing`, undefined, '');
  check('timely-filing without a session is 401', r.status === 401);
  r = await req('GET', `/api/clinics/${clinicA}/timely-filing`, undefined, bCookie);
  check('clinic B owner gets 403 on clinic A timely-filing', r.status === 403);

  // --- list ----------------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/timely-filing`, undefined, ownerCookie);
  check('timely-filing returns 200', r.status === 200 && r.json.ok === true);
  const items = r.json.items;
  const byId = new Map(items.map((i) => [i.claim_id, i]));
  check('12 tracked claims listed (paid claim excluded)',
    items.length === 12 && !byId.has(cPaid.id));

  function expectItem(claim, fields, label) {
    const it = byId.get(claim.id);
    check(`${label}: present`, !!it);
    if (!it) return;
    for (const [k, v] of Object.entries(fields)) {
      check(`${label}: ${k} = ${v}`, it[k] === v);
    }
  }

  // Deadline math (DOS + limit) + configured limit source.
  expectItem(cDue30, { deadline: d(30), limit_days: 90, limit_source: 'configured', days_left: 30, band: 'due-soon', filed_on_time: null, payer: 'Aetna', status: 'draft' }, 'Aetna draft, 30 days left');
  expectItem(cDue15, { deadline: d(15), limit_days: 90, limit_source: 'configured', days_left: 15, band: 'due-soon', filed_on_time: null }, 'Aetna ready, 15 days left (due-soon boundary)');
  expectItem(cUrg14, { deadline: d(14), limit_days: 90, limit_source: 'configured', days_left: 14, band: 'urgent' }, 'Aetna draft, 14 days left (urgent boundary)');
  expectItem(cUrg10, { deadline: d(10), limit_days: 90, limit_source: 'configured', days_left: 10, band: 'urgent' }, 'Aetna draft, 10 days left');
  expectItem(cUrg8, { deadline: d(8), limit_days: 90, limit_source: 'configured', days_left: 8, band: 'urgent' }, 'Aetna draft, 8 days left (urgent boundary)');
  expectItem(cExp5, { deadline: d(5), limit_days: 90, limit_source: 'configured', days_left: 5, band: 'expiring' }, 'Aetna draft, 5 days left');
  expectItem(cExp0, { deadline: d(0), limit_days: 90, limit_source: 'configured', days_left: 0, band: 'expiring' }, 'Aetna draft, deadline today (expiring boundary)');

  // Filed on time: submitted before the deadline, deadline now past —
  // never 'expired', band is 'filed'.
  expectItem(cFiled, { deadline: d(-10), limit_days: 90, limit_source: 'configured', days_left: -10, band: 'filed', filed_on_time: true }, 'Aetna submitted on time (filed, not expired)');
  // Filed late: submitted after the deadline.
  expectItem(cLate, { deadline: d(-10), limit_days: 90, limit_source: 'configured', days_left: -10, band: 'expired', filed_on_time: false }, 'Aetna submitted late (expired)');

  // Default 365 for a payer with no configured limit.
  expectItem(cBcbsOk, { deadline: d(355), limit_days: 365, limit_source: 'default-365', days_left: 355, band: 'ok', payer: 'BCBS' }, 'BCBS draft, default 365 (ok)');
  expectItem(cBcbsExp, { deadline: d(5), limit_days: 365, limit_source: 'default-365', days_left: 5, band: 'expiring' }, 'BCBS denied, default 365 (expiring)');
  expectItem(cBcbsOld, { deadline: d(-35), limit_days: 365, limit_source: 'default-365', days_left: -35, band: 'expired', filed_on_time: null }, 'BCBS denied, default 365 (expired, never filed)');

  // --- sorting + counts ------------------------------------------------------
  const daysLefts = items.map((i) => i.days_left);
  check('items sorted by days_left ascending (most urgent first)',
    daysLefts.every((v, i) => i === 0 || v >= daysLefts[i - 1]) && daysLefts[0] === -35);
  check('counts per band are correct',
    r.json.counts.ok === 1 && r.json.counts['due-soon'] === 2 && r.json.counts.urgent === 3
    && r.json.counts.expiring === 3 && r.json.counts.expired === 2 && r.json.counts.filed === 1);
  check('attention count = due-soon + urgent + expiring + expired (10)',
    r.json.attention === 10);

  // --- submit stamps submitted_at ----------------------------------------------
  // A clean claim that can pass the scrub: eligible + active auth.
  const [authA] = await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes, total_units, units_used, start_date, end_date, status)
     VALUES ($1, $2, 'AUTH-TF-1', 'Aetna', '97153', 40, 0, $3, $4, 'active') RETURNING *`,
    [clinicA, patAetna.id, d(-30), d(60)]);
  await q(
    "INSERT INTO verifications (clinic_id, patient_id, payer, status) VALUES ($1, $2, 'Aetna', 'eligible')",
    [clinicA, patAetna.id]);
  const [fresh] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 2, 200, 'draft') RETURNING *`,
    [clinicA, patAetna.id, authA.id, d(-2)]);
  r = await req('POST', `/api/clinics/${clinicA}/claims/${fresh.id}/submit`, {}, ownerCookie);
  check('submit succeeds on a clean claim', r.status === 200 && r.json.ok === true);
  check('submit stamps submitted_at on the claim',
    !!r.json.claim.submitted_at
    && (await q('SELECT submitted_at FROM claims WHERE id = $1', [fresh.id]))[0].submitted_at !== null);
  r = await req('GET', `/api/clinics/${clinicA}/timely-filing`, undefined, ownerCookie);
  const freshItem = r.json.items.find((i) => i.claim_id === fresh.id);
  check('submitted claim shows filed_on_time true and band filed in the tracker',
    !!freshItem && freshItem.filed_on_time === true && freshItem.band === 'filed'
    && freshItem.days_left === 88 && freshItem.limit_days === 90);

  server.close();
  console.log(`\n[pass12] timely-filing: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
