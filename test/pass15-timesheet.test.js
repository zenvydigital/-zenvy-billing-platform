'use strict';

/**
 * Pass 15 verification test — Timesheet Converter (feature 3 of 3).
 *
 * Runs the timesheet router in a minimal Express app of this test's
 * own (auth + timesheet only — it does NOT rely on src/app.js
 * mounting) against an in-memory Postgres (pg-mem). No live DB, no
 * network, no real data.
 *
 * Covers:
 *   - pure src/timesheet.js: units math (60 min -> 4 units, 50 min ->
 *     3 units + 5 leftover, 0 minutes throws), minutesBetween (incl.
 *     end <= start throws), CPT map (all four), modifier map
 *     (RBT -> HN, BCBA -> HO, telehealth appends 95), POS map (all
 *     four), role-fit (RBT + 97155 fails, BCBA + 97155 fits, RBT +
 *     97151 fails, 97153/97156 fit all roles);
 *   - route preview with a real eligible patient + active auth:
 *     exact computed fields, no blocking checks, canCreate true;
 *   - 50-minute session -> 3 units + 5 leftover, billed = rate x 3;
 *   - BCBA telehealth assessment -> CPT 97151, modifiers HO + 95,
 *     POS 02;
 *   - no fee-schedule rate -> rate null, billedAmount null, the
 *     scrubber 'amount' error is removed, the amount-not-set info
 *     note is present, and the session can still be created;
 *   - daily 32-unit cap on 97153 (30 existing units + 4 new > 32);
 *   - authorization exhausted (4 units needed, 2 left);
 *   - HO flag (BCBA with modifier override "HN");
 *   - role-fit flag (RBT + supervision);
 *   - create=true inserts a completed session with the exact notes
 *     line, audits it, and returns nextStep; create=true with a
 *     blocking check -> 409 and NO session inserted;
 *   - validation: end <= start, bad role / session type / location,
 *     bad modifier override, unknown authorization -> 400;
 *   - other clinic's patient -> 404; unauthenticated -> 401;
 *     viewer -> 403.
 *
 * Run with: node test/pass15-timesheet.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass15-timesheet-only';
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

  // Minimal app: auth (login only) + the timesheet router under test,
  // mounted at the same base the coordinator uses in src/app.js.
  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/clinics/:clinicId', require('../src/routes/timesheet'));
  app.use((err, req, res, next) => {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    if (err && err.code === '23505') return res.status(400).json({ ok: false, error: 'That record already exists — check for a duplicate and try again.' });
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

  // --- pure converter (src/timesheet.js) ----------------------------------
  const ts = require('../src/timesheet');
  check('ROLES is exactly RBT, BCaBA, BCBA',
    JSON.stringify(ts.ROLES) === JSON.stringify(['RBT', 'BCaBA', 'BCBA']));
  check('SESSION_TYPES map all six types to the right CPTs (2027: +97173 QHP direct, +97180 weekly non-face-to-face)',
    JSON.stringify(ts.SESSION_TYPES.map((s) => `${s.key}:${s.cpt}`)) ===
    JSON.stringify(['assessment:97151', 'direct:97153', 'supervision:97155', 'family:97156', 'qhp-direct:97173', 'non-face-to-face:97180']));
  check('LOCATIONS map all four places to the right POS codes',
    JSON.stringify(ts.LOCATIONS.map((l) => `${l.key}:${l.pos}`)) ===
    JSON.stringify(['home:12', 'clinic:11', 'school:03', 'telehealth:02']));
  check('units math: 60 min -> 4 units, 0 leftover',
    JSON.stringify(ts.unitsForMinutes(60)) === JSON.stringify({ units: 4, leftoverMinutes: 0 }));
  check('units math: 50 min -> 3 units + 5 leftover (conservative, never rounds up)',
    JSON.stringify(ts.unitsForMinutes(50)) === JSON.stringify({ units: 3, leftoverMinutes: 5 }));
  check('units math: 15 min -> 1 unit, 14 min -> 1 unit + 14 leftover (minimum 1)',
    ts.unitsForMinutes(15).units === 1 && ts.unitsForMinutes(14).units === 1 && ts.unitsForMinutes(14).leftoverMinutes === 14);
  let threw = false;
  try { ts.unitsForMinutes(0); } catch { threw = true; }
  check('units math: 0 minutes throws (error path)', threw);
  threw = false;
  try { ts.unitsForMinutes(-10); } catch { threw = true; }
  check('units math: negative minutes throws', threw);
  check('minutesBetween 09:00–10:30 is 90 minutes', ts.minutesBetween('09:00', '10:30') === 90);
  threw = false;
  try { ts.minutesBetween('10:00', '09:00'); } catch { threw = true; }
  check('minutesBetween throws when end is before start', threw);
  threw = false;
  try { ts.minutesBetween('10:00', '10:00'); } catch { threw = true; }
  check('minutesBetween throws when end equals start', threw);
  check('CPT map: all four session types', ts.cptForSessionType('assessment') === '97151'
    && ts.cptForSessionType('direct') === '97153' && ts.cptForSessionType('supervision') === '97155'
    && ts.cptForSessionType('family') === '97156');
  check('modifier map: RBT -> HN, BCaBA -> HN, BCBA -> HO',
    JSON.stringify(ts.modifierFor('RBT', 'home')) === JSON.stringify(['HN'])
    && JSON.stringify(ts.modifierFor('BCaBA', 'clinic')) === JSON.stringify(['HN'])
    && JSON.stringify(ts.modifierFor('BCBA', 'home')) === JSON.stringify(['HO']));
  check('modifier map: telehealth appends 95 (BCBA -> HO + 95, RBT -> HN + 95)',
    JSON.stringify(ts.modifierFor('BCBA', 'telehealth')) === JSON.stringify(['HO', '95'])
    && JSON.stringify(ts.modifierFor('RBT', 'telehealth')) === JSON.stringify(['HN', '95']));
  check('POS map: home 12, clinic 11, school 03, telehealth 02',
    ts.posForLocation('home') === '12' && ts.posForLocation('clinic') === '11'
    && ts.posForLocation('school') === '03' && ts.posForLocation('telehealth') === '02');
  check('role-fit: RBT + 97155 fails, BCBA + 97155 fits, BCaBA + 97155 fits',
    ts.roleFitsCpt('RBT', '97155') === false && ts.roleFitsCpt('BCBA', '97155') === true
    && ts.roleFitsCpt('BCaBA', '97155') === true);
  check('role-fit: RBT + 97151 fails, BCBA + 97151 fits; 97153/97156 fit all roles',
    ts.roleFitsCpt('RBT', '97151') === false && ts.roleFitsCpt('BCBA', '97151') === true
    && ts.roleFitsCpt('RBT', '97153') === true && ts.roleFitsCpt('BCaBA', '97156') === true
    && ts.roleFitsCpt('BCBA', '97156') === true);

  // --- bootstrap ----------------------------------------------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('owner login works', r.status === 200 && !!cookie);
  const ownerCookie = cookie;

  const [clinicA] = await q(
    "INSERT INTO clinics (name, city, state, subscription_status) VALUES ('Timesheet Clinic A', 'Columbus', 'OH', 'active') RETURNING id");
  const [clinicB] = await q(
    "INSERT INTO clinics (name, city, state, subscription_status) VALUES ('Timesheet Clinic B', 'Austin', 'TX', 'active') RETURNING id");
  const clinicAId = clinicA.id;
  const clinicBId = clinicB.id;

  const hash = await bcrypt.hash('password123', 10);
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic B Owner', 'b-owner@example.com', $2, 'owner', TRUE)",
    [clinicBId, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic A Viewer', 'a-viewer@example.com', $2, 'viewer', TRUE)",
    [clinicAId, hash]
  );
  r = await req('POST', '/api/auth/login', { email: 'b-owner@example.com', password: 'password123' });
  check('clinic B owner login works', r.status === 200 && !!r.setCookie);
  const bCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'a-viewer@example.com', password: 'password123' });
  check('clinic A viewer login works', r.status === 200 && !!r.setCookie);
  const viewerCookie = r.setCookie;

  // --- seed: patients + eligibility + auths + fee schedules ---------------
  const mkPatient = async (initials, payer) => (await q(
    'INSERT INTO patients (clinic_id, initials, payer, member_id) VALUES ($1, $2, $3, $4) RETURNING *',
    [clinicAId, initials, payer, `M-${initials}`]
  ))[0];
  const mkAuth = async (patientId, authNumber, totalUnits, cptCodes) => (await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes,
       total_units, units_used, start_date, end_date, status)
     VALUES ($1, $2, $3, $4, $5, $6, 0, '2026-01-01', '2026-12-31', 'active') RETURNING *`,
    [clinicAId, patientId, authNumber, 'BCBS', cptCodes, totalUnits]
  ))[0];

  const p1 = await mkPatient('L.M.', 'BCBS');
  const p2 = await mkPatient('J.K.', 'UHC'); // no fee-schedule rate on file
  const p3 = await mkPatient('S.T.', 'BCBS'); // auth with only 2 units left
  for (const p of [p1, p2, p3]) {
    await q('INSERT INTO verifications (clinic_id, patient_id, payer, status) VALUES ($1, $2, $3, $4)',
      [clinicAId, p.id, p.payer, 'eligible']);
  }
  const auth1 = await mkAuth(p1.id, 'AUTH-1', 100, '97151,97153,97155,97156');
  const auth2 = await mkAuth(p2.id, 'AUTH-2', 100, '97151,97153,97155,97156');
  const auth3 = await mkAuth(p3.id, 'AUTH-3', 2, '97151,97153,97155,97156');
  await q("INSERT INTO fee_schedules (clinic_id, payer, cpt_code, rate) VALUES ($1, 'BCBS', '97153', 25)", [clinicAId]);
  await q("INSERT INTO fee_schedules (clinic_id, payer, cpt_code, rate) VALUES ($1, 'BCBS', '97151', 40)", [clinicAId]);
  await q("INSERT INTO fee_schedules (clinic_id, payer, cpt_code, rate) VALUES ($1, 'BCBS', '97155', 50)", [clinicAId]);
  await q("INSERT INTO fee_schedules (clinic_id, payer, cpt_code, rate) VALUES ($1, 'BCBS', '97156', 30)", [clinicAId]);

  const convert = (body, useCookie) =>
    req('POST', `/api/clinics/${clinicAId}/timesheet/convert`, body, useCookie === undefined ? ownerCookie : useCookie);
  const noError = (j) => Array.isArray(j.checks) && !j.checks.some((c) => c.severity === 'error');
  const hasCode = (j, code) => Array.isArray(j.checks) && j.checks.some((c) => c.code === code);

  // --- auth / scoping ------------------------------------------------------
  r = await convert({ patient_id: p1.id, role: 'RBT', session_type: 'direct', date: '2026-12-03', start_time: '09:00', end_time: '10:00', location: 'home', authorization_id: auth1.id }, '');
  check('preview without a session is 401', r.status === 401);
  r = await convert({ patient_id: p1.id, role: 'RBT', session_type: 'direct', date: '2026-12-03', start_time: '09:00', end_time: '10:00', location: 'home', authorization_id: auth1.id }, bCookie);
  check("other clinic's user gets 403 on clinic A convert", r.status === 403);
  r = await convert({ patient_id: p1.id, role: 'RBT', session_type: 'direct', date: '2026-12-03', start_time: '09:00', end_time: '10:00', location: 'home', authorization_id: auth1.id }, viewerCookie);
  check('viewer convert is 403 (read-only)', r.status === 403);
  r = await convert({ patient_id: 999999, role: 'RBT', session_type: 'direct', date: '2026-12-03', start_time: '09:00', end_time: '10:00', location: 'home' });
  check("other clinic's / unknown patient is 404", r.status === 404);

  // --- validation -----------------------------------------------------------
  const baseBody = { patient_id: p1.id, role: 'RBT', session_type: 'direct', date: '2026-12-03', start_time: '09:00', end_time: '10:00', location: 'home', authorization_id: auth1.id };
  const badBodies = [
    ['end before start', { ...baseBody, start_time: '10:00', end_time: '09:00' }],
    ['end equals start', { ...baseBody, start_time: '10:00', end_time: '10:00' }],
    ['bad role', { ...baseBody, role: 'Doctor' }],
    ['bad session type', { ...baseBody, session_type: 'surgery' }],
    ['bad location', { ...baseBody, location: 'moon' }],
    ['bad date', { ...baseBody, date: '03/12/2026' }],
    ['bad start time', { ...baseBody, start_time: '9am' }],
    ['bad modifier override', { ...baseBody, modifier_override: 'XX' }],
    ['unknown authorization', { ...baseBody, authorization_id: 999999 }],
    ['authorization for another patient', { ...baseBody, authorization_id: auth2.id }],
  ];
  for (const [label, body] of badBodies) {
    r = await convert(body);
    check(`validation rejected: ${label} (400)`, r.status === 400 && typeof r.json.error === 'string' && r.json.error.length > 0);
  }

  // --- preview: exact computed fields, no blocking checks -------------------
  r = await convert({ ...baseBody });
  check('preview: 60-min RBT direct session computes exactly (60 min, 4 units, 0 leftover, 97153, HN, POS 12, rate 25, billed 100)',
    r.status === 200 && r.json.ok === true && r.json.minutes === 60 && r.json.units === 4
    && r.json.leftoverMinutes === 0 && r.json.cpt === '97153'
    && JSON.stringify(r.json.modifiers) === JSON.stringify(['HN']) && r.json.pos === '12'
    && Number(r.json.rate) === 25 && Number(r.json.billedAmount) === 100);
  check('preview: eligible patient + active auth -> no error checks, canCreate true',
    noError(r.json) && r.json.canCreate === true);

  r = await convert({ ...baseBody, start_time: '09:00', end_time: '09:50' });
  check('preview: 50 min -> 3 units + 5 leftover, billed = 25 x 3 = 75',
    r.status === 200 && r.json.minutes === 50 && r.json.units === 3 && r.json.leftoverMinutes === 5
    && Number(r.json.billedAmount) === 75 && r.json.canCreate === true);

  r = await convert({ patient_id: p1.id, role: 'BCBA', session_type: 'assessment', date: '2026-12-03', start_time: '09:00', end_time: '10:00', location: 'telehealth', authorization_id: auth1.id });
  check('preview: BCBA telehealth assessment -> CPT 97151, modifiers HO + 95, POS 02, billed 40 x 4 = 160',
    r.status === 200 && r.json.cpt === '97151'
    && JSON.stringify(r.json.modifiers) === JSON.stringify(['HO', '95']) && r.json.pos === '02'
    && Number(r.json.rate) === 40 && Number(r.json.billedAmount) === 160 && r.json.canCreate === true);

  // --- rate not set: amount is not a blocker --------------------------------
  r = await convert({ patient_id: p2.id, role: 'RBT', session_type: 'direct', date: '2026-12-03', start_time: '09:00', end_time: '10:00', location: 'home', authorization_id: auth2.id });
  check('preview: no fee-schedule rate -> rate null, billedAmount null, canCreate still true',
    r.status === 200 && r.json.rate === null && r.json.billedAmount === null && r.json.canCreate === true);
  check('preview: no rate -> scrubber amount error removed, amount-not-set info note present',
    !hasCode(r.json, 'amount') && hasCode(r.json, 'amount-not-set')
    && r.json.checks.find((c) => c.code === 'amount-not-set').severity === 'info');

  // --- converter-only checks --------------------------------------------------
  r = await convert({ ...baseBody, role: 'RBT', session_type: 'supervision' });
  check('role-fit flag: RBT + supervision (97155) errors and blocks creation',
    r.status === 200 && hasCode(r.json, 'role-cpt-fit') && r.json.canCreate === false
    && /cannot bill CPT 97155/.test(r.json.checks.find((c) => c.code === 'role-cpt-fit').message)
    && /needs a BCBA\/BCaBA/.test(r.json.checks.find((c) => c.code === 'role-cpt-fit').message));

  r = await convert({ ...baseBody, role: 'BCBA', modifier_override: 'HN' });
  check('HO flag: BCBA with override "HN" -> modifiers [HN], missing-HO error, blocked',
    r.status === 200 && JSON.stringify(r.json.modifiers) === JSON.stringify(['HN'])
    && hasCode(r.json, 'modifier-ho-missing') && r.json.canCreate === false);

  r = await convert({ ...baseBody, role: 'BCBA', modifier_override: 'HP' });
  check('HP override: BCBA with override "HP" still flags missing HO (override replaces the auto map)',
    r.status === 200 && JSON.stringify(r.json.modifiers) === JSON.stringify(['HP'])
    && hasCode(r.json, 'modifier-ho-missing'));

  // Daily 32-unit cap: 30 units of 97153 already claimed that day.
  await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units,
       billed_amount, paid_amount, status) VALUES ($1, $2, '2026-12-02', '97153', 30, 750, 0, 'draft')`,
    [clinicAId, p1.id]
  );
  r = await convert({ ...baseBody, date: '2026-12-02' });
  check('daily-cap flag: 30 existing + 4 new 97153 units > 32 -> error with the exact counts',
    r.status === 200 && hasCode(r.json, 'daily-cap-97153') && r.json.canCreate === false
    && /97153 exceeds the daily 32-unit limit/.test(r.json.checks.find((c) => c.code === 'daily-cap-97153').message)
    && /30 unit\(s\) already billed that day/.test(r.json.checks.find((c) => c.code === 'daily-cap-97153').message)
    && /adds 4/.test(r.json.checks.find((c) => c.code === 'daily-cap-97153').message));

  // Authorization exhausted: AUTH-3 has 2 units left, the session needs 4.
  r = await convert({ patient_id: p3.id, role: 'RBT', session_type: 'direct', date: '2026-12-03', start_time: '09:00', end_time: '10:00', location: 'home', authorization_id: auth3.id });
  check('auth-exhausted flag: 4 units needed, 2 left -> auth-units error (once, not duplicated), blocked',
    r.status === 200 && hasCode(r.json, 'auth-units') && r.json.canCreate === false
    && r.json.checks.filter((c) => c.code === 'auth-units').length === 1
    && /has 2 unit\(s\) left, but this session needs 4/.test(r.json.checks.find((c) => c.code === 'auth-units').message));

  // --- create=true: inserts a completed session ------------------------------
  const sessionsBefore = (await q('SELECT count(*)::int AS n FROM sessions WHERE clinic_id = $1', [clinicAId]))[0].n;
  r = await convert({ ...baseBody, date: '2026-12-01', create: true });
  check('create: 201 with the session, computed fields and nextStep',
    r.status === 201 && r.json.ok === true && r.json.session && r.json.session.id
    && r.json.session.status === 'completed' && r.json.units === 4 && r.json.minutes === 60
    && r.json.cpt === '97153' && typeof r.json.nextStep === 'string'
    && r.json.nextStep.includes('/sessions/') && r.json.nextStep.includes('create-claim'));
  check('create: session row is completed, 60 min, 4 units, linked to the patient + auth',
    r.json.session.patient_id === p1.id && r.json.session.authorization_id === auth1.id
    && r.json.session.duration_min === 60 && r.json.session.units === 4
    && r.json.session.session_date === '2026-12-01');
  check('create: notes carry the exact structured converter line',
    r.json.session.notes === 'Timesheet Converter: RBT, Home, 60 min, 4 units, CPT 97153, Modifier HN, POS 12');
  check('create: one session row was inserted',
    (await q('SELECT count(*)::int AS n FROM sessions WHERE clinic_id = $1', [clinicAId]))[0].n === sessionsBefore + 1);
  check('create: audited (entity session, action create, via timesheet-converter)',
    (await q("SELECT count(*)::int AS n FROM audit_log WHERE clinic_id = $1 AND entity = 'session' AND action = 'create'", [clinicAId]))[0].n >= 1);

  // --- create=true with a blocking check: 409, nothing inserted ---------------
  const sessionsBeforeBlocked = (await q('SELECT count(*)::int AS n FROM sessions WHERE clinic_id = $1', [clinicAId]))[0].n;
  r = await convert({ ...baseBody, role: 'RBT', session_type: 'supervision', create: true });
  check('create with a blocking check is 409 with the blocking checks',
    r.status === 409 && r.json.ok === false && Array.isArray(r.json.checks)
    && r.json.checks.some((c) => c.code === 'role-cpt-fit' && c.severity === 'error'));
  check('create with a blocking check inserted NO session',
    (await q('SELECT count(*)::int AS n FROM sessions WHERE clinic_id = $1', [clinicAId]))[0].n === sessionsBeforeBlocked);

  server.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
