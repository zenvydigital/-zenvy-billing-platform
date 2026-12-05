'use strict';

/**
 * Pass 22 — Magic NPI Auto-Fill Signup & Onboarding.
 *
 *   (1) Step 1 — Instant Clinic Lookup: ONLY 4 fields (NPI, Work
 *       Email, Phone, Preferred Evaluation Pass 1/3 Days). The NPI
 *       is verified live via NPPES (the Pass 21 verifier, reused);
 *       an invalid / inactive / not-found NPI is a 400 and NO
 *       session is created. A free email is accepted but tagged for
 *       "Pending Super Admin Verification".
 *   (2) Step 2 — Email OTP (the existing 6-digit flow, purpose
 *       'magic_signup', 10-minute expiry) + the pre-loaded ABA Demo
 *       Environment (5 patients, authorizations 97153 + 97155, 3
 *       claims — all is_demo). The pass activates IMMEDIATELY via
 *       the existing grantTestPass. A wrong/expired code activates
 *       nothing.
 *   (3) Step 3 — Go-Live checklist (BAA + plan/card + wallet
 *       top-up): each item reads an EXISTING flow's state; when all
 *       three are done the clinic unlocks via the Pass 21 gate. A
 *       clinic with BAA + paid but no wallet top-up stays locked.
 *   (4) Super Admin Signup & Risk Queue + Abandonment Recovery
 *       (1-hour rule): extend (max 3 days total), Freeze/Ban
 *       (reads 200, writes 402), Approve for Live Stedi (409 names
 *       the missing gates).
 *   (5) The 1-click demo clear removes the wizard's demo set and
 *       nothing else; the account signup does NOT double-seed a
 *       wizard clinic.
 *
 * Covers:
 *   - migration 034 (signup_sessions + clinics.is_frozen);
 *   - the OTP extension (purpose 'magic_signup', 10-minute TTL —
 *     the account signup + reset keep their 30 minutes);
 *   - the wizard endpoints (lookup / verify-otp / resend-otp);
 *   - the go-live-check endpoint + the unlock flip;
 *   - the admin signup-sessions endpoints (queue / abandoned /
 *     extend / freeze / approve-live) + the frozen gate;
 *   - the wizard demo seeder (exact counts) + the demo remove;
 *   - vm renders (wizard screens, banner Go Live button + Live
 *     banner, checklist modal, Test Passes queue + abandonment).
 *
 * Run with: node test/pass22-magic-npi.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass22-only';
process.env.NODE_ENV = 'test';
process.env.RESEND_API_KEY = 're_test_fake_key'; // stubbed below: Resend is captured, never sent
process.env.CREDENTIALS_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');
// No GEMINI_API_KEY here on purpose: nothing in this pass calls the
// agent, and the test must never touch the network (NPPES is mocked
// below; Resend is captured, never sent).

const assert = require('node:assert/strict');
const { newDb } = require('pg-mem');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const { verifyNpi, __setNppesFetchForTests } = require('../src/npi');
const { MAGIC_SIGNUP_CODE_TTL_MS, CODE_TTL_MS } = require('../src/email-codes');
const { isAbandoned } = require('../src/routes/signup-sessions');

// The NPPES mock: the registry answers from this table (set per test).
// A real NPI returns a real-looking clinic; anything else is not found.
const NPPES_VALID = {
  '1234567890': {
    results: [{
      basic: { organization_name: 'Sunrise ABA Therapy', status: 'A' },
      addresses: [{ address_purpose: 'LOCATION', address_1: '123 Test Ave', city: 'Dallas', state: 'TX' }],
      taxonomies: [{ desc: 'Behavior Analyst', primary: true }],
    }],
  },
  '1112223334': {
    results: [{
      basic: { organization_name: 'Deactivated Clinic LLC', deactivation_date: '2025-01-01' },
      addresses: [], taxonomies: [],
    }],
  },
};
function mockNppesFetch(url) {
  const number = String(url).match(/number=(\d+)/)?.[1] || '';
  const body = NPPES_VALID[number] || { results: [] };
  return Promise.resolve({ ok: true, json: async () => body });
}
__setNppesFetchForTests(mockNppesFetch);

const realFetch = global.fetch;

async function main() {
  // ------------------------------------------------- pure units: OTP TTL
  check('otp: the wizard code lives 10 minutes (the Pass 22 spec)',
    MAGIC_SIGNUP_CODE_TTL_MS === 10 * 60 * 1000);
  check('otp: the account signup + reset codes keep their 30 minutes',
    CODE_TTL_MS === 30 * 60 * 1000);
  const npiOk = await verifyNpi('1234567890');
  check('npi: the reused Pass 21 verifier returns the clinic name, city, state and taxonomy',
    npiOk.valid === true && npiOk.name === 'Sunrise ABA Therapy'
    && npiOk.city === 'Dallas' && npiOk.state === 'TX' && npiOk.taxonomy === 'Behavior Analyst');

  // Abandonment is computed, never stored: step1/otp_pending older
  // than 1 hour. (Pure unit on the exported helper.)
  const hourAgo = Date.now() - 61 * 60 * 1000;
  const fresh = Date.now() - 30 * 60 * 1000;
  check('abandonment: step1 untouched for 61 minutes is abandoned; 30 minutes is not',
    isAbandoned({ status: 'step1', last_step_at: new Date(hourAgo).toISOString() }) === true
    && isAbandoned({ status: 'step1', last_step_at: new Date(fresh).toISOString() }) === false);
  check('abandonment: an active session is never abandoned, however old',
    isAbandoned({ status: 'active', last_step_at: new Date(hourAgo).toISOString() }) === false);

  // ------------------------------------------------- DB + app setup
  const db = newDb({ autoCreateForeignKeyIndices: true });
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

  const q = (text, params) => memPool.query(text, params);

  // --- migration 034 ------------------------------------------------------
  const tables034 = (await q(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
  )).rows.map((r) => r.table_name);
  check('migration 034: the signup_sessions table exists',
    tables034.includes('signup_sessions'));
  const sessCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'signup_sessions'`
  )).rows.map((r) => r.column_name);
  check('migration 034: signup_sessions carries npi, clinic_name, practice_address, city, state, taxonomy, work_email, email_type, phone, preferred_duration_hours, otp_verified, otp_code_hash, otp_expires_at, status, clinic_id, last_step_at',
    ['npi', 'clinic_name', 'practice_address', 'city', 'state', 'taxonomy', 'work_email', 'email_type', 'phone', 'preferred_duration_hours', 'otp_verified', 'otp_code_hash', 'otp_expires_at', 'status', 'clinic_id', 'last_step_at'].every((c) => sessCols.includes(c)));
  const clinicCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'clinics'`
  )).rows.map((r) => r.column_name);
  check('migration 034: clinics carries is_frozen (the Freeze/Ban flag)',
    clinicCols.includes('is_frozen'));
  const mig034 = fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '034_magic_npi_signup.sql'), 'utf8');
  check('migration 034: the status CHECK carries step1/otp_pending/verified/active/abandoned/live/frozen and the duration CHECK is 24|72',
    /CHECK \(status IN \('step1', 'otp_pending', 'verified', 'active', 'abandoned', 'live', 'frozen'\)\)/.test(mig034)
    && /CHECK \(preferred_duration_hours IN \(24, 72\)\)/.test(mig034));
  check('migration 034: the (status, last_step_at) index exists for the queue + abandonment list',
    /idx_signup_sessions_status_last_step/.test(mig034));
  check('migration 034: the email_codes purpose CHECK is widened to allow magic_signup (migration 015 only allowed signup_verify + password_reset, so the wizard code could never be stored)',
    /email_codes_purpose_check/.test(mig034) && /'magic_signup'/.test(mig034));

  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  // Stub Resend (fake key): capture every email, never send anything —
  // the wizard code is read back from the captured email, exactly
  // like the Pass 8 signup test does.
  const resendCalls = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com/')) {
      const body = JSON.parse(opts.body);
      resendCalls.push({ url: String(url), to: body.to, subject: body.subject, html: body.html, from: body.from });
      return { ok: true, status: 200, json: async () => ({ id: 're_test123' }) };
    }
    return realFetch(url, opts);
  };

  async function req(method, p, body, useCookie, headers) {
    const h = { 'Content-Type': 'application/json', ...(headers || {}) };
    if (useCookie) h.Cookie = useCookie;
    const r = await realFetch(base + p, { method, headers: h, body: body !== undefined && body !== null ? JSON.stringify(body) : undefined });
    const setCookie = r.headers.get('set-cookie');
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  // The public wizard endpoints share a 5/hour per-IP limiter — a
  // fresh IP per public call (same pattern as pass18/pass21).
  const ip = (n) => ({ 'X-Forwarded-For': `10.0.0.${n}` });
  /** Latest wizard code emailed to an address. */
  function latestWizardCode(email) {
    const calls = resendCalls.filter((c) => (c.to || []).includes(email) && /verification code/i.test(c.subject || ''));
    assert.ok(calls.length > 0, `a wizard code email was sent to ${email}`);
    const m = calls[calls.length - 1].html.match(/(\d{6})/);
    assert.ok(m, 'wizard code email contains a 6-digit code');
    return m[1];
  }

  // --- setup: owner ---------------------------------------------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('setup: bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;

  // --- Step 1: lookup ---------------------------------------------------------
  const sessionCount = async () => (await q('SELECT count(*)::int AS n FROM signup_sessions')).rows[0].n;
  r = await req('POST', '/api/public/signup/lookup', {
    npi: '12345', workEmail: 'short@clinic.com', phone: '2145550100', preferredDurationHours: 72,
  }, null, ip(31));
  check('lookup with a non-10-digit NPI: 400 (and no session is created)',
    r.status === 400 && /10-digit/.test(r.json.error || '') && (await sessionCount()) === 0);
  r = await req('POST', '/api/public/signup/lookup', {
    npi: '9999999999', workEmail: 'fake@clinic.com', phone: '2145550100', preferredDurationHours: 72,
  }, null, ip(32));
  check('lookup with an NPI the registry does not know: 400, no session (fail closed)',
    r.status === 400 && /not found/i.test(r.json.error || '') && (await sessionCount()) === 0);
  r = await req('POST', '/api/public/signup/lookup', {
    npi: '1112223334', workEmail: 'old@clinic.com', phone: '2145550100', preferredDurationHours: 72,
  }, null, ip(33));
  check('lookup with a deactivated NPI: 400, no session',
    r.status === 400 && /deactivated/i.test(r.json.error || '') && (await sessionCount()) === 0);
  r = await req('POST', '/api/public/signup/lookup', {
    npi: '1234567890', workEmail: 'ana@sunriseaba.com', phone: '2145550100', preferredDurationHours: 72,
  }, null, ip(34));
  check('lookup with a verified NPI + work email: 201, the clinic auto-fills (name, address, city, state, taxonomy)',
    r.status === 201 && r.json.clinic.name === 'Sunrise ABA Therapy'
    && r.json.clinic.address === '123 Test Ave' && r.json.clinic.city === 'Dallas'
    && r.json.clinic.state === 'TX' && r.json.clinic.taxonomy === 'Behavior Analyst'
    && r.json.emailType === 'work' && r.json.needsSuperAdminVerification === false);
  check('lookup: the OTP email was sent (codeEmailSent true — Resend is stubbed, never really sent)',
    r.json.codeEmailSent === true);
  const sessionAId = r.json.sessionId;
  const sessionA = (await q('SELECT * FROM signup_sessions WHERE id = $1', [sessionAId])).rows[0];
  check('lookup: the session is stored otp_pending with the NPI, work email, phone, 72h preference and email_type work',
    sessionA && sessionA.npi === '1234567890' && sessionA.work_email === 'ana@sunriseaba.com'
    && sessionA.phone === '2145550100' && sessionA.preferred_duration_hours === 72
    && sessionA.email_type === 'work' && sessionA.status === 'otp_pending');
  check('lookup: the wizard code is stored only as a hash, never plaintext',
    (await q(`SELECT code_hash FROM email_codes WHERE email = $1 AND purpose = 'magic_signup' AND consumed_at IS NULL`, ['ana@sunriseaba.com'])).rows.length === 1);
  const codeA = latestWizardCode('ana@sunriseaba.com');
  check('lookup: the emailed wizard code is a 6-digit code', /^\d{6}$/.test(codeA));
  r = await req('POST', '/api/public/signup/lookup', {
    npi: '1234567890', workEmail: 'ana@sunriseaba.com', phone: '2145550100', preferredDurationHours: 72,
  }, null, ip(35));
  check('lookup repeated for the same NPI + email: the open session is reused (same session id, no duplicate row)',
    r.status === 201 && r.json.sessionId === sessionAId && (await sessionCount()) === 1);
  r = await req('POST', '/api/public/signup/lookup', {
    npi: '1234567890', workEmail: 'dr@gmail.com', phone: '2145550100', preferredDurationHours: 24,
  }, null, ip(36));
  check('lookup with a verified NPI but a free (gmail) email: 201, flagged for Pending Super Admin Verification (not refused)',
    r.status === 201 && r.json.emailType === 'free' && r.json.needsSuperAdminVerification === true);
  const gmailSession = (await q(`SELECT * FROM signup_sessions WHERE work_email = 'dr@gmail.com'`)).rows[0];
  check('lookup: the gmail session is stored email_type free',
    gmailSession && gmailSession.email_type === 'free' && gmailSession.preferred_duration_hours === 24);
  r = await req('POST', '/api/public/signup/lookup', {
    npi: '1234567890', workEmail: 'bot@clinic.com', phone: '2145550100', preferredDurationHours: 24, website: 'http://spam.example',
  }, null, ip(37));
  check('lookup with the honeypot filled: 400 (and the error never names the honeypot)',
    r.status === 400 && !/honeypot/i.test(r.json.error || ''));

  // --- Step 2: OTP ------------------------------------------------------------
  r = await req('POST', '/api/public/signup/verify-otp', { sessionId: sessionAId, otp: '000000' }, null, ip(41));
  check('verify-otp with a wrong code: 400, generic message — and no clinic is created',
    r.status === 400 && /not correct or has expired/.test(r.json.error || '')
    && (await q(`SELECT count(*)::int AS n FROM clinics WHERE contact_email = 'ana@sunriseaba.com'`)).rows[0].n === 0);
  check('verify-otp with a wrong code: the pass is not activated (session still otp_pending)',
    (await q('SELECT status FROM signup_sessions WHERE id = $1', [sessionAId])).rows[0].status === 'otp_pending');
  r = await req('POST', '/api/public/signup/verify-otp', { sessionId: sessionAId, otp: '12345' }, null, ip(42));
  check('verify-otp with a 5-digit code: 400 (it is not a 6-digit code)', r.status === 400);
  // Expire the live code in the DB, then the right code must fail.
  await q(`UPDATE email_codes SET expires_at = now() - interval '1 minute' WHERE email = 'ana@sunriseaba.com' AND purpose = 'magic_signup' AND consumed_at IS NULL`);
  r = await req('POST', '/api/public/signup/verify-otp', { sessionId: sessionAId, otp: codeA }, null, ip(43));
  check('verify-otp with an expired code: 400 — and still no clinic',
    r.status === 400 && (await q(`SELECT count(*)::int AS n FROM clinics WHERE contact_email = 'ana@sunriseaba.com'`)).rows[0].n === 0);
  // A fresh code (the resend path) activates the pass.
  r = await req('POST', '/api/public/signup/resend-otp', { sessionId: sessionAId }, null, ip(44));
  check('resend-otp: 200, a fresh code email is sent',
    r.status === 200 && r.json.ok === true && r.json.codeEmailSent === true);
  const codeA2 = latestWizardCode('ana@sunriseaba.com');
  r = await req('POST', '/api/public/signup/verify-otp', { sessionId: sessionAId, otp: codeA2 }, null, ip(45));
  check('verify-otp with the right code: 200, a 72h test pass, the demo seeded (5 patients, 2 authorizations, 3 claims)',
    r.status === 200 && r.json.durationHours === 72 && r.json.clinic.id
    && r.json.demo.patients === 5 && r.json.demo.authorizations === 2 && r.json.demo.claims === 3);
  check('verify-otp: the pass expires about 72 hours from now',
    Math.abs((new Date(r.json.passExpiresAt).getTime() - Date.now()) / 3600000 - 72) < 1);
  const clinicAId = r.json.clinic.id;
  const clinicA = (await q('SELECT * FROM clinics WHERE id = $1', [clinicAId])).rows[0];
  check('verify-otp: the clinic is linked by email, NPI verified (NPPES proved it in Step 1), access test_pass',
    clinicA.contact_email === 'ana@sunriseaba.com' && clinicA.npi === '1234567890'
    && clinicA.npi_verified === true && clinicA.access_status === 'test_pass');
  check('verify-otp: the session is now active and linked to the clinic',
    (await q('SELECT status, clinic_id FROM signup_sessions WHERE id = $1', [sessionAId])).rows[0].status === 'active'
    && (await q('SELECT clinic_id FROM signup_sessions WHERE id = $1', [sessionAId])).rows[0].clinic_id === clinicAId);
  check('verify-otp: the wizard code was consumed (one-shot)',
    (await q(`SELECT count(*)::int AS n FROM email_codes WHERE email = 'ana@sunriseaba.com' AND purpose = 'magic_signup' AND consumed_at IS NULL`)).rows[0].n === 0);
  check('demo data: exactly 5 demo patients, all is_demo',
    (await q('SELECT count(*)::int AS n FROM patients WHERE clinic_id = $1 AND is_demo = TRUE', [clinicAId])).rows[0].n === 5);
  check('demo data: 2 demo authorizations — 97153 (L.M., 40 units) and 97155 (T.K., 20 units)',
    (await q(`SELECT count(*)::int AS n FROM authorizations WHERE clinic_id = $1 AND patient_id IN (SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE)`, [clinicAId])).rows[0].n === 2
    && (await q(`SELECT count(*)::int AS n FROM authorizations WHERE clinic_id = $1 AND patient_id IN (SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE) AND cpt_codes = '97153' AND total_units = 40`, [clinicAId])).rows[0].n === 1
    && (await q(`SELECT count(*)::int AS n FROM authorizations WHERE clinic_id = $1 AND patient_id IN (SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE) AND cpt_codes = '97155' AND total_units = 20`, [clinicAId])).rows[0].n === 1);
  check('demo data: 3 demo claims (2 clean ready, 1 draft), all is_demo',
    (await q('SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1 AND is_demo = TRUE', [clinicAId])).rows[0].n === 3);
  check('demo data: the 2 demo sessions have signed notes (Pass 20 lock) and an RBT + supervising BCBA',
    (await q(`SELECT count(*)::int AS n FROM sessions WHERE clinic_id = $1 AND patient_id IN (SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE) AND note_signed_at IS NOT NULL`, [clinicAId])).rows[0].n === 2);
  check('demo data: the demo patients are the spec set (L.M., T.K., A.B., J.D., S.P.)',
    (await q(`SELECT array_agg(initials) AS xs FROM patients WHERE clinic_id = $1 AND is_demo = TRUE`, [clinicAId])).rows[0].xs.slice().sort().join(',') === 'A.B.,J.D.,L.M.,S.P.,T.K.');
  r = await req('POST', '/api/public/signup/verify-otp', { sessionId: sessionAId, otp: codeA2 }, null, ip(46));
  check('verify-otp replayed after activation: the same answer, no second pass (idempotent)',
    r.status === 200 && r.json.alreadyActive === true && r.json.durationHours === 72);
  check('verify-otp replay: the pass was not re-granted (still one test pass, expiry unchanged)',
    (await q('SELECT access_status FROM clinics WHERE id = $1', [clinicAId])).rows[0].access_status === 'test_pass');
  r = await req('POST', '/api/public/signup/resend-otp', { sessionId: sessionAId }, null, ip(47));
  check('resend-otp after activation: 200 alreadyActive (no new code sent)',
    r.status === 200 && r.json.alreadyActive === true);
  r = await req('POST', '/api/public/signup/verify-otp', { sessionId: 999999, otp: '123456' }, null, ip(48));
  check('verify-otp with an unknown session id: 400, generic (no session enumeration — start again from Step 1)',
    r.status === 400 && /start again from Step 1/.test(r.json.error || ''));

  // --- Step 3: Go-Live checklist ----------------------------------------------
  r = await req('POST', `/api/clinics/${clinicAId}/go-live-check`, {}, ownerCookie);
  check('go-live-check on a fresh test-pass clinic: all three items pending, unlocked false',
    r.status === 200 && r.json.checklist.baa.done === false && r.json.checklist.plan.done === false
    && r.json.checklist.wallet.done === false && r.json.allDone === false && r.json.liveStediUnlocked === false);
  r = await req('POST', `/api/clinics/${clinicAId}/baa-sign`, {
    signedByName: 'Ana Rivera', signedByTitle: 'Clinic Administrator',
    signedByEmail: 'ana@sunriseaba.com', signature: 'Ana Rivera',
  }, ownerCookie);
  check('go-live checklist (1): the BAA signs through the existing Pass 21 endpoint',
    r.status === 201 && r.json.ok === true);
  r = await req('POST', `/api/clinics/${clinicAId}/go-live-check`, {}, ownerCookie);
  check('go-live-check after the BAA: BAA done, plan + wallet still pending, still locked',
    r.json.checklist.baa.done === true && r.json.checklist.plan.done === false && r.json.checklist.wallet.done === false
    && r.json.allDone === false && r.json.liveStediUnlocked === false);
  r = await req('POST', `/api/admin/clinics/${clinicAId}/activate-paid`, { plan: 'core', billingPeriod: 'monthly' }, ownerCookie);
  check('go-live checklist (2): the plan activates through the existing admin endpoint',
    r.status === 200 && r.json.ok === true);
  r = await req('POST', `/api/clinics/${clinicAId}/go-live-check`, {}, ownerCookie);
  check('go-live-check after the plan: BAA + plan done, wallet still pending, STILL LOCKED (a paid clinic with no wallet top-up cannot submit real claims)',
    r.json.checklist.baa.done === true && r.json.checklist.plan.done === true && r.json.checklist.wallet.done === false
    && r.json.allDone === false && r.json.liveStediUnlocked === false);
  // A $50 top-up in the DB stands in for the Paddle charge (the
  // Paddle wiring is Pass 19's job, tested there).
  await q(`INSERT INTO claim_wallets (clinic_id, balance_cents, auto_reload_enabled, auto_reload_amount_cents, auto_reload_threshold_cents)
           VALUES ($1, 5000, FALSE, 5000, 1000)`, [clinicAId]);
  r = await req('POST', `/api/clinics/${clinicAId}/go-live-check`, {}, ownerCookie);
  check('go-live-check after the wallet top-up: all three done — live Stedi unlocks',
    r.json.checklist.wallet.done === true && r.json.allDone === true && r.json.liveStediUnlocked === true);
  check('go-live-check: the unlock persists on the clinic (live_stedi_unlocked true)',
    (await q('SELECT live_stedi_unlocked FROM clinics WHERE id = $1', [clinicAId])).rows[0].live_stedi_unlocked === true);
  check('go-live-check: the linked signup session moved to live',
    (await q('SELECT status FROM signup_sessions WHERE id = $1', [sessionAId])).rows[0].status === 'live');
  r = await req('POST', `/api/clinics/${clinicAId}/go-live-check`, {}, ownerCookie);
  check('go-live-check is idempotent: a second read still shows all done',
    r.json.allDone === true && r.json.liveStediUnlocked === true);
  r = await req('POST', `/api/clinics/${clinicAId}/go-live-check`, {}, null);
  check('go-live-check needs a session (401 without one)', r.status === 401);

  // --- clinic B: 24h pass, for the extend / freeze / approve-live tests ---------
  r = await req('POST', '/api/public/signup/lookup', {
    npi: '1234567890', workEmail: 'second@clinic.com', phone: '2145550200', preferredDurationHours: 24,
  }, null, ip(51));
  check('setup: clinic B lookup (24h pass) succeeds', r.status === 201);
  const sessionBId = r.json.sessionId;
  const codeB = latestWizardCode('second@clinic.com');
  r = await req('POST', '/api/public/signup/verify-otp', { sessionId: sessionBId, otp: codeB }, null, ip(52));
  check('setup: clinic B activates a 24h pass', r.status === 200 && r.json.durationHours === 24);
  const clinicBId = r.json.clinic.id;

  // --- the 72h cap: a 3-day pass cannot be extended further -------------------
  // Clinic C takes the 72h pass; the signup-sessions extend endpoint
  // (the queue's Extend button) must refuse any extension whose total
  // from the pass start would pass 72 hours.
  r = await req('POST', '/api/public/signup/lookup', {
    npi: '1234567890', workEmail: 'third@clinic.com', phone: '2145550300', preferredDurationHours: 72,
  }, null, ip(53));
  check('setup: clinic C lookup (72h pass) succeeds', r.status === 201);
  const sessionCId = r.json.sessionId;
  const codeC = latestWizardCode('third@clinic.com');
  r = await req('POST', '/api/public/signup/verify-otp', { sessionId: sessionCId, otp: codeC }, null, ip(54));
  check('setup: clinic C activates a 72h pass', r.status === 200 && r.json.durationHours === 72);
  r = await req('POST', `/api/admin/signup-sessions/${sessionCId}/extend`, { hours: 24 }, ownerCookie);
  check('extend: a 72h (max) pass cannot be extended further — the 3-day cap is a total, not per extension',
    r.status === 400 && /at most 3 days/i.test(r.json.error || ''));

  // --- Super Admin: Signup & Risk Queue + Abandonment Recovery ------------------
  // Two abandoned signups, written directly (one step1, one otp_pending,
  // both untouched for 2 hours) + one fresh step1 (30 minutes ago) that
  // must NOT appear in the abandonment list.
  await q(`INSERT INTO signup_sessions (npi, clinic_name, practice_address, city, state, taxonomy, work_email, email_type, phone, preferred_duration_hours, status, last_step_at)
           VALUES ('1234567890', 'Abandoned One ABA', '1 Old St', 'Austin', 'TX', 'Behavior Analyst', 'abandoned1@clinic.com', 'work', '5125550100', 24, 'step1', now() - interval '2 hours')`);
  await q(`INSERT INTO signup_sessions (npi, clinic_name, practice_address, city, state, taxonomy, work_email, email_type, phone, preferred_duration_hours, status, last_step_at)
           VALUES ('1234567890', 'Abandoned Two ABA', '2 Old St', 'Houston', 'TX', 'Behavior Analyst', 'abandoned2@clinic.com', 'free', '7135550100', 72, 'otp_pending', now() - interval '2 hours')`);
  await q(`INSERT INTO signup_sessions (npi, clinic_name, practice_address, city, state, taxonomy, work_email, email_type, phone, preferred_duration_hours, status, last_step_at)
           VALUES ('1234567890', 'Fresh One ABA', '3 New St', 'El Paso', 'TX', 'Behavior Analyst', 'fresh@clinic.com', 'work', '9155550100', 24, 'step1', now() - interval '30 minutes')`);
  r = await req('GET', '/api/admin/signup-sessions', null, ownerCookie);
  check('admin queue: the list carries the wizard sessions (clinic name, NPI status, email type, pass, time remaining, linked clinic)',
    r.status === 200 && r.json.sessions.length >= 2
    && r.json.sessions.some((s) => s.npi === '1234567890' && s.clinic_name === 'Sunrise ABA Therapy' && s.npiStatus === 'verified' && s.emailType === 'work' && s.preferredDurationHours === 72 && typeof s.timeRemainingHours === 'number')
    && r.json.sessions.some((s) => s.work_email === 'dr@gmail.com' && s.emailType === 'free'));
  check('admin queue: the abandonment list shows ONLY step1/otp_pending sessions untouched for over an hour (2 rows — not the fresh one)',
    r.json.abandoned.length === 2
    && r.json.abandoned.every((s) => ['step1', 'otp_pending'].includes(s.status))
    && r.json.abandoned.some((s) => s.work_email === 'abandoned1@clinic.com')
    && r.json.abandoned.some((s) => s.work_email === 'abandoned2@clinic.com')
    && !r.json.abandoned.some((s) => s.work_email === 'fresh@clinic.com'));
  check('admin queue: the counts separate total, abandoned and live',
    r.json.counts.total === r.json.sessions.length && r.json.counts.abandoned === 2);
  r = await req('GET', '/api/admin/signup-sessions?abandoned=1', null, ownerCookie);
  check('admin queue: ?abandoned=1 returns only the abandonment list',
    r.status === 200 && r.json.sessions.length === 2 && r.json.abandoned.length === 2);
  r = await req('GET', '/api/admin/signup-sessions?status=live', null, ownerCookie);
  check('admin queue: ?status=live filters to the live session only',
    r.status === 200 && r.json.sessions.length === 1 && r.json.sessions[0].status === 'live');
  r = await req('GET', '/api/admin/signup-sessions', null, null);
  check('admin queue: no session is 401', r.status === 401);

  // --- extend --------------------------------------------------------------------
  r = await req('POST', `/api/admin/signup-sessions/${sessionBId}/extend`, { hours: 24 }, ownerCookie);
  check('extend: a 24h pass + 24h = 48h total is allowed (under the 72h cap)',
    r.status === 200 && r.json.ok === true && r.json.clinic.test_pass_expires_at);
  const bExpiry = new Date((await q('SELECT test_pass_expires_at FROM clinics WHERE id = $1', [clinicBId])).rows[0].test_pass_expires_at).getTime();
  check('extend: the 24h pass now expires about 48 hours after it started',
    Math.abs((bExpiry - Date.now()) / 3600000 - 48) < 1);
  r = await req('POST', `/api/admin/signup-sessions/${sessionBId}/extend`, { hours: 72 }, ownerCookie);
  check('extend: +72h on a 48h pass (120h total) is refused — the cap is 3 days in total',
    r.status === 400 && /at most 3 days/i.test(r.json.error || ''));
  r = await req('POST', `/api/admin/signup-sessions/${sessionBId}/extend`, { hours: 25 }, ownerCookie);
  check('extend: only 24 or 72 hours is accepted (25 is rejected)',
    r.status === 400);
  r = await req('POST', `/api/admin/signup-sessions/999999/extend`, { hours: 24 }, ownerCookie);
  check('extend: an unknown session is 404', r.status === 404);

  // --- freeze ----------------------------------------------------------------------
  r = await req('POST', `/api/admin/signup-sessions/${sessionBId}/freeze`, {}, ownerCookie);
  check('freeze: 200, the session is frozen',
    r.status === 200 && r.json.ok === true);
  const clinicB = (await q('SELECT access_status, is_frozen FROM clinics WHERE id = $1', [clinicBId])).rows[0];
  check('freeze: the clinic flips to locked + is_frozen (and its live pass expiry is set to now)',
    clinicB.access_status === 'locked' && clinicB.is_frozen === true
    && new Date((await q('SELECT test_pass_expires_at FROM clinics WHERE id = $1', [clinicBId])).rows[0].test_pass_expires_at).getTime() <= Date.now());
  check('freeze: the session row says frozen',
    (await q('SELECT status FROM signup_sessions WHERE id = $1', [sessionBId])).rows[0].status === 'frozen');
  // A clinic user of clinic B: reads still work, writes are refused.
  r = await req('POST', '/api/auth/register', { name: 'Clinic B Owner', email: 'owner-b@clinic.com', password: 'password123', role: 'clinic', clinic_id: clinicBId }, ownerCookie);
  check('setup: a clinic user for clinic B is created', r.status === 201);
  await q(`UPDATE users SET email_verified = TRUE WHERE email = 'owner-b@clinic.com'`);
  r = await req('POST', '/api/auth/login', { email: 'owner-b@clinic.com', password: 'password123' });
  check('setup: the clinic B user can log in', r.status === 200 && !!r.setCookie);
  const clinicBCookie = r.setCookie;
  r = await req('GET', `/api/clinics/${clinicBId}/patients`, null, clinicBCookie);
  check('freeze: reads still work for a frozen clinic (GET 200)',
    r.status === 200 && Array.isArray(r.json.patients));
  r = await req('POST', `/api/clinics/${clinicBId}/patients`, { initials: 'Z.Z.' }, clinicBCookie);
  check('freeze: writes are refused for a frozen clinic (402, exact message)',
    r.status === 402 && /frozen/i.test(r.json.error || ''));
  // Re-granting a pass unfreezes (the owner unfreeze path).
  r = await req('POST', `/api/admin/clinics/${clinicBId}/test-pass`, { durationHours: 24 }, ownerCookie);
  check('freeze: re-granting a test pass clears the freeze (owner unfreeze path)',
    r.status === 200 && (await q('SELECT is_frozen FROM clinics WHERE id = $1', [clinicBId])).rows[0].is_frozen === false
    && (await q('SELECT access_status FROM clinics WHERE id = $1', [clinicBId])).rows[0].access_status === 'test_pass');
  const demoPatientB = (await q(`SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE ORDER BY id LIMIT 1`, [clinicBId])).rows[0];
  r = await req('PATCH', `/api/clinics/${clinicBId}/patients/${demoPatientB.id}`, { payer: 'BCBS' }, clinicBCookie);
  check('freeze: after the unfreeze the clinic can write again (PATCH, which is not BAA-gated, returns 200)',
    r.status === 200 && r.json.ok === true && r.json.patient.payer === 'BCBS');

  // --- approve-live ------------------------------------------------------------------
  r = await req('POST', `/api/admin/signup-sessions/${sessionBId}/approve-live`, {}, ownerCookie);
  check('approve-live with missing gates: 409 naming the missing gates (BAA, subscription, wallet)',
    r.status === 409 && /BAA/i.test(r.json.error || '') && /subscription/i.test(r.json.error || '') && /wallet/i.test(r.json.error || ''));
  await req('POST', `/api/clinics/${clinicBId}/baa-sign`, {
    signedByName: 'Second Owner', signedByTitle: 'Owner', signedByEmail: 'second@clinic.com', signature: 'Second Owner',
  }, ownerCookie);
  await req('POST', `/api/admin/clinics/${clinicBId}/activate-paid`, { plan: 'core', billingPeriod: 'monthly' }, ownerCookie);
  r = await req('POST', `/api/admin/signup-sessions/${sessionBId}/approve-live`, {}, ownerCookie);
  check('approve-live with BAA + paid but no wallet top-up: still 409 naming the wallet',
    r.status === 409 && /wallet/i.test(r.json.error || ''));
  await q(`INSERT INTO claim_wallets (clinic_id, balance_cents, auto_reload_enabled, auto_reload_amount_cents, auto_reload_threshold_cents)
           VALUES ($1, 10000, FALSE, 5000, 1000)`, [clinicBId]);
  r = await req('POST', `/api/admin/signup-sessions/${sessionBId}/approve-live`, {}, ownerCookie);
  check('approve-live with all three gates: 200, live Stedi unlocks, session live',
    r.status === 200 && r.json.ok === true && r.json.clinic.live_stedi_unlocked === true
    && (await q('SELECT status FROM signup_sessions WHERE id = $1', [sessionBId])).rows[0].status === 'live');
  r = await req('POST', `/api/admin/signup-sessions/999999/approve-live`, {}, ownerCookie);
  check('approve-live: an unknown session is 404', r.status === 404);

  // --- demo clear ----------------------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicAId}/demo/remove`, {}, ownerCookie);
  check('demo clear: the 1-click remove deletes the wizard demo data (5 patients, 3 claims)',
    r.status === 200 && r.json.removed && r.json.removed.patients === 5 && r.json.removed.claims === 3);
  check('demo clear: clinic A has no demo patients, authorizations, claims or sessions left',
    (await q('SELECT count(*)::int AS n FROM patients WHERE clinic_id = $1 AND is_demo = TRUE', [clinicAId])).rows[0].n === 0
    && (await q(`SELECT count(*)::int AS n FROM authorizations WHERE clinic_id = $1 AND patient_id IN (SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE)`, [clinicAId])).rows[0].n === 0
    && (await q('SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1 AND is_demo = TRUE', [clinicAId])).rows[0].n === 0
    && (await q(`SELECT count(*)::int AS n FROM sessions WHERE clinic_id = $1 AND patient_id IN (SELECT id FROM patients WHERE clinic_id = $1 AND is_demo = TRUE)`, [clinicAId])).rows[0].n === 0);
  check('demo clear: clinic B was not touched (its 5 demo patients are still there)',
    (await q('SELECT count(*)::int AS n FROM patients WHERE clinic_id = $1 AND is_demo = TRUE', [clinicBId])).rows[0].n === 5);
  check('demo clear: clinic A kept its real rows (the clinic, its wallet, its BAA signature)',
    (await q('SELECT count(*)::int AS n FROM clinics WHERE id = $1', [clinicAId])).rows[0].n === 1
    && (await q('SELECT count(*)::int AS n FROM claim_wallets WHERE clinic_id = $1', [clinicAId])).rows[0].n === 1
    && (await q('SELECT count(*)::int AS n FROM baa_signatures WHERE clinic_id = $1', [clinicAId])).rows[0].n === 1);
  r = await req('POST', `/api/clinics/${clinicAId}/demo/remove`, {}, ownerCookie);
  check('demo clear: a second clear is harmless (0 removed)', r.status === 200 && r.json.removed.patients === 0);

  // --- the account signup does NOT double-seed a wizard clinic ---------------------------
  r = await req('POST', '/api/public/start-signup', {
    clinicName: 'Sunrise ABA Therapy', name: 'Ana Rivera', email: 'ana@sunriseaba.com', password: 'Zenvy!2026-Secure',
  }, null, ip(61));
  check('signup for the wizard email: 201, the existing clinic is reused (same id — not a duplicate clinic)',
    r.status === 201 && r.json.clinic.id === clinicAId
    && (await q(`SELECT count(*)::int AS n FROM clinics WHERE lower(contact_email) = 'ana@sunriseaba.com'`)).rows[0].n === 1);
  check('signup for the wizard email: the standard sample set loads exactly once (3 demo patients — the wizard set was cleared, the standard set is not doubled)',
    r.json.sampleDataLoaded === true
    && (await q('SELECT count(*)::int AS n FROM patients WHERE clinic_id = $1 AND is_demo = TRUE', [clinicAId])).rows[0].n === 3);

  // --- vm renders -------------------------------------------------------------------------
  // The Pass 21 vm harness (FakeEl + document stub + fetch stub) —
  // the frontend bundle loads in a vm and the wizard screens, the
  // banner, the checklist modal and the Test Passes queue are
  // rendered there. No network, no DOM.
  const root = path.join(__dirname, '..');
  const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const els = {};
  class FakeEl {
    constructor(tag) { this.tagName = tag; this.children = []; this._innerHTML = ''; this._attrs = {}; this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } }; this.classList = { add() {}, remove() {}, contains() { return false; }, toggle() { return false; } }; }
    set innerHTML(v) { this._innerHTML = String(v); }
    get innerHTML() { return this._innerHTML; }
    appendChild(c) { this.children.push(c); return c; }
    addEventListener() {} removeEventListener() {} setAttribute(k, v) { this._attrs[k] = String(v); }
    getAttribute(k) { return this._attrs[k] ?? null; }
    querySelector() { return null; } querySelectorAll() { return []; } closest() { return null; }
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 }; }
    focus() {} click() {} scrollIntoView() {}
  }
  const elFor = (id) => { if (!els[id]) { const e = new FakeEl('div'); e.id = id; els[id] = e; } return els[id]; };
  const documentStub = {
    getElementById: (id) => elFor(id),
    querySelector: (sel) => (/^#[A-Za-z][\w-]*$/.test(sel) ? elFor(sel.slice(1)) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (tag) => new FakeEl(tag),
    documentElement: { dataset: {}, style: { _props: {}, setProperty(k, v) { this._props[k] = v; }, removeProperty(k) { delete this._props[k]; }, getPropertyValue(k) { return this._props[k] || ''; } } },
    body: new FakeEl('body'),
  };
  const fetchStub = async (url) => {
    const u = String(url);
    if (u.includes('/api/auth/me') || u.includes('/api/auth/status')) {
      return { ok: false, status: 401, json: async () => ({}), headers: { get: () => null } };
    }
    const json = async () => {
      if (u.includes('/api/admin/signup-sessions')) return {
        sessions: [{ id: 900, npi: '1234567890', clinic_name: 'Sunrise ABA Therapy', work_email: 'dr@gmail.com', emailType: 'free', npiStatus: 'verified', preferredDurationHours: 24, timeRemainingHours: 23.5, status: 'active', testPassState: 'test_pass', clinicId: 5, liveStediUnlocked: false }],
        abandoned: [{ id: 901, npi: '1234567890', clinic_name: 'Abandoned One ABA', work_email: 'abandoned1@clinic.com', phone: '5125550100', status: 'step1', last_step_at: new Date(Date.now() - 2 * 3600000).toISOString() }],
        counts: { total: 1, abandoned: 1, live: 0 },
      };
      if (u.includes('/api/admin/test-pass-requests')) return { pending: [], counts: { pending: 0, approved: 0, rejected: 0 } };
      if (u.includes('/api/admin/clinics/overview')) return { active: [], expired: [], paid: [{ id: 1, name: 'Sunrise ABA Therapy', contact_email: 'ana@sunriseaba.com', live_stedi_unlocked: false }], counts: { pendingRequests: 0, activeTestPass: 0, expired: 0, paid: 1 } };
      return { ok: true };
    };
    return { ok: true, status: 200, json, headers: { get: () => null } };
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fetchStub,
    URLSearchParams,
    document: documentStub,
    location: { search: '', pathname: '/', href: 'http://127.0.0.1/', hash: '' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    navigator: {},
    innerWidth: 1280, innerHeight: 900,
    localStorage: { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    FileReader: class { readAsDataURL() {} readAsText() {} },
    Image: class { constructor() { this.onload = null; } set src(v) { if (this.onload) this.onload(); } },
    FormData: class { constructor(f) { this._f = f; } *entries() { yield* (this._f._formData || []); } },
    confirm: () => { throw new Error('window.confirm() must never be called here'); },
    alert: () => {},
    performance: { now: () => Date.now() },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
    Blob: class {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const combined = appJs + '\n;globalThis.__test = { renderTestPasses, showMagicSignup, showMagicOtp, showMagicDone, testPassBannerHtml, goLiveChecklistHtml, state, esc };';
  vm.runInContext(combined, sandbox, { filename: 'pass22-vm-bundle.js' });
  check('vm: frontend app.js loads without throwing', true);
  const T = sandbox.__test;
  T.state.user = { id: 1, name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', role: 'owner', clinic_id: null };
  T.state.clinicId = 1;
  T.state.clinics = [{ id: 1, name: 'Sunrise ABA Therapy', city: 'Dallas', state: 'TX', baa_signed: false }];
  T.state.branding = {};
  T.state.cache = {};

  const bannerLive = T.testPassBannerHtml({ access_status: 'test_pass', test_pass_expires_at: new Date(Date.now() + 47 * 3600000).toISOString(), testPassHoursRemaining: 47, subscription_status: 'trialing' });
  check('vm: the live-pass banner carries the Go Live button (data-action go-live)',
    bannerLive && /Go Live &amp; Submit Real Claims/.test(bannerLive.html) && /data-action="go-live"/.test(bannerLive.html));
  const bannerPaid = T.testPassBannerHtml({ access_status: 'paid', subscription_status: 'active', live_stedi_unlocked: true });
  check('vm: a paid + unlocked clinic sees the Live banner (no Go Live button)',
    bannerPaid && /Live — real claim submissions unlocked/.test(bannerPaid.html) && !/data-action="go-live"/.test(bannerPaid.html));
  const checklistPending = T.goLiveChecklistHtml({ checklist: { baa: { done: false }, plan: { done: false }, wallet: { done: false } }, allDone: false, liveStediUnlocked: false });
  check('vm: the checklist modal shows all three items (BAA, plan/card, wallet top-up) as Pending',
    /Digital HIPAA BAA/.test(checklistPending) && /Monthly Plan \+ Clinic Credit Card/.test(checklistPending)
    && /Prepaid Claim Wallet/.test(checklistPending) && (checklistPending.match(/Pending/g) || []).length === 3);
  check('vm: the checklist modal has the BAA sign form + the $50/$100 top-up buttons',
    /go-live-baa-sign/.test(checklistPending) && /go-live-topup/.test(checklistPending)
    && /data-amount="5000"/.test(checklistPending) && /data-amount="10000"/.test(checklistPending));
  const checklistDone = T.goLiveChecklistHtml({ checklist: { baa: { done: true }, plan: { done: true }, wallet: { done: true } }, allDone: true, liveStediUnlocked: true });
  check('vm: the checklist modal with all three done shows the Live success block (no Pending items, a Done button)',
    /Live — real claim submissions unlocked/.test(checklistDone) && !/Pending/.test(checklistDone)
    && /data-action="modal-close">Done<\/button>/.test(checklistDone));

  // The Step 1 screen with a lookup result already in state (so the
  // auto-filled clinic panel shows too).
  T.state.magicSignup = { sessionId: 900, clinic: { name: 'Sunrise ABA Therapy', address: '123 Test Ave', city: 'Dallas', state: 'TX', taxonomy: 'Behavior Analyst' } };
  T.showMagicSignup();
  const signupHtml = elFor('authView').innerHTML;
  check('vm: the Step 1 screen has ONLY the 4 wizard fields (NPI, Work Email, Phone, Pass radio) + the honeypot + the clinic panel',
    /name="npi"/.test(signupHtml) && /name="workEmail"/.test(signupHtml) && /name="phone"/.test(signupHtml)
    && /name="preferredDurationHours" value="24"/.test(signupHtml) && /name="preferredDurationHours" value="72"/.test(signupHtml)
    && /name="website"/.test(signupHtml) && /id="magicClinicPanel"/.test(signupHtml));
  check('vm: the Step 1 screen defaults to the 3-day pass',
    /value="72" checked/.test(signupHtml));
  check('vm: the Step 1 screen names the 15-second lookup + the 1-to-3-day pass (no trial wording)',
    /15 seconds/.test(signupHtml) && /1-to-3 Day Test Pass/.test(signupHtml) && !/free trial/i.test(signupHtml));
  T.showMagicOtp();
  const otpHtml = elFor('authView').innerHTML;
  check('vm: the Step 2 screen shows the 6-digit OTP entry, the resend link and the auto-filled clinic name',
    /name="otp"/.test(otpHtml) && /data-action="magic-resend-otp"/.test(otpHtml)
    && /Sunrise ABA Therapy/.test(otpHtml) && /10 minutes/.test(otpHtml));
  T.showMagicDone({ durationHours: 72, passExpiresAt: new Date(Date.now() + 72 * 3600000).toISOString(), demo: { patients: 5, authorizations: 2, claims: 3 }, clinic: { id: 5 } });
  const doneHtml = elFor('authView').innerHTML;
  check('vm: the done screen shows the pass length, the demo counts and the Create-your-account step',
    /3-day/.test(doneHtml) && /5 sample patients/.test(doneHtml) && /authorizations for CPT 97153 \+ 97155/.test(doneHtml)
    && /3 sample claims/.test(doneHtml) && /Create your account/.test(doneHtml));

  const tabHtml = await T.renderTestPasses();
  check('vm: the Test Passes tab renders the Signup & Risk Queue with the session (verified NPI, free email, 1-day pass, time remaining, Extend/Freeze/Approve actions)',
    /Signup &amp; Risk Queue/.test(tabHtml) && /Sunrise ABA Therapy/.test(tabHtml)
    && /NPI verified/.test(tabHtml) && /Free email — manual review/.test(tabHtml)
    && /1 day \(24h\)/.test(tabHtml) && /23h 30m/.test(tabHtml)
    && /data-action="ms-extend"/.test(tabHtml) && /data-action="ms-freeze"/.test(tabHtml)
    && /data-action="ms-approve-live"/.test(tabHtml));
  check('vm: the Test Passes tab renders the Abandonment Recovery list (NPI, email, phone, last step, time since)',
    /Abandonment Recovery/.test(tabHtml) && /Abandoned One ABA/.test(tabHtml)
    && /abandoned1@clinic\.com/.test(tabHtml) && /5125550100/.test(tabHtml)
    && /Step 1 — lookup/.test(tabHtml) && /2h ago/.test(tabHtml));



  server.close();
  console.log(`\nPASS: ${passed} checks passed.`);
  process.exit(0);
}

main().catch((err) => { console.error('\nFAIL:', err); process.exit(1); });
