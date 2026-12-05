'use strict';

/**
 * Pass 8.1 + 8.2 verification — signup email verification + forgot
 * password. Runs the real Express app over HTTP against an in-memory
 * Postgres (pg-mem). No live DB, no network, no real email.
 *
 * Covers:
 *   - signup 201 needsVerification + no cookie + code email sent
 *     (code is 6 digits, stored only as a bcrypt hash — never
 *     plaintext in the DB, in a log, or in an API response)
 *   - login before verification → 403 needsVerification
 *   - wrong code → 400; correct code → 200 + cookie + welcome email
 *     sent + user verified in DB; second verify with the same code
 *     → 400 (consumed)
 *   - resend-code issues a new code and the old one stops working
 *   - 5 wrong attempts → lockout (429), correct code during lockout
 *     still rejected
 *   - expired code → 400
 *   - code-request rate limit (6th request in an hour → 429)
 *   - forgot-password returns the identical 200 body for an unknown
 *     email and a known email (only the known one gets a code email)
 *   - reset with the correct code → 200, new password works, OLD
 *     session cookie rejected (401 — token_version bump), no
 *     auto-sign-in; reset with a wrong code → 400 and the old
 *     password still works
 *   - change-password success (token_version bump, old cookie
 *     rejected, new cookie works) + wrong current password → 401
 *   - bootstrap owner login still works (grandfathered verified)
 *   - an unverified user cannot call an authed endpoint (401)
 *
 * Run with: node test/pass8-auth.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass8-only';
process.env.NODE_ENV = 'test';
process.env.RESEND_API_KEY = 're_test_key_for_pass8';

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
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

  const app = require('../src/index');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // Stub Resend (fake key): capture every email, never send anything.
  const resendCalls = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com/')) {
      const body = JSON.parse(opts.body);
      resendCalls.push({ url: String(url), to: body.to, subject: body.subject, html: body.html, from: body.from });
      return { ok: true, status: 200, json: async () => ({ id: 're_test123' }) };
    }
    return realFetch(url, opts);
  };

  async function req(method, path, body, useCookie, headers) {
    const h = { 'Content-Type': 'application/json', ...(headers || {}) };
    if (useCookie) h.Cookie = useCookie;
    const r = await realFetch(base + path, {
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
  const ip = (n) => ({ 'X-Forwarded-For': `10.0.0.${n}` });

  /** Latest code emailed to an address for a given subject pattern. */
  function latestCode(email, subjectRe) {
    const calls = resendCalls.filter((c) => (c.to || []).includes(email) && subjectRe.test(c.subject || ''));
    assert.ok(calls.length > 0, `a code email was sent to ${email}`);
    const m = calls[calls.length - 1].html.match(/(\d{6})/);
    assert.ok(m, 'code email contains a 6-digit code');
    return m[1];
  }
  function codeEmailsTo(email, subjectRe) {
    return resendCalls.filter((c) => (c.to || []).includes(email) && subjectRe.test(c.subject || ''));
  }
  async function signup(email, n, clinicName) {
    const r = await req('POST', '/api/public/start-signup',
      { clinicName: clinicName || `Clinic ${email}`, name: 'Test Owner', email, password: 'Zenvy!2026-Secure' },
      null, ip(n));
    assert.equal(r.status, 201, `signup for ${email} returns 201 (got ${r.status}: ${JSON.stringify(r.json)})`);
    return r;
  }
  async function verify(email, code) {
    return req('POST', '/api/public/verify-email', { email, code });
  }

  // --- bootstrap owner: grandfathered verified -----------------------
  let r = await req('GET', '/health');
  check('health answers, version pass8', r.status === 200 && r.json.version === '0.7.0-pass8' && r.json.db === 'up');

  r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner login still works (grandfathered verified)', r.status === 200 && !!r.setCookie);
  let dbRows = await memPool.query("SELECT email_verified FROM users WHERE email = 'owner@zenvydigitals.online'");
  check('bootstrap owner is verified in the DB', dbRows.rows[0].email_verified === true);

  // --- signup: unverified, code email, hash-only storage -------------
  r = await signup('trial@pass8.com', 11, 'Bright Steps ABA');
  check('signup returns 201 needsVerification', r.json.needsVerification === true && r.json.email === 'trial@pass8.com');
  check('signup does NOT set a session cookie', !r.setCookie);
  check('signup reports the code email as sent', r.json.codeEmailSent === true);
  check('signup returns clinic (status none, no trial)', r.json.clinic.name === 'Bright Steps ABA' && r.json.clinic.subscription_status === 'none' && r.json.clinic.trial_ends_at === null);
  const trialCode = latestCode('trial@pass8.com', /verification code/i);
  check('code email contains a 6-digit code', /^\d{6}$/.test(trialCode));
  check('code email never leaks the code into the signup response', !JSON.stringify(r.json).includes(trialCode));
  dbRows = await memPool.query(
    "SELECT code_hash FROM email_codes WHERE email = $1 AND purpose = 'signup_verify' AND consumed_at IS NULL",
    ['trial@pass8.com']
  );
  check('exactly one live code row exists for the signup', dbRows.rows.length === 1);
  check('code is stored only as a hash, never plaintext', dbRows.rows[0].code_hash !== trialCode && dbRows.rows[0].code_hash.length > 20);
  check('stored hash matches the emailed code', await bcrypt.compare(trialCode, dbRows.rows[0].code_hash));

  // --- login + authed endpoint before verification --------------------
  r = await req('POST', '/api/auth/login', { email: 'trial@pass8.com', password: 'Zenvy!2026-Secure' });
  check('login before verification → 403 needsVerification', r.status === 403 && r.json.needsVerification === true && r.json.email === 'trial@pass8.com');
  check('blocked login sets no session cookie', !r.setCookie);
  r = await req('GET', '/api/auth/me');
  check('unverified user cannot call an authed endpoint (401, no cookie)', r.status === 401);

  // --- wrong code, then the right one ---------------------------------
  r = await verify('trial@pass8.com', '000000');
  check('wrong code → 400 with a generic message', r.status === 400 && /not correct or has expired/.test(r.json.error || ''));
  r = await verify('trial@pass8.com', trialCode);
  check('correct code → 200 + session cookie', r.status === 200 && !!r.setCookie);
  check('verify returns the clinic-scoped owner user', r.json.user.role === 'clinic' && r.json.user.email === 'trial@pass8.com');
  check('verify returns the new clinic (status none)', r.json.clinic.name === 'Bright Steps ABA' && r.json.clinic.subscription_status === 'none');
  const trialCookie = r.setCookie;
  const welcome = resendCalls.find((c) => (c.to || []).includes('trial@pass8.com') && /Welcome to Zenvy/i.test(c.subject || ''));
  check('welcome email sent at verification (not at signup)', !!welcome && /Complete your \$500\/month subscription/.test(welcome.html) && !/trial/i.test(welcome.html));
  check('notify email sent to Zenvy at verification', resendCalls.some((c) => (c.to || []).includes('billing@zenvydigitals.online')));
  dbRows = await memPool.query("SELECT email_verified FROM users WHERE email = 'trial@pass8.com'");
  check('user is verified in the DB after the code', dbRows.rows[0].email_verified === true);
  r = await req('POST', '/api/auth/login', { email: 'trial@pass8.com', password: 'Zenvy!2026-Secure' });
  check('login works after verification', r.status === 200 && !!r.setCookie);

  // --- a consumed code cannot be reused -------------------------------
  r = await verify('trial@pass8.com', trialCode);
  check('second verify with the same code → 400 (consumed)', r.status === 400 && /not correct or has expired/.test(r.json.error || ''));

  // --- resend-code: new code works, old one stops ---------------------
  await signup('resend@pass8.com', 12, 'Resend Clinic');
  const oldCode = latestCode('resend@pass8.com', /verification code/i);
  r = await req('POST', '/api/public/resend-code', { email: 'resend@pass8.com' });
  check('resend-code returns the generic 200', r.status === 200 && r.json.ok === true && /new code is on its way/.test(r.json.message || ''));
  check('resend-code reports the fresh code email as sent', r.json.codeEmailSent === true);
  const newCode = latestCode('resend@pass8.com', /verification code/i);
  check('resend-code issues a different code', newCode !== oldCode);
  r = await verify('resend@pass8.com', oldCode);
  check('old code stops working after resend → 400', r.status === 400);
  r = await verify('resend@pass8.com', newCode);
  check('new code verifies → 200 + cookie', r.status === 200 && !!r.setCookie);

  // --- resend-code reveals nothing ------------------------------------
  const beforeUnknown = resendCalls.length;
  r = await req('POST', '/api/public/resend-code', { email: 'nobody@pass8.com' });
  check('resend-code for an unknown email returns the same generic 200', r.status === 200
    && JSON.stringify(r.json) === JSON.stringify({ ok: true, message: 'If an account exists for that email, a new code is on its way.' }));
  check('resend-code for an unknown email sends nothing', resendCalls.length === beforeUnknown);
  r = await req('POST', '/api/public/resend-code', { email: 'trial@pass8.com' });
  check('resend-code for an already-verified email returns the same generic 200', r.status === 200
    && JSON.stringify(r.json) === JSON.stringify({ ok: true, message: 'If an account exists for that email, a new code is on its way.' }));
  check('resend-code for an already-verified email sends nothing', resendCalls.length === beforeUnknown);

  // --- lockout: 5 wrong attempts, then even the right code is 429 -----
  await signup('lockout@pass8.com', 13, 'Lockout Clinic');
  const lockoutCode = latestCode('lockout@pass8.com', /verification code/i);
  for (let i = 0; i < 5; i += 1) {
    r = await verify('lockout@pass8.com', '000000');
    check(`wrong attempt ${i + 1} of 5 → 400`, r.status === 400);
  }
  r = await verify('lockout@pass8.com', lockoutCode);
  check('correct code during lockout is still rejected → 429', r.status === 429 && /Too many attempts/.test(r.json.error || ''));
  r = await verify('lockout@pass8.com', '000000');
  check('further attempts during lockout → 429', r.status === 429);
  dbRows = await memPool.query(
    "SELECT locked_until FROM email_codes WHERE email = $1 AND purpose = 'signup_verify' ORDER BY id DESC LIMIT 1",
    ['lockout@pass8.com']
  );
  check('lockout is recorded in the DB', dbRows.rows[0].locked_until !== null);

  // --- expired code ----------------------------------------------------
  await signup('expired@pass8.com', 14, 'Expired Clinic');
  const expiredCode = latestCode('expired@pass8.com', /verification code/i);
  await memPool.query(
    "UPDATE email_codes SET expires_at = $2 WHERE email = $1 AND consumed_at IS NULL",
    ['expired@pass8.com', new Date(Date.now() - 86400000).toISOString()]
  );
  r = await verify('expired@pass8.com', expiredCode);
  check('expired code → 400 with the same generic message', r.status === 400 && /not correct or has expired/.test(r.json.error || ''));

  // --- code-request rate limit: 6th request in an hour → 429 ----------
  await signup('ratelimit@pass8.com', 15, 'Rate Limit Clinic');
  for (let i = 0; i < 4; i += 1) {
    r = await req('POST', '/api/public/resend-code', { email: 'ratelimit@pass8.com' });
    check(`resend ${i + 1} of 4 within the hour → 200`, r.status === 200);
  }
  r = await req('POST', '/api/public/resend-code', { email: 'ratelimit@pass8.com' });
  check('6th code request in an hour → 429', r.status === 429 && /Too many codes/.test(r.json.error || ''));
  r = await req('POST', '/api/public/forgot-password', { email: 'ratelimit@pass8.com' });
  check('forgot-password still returns 200 at the code limit (never leaks it)', r.status === 200);

  // --- forgot-password: identical body, known vs unknown ---------------
  await signup('forgot@pass8.com', 16, 'Forgot Clinic');
  const resetBefore = codeEmailsTo('forgot@pass8.com', /password reset code/i).length;
  const rUnknown = await req('POST', '/api/public/forgot-password', { email: 'nobody@pass8.com' });
  const rKnown = await req('POST', '/api/public/forgot-password', { email: 'forgot@pass8.com' });
  check('forgot-password returns the identical 200 body for unknown and known emails',
    rUnknown.status === 200 && rKnown.status === 200 && JSON.stringify(rUnknown.json) === JSON.stringify(rKnown.json));
  check('only the known email gets a reset code email',
    codeEmailsTo('forgot@pass8.com', /password reset code/i).length === resetBefore + 1
    && codeEmailsTo('nobody@pass8.com', /password reset code/i).length === 0);
  const forgotResetCode = latestCode('forgot@pass8.com', /password reset code/i);
  check('reset code email was sent to the known address', /^\d{6}$/.test(forgotResetCode));

  // --- reset with the correct code -------------------------------------
  await signup('reset@pass8.com', 17, 'Reset Clinic');
  r = await verify('reset@pass8.com', latestCode('reset@pass8.com', /verification code/i));
  check('reset-test user verified', r.status === 200 && !!r.setCookie);
  r = await req('POST', '/api/auth/login', { email: 'reset@pass8.com', password: 'Zenvy!2026-Secure' });
  check('reset-test user logs in with the old password', r.status === 200 && !!r.setCookie);
  const resetOldCookie = r.setCookie;
  r = await req('POST', '/api/public/forgot-password', { email: 'reset@pass8.com' });
  check('forgot-password for the reset-test user → 200', r.status === 200);
  const resetCode = latestCode('reset@pass8.com', /password reset code/i);
  r = await req('POST', '/api/public/reset-password', { email: 'reset@pass8.com', code: resetCode, newPassword: 'NewPass!2026-Reset' });
  check('reset with the correct code → 200', r.status === 200 && /Password updated/.test(r.json.message || ''));
  check('reset does NOT auto-sign-in', !r.setCookie);
  r = await req('GET', '/api/auth/me', undefined, resetOldCookie);
  check('OLD session cookie is rejected after reset (401 — token_version bump)', r.status === 401);
  r = await req('POST', '/api/auth/login', { email: 'reset@pass8.com', password: 'Zenvy!2026-Secure' });
  check('old password no longer works after reset', r.status === 401);
  r = await req('POST', '/api/auth/login', { email: 'reset@pass8.com', password: 'NewPass!2026-Reset' });
  check('new password works after reset', r.status === 200 && !!r.setCookie);
  dbRows = await memPool.query("SELECT token_version, email_verified FROM users WHERE email = 'reset@pass8.com'");
  check('reset bumped token_version and kept the account verified', dbRows.rows[0].token_version === 1 && dbRows.rows[0].email_verified === true);

  // --- reset with a wrong code -----------------------------------------
  await signup('resetwrong@pass8.com', 18, 'Reset Wrong Clinic');
  r = await verify('resetwrong@pass8.com', latestCode('resetwrong@pass8.com', /verification code/i));
  check('reset-wrong-test user verified', r.status === 200 && !!r.setCookie);
  await req('POST', '/api/public/forgot-password', { email: 'resetwrong@pass8.com' });
  r = await req('POST', '/api/public/reset-password', { email: 'resetwrong@pass8.com', code: '000000', newPassword: 'NewPass!2026-Reset' });
  check('reset with a wrong code → 400', r.status === 400 && /not correct or has expired/.test(r.json.error || ''));
  r = await req('POST', '/api/auth/login', { email: 'resetwrong@pass8.com', password: 'Zenvy!2026-Secure' });
  check('old password still works after a failed reset', r.status === 200 && !!r.setCookie);
  r = await req('POST', '/api/public/reset-password', { email: 'resetwrong@pass8.com', code: latestCode('resetwrong@pass8.com', /password reset code/i), newPassword: 'short' });
  check('reset with a short new password → 400 (Pass 21: the strong rule is 12 characters)', r.status === 400 && /12 characters/.test(r.json.error || ''));

  // --- change-password --------------------------------------------------
  r = await req('POST', '/api/auth/login', { email: 'trial@pass8.com', password: 'Zenvy!2026-Secure' });
  check('trial user logs in for the change-password test', r.status === 200 && !!r.setCookie);
  const changeOldCookie = r.setCookie;
  r = await req('POST', '/api/auth/change-password', { currentPassword: 'wrongpassword', newPassword: 'Changed!2026-Pass' }, changeOldCookie);
  check('change-password with a wrong current password → 401', r.status === 401);
  r = await req('POST', '/api/auth/change-password', { currentPassword: 'Zenvy!2026-Secure', newPassword: 'Changed!2026-Pass' }, changeOldCookie);
  check('change-password success → 200 + fresh cookie', r.status === 200 && !!r.setCookie);
  const changeNewCookie = r.setCookie;
  r = await req('GET', '/api/auth/me', undefined, changeOldCookie);
  check('old cookie rejected after change-password (401)', r.status === 401);
  r = await req('GET', '/api/auth/me', undefined, changeNewCookie);
  check('new cookie works after change-password', r.status === 200 && r.json.user.email === 'trial@pass8.com');
  r = await req('POST', '/api/auth/login', { email: 'trial@pass8.com', password: 'Changed!2026-Pass' });
  check('changed password works for login', r.status === 200 && !!r.setCookie);

  // --- audit trail for the new sensitive actions ------------------------
  dbRows = await memPool.query(
    "SELECT DISTINCT action FROM audit_log WHERE action IN ('email-verify', 'password-reset-request', 'password-reset')"
  );
  const audited = new Set(dbRows.rows.map((x) => x.action));
  check('audit log records email-verify', audited.has('email-verify'));
  check('audit log records password-reset-request', audited.has('password-reset-request'));
  check('audit log records password-reset', audited.has('password-reset'));

  server.close();
  global.fetch = realFetch;
  delete process.env.RESEND_API_KEY;
  console.log(`\n[test] pass8-auth: ${passed} checks passed`);
}

main().catch((err) => {
  global.fetch = realFetch;
  delete process.env.RESEND_API_KEY;
  console.error('[test] pass8-auth FAILED:', err.message);
  process.exit(1);
});
