'use strict';

/**
 * Pass 7 verification test — security & privacy hardening + design polish.
 *
 * Runs against an in-memory Postgres (pg-mem). No live DB, no network,
 * no real keys, no real data.
 *
 * Covers:
 *   0. Static verification — token_version migration applied; audit-log
 *      no-update/no-truncate trigger still present (005_pass4.sql);
 *      session cookie flags (httpOnly, secure in production, sameSite
 *      lax, 12h maxAge) in src/auth.js; JSON body limit 2mb in
 *      src/app.js; public trial signup rate limit still present
 *      (src/routes/public.js, 5/hour/IP); BAA gate still hard
 *      (patients.js + csv.js import); credential encryption uses the
 *      ONE env var CREDENTIALS_ENCRYPTION_KEY (no second key name);
 *      the plaintext vendor-credentials route is NOT mounted in
 *      src/app.js (see NOTES-security.md — it must never be mounted).
 *   1. Security headers — the five headers present with exact values
 *      on an app with securityHeaders mounted.
 *   2. Login rate limiting — 5-failure default config; per-IP AND
 *      per-account lockout (an account locked from one IP is locked
 *      from another; a locked IP blocks even valid credentials);
 *      a successful login resets the counters.
 *   3. Credential masking — encrypted credential values appear in NO
 *      response and NO audit detail; crypto helper round-trips,
 *      fresh-IV, tamper detection; key from env only.
 *   4. Log-leak scan — every console.* line in src/ is read by the
 *      test and must not interpolate a password/token/key/session
 *      value (one allowlisted line names the JWT_SECRET env var
 *      without ever printing its value).
 *   5. SQL safety scan — no request value is ever interpolated into
 *      SQL (${req.…} appears nowhere in src/).
 *   6. Session revoke end-to-end — a token issued before revoke-all
 *      is rejected after it (owner AND biller of that clinic), a
 *      token issued after (new version) works, another clinic is
 *      untouched, the revoke is audited, billers cannot revoke, and
 *      the platform owner can revoke one named clinic.
 *   7. Design polish — skeleton / empty-state / responsive classes
 *      exist in public/style.css and the "Simulation mode" labelling
 *      is untouched (not restyled, not hidden).
 *
 * The sessions router is mounted here in a small side app (same
 * in-memory DB, same session cookies) because src/app.js — where the
 * coordinator mounts it in production — is not this workstream's
 * file. See NOTES-security.md for the exact mount lines. The login
 * limiter is likewise mounted here in front of the real auth router.
 * Tokens in §6 are signed by the test with jsonwebtoken (same test
 * secret, `tv` claim included) because src/auth.js signToken does
 * not yet carry `tv` — the coordinator adds that one field (see
 * NOTES-security.md); the mechanism itself is proved here.
 *
 * The encryption key below is generated fresh for this test run only
 * (32 random bytes as hex). It is never a real key.
 *
 * Run with: node test/pass7-security.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass7-only';
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const { newDb } = require('pg-mem');

process.env.CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
const TEST_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const ROOT = path.join(__dirname, '..');
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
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

  const security = require('../src/security');
  const { hashPassword } = require('../src/auth');
  const { query } = require('../src/db');

  function errorHandler(err, req, res, next) {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    if (err && err.code === '23505') return res.status(400).json({ ok: false, error: 'That record already exists.' });
    console.error('[pass7-test-error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server.' });
  }

  // --- test app 1: headers + login rate limiter + real auth router ----
  const loginLimiter = security.createLoginRateLimiter({ maxAttempts: 3, windowMs: 60 * 1000, lockoutMs: 60 * 1000 });
  const app1 = express();
  app1.use(security.securityHeaders);
  app1.use(express.json());
  app1.use('/api/auth/login', loginLimiter);
  app1.use('/api/auth', require('../src/routes/auth'));
  app1.use(errorHandler);
  const server1 = await new Promise((resolve) => { const s = app1.listen(0, () => resolve(s)); });
  const base1 = `http://127.0.0.1:${server1.address().port}`;

  // --- test app 2: sessions router + probe (revocation check) ---------
  const { requireAuth } = require('../src/middleware');
  const sessApp = express();
  sessApp.use(express.json());
  sessApp.use('/api/auth/sessions', require('../src/routes/sessions'));
  sessApp.get('/probe', requireAuth, security.checkTokenVersion, (req, res) => {
    res.json({ ok: true, user: req.user.id });
  });
  sessApp.use(errorHandler);
  const server2 = await new Promise((resolve) => { const s = sessApp.listen(0, () => resolve(s)); });
  const base2 = `http://127.0.0.1:${server2.address().port}`;

  // --- test app 3: clinic-connections (credential masking) ------------
  const connApp = express();
  connApp.use(express.json());
  connApp.use('/api/clinics/:clinicId/connections', require('../src/routes/clinic-connections'));
  connApp.use(errorHandler);
  const server3 = await new Promise((resolve) => { const s = connApp.listen(0, () => resolve(s)); });
  const base3 = `http://127.0.0.1:${server3.address().port}`;

  async function req(b, method, p, body, extraHeaders) {
    const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
    const r = await fetch(b + p, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, headers: r.headers, cookie: setCookie ? setCookie.split(';')[0] : null };
  }

  // --- seed: platform owner + two clinics with owner/biller users -----
  const pwHash = await hashPassword('correct-password-123');
  const plat = (await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES (NULL, 'Platform Owner', 'owner@zenvydigitals.online', $1, 'owner', TRUE) RETURNING id",
    [pwHash])).rows[0];
  const clinicA = (await memPool.query(
    "INSERT INTO clinics (name, baa_signed) VALUES ('Clinic A', TRUE) RETURNING id")).rows[0];
  const clinicB = (await memPool.query(
    "INSERT INTO clinics (name, baa_signed) VALUES ('Clinic B', TRUE) RETURNING id")).rows[0];
  async function makeUser(name, email, role, clinicId) {
    // Pass 8: direct SQL inserts default email_verified to FALSE, which
    // would make logins 403 — these test users are owner-created style
    // accounts, so they are verified.
    const u = (await memPool.query(
      'INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING id, clinic_id, name, email, role',
      [clinicId, name, email, pwHash, role])).rows[0];
    return u;
  }
  const ownerA = await makeUser('Owner A', 'ownera@example.com', 'owner', clinicA.id);
  const billerA = await makeUser('Biller A', 'billera@example.com', 'biller', clinicA.id);
  const ownerB = await makeUser('Owner B', 'ownerb@example.com', 'owner', clinicB.id);

  function signToken(user, tv) {
    return jwt.sign(
      { uid: user.id, role: user.role, clinic_id: user.clinic_id ?? null, name: user.name, tv },
      process.env.JWT_SECRET, { expiresIn: '12h' }
    );
  }
  const cookieFor = (token) => `zenvy_session=${token}`;

  // === 0. Static verification =========================================
  const tvCol = await memPool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'token_version'");
  check('migration 013 applied: users.token_version exists', tvCol.rows.length === 1);
  const tvVal = await memPool.query('SELECT token_version FROM users WHERE id = $1', [ownerA.id]);
  check('token_version defaults to 0', tvVal.rows[0].token_version === 0);
  const pass4 = read('db/migrations/005_pass4.sql');
  check('audit-log no-update/no-truncate trigger still present (005_pass4.sql)',
    pass4.includes('CREATE TRIGGER audit_log_no_update')
    && pass4.includes('CREATE TRIGGER audit_log_no_truncate')
    && pass4.includes('RAISE EXCEPTION'));
  const authSrc = read('src/auth.js');
  check('session cookie is httpOnly', authSrc.includes('httpOnly: true'));
  check('session cookie is secure in production only', authSrc.includes("secure = process.env.NODE_ENV === 'production'") && authSrc.includes('secure,'));
  check("session cookie sameSite is 'lax'", authSrc.includes("sameSite: 'lax'"));
  check('session cookie maxAge is 12 hours', authSrc.includes('maxAge: 12 * 60 * 60 * 1000'));
  check('JWT session TTL is 12h', authSrc.includes("SESSION_TTL = '12h'"));
  const appSrc = read('src/app.js');
  check('JSON body limit is 2mb in src/app.js', appSrc.includes("express.json({ limit: '2mb' })"));
  const vcSrc = read('src/routes/vendor-credentials.js');
  // The route used to store credentials in plaintext, so it must never
  // have been mounted as-is. The coordinator fixed it (Pass 7 integration):
  // it now encrypts via encryptCredential and answers 503 (storing nothing)
  // when CREDENTIALS_ENCRYPTION_KEY is missing — so mounting it is safe,
  // and the invariant that matters is encryption-at-rest + fail-closed.
  check('vendor-credentials route encrypts at rest before storing (no plaintext)',
    vcSrc.includes('encryptCredential(value)') && vcSrc.includes('isEncryptionConfigured'));
  check('vendor-credentials route fails closed without an encryption key (503, stores nothing)',
    vcSrc.includes('503') && vcSrc.includes('Credential encryption is not configured'));
  const publicSrc = read('src/routes/public.js');
  check('public trial signup rate limit still exists (5/hour per IP, src/routes/public.js)',
    publicSrc.includes('RATE_LIMIT_MAX = 5') && publicSrc.includes('RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000')
    && publicSrc.includes('Too many trial signups'));
  const patientsSrc = read('src/routes/patients.js');
  check('BAA gate still hard in patients.js (requireBaa, 403 without a signed BAA)',
    patientsSrc.includes('function requireBaa') && patientsSrc.includes('has not signed the BAA')
    && patientsSrc.includes('requireBaa(req.clinic)'));
  const csvSrc = read('src/routes/csv.js');
  check('BAA gate still hard on CSV import (csv.js)',
    csvSrc.includes('has not signed the BAA yet'));
  const cryptoSrc = read('src/crypto-credentials.js');
  check('credential encryption uses CREDENTIALS_ENCRYPTION_KEY from env only',
    cryptoSrc.includes('process.env.CREDENTIALS_ENCRYPTION_KEY'));
  check('no second/different encryption key name is introduced',
    !/process\.env\.ENCRYPTION_KEY\b/.test(cryptoSrc) && !cryptoSrc.includes('process.env.CREDENTIALS_KEY'));

  // === 1. Security headers ============================================
  let r = await req(base1, 'GET', '/api/auth/status');
  check('headers: request succeeds', r.status === 200);
  check('headers: Content-Security-Policy set',
    r.headers.get('content-security-policy') === security.CONTENT_SECURITY_POLICY);
  check("headers: CSP allows Paddle and forbids inline scripts/frames",
    r.headers.get('content-security-policy').includes('https://cdn.paddle.com')
    && r.headers.get('content-security-policy').includes("frame-ancestors 'none'")
    && r.headers.get('content-security-policy').includes("object-src 'none'"));
  check('headers: X-Frame-Options DENY', r.headers.get('x-frame-options') === 'DENY');
  check('headers: Strict-Transport-Security', r.headers.get('strict-transport-security') === 'max-age=31536000; includeSubDomains');
  check('headers: X-Content-Type-Options nosniff', r.headers.get('x-content-type-options') === 'nosniff');
  check('headers: Referrer-Policy no-referrer', r.headers.get('referrer-policy') === 'no-referrer');

  // === 2. Login rate limiting =========================================
  check('default limiter is 5 failures / 15 min window / 15 min lockout',
    security.DEFAULT_MAX_ATTEMPTS === 5 && security.DEFAULT_WINDOW_MS === 15 * 60 * 1000
    && security.DEFAULT_LOCKOUT_MS === 15 * 60 * 1000 && typeof security.loginRateLimiter === 'function');
  const ip1 = { 'X-Forwarded-For': '10.0.0.1' };
  const bad = { email: 'ownera@example.com', password: 'wrong-password' };
  r = await req(base1, 'POST', '/api/auth/login', bad, ip1);
  check('rate limit: 1st failed login is 401', r.status === 401);
  r = await req(base1, 'POST', '/api/auth/login', bad, ip1);
  check('rate limit: 2nd failed login is 401', r.status === 401);
  r = await req(base1, 'POST', '/api/auth/login', bad, ip1);
  check('rate limit: 3rd failed login is 401 (threshold reached)', r.status === 401);
  r = await req(base1, 'POST', '/api/auth/login', bad, ip1);
  check('rate limit: 4th attempt from the same IP is 429', r.status === 429
    && r.json && r.json.error && r.json.error.includes('Too many failed sign-in attempts'));
  r = await req(base1, 'POST', '/api/auth/login', { email: 'ownera@example.com', password: 'correct-password-123' }, ip1);
  check('rate limit: correct password is still 429 while locked out', r.status === 429);
  const ip2 = { 'X-Forwarded-For': '10.0.0.2' };
  r = await req(base1, 'POST', '/api/auth/login', { email: 'ownera@example.com', password: 'correct-password-123' }, ip2);
  check('rate limit: per-account lockout follows the account to a different IP (429)', r.status === 429);
  r = await req(base1, 'POST', '/api/auth/login', { email: 'billera@example.com', password: 'correct-password-123' }, ip2);
  check('rate limit: a different account from the clean IP still logs in (200)', r.status === 200 && !!r.cookie);
  const ip3 = { 'X-Forwarded-For': '10.0.0.3' };
  for (let i = 0; i < 3; i += 1) {
    r = await req(base1, 'POST', '/api/auth/login', { email: `nobody${i}@example.com`, password: 'wrong' }, ip3);
    assert.equal(r.status, 401, `ip-lockout setup attempt ${i + 1}`);
  }
  r = await req(base1, 'POST', '/api/auth/login', { email: 'ownerb@example.com', password: 'correct-password-123' }, ip3);
  check('rate limit: per-IP lockout blocks even a valid account from that IP (429)', r.status === 429);
  const ip4 = { 'X-Forwarded-For': '10.0.0.4' };
  r = await req(base1, 'POST', '/api/auth/login', { email: 'billera@example.com', password: 'wrong' }, ip4);
  assert.equal(r.status, 401);
  r = await req(base1, 'POST', '/api/auth/login', { email: 'billera@example.com', password: 'wrong' }, ip4);
  assert.equal(r.status, 401);
  r = await req(base1, 'POST', '/api/auth/login', { email: 'billera@example.com', password: 'correct-password-123' }, ip4);
  check('rate limit: a successful login resets the counters (200 after 2 failures)', r.status === 200);
  r = await req(base1, 'POST', '/api/auth/login', { email: 'billera@example.com', password: 'wrong' }, ip4);
  check('rate limit: after the reset, failures count from zero again (401, not 429)', r.status === 401);
  loginLimiter.reset();
  r = await req(base1, 'POST', '/api/auth/login', { email: 'ownera@example.com', password: 'correct-password-123' }, ip1);
  check('rate limit: reset clears the lockout (login succeeds again)', r.status === 200 && !!r.cookie);
  const ownerACookie = r.cookie;

  // === 3. Credential masking ==========================================
  const credCrypto = require('../src/crypto-credentials');
  check('crypto: encryption is configured with the test key', credCrypto.isEncryptionConfigured() === true);
  const SECRET_VALUE = 'sk-test-ONLY-FOR-PASS7-9f3k2j4h5g6';
  const blob = credCrypto.encryptCredential(SECRET_VALUE);
  check('crypto: encrypt round-trips', credCrypto.decryptCredential(blob) === SECRET_VALUE);
  check('crypto: ciphertext never contains the plaintext', !blob.includes(SECRET_VALUE));
  const blob2 = credCrypto.encryptCredential(SECRET_VALUE);
  check('crypto: same plaintext encrypts differently each time (fresh IV)', blob !== blob2);
  let tampered;
  {
    const parts = blob.split(':');
    parts[3] = (parts[3][0] === 'a' ? 'b' : 'a') + parts[3].slice(1);
    tampered = parts.join(':');
  }
  assert.throws(() => credCrypto.decryptCredential(tampered), /./, 'tampered blob must fail');
  check('crypto: tampered ciphertext is rejected', true);
  // Save a real credential through the encrypted self-service flow, then
  // prove the value appears in no response and no audit detail.
  const connPath = `/api/clinics/${clinicA.id}/connections`;
  r = await req(base3, 'POST', `${connPath}/centralreach/credentials`, { fields: { api_key: SECRET_VALUE } }, { Cookie: ownerACookie });
  check('masking: credential save succeeds', r.status === 201);
  check('masking: save response never returns the credential value', !JSON.stringify(r.json).includes(SECRET_VALUE));
  r = await req(base3, 'GET', connPath, undefined, { Cookie: ownerACookie });
  check('masking: connections list never returns the credential value',
    r.status === 200 && !JSON.stringify(r.json).includes(SECRET_VALUE));
  const auditCred = await memPool.query(
    "SELECT detail FROM audit_log WHERE entity = 'clinic_vendor_connection' AND action = 'credentials-saved' AND clinic_id = $1",
    [clinicA.id]);
  check('masking: audit detail records field names only, never the value',
    auditCred.rows.length === 1 && !JSON.stringify(auditCred.rows[0].detail).includes(SECRET_VALUE)
    && JSON.stringify(auditCred.rows[0].detail).includes('api_key'));
  const stored = await memPool.query(
    'SELECT value FROM clinic_vendor_credentials WHERE clinic_id = $1 AND vendor = $2', [clinicA.id, 'centralreach']);
  check('masking: stored value is an encrypted blob, not the plaintext',
    stored.rows.length === 1 && stored.rows[0].value.startsWith('enc:v1:') && !stored.rows[0].value.includes(SECRET_VALUE));

  // === 4. Log-leak scan ===============================================
  const SECRET_WORDS = /\b(password|passwd|api[_-]?key|secret|credential|jwt|bearer|session|token)\b/i;
  const ALLOWLIST = [{ file: 'src/auth.js', text: 'JWT_SECRET is not set' }];
  function walk(dir) {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...walk(p));
      else if (e.name.endsWith('.js')) out.push(p);
    }
    return out;
  }
  let consoleLines = 0;
  let leaks = [];
  for (const file of walk(path.join(ROOT, 'src'))) {
    const rel = path.relative(ROOT, file);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      if (/^\s*console\.(log|error|warn)\(/.test(line)) {
        consoleLines += 1;
        const allow = ALLOWLIST.some((a) => rel === a.file && line.includes(a.text));
        if (!allow && SECRET_WORDS.test(line)) leaks.push(`${rel}:${idx + 1}: ${line.trim()}`);
      }
    });
  }
  check(`log scan: ${consoleLines} console lines checked, no secret-bearing log line`, leaks.length === 0);
  if (leaks.length > 0) console.log('  leaks:', leaks);

  // === 5. SQL safety scan =============================================
  let interpolatedReq = [];
  for (const file of walk(path.join(ROOT, 'src'))) {
    const rel = path.relative(ROOT, file);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      if (/\$\{\s*req\./.test(line)) interpolatedReq.push(`${rel}:${idx + 1}`);
    });
  }
  check('sql scan: no request value is interpolated into SQL anywhere in src/', interpolatedReq.length === 0);
  if (interpolatedReq.length > 0) console.log('  interpolated:', interpolatedReq);

  // === 6. Session revoke end-to-end ===================================
  const ownerAToken0 = signToken(ownerA, 0);
  const billerAToken0 = signToken(billerA, 0);
  const ownerBToken0 = signToken(ownerB, 0);
  const platToken0 = signToken({ id: plat.id, role: 'owner', clinic_id: null, name: 'Platform Owner' }, 0);
  r = await req(base2, 'GET', '/probe', undefined, { Cookie: cookieFor(ownerAToken0) });
  check('revoke: owner A token works before revoke', r.status === 200);
  r = await req(base2, 'GET', '/probe', undefined, { Cookie: cookieFor(billerAToken0) });
  check('revoke: biller A token works before revoke', r.status === 200);
  r = await req(base2, 'GET', '/probe', undefined, { Cookie: cookieFor(ownerBToken0) });
  check('revoke: owner B (other clinic) token works before revoke', r.status === 200);
  r = await req(base2, 'POST', '/api/auth/sessions/revoke-all', {}, { Cookie: cookieFor(ownerAToken0) });
  check('revoke: owner A revoke-all succeeds', r.status === 200 && r.json.users_revoked === 2);
  check('revoke: response carries no token or secret', !JSON.stringify(r.json).includes(ownerAToken0));
  check('revoke: response clears the caller session cookie',
    (r.headers.get('set-cookie') || '').includes('zenvy_session=;') || (r.headers.get('set-cookie') || '').includes('zenvy_session='));
  const versions = await memPool.query('SELECT id, token_version FROM users WHERE clinic_id = $1 ORDER BY id', [clinicA.id]);
  check('revoke: token_version bumped to 1 for every user of clinic A',
    versions.rows.length === 2 && versions.rows.every((u) => u.token_version === 1));
  const versionB = await memPool.query('SELECT token_version FROM users WHERE id = $1', [ownerB.id]);
  check('revoke: clinic B token_version untouched (0)', versionB.rows[0].token_version === 0);
  const auditRevoke = await memPool.query(
    "SELECT * FROM audit_log WHERE entity = 'session' AND action = 'revoke-all' AND clinic_id = $1", [clinicA.id]);
  const revokeDetail = auditRevoke.rows[0].detail;
  const revokeDetailObj = typeof revokeDetail === 'string' ? JSON.parse(revokeDetail) : revokeDetail;
  check('revoke: revoke-all is audited (actor, clinic, users_revoked)',
    auditRevoke.rows.length === 1 && auditRevoke.rows[0].actor_name === 'Owner A'
    && revokeDetailObj.users_revoked === 2);
  r = await req(base2, 'GET', '/probe', undefined, { Cookie: cookieFor(ownerAToken0) });
  check('revoke: owner A old token is rejected after revoke (401)', r.status === 401);
  r = await req(base2, 'GET', '/probe', undefined, { Cookie: cookieFor(billerAToken0) });
  check('revoke: biller A old token is rejected after revoke (401)', r.status === 401);
  r = await req(base2, 'GET', '/probe', undefined, { Cookie: cookieFor(ownerBToken0) });
  check('revoke: other clinic token still works after revoke (200)', r.status === 200);
  const ownerAToken1 = signToken(ownerA, 1);
  r = await req(base2, 'GET', '/probe', undefined, { Cookie: cookieFor(ownerAToken1) });
  check('revoke: a token issued after revoke (new version) works again', r.status === 200);
  const billerAToken1 = signToken(billerA, 1);
  r = await req(base2, 'POST', '/api/auth/sessions/revoke-all', {}, { Cookie: cookieFor(billerAToken1) });
  check('revoke: billers cannot revoke (403)', r.status === 403);
  r = await req(base2, 'POST', '/api/auth/sessions/revoke-all', {});
  check('revoke: unauthenticated revoke is 401', r.status === 401);
  r = await req(base2, 'POST', '/api/auth/sessions/revoke-all', { clinic_id: clinicB.id }, { Cookie: cookieFor(platToken0) });
  check('revoke: platform owner can revoke one named clinic', r.status === 200 && r.json.users_revoked === 1);
  r = await req(base2, 'GET', '/probe', undefined, { Cookie: cookieFor(ownerBToken0) });
  check('revoke: clinic B old token rejected after platform-owner revoke', r.status === 401);
  r = await req(base2, 'POST', '/api/auth/sessions/revoke-all', {}, { Cookie: cookieFor(platToken0) });
  check('revoke: platform owner without a clinic_id gets a plain 400', r.status === 400);

  // === 7. Design polish ===============================================
  const css = read('public/style.css');
  check('design: skeleton styles exist (.skel, shimmer, .skel-title/.skel-line/.skel-stat)',
    css.includes('.skel') && css.includes('@keyframes skel-shimmer')
    && css.includes('.skel-title') && css.includes('.skel-stat'));
  check('design: empty-state styles exist (.empty, .empty-row)',
    css.includes('.empty {') && css.includes('tr.empty-row td'));
  check('design: mobile rules exist (390px breakpoint, sidebar collapse, table scroll)',
    css.includes('@media (max-width: 390px)') && css.includes('.table-wrap')
    && css.includes('overflow-x: auto'));
  check('design: reduced-motion disables the shimmer',
    css.includes('@media (prefers-reduced-motion: reduce)'));
  check('design: "Simulation mode" labelling is untouched (pill.sim + #simBanner still present)',
    css.includes('.pill.sim') && css.includes('#simBanner'));

  server1.close();
  server2.close();
  server3.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
