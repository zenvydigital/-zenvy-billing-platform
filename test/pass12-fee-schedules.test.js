'use strict';

/**
 * Pass 12 verification test — payer fee schedules (catalog #40).
 *
 * Runs the fee-schedules routes in a minimal Express app of this test's
 * own (auth + fee-schedules only — it does NOT rely on src/app.js
 * mounting) against an in-memory Postgres (pg-mem). No live DB, no
 * network, no real data.
 *
 * Covers:
 *   - migration 017 applies and the fee_schedules table exists.
 *   - CRUD works: create (201) -> list -> patch (merged) -> delete.
 *   - validation rejects a bad CPT (400), a zero/negative rate (400),
 *     an empty payer (400), a bad effective_from (400).
 *   - a duplicate (clinic, payer, cpt_code) is a plain 409, never raw SQL.
 *   - cross-clinic GET returns 403; a viewer cannot write (403);
 *     a biller cannot write either (owner only, 403).
 *   - viewer CAN read the list (200).
 *   - an unsubscribed clinic gets 402 (subscription gate).
 *   - every write is audited (entity 'fee_schedule').
 *
 * Run with: node test/pass12-fee-schedules.test.js
 */

process.env.JWT_SECRET = 'test-jwt-secret-for-pass12-fee-schedules';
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

  // Minimal app: auth (login only) + the fee-schedules router under test.
  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/clinics/:clinicId', require('../src/routes/fee-schedules'));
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

  // --- migration applied --------------------------------------------------
  const tables = await q("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'fee_schedules'");
  check('migration 017 applied: fee_schedules table exists', tables.length === 1);

  // --- bootstrap ----------------------------------------------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('owner login works', r.status === 200 && !!cookie);
  const ownerCookie = cookie;

  const [clinicA] = await q(
    "INSERT INTO clinics (name, city, state, subscription_status) VALUES ('Fee Clinic A', 'Columbus', 'OH', 'active') RETURNING id");
  const [clinicB] = await q(
    "INSERT INTO clinics (name, city, state, subscription_status) VALUES ('Fee Clinic B', 'Austin', 'TX', 'active') RETURNING id");
  const [clinicD] = await q(
    "INSERT INTO clinics (name, city, state, subscription_status) VALUES ('Fee Clinic D (unsubscribed)', 'Miami', 'FL', 'none') RETURNING id");
  const clinicAId = clinicA.id;
  const clinicBId = clinicB.id;
  const clinicDId = clinicD.id;

  const hash = await bcrypt.hash('password123', 10);
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic B Owner', 'b-owner@example.com', $2, 'owner', TRUE)",
    [clinicBId, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic A Viewer', 'a-viewer@example.com', $2, 'viewer', TRUE)",
    [clinicAId, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic A Biller', 'a-biller@example.com', $2, 'biller', TRUE)",
    [clinicAId, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic D Owner', 'd-owner@example.com', $2, 'owner', TRUE)",
    [clinicDId, hash]
  );
  r = await req('POST', '/api/auth/login', { email: 'd-owner@example.com', password: 'password123' });
  check('clinic D owner login works', r.status === 200 && !!r.setCookie);
  const dCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'b-owner@example.com', password: 'password123' });
  check('clinic B owner login works', r.status === 200 && !!r.setCookie);
  const bCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'a-viewer@example.com', password: 'password123' });
  check('clinic A viewer login works', r.status === 200 && !!r.setCookie);
  const viewerCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'a-biller@example.com', password: 'password123' });
  check('clinic A biller login works', r.status === 200 && !!r.setCookie);
  const billerCookie = r.setCookie;

  // --- auth + scoping + subscription gate ----------------------------------
  r = await req('GET', `/api/clinics/${clinicAId}/fee-schedules`, undefined, '');
  check('list without a session is 401', r.status === 401);
  r = await req('GET', `/api/clinics/${clinicAId}/fee-schedules`, undefined, bCookie);
  check('clinic B user gets 403 on clinic A list', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicDId}/fee-schedules`, undefined, dCookie);
  check('unsubscribed clinic D gets 402 on the list', r.status === 402);

  // --- create ---------------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicAId}/fee-schedules`,
    { payer: 'Aetna', cpt_code: '97153', rate: 100, effective_from: '2026-01-01' }, ownerCookie);
  check('create returns 201 with the stored rate',
    r.status === 201 && r.json.ok === true && r.json.feeSchedule
    && r.json.feeSchedule.payer === 'Aetna' && r.json.feeSchedule.cpt_code === '97153'
    && Number(r.json.feeSchedule.rate) === 100 && r.json.feeSchedule.effective_from === '2026-01-01'
    && r.json.feeSchedule.is_active === true);
  const schedId = r.json.feeSchedule.id;
  r = await req('POST', `/api/clinics/${clinicAId}/fee-schedules`,
    { payer: 'BCBS', cpt_code: '97155', rate: 85.50 }, ownerCookie);
  check('create without effective_from works (null date)', r.status === 201 && r.json.feeSchedule.effective_from === null);
  const sched2Id = r.json.feeSchedule.id;

  // --- validation -------------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicAId}/fee-schedules`,
    { payer: 'Aetna', cpt_code: '99213', rate: 100 }, ownerCookie);
  check('non-ABA CPT is rejected (400)', r.status === 400 && /97151/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicAId}/fee-schedules`,
    { payer: 'Aetna', cpt_code: '97154', rate: 0 }, ownerCookie);
  check('zero rate is rejected (400)', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicAId}/fee-schedules`,
    { payer: 'Aetna', cpt_code: '97154', rate: -5 }, ownerCookie);
  check('negative rate is rejected (400)', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicAId}/fee-schedules`,
    { payer: '   ', cpt_code: '97154', rate: 50 }, ownerCookie);
  check('empty payer is rejected (400)', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicAId}/fee-schedules`,
    { payer: 'Aetna', cpt_code: '97154', rate: 50, effective_from: 'not-a-date' }, ownerCookie);
  check('bad effective_from is rejected (400)', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicAId}/fee-schedules`,
    { payer: 'Aetna', cpt_code: '97153', rate: 120 }, ownerCookie);
  check('duplicate (payer, CPT) is a plain 409, never raw SQL',
    r.status === 409 && /already exists/.test(r.json.error || '') && !/duplicate key/i.test(r.json.error || ''));
  check('failed creates stored nothing extra (still 2 rows)',
    (await q('SELECT count(*)::int AS n FROM fee_schedules WHERE clinic_id = $1', [clinicAId]))[0].n === 2);

  // --- list + filter ------------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicAId}/fee-schedules`, undefined, ownerCookie);
  check('list returns both rates for clinic A',
    r.status === 200 && r.json.ok === true && r.json.feeSchedules.length === 2);
  r = await req('GET', `/api/clinics/${clinicAId}/fee-schedules?payer=Aetna`, undefined, ownerCookie);
  check('list ?payer=Aetna returns only the Aetna rate',
    r.status === 200 && r.json.feeSchedules.length === 1 && r.json.feeSchedules[0].cpt_code === '97153');
  r = await req('GET', `/api/clinics/${clinicBId}/fee-schedules`, undefined, bCookie);
  check('clinic B list is empty (no cross-clinic leakage)', r.status === 200 && r.json.feeSchedules.length === 0);
  r = await req('GET', `/api/clinics/${clinicAId}/fee-schedules`, undefined, viewerCookie);
  check('viewer CAN read the list (200)', r.status === 200 && r.json.feeSchedules.length === 2);

  // --- viewer / biller cannot write -----------------------------------------------
  r = await req('POST', `/api/clinics/${clinicAId}/fee-schedules`,
    { payer: 'UHC', cpt_code: '97153', rate: 90 }, viewerCookie);
  check('viewer create is 403', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicAId}/fee-schedules`,
    { payer: 'UHC', cpt_code: '97153', rate: 90 }, billerCookie);
  check('biller create is 403 (owner only)', r.status === 403);
  r = await req('PATCH', `/api/clinics/${clinicAId}/fee-schedules/${schedId}`, { rate: 111 }, viewerCookie);
  check('viewer patch is 403', r.status === 403);
  r = await req('DELETE', `/api/clinics/${clinicAId}/fee-schedules/${schedId}`, undefined, viewerCookie);
  check('viewer delete is 403', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicAId}/fee-schedules`,
    { payer: 'UHC', cpt_code: '97153', rate: 90 }, bCookie);
  check('clinic B user create on clinic A is 403', r.status === 403);

  // --- patch (merge) ------------------------------------------------------------------
  r = await req('PATCH', `/api/clinics/${clinicAId}/fee-schedules/${schedId}`, { rate: 110 }, ownerCookie);
  check('patch updates the rate and keeps payer/CPT (merge, no blanking)',
    r.status === 200 && Number(r.json.feeSchedule.rate) === 110
    && r.json.feeSchedule.payer === 'Aetna' && r.json.feeSchedule.cpt_code === '97153');
  r = await req('PATCH', `/api/clinics/${clinicAId}/fee-schedules/${schedId}`, { cpt_code: '99213' }, ownerCookie);
  check('patch to a bad CPT is 400', r.status === 400);
  r = await req('PATCH', `/api/clinics/${clinicAId}/fee-schedules/${schedId}`, { rate: 0 }, ownerCookie);
  check('patch to a zero rate is 400', r.status === 400);
  r = await req('PATCH', `/api/clinics/${clinicAId}/fee-schedules/${schedId}`, { payer: 'BCBS', cpt_code: '97155' }, ownerCookie);
  check('patch onto an existing (payer, CPT) is 409', r.status === 409);
  r = await req('PATCH', `/api/clinics/${clinicAId}/fee-schedules/999999`, { rate: 50 }, ownerCookie);
  check('patch of a missing id is 404', r.status === 404);
  check('failed patches changed nothing (rate still 110)',
    Number((await q('SELECT rate FROM fee_schedules WHERE id = $1', [schedId]))[0].rate) === 110);

  // --- delete ---------------------------------------------------------------------------
  r = await req('DELETE', `/api/clinics/${clinicAId}/fee-schedules/${sched2Id}`, undefined, ownerCookie);
  check('delete returns 200', r.status === 200 && r.json.ok === true && r.json.deleted === true);
  r = await req('GET', `/api/clinics/${clinicAId}/fee-schedules`, undefined, ownerCookie);
  check('list after delete has 1 row left', r.json.feeSchedules.length === 1 && r.json.feeSchedules[0].id === schedId);
  r = await req('DELETE', `/api/clinics/${clinicAId}/fee-schedules/${sched2Id}`, undefined, ownerCookie);
  check('deleting again is 404', r.status === 404);

  // --- audit rows -------------------------------------------------------------------------
  const auditRows = await q(
    "SELECT entity, action FROM audit_log WHERE clinic_id = $1 AND entity = 'fee_schedule' ORDER BY id", [clinicAId]);
  check('audit has fee_schedule create rows',
    auditRows.filter((a) => a.action === 'create').length === 2);
  check('audit has a fee_schedule update row',
    auditRows.some((a) => a.action === 'update'));
  check('audit has a fee_schedule delete row',
    auditRows.some((a) => a.action === 'delete'));

  server.close();
  global.fetch = realFetch;
  console.log(`\n[pass12] fee-schedules: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  global.fetch = realFetch;
  process.exit(1);
});
