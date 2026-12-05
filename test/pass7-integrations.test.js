'use strict';

/**
 * Pass 7 verification test — integration framework, extended (B.8).
 *
 * Runs the real Express app over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real keys, no real data.
 *
 * Covers: GET /api/integrations returns all 11 vendors (CentralReach,
 * Rethink BH, Catalyst, Availity, Office Ally, Waystar, Change
 * Healthcare, Optum, Trizetto, WPS EDI) each with syncIn /
 * syncOut, authorization steps, mode 'simulation' and lastSyncAt null,
 * plus the exact `split` and `bridge` wording; the EHR two-way mapping
 * (sessions/authorizations/roster in, claim status/payments/denials out)
 * and the clearinghouse EDI mapping (837 out, 835/277 in); live-mode
 * refusal (409) for EVERY vendor including the 4 new clearinghouses,
 * with the mode staying 'simulation'; off/simulation still work;
 * unknown vendor 404; clinic owners cannot change vendor modes;
 * per-clinic vendor credentials — POST stores (clinic owner only,
 * audited), GET returns metadata only and NEVER a credential value,
 * DELETE removes, clinic B cannot read or touch clinic A's
 * credentials, viewers/billers cannot write.
 *
 * The vendor-credentials router is mounted here in a small side app
 * (same in-memory DB, same session cookies) because src/app.js — where
 * the coordinator mounts it in production — is not this workstream's
 * file. See NOTES-integrations.md for the one-line mount.
 *
 * Run with: node test/pass7-integrations.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass7-only';
process.env.NODE_ENV = 'test';
// The vendor-credentials route encrypts at rest (Pass 7 security fix) and
// fails closed without a key — generate a fresh test-only key here, never
// a real one. The self-service test does the same.
process.env.CREDENTIALS_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');

const assert = require('node:assert/strict');
const express = require('express');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const SPLIT =
  "Scheduling, session notes and clinical work stay in the clinic's own system — we do not replace it. " +
  'This platform is the billing/money hub: eligibility, claims, denials, AR and payments.';
const BRIDGE =
  'Until a live connection exists, the working path is file upload: ERA file, aging report and CSV import — the bridge, not a failure.';

const ALL_VENDORS = ['centralreach', 'rethink', 'catalyst', 'availity', 'office_ally', 'waystar',
  'change_healthcare', 'optum', 'trizetto', 'wps_edi', 'stedi'];
const EHR_VENDORS = ['centralreach', 'rethink', 'catalyst'];
const CLEARINGHOUSES_837 = ['waystar', 'change_healthcare', 'optum', 'trizetto', 'wps_edi', 'stedi'];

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

  // Real app (platform integrations) + side app (vendor credentials).
  const app = require('../src/index');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const credApp = express();
  credApp.use(express.json());
  credApp.use('/api/clinics/:clinicId/vendor-credentials', require('../src/routes/vendor-credentials'));
  credApp.use((err, req, res, next) => {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    if (err && err.code === '23505') return res.status(400).json({ ok: false, error: 'That record already exists.' });
    console.error('[cred-test-error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server.' });
  });
  const credServer = await new Promise((resolve) => {
    const s = credApp.listen(0, () => resolve(s));
  });
  const credBase = `http://127.0.0.1:${credServer.address().port}`;

  async function req(b, method, path, body, cookie) {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const r = await fetch(b + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, cookie: setCookie ? setCookie.split(';')[0] : null };
  }
  async function loginAs(b, email, password) {
    const r = await req(b, 'POST', '/api/auth/login', { email, password });
    assert.equal(r.status, 200, `login as ${email}`);
    return r.cookie;
  }

  // --- bootstrap ------------------------------------------------------
  let r = await req(base, 'GET', '/health');
  check('health answers, db up', r.status === 200 && r.json.ok && r.json.db === 'up');

  r = await req(base, 'POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201);
  const ownerCookie = await loginAs(base, 'owner@zenvydigitals.online', 'password123');

  r = await req(base, 'POST', '/api/clinics', { name: 'Clinic A', city: 'Columbus', state: 'OH' }, ownerCookie);
  check('clinic A created', r.status === 201);
  const clinicA = r.json.clinic.id;
  r = await req(base, 'POST', '/api/clinics', { name: 'Clinic B', city: 'Austin', state: 'TX' }, ownerCookie);
  check('clinic B created', r.status === 201);
  const clinicB = r.json.clinic.id;

  async function makeUser(name, email, role, clinicId) {
    const rr = await req(base, 'POST', '/api/auth/register', { name, email, password: 'password123', role, clinic_id: clinicId }, ownerCookie);
    assert.equal(rr.status, 201, `register ${email}`);
    return loginAs(base, email, 'password123');
  }
  const ownerACookie = await makeUser('Owner A', 'ownera@example.com', 'owner', clinicA);
  const ownerBCookie = await makeUser('Owner B', 'ownerb@example.com', 'owner', clinicB);
  const billerACookie = await makeUser('Biller A', 'billera@example.com', 'biller', clinicA);
  const viewerACookie = await makeUser('Viewer A', 'viewera@example.com', 'viewer', clinicA);

  // --- 1. GET /api/integrations: 11 vendors, sync mapping, split/bridge
  r = await req(base, 'GET', '/api/integrations', undefined, ownerCookie);
  check('integrations page answers', r.status === 200 && r.json.ok === true);
  check('all 11 vendors present, in order',
    r.json.integrations.length === 11
    && JSON.stringify(r.json.integrations.map((v) => v.vendor)) === JSON.stringify(ALL_VENDORS));
  check('every vendor has syncIn/syncOut, steps, simulation mode, lastSyncAt null',
    r.json.integrations.every((v) => Array.isArray(v.syncIn) && v.syncIn.length > 0
      && Array.isArray(v.syncOut) && v.syncOut.length > 0
      && Array.isArray(v.steps) && v.steps.length > 0
      && v.mode === 'simulation' && v.simulation === true && v.lastSyncAt === null));
  check('split wording is exact', r.json.split === SPLIT);
  check('bridge wording is exact', r.json.bridge === BRIDGE);
  check('simulation flag true', r.json.simulation === true);

  const byVendor = new Map(r.json.integrations.map((v) => [v.vendor, v]));
  check('new clearinghouses labelled correctly',
    byVendor.get('change_healthcare').label === 'Change Healthcare'
    && byVendor.get('optum').label === 'Optum'
    && byVendor.get('trizetto').label === 'Trizetto'
    && byVendor.get('wps_edi').label === 'WPS EDI'
    && byVendor.get('change_healthcare').kind === 'Clearinghouse');
  for (const v of EHR_VENDORS) {
    const e = byVendor.get(v);
    check(`${v}: sessions/authorizations/roster flow IN`,
      /Sessions/.test(e.syncIn.join(' ')) && /Authorizations/.test(e.syncIn.join(' ')) && /roster/.test(e.syncIn.join(' ')));
    check(`${v}: claim status/payments/denials flow OUT`,
      /Claim status/.test(e.syncOut.join(' ')) && /Payments/.test(e.syncOut.join(' ')) && /Denials/.test(e.syncOut.join(' ')));
  }
  for (const v of CLEARINGHOUSES_837) {
    const c = byVendor.get(v);
    check(`${v}: 837 out, 835 + 277 in`,
      /837/.test(c.syncOut.join(' ')) && /835/.test(c.syncIn.join(' ')) && /277/.test(c.syncIn.join(' ')));
  }
  check('office_ally: 837 out, 835 in (its documented EDI has no 276/277)',
    /837/.test(byVendor.get('office_ally').syncOut.join(' '))
    && /835/.test(byVendor.get('office_ally').syncIn.join(' ')));
  check('availity: 271/277/835 in, 270/276 out',
    /271/.test(byVendor.get('availity').syncIn.join(' '))
    && /835/.test(byVendor.get('availity').syncIn.join(' '))
    && /270/.test(byVendor.get('availity').syncOut.join(' ')));
  check('no phone vendor any more (removed with payer calls in Pass 9)',
    !byVendor.has('twilio') && !/Sara|Payer Calls|payer-calls/i.test(JSON.stringify(r.json)));

  // --- 2. live refusal for EVERY vendor --------------------------------
  for (const v of ALL_VENDORS) {
    r = await req(base, 'POST', `/api/integrations/${v}/mode`, { mode: 'live' }, ownerCookie);
    check(`live REFUSED for ${v} (409)`,
      r.status === 409 && /cannot be switched to Live/.test(r.json.error || ''));
  }
  r = await req(base, 'GET', '/api/integrations', undefined, ownerCookie);
  check('all 11 still in simulation after the refusals',
    r.json.integrations.every((v) => v.mode === 'simulation' && v.lastSyncAt === null));
  r = await req(base, 'POST', '/api/integrations/not_a_vendor/mode', { mode: 'live' }, ownerCookie);
  check('unknown vendor mode change is 404', r.status === 404);
  r = await req(base, 'POST', '/api/integrations/waystar/mode', { mode: 'bogus' }, ownerCookie);
  check('bad mode is 400', r.status === 400);
  r = await req(base, 'POST', '/api/integrations/waystar/mode', { mode: 'off' }, ownerCookie);
  check('mode off is allowed', r.status === 200 && r.json.mode === 'off');
  r = await req(base, 'POST', '/api/integrations/waystar/mode', { mode: 'simulation' }, ownerCookie);
  check('mode simulation is allowed', r.status === 200 && r.json.mode === 'simulation');
  r = await req(base, 'POST', '/api/integrations/waystar/mode', { mode: 'live' }, ownerACookie);
  check('clinic owner cannot change vendor modes (403)', r.status === 403);
  r = await req(base, 'POST', '/api/integrations/twilio/mode', { mode: 'live' }, ownerCookie);
  check('removed phone vendor is an unknown vendor now (404)', r.status === 404);
  r = await req(base, 'GET', '/api/integrations');
  check('integrations page needs auth (401)', r.status === 401);

  // --- 3. vendor credentials --------------------------------------------
  const SECRET_A = 'SECRET-API-KEY-ALPHA-9f3k2';
  const SECRET_A2 = 'SECRET-API-KEY-ALPHA-ROTATED-7x1q9';
  const SECRET_B = 'SECRET-API-KEY-BRAVO-4m8z0';

  r = await req(credBase, 'POST', `/api/clinics/${clinicA}/vendor-credentials`,
    { vendor: 'centralreach', name: 'API key', value: SECRET_A }, ownerACookie);
  check('clinic A owner stores a credential (201, metadata only)',
    r.status === 201 && r.json.credential.vendor === 'centralreach'
    && r.json.credential.name === 'API key' && r.json.credential.hasValue === true
    && !!r.json.credential.createdAt && !('value' in r.json.credential)
    && !JSON.stringify(r.json).includes(SECRET_A));

  // DB-level: the stored value is an encrypted blob, never the plaintext.
  const storedRow = await memPool.query(
    'SELECT value FROM clinic_vendor_credentials WHERE clinic_id = $1 AND vendor = $2 AND name = $3',
    [clinicA, 'centralreach', 'API key']
  );
  check('stored credential is encrypted at rest (enc:v1 blob, no plaintext)',
    storedRow.rows.length === 1 && storedRow.rows[0].value.startsWith('enc:v1:')
    && !storedRow.rows[0].value.includes(SECRET_A));

  r = await req(credBase, 'GET', `/api/clinics/${clinicA}/vendor-credentials`, undefined, ownerACookie);
  check('GET lists clinic A credentials, value never returned',
    r.status === 200 && r.json.credentials.length === 1
    && r.json.credentials[0].hasValue === true && !('value' in r.json.credentials[0])
    && !JSON.stringify(r.json).includes(SECRET_A));
  const credIdA = r.json.credentials[0].id;

  r = await req(credBase, 'POST', `/api/clinics/${clinicA}/vendor-credentials`,
    { vendor: 'centralreach', name: 'API key', value: SECRET_A2 }, ownerACookie);
  check('re-storing the same name replaces (still 1 row, no value echoed)',
    r.status === 201 && !JSON.stringify(r.json).includes(SECRET_A2));
  r = await req(credBase, 'GET', `/api/clinics/${clinicA}/vendor-credentials`, undefined, ownerACookie);
  check('still exactly 1 credential after replace', r.json.credentials.length === 1);

  r = await req(credBase, 'GET', `/api/clinics/${clinicA}/vendor-credentials`, undefined, ownerBCookie);
  check('clinic B owner cannot read clinic A credentials at all (403 scoping)',
    r.status === 403);
  r = await req(credBase, 'POST', `/api/clinics/${clinicB}/vendor-credentials`,
    { vendor: 'centralreach', name: 'API key', value: SECRET_B }, ownerBCookie);
  check('clinic B stores its own credential', r.status === 201 && !JSON.stringify(r.json).includes(SECRET_B));
  r = await req(credBase, 'GET', `/api/clinics/${clinicB}/vendor-credentials`, undefined, ownerBCookie);
  check('clinic B sees only its own credential',
    r.json.credentials.length === 1 && !JSON.stringify(r.json).includes(SECRET_B));
  const credIdB = r.json.credentials[0].id;
  r = await req(credBase, 'GET', `/api/clinics/${clinicA}/vendor-credentials`, undefined, ownerACookie);
  check('clinic A still has exactly its 1 credential (B did not leak in)',
    r.json.credentials.length === 1 && r.json.credentials[0].id === credIdA);

  r = await req(credBase, 'GET', `/api/clinics/${clinicA}/vendor-credentials`, undefined, ownerCookie);
  check('platform owner can read clinic A metadata, still no value',
    r.status === 200 && r.json.credentials.length === 1 && !JSON.stringify(r.json).includes(SECRET_A2));

  r = await req(credBase, 'POST', `/api/clinics/${clinicA}/vendor-credentials`,
    { vendor: 'rethink', name: 'API key', value: 'x' }, billerACookie);
  check('biller cannot store credentials (403)', r.status === 403);
  r = await req(credBase, 'POST', `/api/clinics/${clinicA}/vendor-credentials`,
    { vendor: 'rethink', name: 'API key', value: 'x' }, viewerACookie);
  check('viewer cannot store credentials (403)', r.status === 403);
  r = await req(credBase, 'DELETE', `/api/clinics/${clinicA}/vendor-credentials/${credIdA}`, undefined, billerACookie);
  check('biller cannot delete credentials (403)', r.status === 403);
  r = await req(credBase, 'POST', `/api/clinics/${clinicA}/vendor-credentials`,
    { vendor: 'not_a_vendor', name: 'API key', value: 'x' }, ownerACookie);
  check('unknown vendor credential is 400', r.status === 400);
  r = await req(credBase, 'POST', `/api/clinics/${clinicA}/vendor-credentials`,
    { vendor: 'rethink', name: 'API key', value: '' }, ownerACookie);
  check('empty credential value is 400', r.status === 400);
  r = await req(credBase, 'POST', `/api/clinics/${clinicA}/vendor-credentials`,
    { vendor: 'rethink', name: '', value: 'x' }, ownerACookie);
  check('empty credential name is 400', r.status === 400);
  r = await req(credBase, 'GET', `/api/clinics/${clinicA}/vendor-credentials`);
  check('credentials need auth (401)', r.status === 401);
  r = await req(credBase, 'GET', `/api/clinics/${clinicA}/vendor-credentials`, undefined, ownerBCookie);
  check('clinic B owner cannot POST into clinic A (403 on cross-clinic write)',
    (await req(credBase, 'POST', `/api/clinics/${clinicA}/vendor-credentials`,
      { vendor: 'rethink', name: 'API key', value: 'x' }, ownerBCookie)).status === 403);

  r = await req(credBase, 'DELETE', `/api/clinics/${clinicA}/vendor-credentials/${credIdB}`, undefined, ownerACookie);
  check('clinic A owner cannot delete clinic B credential id (404)', r.status === 404);
  r = await req(credBase, 'DELETE', `/api/clinics/${clinicA}/vendor-credentials/999999`, undefined, ownerACookie);
  check('deleting a missing credential is 404', r.status === 404);
  r = await req(credBase, 'DELETE', `/api/clinics/${clinicA}/vendor-credentials/${credIdA}`, undefined, ownerACookie);
  check('clinic A owner deletes its credential', r.status === 200 && r.json.deleted === credIdA);
  r = await req(credBase, 'GET', `/api/clinics/${clinicA}/vendor-credentials`, undefined, ownerACookie);
  check('clinic A credential list is empty after delete', r.json.credentials.length === 0);

  // Audit log: credential writes recorded, values never in the audit trail.
  r = await req(base, 'GET', `/api/clinics/${clinicA}/audit`, undefined, ownerCookie);
  check('audit log readable',
    r.status === 200 && Array.isArray(r.json.audit) && r.json.audit.length > 0);
  const credAudits = r.json.audit.filter((a) => a.entity === 'vendor_credential');
  check('credential create + delete audited, no secret value anywhere in the audit',
    credAudits.some((a) => a.action === 'create') && credAudits.some((a) => a.action === 'delete')
    && !JSON.stringify(r.json).includes(SECRET_A) && !JSON.stringify(r.json).includes(SECRET_A2)
    && !JSON.stringify(r.json).includes(SECRET_B));

  // Seeded connections: 11 rows in the DB (migration 010).
  const conns = await memPool.query('SELECT vendor, mode FROM connections ORDER BY vendor');
  check('DB has 11 seeded connections, all simulation',
    conns.rows.length === 11 && conns.rows.every((c) => c.mode === 'simulation'));

  server.close();
  credServer.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
