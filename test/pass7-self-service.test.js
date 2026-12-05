'use strict';

/**
 * Pass 7 verification test — self-service integrations (B.8 extension).
 *
 * Runs the real Express app over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real keys, no real data.
 *
 * Covers: AES-256-GCM encryption round-trip (crypto-credentials.js),
 * including tamper detection and wrong-key rejection; missing-key
 * fail-closed — POST credentials answers 503 and stores NOTHING
 * (no plaintext fallback, verified at the database); credential values
 * never returned by any GET and never in the audit log; the Test
 * connection endpoint syncs nothing (patient/claim counts unchanged)
 * and never claims a vendor API call happened; status transitions
 * not_connected → connected → error → not_connected; sync toggles
 * persist; clinic scoping (clinic B cannot read or touch clinic A's
 * connections); viewers/billers cannot mutate; OAuth vendors store
 * client id/secret the same encrypted way.
 *
 * The clinic-connections router is mounted here in a small side app
 * (same in-memory DB, same session cookies) because src/app.js — where
 * the coordinator mounts it in production — is not this workstream's
 * file. See NOTES-integrations.md for the one-line mount.
 *
 * The encryption key below is generated fresh for this test run only
 * (32 random bytes as hex). It is never a real key.
 *
 * Run with: node test/pass7-self-service.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass7-ss-only';
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { newDb } = require('pg-mem');

process.env.CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
const TEST_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const ALL_VENDORS = ['centralreach', 'rethink', 'catalyst', 'availity', 'office_ally', 'waystar',
  'change_healthcare', 'optum', 'trizetto', 'wps_edi', 'stedi'];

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
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const connApp = express();
  connApp.use(express.json());
  connApp.use('/api/clinics/:clinicId/connections', require('../src/routes/clinic-connections'));
  connApp.use((err, req, res, next) => {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    if (err && err.code === '23505') return res.status(400).json({ ok: false, error: 'That record already exists.' });
    console.error('[conn-test-error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server.' });
  });
  const connServer = await new Promise((resolve) => {
    const s = connApp.listen(0, () => resolve(s));
  });
  const connBase = `http://127.0.0.1:${connServer.address().port}`;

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
  const count = async (table, clinicId) => {
    const { rows } = await memPool.query(`SELECT count(*)::int AS n FROM ${table} WHERE clinic_id = $1`, [clinicId]);
    return rows[0].n;
  };

  // --- 0. encryption unit checks ---------------------------------------
  const credCrypto = require('../src/crypto-credentials');
  check('encryption is configured with the test key', credCrypto.isEncryptionConfigured() === true);
  const blob1 = credCrypto.encryptCredential('unit-test-secret-value');
  const blob2 = credCrypto.encryptCredential('unit-test-secret-value');
  check('encrypt round-trips', credCrypto.decryptCredential(blob1) === 'unit-test-secret-value');
  check('same plaintext encrypts differently each time (fresh IV)',
    blob1 !== blob2 && blob1.startsWith('enc:v1:') && blob2.startsWith('enc:v1:'));
  check('tampered blob is rejected',
    (() => { try { credCrypto.decryptCredential(blob1.slice(0, -1) + (blob1.endsWith('0') ? '1' : '0')); return false; } catch { return true; } })());
  check('wrong key is rejected',
    (() => {
      process.env.CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
      try { credCrypto.decryptCredential(blob1); return false; } catch { return true; }
      finally { process.env.CREDENTIALS_ENCRYPTION_KEY = TEST_KEY; }
    })());
  check('missing key fails closed at the helper level',
    (() => {
      delete process.env.CREDENTIALS_ENCRYPTION_KEY;
      try { credCrypto.encryptCredential('x'); return false; } catch (e) { return /not configured/.test(e.message); }
      finally { process.env.CREDENTIALS_ENCRYPTION_KEY = TEST_KEY; }
    })());

  // --- bootstrap --------------------------------------------------------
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
  // Pass 11 gate: activate both clinics so clinic-scoped staff can use
  // the billing screens the self-service flows touch.
  r = await req(base, 'POST', `/api/clinics/${clinicA}/subscription/activate`, {}, ownerCookie);
  check('clinic A activated', r.status === 200 && r.json.subscription.status === 'active');
  r = await req(base, 'POST', `/api/clinics/${clinicB}/subscription/activate`, {}, ownerCookie);
  check('clinic B activated', r.status === 200 && r.json.subscription.status === 'active');

  async function makeUser(name, email, role, clinicId) {
    const rr = await req(base, 'POST', '/api/auth/register', { name, email, password: 'password123', role, clinic_id: clinicId }, ownerCookie);
    assert.equal(rr.status, 201, `register ${email}`);
    return loginAs(base, email, 'password123');
  }
  const ownerACookie = await makeUser('Owner A', 'ownera@example.com', 'owner', clinicA);
  const ownerBCookie = await makeUser('Owner B', 'ownerb@example.com', 'owner', clinicB);
  const billerACookie = await makeUser('Biller A', 'billera@example.com', 'biller', clinicA);
  const viewerACookie = await makeUser('Viewer A', 'viewera@example.com', 'viewer', clinicA);

  // One real patient in clinic A, so "test syncs nothing" is meaningful.
  // (Patient entry requires the BAA recorded on the clinic first.)
  r = await req(base, 'PATCH', `/api/clinics/${clinicA}`, { baa_signed: true }, ownerCookie);
  check('clinic A BAA recorded', r.status === 200 && r.json.clinic.baa_signed === true);
  r = await req(base, 'POST', `/api/clinics/${clinicA}/patients`, { initials: 'A.A.', payer: 'Aetna', member_id: 'M-1' }, ownerACookie);
  check('patient created in clinic A (sync-nothing fixture)', r.status === 201);

  const connPath = (clinicId, suffix) => `/api/clinics/${clinicId}/connections${suffix || ''}`;

  // --- 1. GET list: all 11 vendors, simulation banner --------------------
  r = await req(connBase, 'GET', connPath(clinicA), undefined, ownerACookie);
  check('connections list answers', r.status === 200 && r.json.ok === true);
  check('all 11 vendors listed, in order',
    r.json.connections.length === 11
    && JSON.stringify(r.json.connections.map((c) => c.vendor)) === JSON.stringify(ALL_VENDORS));
  check('simulation banner present, never a live claim',
    r.json.simulation === true
    && r.json.banner === 'Simulation mode — no live vendor data has been synced.');
  check('every vendor starts not_connected with no credentials',
    r.json.connections.every((c) => c.status === 'not_connected' && c.hasCredentials === false
      && c.syncEnabled === false && c.lastTestResult === null));
  check('every vendor carries authKind + credentialFields',
    r.json.connections.every((c) => ['api_key', 'oauth'].includes(c.authKind)
      && Array.isArray(c.credentialFields) && c.credentialFields.length > 0));
  check('oauth vendors ask for client id + client secret',
    ['availity', 'change_healthcare', 'optum'].every((v) => {
      const c = r.json.connections.find((x) => x.vendor === v);
      return c.authKind === 'oauth'
        && JSON.stringify(c.credentialFields.map((f) => f.key)) === JSON.stringify(['client_id', 'client_secret']);
    }));
  check('api-key vendors ask for a key (or id + password)',
    r.json.connections.find((x) => x.vendor === 'centralreach').credentialFields[0].key === 'api_key'
    && r.json.connections.find((x) => x.vendor === 'office_ally').credentialFields.map((f) => f.key).includes('sender_id'));

  // --- 2. missing-key fail-closed (no plaintext stored) ------------------
  const WAYSTAR_SECRET = 'WAYSTAR-SECRET-FAIL-CLOSED-12345';
  delete process.env.CREDENTIALS_ENCRYPTION_KEY;
  r = await req(connBase, 'POST', connPath(clinicA, '/waystar/credentials'),
    { fields: { api_key: WAYSTAR_SECRET } }, ownerACookie);
  check('credentials without an encryption key fail closed (503)',
    r.status === 503 && /not configured/.test(r.json.error || ''));
  process.env.CREDENTIALS_ENCRYPTION_KEY = TEST_KEY;
  let dbRows = await memPool.query(
    "SELECT value FROM clinic_vendor_credentials WHERE clinic_id = $1 AND vendor = 'waystar'", [clinicA]);
  check('nothing was stored for waystar while the key was missing',
    dbRows.rows.length === 0);
  dbRows = await memPool.query('SELECT value FROM clinic_vendor_credentials WHERE value LIKE $1', [`%${WAYSTAR_SECRET}%`]);
  check('the secret appears nowhere in the credentials table (no plaintext fallback)',
    dbRows.rows.length === 0);

  // --- 3. centralreach: save → test → enable → connected -----------------
  const CR_SECRET = 'CENTRALREACH-API-KEY-VALID-987654321';
  r = await req(connBase, 'POST', connPath(clinicA, '/centralreach/test'), {}, ownerACookie);
  check('test with no credentials is 409', r.status === 409 && /No credentials saved/.test(r.json.error || ''));

  r = await req(connBase, 'POST', connPath(clinicA, '/centralreach/credentials'),
    { fields: { api_key: CR_SECRET } }, ownerACookie);
  check('credentials saved (201, metadata only, no value echoed)',
    r.status === 201 && r.json.connection.vendor === 'centralreach'
    && r.json.connection.hasCredentials === true && r.json.connection.status === 'not_connected'
    && /Test connection/.test(r.json.connection.statusReason || '')
    && !JSON.stringify(r.json).includes(CR_SECRET));
  dbRows = await memPool.query(
    "SELECT value FROM clinic_vendor_credentials WHERE clinic_id = $1 AND vendor = 'centralreach'", [clinicA]);
  check('stored value is an encrypted blob, not the plaintext secret',
    dbRows.rows.length === 1 && dbRows.rows[0].value.startsWith('enc:v1:')
    && !dbRows.rows[0].value.includes(CR_SECRET));

  r = await req(connBase, 'GET', connPath(clinicA), undefined, ownerACookie);
  check('GET list never returns a credential value',
    r.status === 200 && !JSON.stringify(r.json).includes(CR_SECRET)
    && r.json.connections.find((c) => c.vendor === 'centralreach').hasCredentials === true);

  const patientsBefore = await count('patients', clinicA);
  const claimsBefore = await count('claims', clinicA);
  r = await req(connBase, 'PATCH', connPath(clinicA, '/centralreach'), { sync_enabled: true }, ownerACookie);
  check('sync on before a passed test: still not_connected (test has not passed)',
    r.status === 200 && r.json.connection.syncEnabled === true
    && r.json.connection.status === 'not_connected' && /Test connection/.test(r.json.connection.statusReason || ''));

  r = await req(connBase, 'POST', connPath(clinicA, '/centralreach/test'), {}, ownerACookie);
  check('test passes for a well-formed key, and says plainly no vendor API was called',
    r.status === 200 && r.json.testResult === 'passed' && r.json.status === 'connected'
    && r.json.simulation === true && /no vendor api was called/i.test(r.json.simulationNote || '')
    && /no data was synced/i.test(r.json.simulationNote || ''));
  check('test endpoint synced nothing (patient/claim counts unchanged)',
    (await count('patients', clinicA)) === patientsBefore && (await count('claims', clinicA)) === claimsBefore);

  r = await req(connBase, 'PATCH', connPath(clinicA, '/centralreach'),
    { sync_sessions: true, sync_authorizations: true, sync_claims: false, sync_era: true }, ownerACookie);
  check('sync scope toggles saved',
    r.status === 200 && r.json.connection.syncSessions === true
    && r.json.connection.syncAuthorizations === true && r.json.connection.syncClaims === false
    && r.json.connection.syncEra === true && r.json.connection.status === 'connected');
  r = await req(connBase, 'GET', connPath(clinicA), undefined, ownerACookie);
  const cr = r.json.connections.find((c) => c.vendor === 'centralreach');
  check('sync toggles persist across GET',
    cr.syncSessions === true && cr.syncAuthorizations === true
    && cr.syncClaims === false && cr.syncEra === true && cr.status === 'connected'
    && cr.lastTestResult === 'passed' && !!cr.lastTestAt);

  r = await req(connBase, 'PATCH', connPath(clinicA, '/centralreach'), { sync_enabled: false }, ownerACookie);
  check('sync off after a passed test: back to not_connected with a plain reason',
    r.status === 200 && r.json.connection.status === 'not_connected'
    && /turn sync on/.test(r.json.connection.statusReason || ''));

  // --- 4. error path: short key fails the test, then recovers -------------
  r = await req(connBase, 'POST', connPath(clinicA, '/centralreach/credentials'),
    { fields: { api_key: 'short' } }, ownerACookie);
  check('short key saves (save is storage, not validation)', r.status === 201);
  r = await req(connBase, 'GET', connPath(clinicA), undefined, ownerACookie);
  check('saving new credentials resets the old test result',
    r.json.connections.find((c) => c.vendor === 'centralreach').lastTestResult === null);
  r = await req(connBase, 'POST', connPath(clinicA, '/centralreach/test'), {}, ownerACookie);
  check('short key fails the test with a plain-language reason, status error',
    r.status === 200 && r.json.testResult === 'failed' && r.json.status === 'error'
    && /too short/.test(r.json.reason || ''));
  r = await req(connBase, 'POST', connPath(clinicA, '/centralreach/credentials'),
    { fields: { api_key: CR_SECRET } }, ownerACookie);
  check('valid key re-saved after a failed test', r.status === 201);
  r = await req(connBase, 'PATCH', connPath(clinicA, '/centralreach'), { sync_enabled: true }, ownerACookie);
  check('sync re-enabled', r.status === 200 && r.json.connection.syncEnabled === true);
  r = await req(connBase, 'POST', connPath(clinicA, '/centralreach/test'), {}, ownerACookie);
  check('test passes again after fixing the key', r.status === 200 && r.json.testResult === 'passed' && r.json.status === 'connected');

  // --- 5. delete resets ----------------------------------------------------
  r = await req(connBase, 'DELETE', connPath(clinicA, '/centralreach'), undefined, ownerACookie);
  check('delete removes credentials and resets to not_connected',
    r.status === 200 && r.json.status === 'not_connected'
    && r.json.connection.hasCredentials === false && r.json.connection.syncEnabled === false
    && r.json.connection.lastTestResult === null);
  dbRows = await memPool.query(
    "SELECT * FROM clinic_vendor_credentials WHERE clinic_id = $1 AND vendor = 'centralreach'", [clinicA]);
  check('credential row is gone from the database after delete', dbRows.rows.length === 0);
  r = await req(connBase, 'GET', connPath(clinicA), undefined, ownerACookie);
  check('GET confirms the reset',
    r.json.connections.find((c) => c.vendor === 'centralreach').status === 'not_connected'
    && r.json.connections.find((c) => c.vendor === 'centralreach').hasCredentials === false);

  // --- 6. OAuth vendor: availity -------------------------------------------
  const AV_SECRET = 'AVAILITY-CLIENT-SECRET-1234567890';
  r = await req(connBase, 'POST', connPath(clinicA, '/availity/credentials'),
    { fields: { client_id: 'AVAILITY-CLIENT-ID-123' } }, ownerACookie);
  check('oauth vendor missing client_secret is 400', r.status === 400);
  r = await req(connBase, 'POST', connPath(clinicA, '/availity/credentials'),
    { fields: { client_id: 'AVAILITY-CLIENT-ID-123', client_secret: AV_SECRET, bogus: 'x' } }, ownerACookie);
  check('unknown credential field is 400', r.status === 400);
  r = await req(connBase, 'POST', connPath(clinicA, '/availity/credentials'),
    { fields: { client_id: 'AVAILITY-CLIENT-ID-123', client_secret: AV_SECRET } }, ownerACookie);
  check('oauth client id/secret saved encrypted',
    r.status === 201 && !JSON.stringify(r.json).includes(AV_SECRET));
  r = await req(connBase, 'POST', connPath(clinicA, '/availity/test'), {}, ownerACookie);
  check('oauth credentials pass the format test (no vendor call made)',
    r.status === 200 && r.json.testResult === 'passed' && r.json.simulation === true);
  dbRows = await memPool.query(
    "SELECT value FROM clinic_vendor_credentials WHERE clinic_id = $1 AND vendor = 'availity'", [clinicA]);
  check('oauth secret stored encrypted, never plaintext',
    dbRows.rows.length === 1 && dbRows.rows[0].value.startsWith('enc:v1:')
    && !dbRows.rows[0].value.includes(AV_SECRET));

  // --- 7. validation + unknown vendor ---------------------------------------
  r = await req(connBase, 'POST', connPath(clinicA, '/nope/credentials'), { fields: { api_key: 'x' } }, ownerACookie);
  check('unknown vendor credentials is 404', r.status === 404);
  r = await req(connBase, 'POST', connPath(clinicA, '/nope/test'), {}, ownerACookie);
  check('unknown vendor test is 404', r.status === 404);
  r = await req(connBase, 'PATCH', connPath(clinicA, '/nope'), { sync_enabled: true }, ownerACookie);
  check('unknown vendor patch is 404', r.status === 404);
  r = await req(connBase, 'DELETE', connPath(clinicA, '/nope'), undefined, ownerACookie);
  check('unknown vendor delete is 404', r.status === 404);
  r = await req(connBase, 'PATCH', connPath(clinicA, '/availity'), { sync_enabled: 'yes' }, ownerACookie);
  check('non-boolean toggle is 400', r.status === 400);
  r = await req(connBase, 'PATCH', connPath(clinicA, '/availity'), {}, ownerACookie);
  check('empty patch is 400', r.status === 400);

  // --- 8. scoping: clinic B cannot touch clinic A ---------------------------
  r = await req(connBase, 'GET', connPath(clinicA), undefined, ownerBCookie);
  check('clinic B owner cannot list clinic A connections (403)', r.status === 403);
  r = await req(connBase, 'POST', connPath(clinicA, '/availity/credentials'),
    { fields: { client_id: 'X', client_secret: 'Y' } }, ownerBCookie);
  check('clinic B owner cannot save into clinic A (403)', r.status === 403);
  r = await req(connBase, 'POST', connPath(clinicA, '/availity/test'), {}, ownerBCookie);
  check('clinic B owner cannot test clinic A (403)', r.status === 403);
  r = await req(connBase, 'PATCH', connPath(clinicA, '/availity'), { sync_enabled: true }, ownerBCookie);
  check('clinic B owner cannot patch clinic A (403)', r.status === 403);
  r = await req(connBase, 'DELETE', connPath(clinicA, '/availity'), undefined, ownerBCookie);
  check('clinic B owner cannot delete clinic A (403)', r.status === 403);
  r = await req(connBase, 'GET', connPath(clinicB), undefined, ownerBCookie);
  check('clinic B lists its own connections, all not_connected',
    r.status === 200 && r.json.connections.length === 11
    && r.json.connections.every((c) => c.status === 'not_connected' && c.hasCredentials === false));
  r = await req(connBase, 'GET', connPath(clinicA), undefined, ownerCookie);
  check('platform owner can list clinic A connections (no values)',
    r.status === 200 && !JSON.stringify(r.json).includes(AV_SECRET));

  // --- 9. roles: viewers/billers can view, never mutate ----------------------
  r = await req(connBase, 'GET', connPath(clinicA), undefined, viewerACookie);
  check('viewer can view the connections list (no values)',
    r.status === 200 && !JSON.stringify(r.json).includes(AV_SECRET));
  r = await req(connBase, 'POST', connPath(clinicA, '/availity/credentials'),
    { fields: { client_id: 'X', client_secret: 'Y' } }, billerACookie);
  check('biller cannot save credentials (403)', r.status === 403);
  r = await req(connBase, 'POST', connPath(clinicA, '/availity/test'), {}, viewerACookie);
  check('viewer cannot test (403)', r.status === 403);
  r = await req(connBase, 'PATCH', connPath(clinicA, '/availity'), { sync_enabled: true }, billerACookie);
  check('biller cannot change toggles (403)', r.status === 403);
  r = await req(connBase, 'DELETE', connPath(clinicA, '/availity'), undefined, viewerACookie);
  check('viewer cannot delete (403)', r.status === 403);
  r = await req(connBase, 'GET', connPath(clinicA));
  check('connections need auth (401)', r.status === 401);

  // --- 10. audit: no secret anywhere ------------------------------------------
  r = await req(base, 'GET', `/api/clinics/${clinicA}/audit`, undefined, ownerCookie);
  check('audit log readable', r.status === 200 && Array.isArray(r.json.audit));
  const connAudits = r.json.audit.filter((a) => a.entity === 'clinic_vendor_connection');
  check('connection saves/tests/updates/deletes audited',
    connAudits.some((a) => a.action === 'credentials-saved')
    && connAudits.some((a) => a.action === 'connection-test')
    && connAudits.some((a) => a.action === 'update')
    && connAudits.some((a) => a.action === 'delete'));
  check('no credential value anywhere in the audit log',
    !JSON.stringify(r.json).includes(CR_SECRET) && !JSON.stringify(r.json).includes(AV_SECRET)
    && !JSON.stringify(r.json).includes(WAYSTAR_SECRET));

  // DB: GET list creates one connection row per (clinic, vendor); statuses honest.
  const conns = await memPool.query('SELECT vendor, status FROM clinic_vendor_connections WHERE clinic_id = $1', [clinicA]);
  check('one connection row per vendor after listing (11 rows), statuses honest',
    conns.rows.length === 11
    && conns.rows.find((c) => c.vendor === 'availity').status === 'not_connected'
    && conns.rows.find((c) => c.vendor === 'centralreach').status === 'not_connected');

  server.close();
  connServer.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
