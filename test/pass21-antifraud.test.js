'use strict';

/**
 * Pass 21 — Anti-Fraud, Security, Legal Shield + Growth Engine.
 *
 *   (1) NPI verification (NPPES registry, mandatory) + business-email
 *       check on the Test Pass request (free email → manual_review).
 *   (2) Live-Stedi lock: production submits are refused with the
 *       exact 402 message until NPI verified + paid + wallet topped
 *       up + BAA signed. Sandbox submits stay open (the demo path).
 *   (3) BAA digital signing (v1 text, timestamp + IP, PDF download).
 *   (4) Audit log: ip_address column, login IP recorded, patient
 *       record reads audited, Super Admin all-clinics endpoint with
 *       filters, and the append-only trigger DDL (real Postgres only).
 *   (5) Strong passwords (12+ chars, upper + lower + number +
 *       special) on public signup, password reset, change-password.
 *   (6) Bot protection: honeypot on the public forms (rate limit
 *       already 5/hour/IP — confirmed still enforced).
 *   (7) Agency / multi-clinic mode (agencies table, 'agency' role,
 *       clinic switcher, data isolated per clinic_id).
 *   (8) Referral system: $50 wallet credit when a referred clinic
 *       pays (never the old $250 idea).
 *
 * Covers:
 *   - migrations 032 (baa_signatures, clinic_referrals — NOT
 *     `referrals`, which is already the patient-referral table —
 *     agencies, clinic + request columns, audit ip_address, the
 *     'agency' role, the 'referral_credit' wallet type) and 033
 *     (the append-only trigger, REAL-POSTGRES-ONLY);
 *   - the NPI + business-email pure units and the NPPES mock;
 *   - the test-pass request endpoint (400s, verified, manual_review,
 *     honeypot);
 *   - strong passwords on the three user-facing routes;
 *   - the BAA sign/status/PDF flow + the key legal sentences;
 *   - the live-Stedi lock (sandbox open, production 402, unlock);
 *   - the referral flow (pending → paid → $50 credited, once);
 *   - agency mode (create/link/list, cross-agency 403);
 *   - the audit log (login IP, patient view, admin filters);
 *   - vm renders (Subscribe: BAA section + referral card; Audit Log:
 *     admin filter bar; Test Passes: NPI tag + verify + unlock).
 *
 * Run with: node test/pass21-antifraud.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass21-only';
process.env.NODE_ENV = 'test';
process.env.CREDENTIALS_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');
// No GEMINI_API_KEY here on purpose: nothing in this pass calls the
// agent, and the test must never touch the network (NPPES + Stedi
// are both mocked below).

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

const {
  LIVE_STEDI_LOCKED_MESSAGE, FREE_EMAIL_DOMAINS,
  isValidNpi, isBusinessEmail, verifyNpi, __setNppesFetchForTests,
  checkLiveStediUnlocked, GATE_LABELS,
} = require('../src/npi');
const { MIN_LENGTH, strongPasswordError, validateStrongPassword } = require('../src/passwords');
const {
  REFERRAL_CREDIT_CENTS, generateReferralCode, referralLink,
} = require('../src/referrals');
const { TERMS_VERSION, BAA_TEXT } = require('../src/baa');
const { buildPdf } = require('../src/pdf');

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

async function main() {
  // ------------------------------------------------- pure units: NPI + email
  check('npi: a 10-digit NPI is valid; anything else is not',
    isValidNpi('1234567890') === true && isValidNpi('123456789') === false
    && isValidNpi('12345678901') === false && isValidNpi('abcdefghij') === false
    && isValidNpi('') === false && isValidNpi(null) === false);
  check('npi: the lock message is the exact owner wording (NPI + subscription + wallet + BAA)',
    LIVE_STEDI_LOCKED_MESSAGE === 'Live Stedi billing is locked — complete your NPI verification, subscription + wallet top-up, and HIPAA BAA signature to unlock real claim submissions.');
  check('email: gmail/yahoo/hotmail/outlook are free (not business); a clinic domain is business',
    isBusinessEmail('ana@sunriseaba.com') === true
    && isBusinessEmail('ana@gmail.com') === false && isBusinessEmail('ana@yahoo.com') === false
    && isBusinessEmail('ana@hotmail.com') === false && isBusinessEmail('ana@outlook.com') === false
    && isBusinessEmail('ana@aol.com') === false && isBusinessEmail('ana@icloud.com') === false
    && isBusinessEmail('not-an-email') === false);
  check('email: the free-provider list is exactly the 9 named providers',
    FREE_EMAIL_DOMAINS.size === 9 && FREE_EMAIL_DOMAINS.has('gmail.com') && FREE_EMAIL_DOMAINS.has('protonmail.com'));

  const npiOk = await verifyNpi('1234567890');
  check('npi verify: a found NPI returns valid + the clinic name, city, state and taxonomy',
    npiOk.valid === true && npiOk.name === 'Sunrise ABA Therapy'
    && npiOk.city === 'Dallas' && npiOk.state === 'TX' && npiOk.taxonomy === 'Behavior Analyst');
  const npiMissing = await verifyNpi('9999999999');
  check('npi verify: an unknown NPI returns valid:false with a plain reason',
    npiMissing.valid === false && /not found/i.test(npiMissing.reason || ''));
  const npiBad = await verifyNpi('123');
  check('npi verify: a non-10-digit NPI is refused without calling the registry',
    npiBad.valid === false && /10 digits/.test(npiBad.reason || ''));
  const npiDeactivated = await verifyNpi('1112223334');
  check('npi verify: a deactivated NPI is refused (not a live clinic)',
    npiDeactivated.valid === false && /deactivated/i.test(npiDeactivated.reason || ''));

  // ------------------------------------------------- pure units: passwords
  check('password: the minimum is 12 characters',
    MIN_LENGTH === 12);
  check('password: an 11-char password names the length rule',
    strongPasswordError('Abcdef123!x') === 'Password must be at least 12 characters.');
  check('password: a 12-char password without a special char names that rule',
    strongPasswordError('Abcdefgh1234') === 'Password must include at least one special character (for example !, @, #, or %).');
  check('password: missing uppercase / lowercase / number are each named',
    /uppercase/.test(strongPasswordError('abcdefgh123!') || '')
    && /lowercase/.test(strongPasswordError('ABCDEFGH123!') || '')
    && /number/.test(strongPasswordError('Abcdefghijk!') || ''));
  check('password: a 12+ char password with upper + lower + number + special passes',
    strongPasswordError('Abcdefgh123!') === null && strongPasswordError('Zenvy!2026-Secure') === null);
  check('password: the shared validator throws a 400 naming the rule (never a generic "weak password")',
    (() => {
      try { validateStrongPassword('short'); return false; }
      catch (err) { return err.status === 400 && /12 characters/.test(err.message) && !/weak/i.test(err.message); }
    })());

  // ------------------------------------------------- pure units: referral + BAA
  check('referral: the credit is $50 (5000 cents) — never the old $250 idea',
    REFERRAL_CREDIT_CENTS === 5000);
  check('referral: generated codes are 8 chars, uppercase, URL-safe (no look-alikes)',
    (() => {
      const codes = new Set(Array.from({ length: 20 }, () => generateReferralCode()));
      return codes.size === 20 && [...codes].every((c) => /^[A-HJ-NP-Z2-9]{8}$/.test(c));
    })());
  check('referral: the link points at the marketing site with ?ref=',
    referralLink('ABC12345') === 'https://zenvydigitals.online/?ref=ABC12345');
  check('baa: terms version is v1 and the text carries the three load-bearing sentences',
    TERMS_VERSION === 'v1'
    && /solely legally responsible for the accuracy of (its|their) medical claims/i.test(BAA_TEXT)
    && /consumed claim credits are non-refundable/i.test(BAA_TEXT)
    && /Zenvy Digitals is the software provider, not the billing provider of record/i.test(BAA_TEXT));
  check('baa: the BAA-TERMS.md file carries the same three sentences (single source of truth, kept in sync)',
    (() => {
      const md = fs.readFileSync(path.join(__dirname, '..', 'BAA-TERMS.md'), 'utf8');
      return /solely legally responsible for the accuracy of (its|their) medical claims/i.test(md)
        && /consumed claim credits are non-refundable/i.test(md)
        && /Zenvy Digitals is the software provider, not the billing provider of record/i.test(md);
    })());
  check('baa: the unlock gates are named (npi / paid / wallet / baa)',
    GATE_LABELS.npi && GATE_LABELS.paid && GATE_LABELS.wallet && GATE_LABELS.baa);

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

  // --- migration 032 ------------------------------------------------------
  const tables032 = (await q(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
  )).rows.map((r) => r.table_name);
  check('migration 032: baa_signatures, clinic_referrals and agencies tables exist',
    tables032.includes('baa_signatures') && tables032.includes('clinic_referrals') && tables032.includes('agencies'));
  check('migration 032: the referral table is clinic_referrals (NOT referrals — that name is already the patient-referral table)',
    tables032.includes('referrals') && tables032.includes('clinic_referrals'));
  const clinicCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'clinics'`
  )).rows.map((r) => r.column_name);
  check('migration 032: clinics carries npi, npi_verified, npi_verified_at, business_email, agency_id, baa_signed_at, live_stedi_unlocked, referral_code',
    ['npi', 'npi_verified', 'npi_verified_at', 'business_email', 'agency_id', 'baa_signed_at', 'live_stedi_unlocked', 'referral_code'].every((c) => clinicCols.includes(c)));
  const reqCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'test_pass_requests'`
  )).rows.map((r) => r.column_name);
  check('migration 032: test_pass_requests carries npi, business_email, npi_verification_status',
    ['npi', 'business_email', 'npi_verification_status'].every((c) => reqCols.includes(c)));
  const auditCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'audit_log'`
  )).rows.map((r) => r.column_name);
  check('migration 032: audit_log carries ip_address (it did not exist in this branch before)',
    auditCols.includes('ip_address'));
  const mig032 = fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '032_antifraud.sql'), 'utf8');
  check('migration 032: users may carry the agency role (the CHECK was widened — asserted on the DDL text; a live agency user is created and verified in the agency section below)',
    /CHECK \(role IN \('owner', 'biller', 'viewer', 'clinic', 'agency'\)\)/.test(mig032));
  check('migration 032: audit_log actor_role CHECK was widened to include agency too',
    /CHECK \(actor_role IN \('owner', 'biller', 'viewer', 'clinic', 'agency'\)\)/.test(mig032));

  // --- migration 033 (trigger DDL, read from the file) ---------------------
  const triggerSql = fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '033_audit_log_immutable.sql'), 'utf8');
  check('migration 033: the append-only trigger file is REAL-POSTGRES-ONLY and carries CREATE TRIGGER + audit_log + RAISE EXCEPTION',
    triggerSql.includes('REAL-POSTGRES-ONLY') && triggerSql.includes('CREATE TRIGGER')
    && triggerSql.includes('audit_log') && triggerSql.includes('RAISE EXCEPTION')
    && /BEFORE UPDATE/.test(triggerSql) && /BEFORE DELETE/.test(triggerSql));
  check('audit: the app never issues UPDATE or DELETE on audit_log (the trigger is the backstop, the code is the first line)',
    (() => {
      const srcDir = path.join(__dirname, '..', 'src');
      const files = fs.readdirSync(srcDir, { recursive: true }).filter((f) => String(f).endsWith('.js'));
      const hits = [];
      for (const f of files) {
        const src = fs.readFileSync(path.join(srcDir, f), 'utf8');
        if (/UPDATE\s+audit_log/i.test(src) || /DELETE\s+FROM\s+audit_log/i.test(src)) hits.push(String(f));
      }
      return hits.length === 0;
    })());

  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function req(method, p, body, useCookie, headers) {
    const h = { 'Content-Type': 'application/json', ...(headers || {}) };
    if (useCookie) h.Cookie = useCookie;
    const r = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const setCookie = r.headers.get('set-cookie');
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  // The public request + signup endpoints share a 5/hour per-IP limiter —
  // a fresh IP per public call (same pattern as pass18).
  const ip = (n) => ({ 'X-Forwarded-For': `10.0.0.${n}` });

  // --- setup: owner + paid clinic + patient --------------------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('setup: bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;
  r = await req('POST', '/api/clinics', { name: 'Sunrise ABA Therapy', address_line1: '123 Test Ave', city: 'Dallas', state: 'TX', zip: '75201', phone: '2145550100' }, ownerCookie);
  check('setup: clinic created', r.status === 201);
  const clinicId = r.json.clinic.id;
  await q(
    `UPDATE clinics SET subscription_status = 'active', access_status = 'paid',
       baa_signed = true, contact_email = 'ana@sunriseaba.com' WHERE id = $1`,
    [clinicId]
  );
  r = await req('POST', `/api/clinics/${clinicId}/patients`, { initials: 'L.M.', payer: 'BCBS', member_id: 'M-1001' }, ownerCookie);
  check('setup: patient created', r.status === 201);
  const patientId = r.json.patient.id;

  // The referral_credit wallet type needs a real wallet (created above
  // by the setup clinic) — tested here, after the clinic exists.
  const walletForCheck = (await q(
    `INSERT INTO claim_wallets (clinic_id, balance_cents) VALUES ($1, 0)
     ON CONFLICT (clinic_id) DO NOTHING RETURNING id`,
    [clinicId]
  )).rows[0] || (await q('SELECT id FROM claim_wallets WHERE clinic_id = $1', [clinicId])).rows[0];
  check('migration 032: wallet_transactions accepts the referral_credit type',
    (await q(
      `INSERT INTO wallet_transactions (wallet_id, type, status, amount_cents, balance_after_cents, description)
       VALUES ($1, 'referral_credit', 'completed', 5000, 5000, 'test') RETURNING id`,
      [walletForCheck.id]
    )).rows.length === 1);
  await q('DELETE FROM wallet_transactions WHERE wallet_id = $1', [walletForCheck.id]);

  // --- test-pass request: NPI + business email ------------------------------
  r = await req('POST', '/api/public/test-pass-request', {
    clinicName: 'No NPI Clinic', doctorName: 'Dr. No', email: 'nonpi@clinic.com', phone: '2145550100', preferredDurationHours: 24,
  }, null, ip(11));
  check('test-pass request without an NPI: 400 (NPI is mandatory)',
    r.status === 400 && /NPI/i.test(r.json.error || ''));
  r = await req('POST', '/api/public/test-pass-request', {
    clinicName: 'Short NPI Clinic', doctorName: 'Dr. Short', email: 'short@clinic.com', phone: '2145550100', npi: '12345', businessEmail: 'short@clinic.com', preferredDurationHours: 24,
  }, null, ip(12));
  check('test-pass request with a non-10-digit NPI: 400',
    r.status === 400 && /10-digit/.test(r.json.error || ''));
  r = await req('POST', '/api/public/test-pass-request', {
    clinicName: 'Fake NPI Clinic', doctorName: 'Dr. Fake', email: 'fake@clinic.com', phone: '2145550100', npi: '9999999999', businessEmail: 'fake@clinic.com', preferredDurationHours: 24,
  }, null, ip(13));
  check('test-pass request with an NPI the registry does not know: 400 (fail closed)',
    r.status === 400 && /not found/i.test(r.json.error || ''));
  r = await req('POST', '/api/public/test-pass-request', {
    clinicName: 'Deactivated Clinic', doctorName: 'Dr. Old', email: 'old@clinic.com', phone: '2145550100', npi: '1112223334', businessEmail: 'old@clinic.com', preferredDurationHours: 24,
  }, null, ip(14));
  check('test-pass request with a deactivated NPI: 400',
    r.status === 400 && /deactivated/i.test(r.json.error || ''));
  r = await req('POST', '/api/public/test-pass-request', {
    clinicName: 'Real Clinic', doctorName: 'Dr. Real', email: 'ana@sunriseaba.com', phone: '2145550100', npi: '1234567890', businessEmail: 'ana@sunriseaba.com', preferredDurationHours: 72,
  }, null, ip(15));
  check('test-pass request with a verified NPI + work email: 201, status verified',
    r.status === 201 && r.json.npiVerified === true && r.json.npiVerificationStatus === 'verified');
  const realRequestId = r.json.requestId;
  const realReq = (await q('SELECT * FROM test_pass_requests WHERE id = $1', [realRequestId])).rows[0];
  check('test-pass request: the NPI + business email + verified status are stored',
    realReq.npi === '1234567890' && realReq.business_email === 'ana@sunriseaba.com' && realReq.npi_verification_status === 'verified');
  r = await req('POST', '/api/public/test-pass-request', {
    clinicName: 'Gmail Clinic', doctorName: 'Dr. Gmail', email: 'dr@gmail.com', phone: '2145550100', npi: '1234567890', businessEmail: 'dr@gmail.com', preferredDurationHours: 24,
  }, null, ip(16));
  check('test-pass request with a verified NPI but a free (gmail) email: 201, flagged manual_review (not refused)',
    r.status === 201 && r.json.npiVerificationStatus === 'manual_review');
  const gmailReq = (await q('SELECT * FROM test_pass_requests ORDER BY id DESC LIMIT 1')).rows[0];
  check('test-pass request: the gmail request is stored as manual_review for the Super Admin',
    gmailReq.npi_verification_status === 'manual_review' && gmailReq.business_email === 'dr@gmail.com');
  r = await req('POST', '/api/public/test-pass-request', {
    clinicName: 'Bot Clinic', doctorName: 'Dr. Bot', email: 'bot@clinic.com', phone: '2145550100', npi: '1234567890', businessEmail: 'bot@clinic.com', preferredDurationHours: 24, website: 'http://spam.example',
  }, null, ip(17));
  check('test-pass request with the honeypot filled: 400 (and the error never names the honeypot)',
    r.status === 400 && !/honeypot/i.test(r.json.error || ''));

  // --- strong passwords on the three user-facing routes ---------------------
  r = await req('POST', '/api/public/start-signup', {
    clinicName: 'Weak Pass Clinic', name: 'Weak', email: 'weak@clinic.com', password: 'short1!',
  }, null, ip(18));
  check('public signup with an 11-char password: 400 naming the 12-character rule',
    r.status === 400 && /12 characters/.test(r.json.error || ''));
  r = await req('POST', '/api/public/start-signup', {
    clinicName: 'Weak Pass Clinic', name: 'Weak', email: 'weak@clinic.com', password: 'Abcdefgh1234',
  }, null, ip(19));
  check('public signup with a 12-char password and no special char: 400 naming that rule',
    r.status === 400 && /special character/.test(r.json.error || ''));
  r = await req('POST', '/api/public/start-signup', {
    clinicName: 'Weak Pass Clinic', name: 'Weak', email: 'weak@clinic.com', password: 'Abcdefgh123!', website: 'http://spam.example',
  }, null, ip(20));
  check('public signup with the honeypot filled: 400 (never names the honeypot)',
    r.status === 400 && !/honeypot/i.test(r.json.error || ''));
  r = await req('POST', '/api/public/start-signup', {
    clinicName: 'Strong Pass Clinic', name: 'Strong', email: 'strong@clinic.com', password: 'Zenvy!2026-Secure',
  }, null, ip(21));
  check('public signup with a strong password: 201 (account created)',
    r.status === 201 && r.json.needsVerification === true);
  r = await req('POST', '/api/auth/change-password', { currentPassword: 'password123', newPassword: 'weak' }, ownerCookie);
  check('change-password with a weak new password: 400 naming the rule',
    r.status === 400 && /12 characters/.test(r.json.error || ''));
  r = await req('POST', '/api/public/reset-password', { email: 'owner@zenvydigitals.online', code: '000000', newPassword: 'weak' });
  check('reset-password with a weak new password: 400 naming the rule (before the code is even checked)',
    r.status === 400 && /12 characters/.test(r.json.error || ''));

  // --- BAA signing -----------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicId}/baa`, undefined, ownerCookie);
  check('GET /baa before signing: signed=false, the v1 text is returned',
    r.status === 200 && r.json.signed === false && r.json.termsVersion === 'v1'
    && /solely legally responsible/i.test(r.json.text || ''));
  r = await req('POST', `/api/clinics/${clinicId}/baa-sign`, { signedByName: '', signedByEmail: 'ana@sunriseaba.com', signature: 'Ana' }, ownerCookie);
  check('BAA sign without a signer name: 400',
    r.status === 400 && /name/i.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicId}/baa-sign`, { signedByName: 'Ana', signedByEmail: 'not-an-email', signature: 'Ana' }, ownerCookie);
  check('BAA sign with a bad signer email: 400',
    r.status === 400 && /email/i.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicId}/baa-sign`, {
    signedByName: 'Ana Smith', signedByTitle: 'Owner', signedByEmail: 'ana@sunriseaba.com', signature: 'Ana Smith',
  }, ownerCookie);
  check('BAA sign: 201, the signature is stored with a PDF URL + terms v1',
    r.status === 201 && r.json.signature.signed_by_name === 'Ana Smith'
    && r.json.signature.terms_version === 'v1' && r.json.pdfUrl === `/api/clinics/${clinicId}/baa.pdf`);
  const baaRow = (await q('SELECT * FROM baa_signatures WHERE clinic_id = $1', [clinicId])).rows[0];
  check('BAA sign: the row carries the timestamp + the request IP',
    baaRow.signed_at !== null && baaRow.ip_address !== null && baaRow.ip_address !== '');
  const clinicAfterBaa = (await q('SELECT baa_signed, baa_signed_at FROM clinics WHERE id = $1', [clinicId])).rows[0];
  check('BAA sign: the clinic is marked baa_signed with a timestamp (the old requireBaa gate now passes)',
    clinicAfterBaa.baa_signed === true && clinicAfterBaa.baa_signed_at !== null);
  r = await req('GET', `/api/clinics/${clinicId}/baa`, undefined, ownerCookie);
  check('GET /baa after signing: signed=true, "BAA signed on" data present',
    r.status === 200 && r.json.signed === true && r.json.signature.signed_by_name === 'Ana Smith');
  const pdfRes = await fetch(`${base}/api/clinics/${clinicId}/baa.pdf`, { headers: { Cookie: ownerCookie } });
  const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
  check('GET /baa.pdf: 200 + a real PDF (the signed agreement, downloadable)',
    pdfRes.status === 200 && /application\/pdf/.test(pdfRes.headers.get('content-type') || '')
    && pdfBuf.slice(0, 8).toString('ascii') === '%PDF-1.4');

  // --- live-Stedi lock ---------------------------------------------------------
  // Save Stedi credentials (sandbox first) — the same endpoint the
  // Pass 17 test uses.
  const stedi = require('../src/stedi');
  const stediCalls = [];
  stedi.__setFetchForTests(async (url, opts = {}) => {
    stediCalls.push({ url: String(url), method: opts.method || 'GET' });
    return {
      ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify({
        claimReference: { correlationId: 'corr-test-1', patientControlNumber: '1', payerID: '62308' },
        controlNumber: '000000001', editStatus: 'ACCEPTED', errors: [], warnings: [], status: 'accepted',
        tradingPartnerServiceId: '62308', x12: null,
      }),
    };
  });
  const callsTo = (frag) => stediCalls.filter((c) => c.url.includes(frag));
  const PROVIDER = { npi: '1234567890', taxId: '123456789', taxonomy: '103K00000X', diagnosis: 'F84.0' };
  r = await req('POST', `/api/clinics/${clinicId}/connections/stedi/credentials`,
    { fields: { api_key: 'test-key-12345678', environment: 'sandbox' } }, ownerCookie);
  check('setup: Stedi sandbox credentials saved', r.status === 200 || r.status === 201);
  // The clinic is paid + BAA signed, but live_stedi_unlocked is still
  // false (the default) — a sandbox submit must still go through.
  stediCalls.length = 0;
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [999999], payerId: '62308', ...PROVIDER }, ownerCookie);
  check('live-Stedi lock: a SANDBOX submit from a locked clinic is NOT refused with the lock (it reaches the claim lookup — 404, not 402)',
    r.status === 404 && !/locked/i.test(r.json.error || ''));
  // Switch the same credentials to production: now the lock must fire.
  r = await req('POST', `/api/clinics/${clinicId}/connections/stedi/credentials`,
    { fields: { api_key: 'test-key-12345678', environment: 'production' } }, ownerCookie);
  check('setup: Stedi credentials switched to production', r.status === 200 || r.status === 201);
  stediCalls.length = 0;
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [999999], payerId: '62308', ...PROVIDER }, ownerCookie);
  check('live-Stedi lock: a PRODUCTION submit from a locked clinic is refused with the exact 402 lock message',
    r.status === 402 && r.json.error === LIVE_STEDI_LOCKED_MESSAGE);
  check('live-Stedi lock: Stedi is NOT called for a locked production submit',
    callsTo('/raw-x12-submission').length === 0);

  // --- admin verify-npi + unlock --------------------------------------------
  r = await req('POST', `/api/admin/test-pass-requests/${gmailReq.id}/verify-npi`, { status: 'verified' }, ownerCookie);
  check('admin verify-npi: a manual_review request can be marked verified by the Super Admin',
    r.status === 200 && r.json.request.npi_verification_status === 'verified');
  r = await req('POST', `/api/admin/test-pass-requests/${realRequestId}/verify-npi`, { status: 'bogus' }, ownerCookie);
  check('admin verify-npi: a bad status is refused (400)',
    r.status === 400);
  // The unlock gates for the main clinic: NPI is NOT verified yet, so
  // the unlock must name the missing gates instead of unlocking.
  r = await req('POST', `/api/admin/clinics/${clinicId}/unlock-live-stedi`, {}, ownerCookie);
  check('admin unlock: a clinic with an unverified NPI is refused with the missing gates named',
    r.status === 409 && /NPI/i.test(r.json.error || ''));
  // Verify the NPI on the clinic, top up the wallet, then unlock.
  await q(`UPDATE clinics SET npi_verified = TRUE, npi_verified_at = now(), npi = '1234567890', business_email = 'ana@sunriseaba.com' WHERE id = $1`, [clinicId]);
  await q(`UPDATE claim_wallets SET balance_cents = 5000 WHERE clinic_id = $1`, [clinicId]);
  r = await req('POST', `/api/admin/clinics/${clinicId}/unlock-live-stedi`, {}, ownerCookie);
  check('admin unlock: with NPI verified + paid + wallet topped up + BAA signed, the clinic unlocks',
    r.status === 200 && r.json.clinic.live_stedi_unlocked === true);
  stediCalls.length = 0;
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [999999], payerId: '62308', ...PROVIDER }, ownerCookie);
  check('live-Stedi lock: after unlocking, a production submit reaches the claim lookup (404, not 402) — the lock is gone',
    r.status === 404 && !/locked/i.test(r.json.error || ''));
  // Back to sandbox for the rest of the suite (the unlock stays).
  await req('POST', `/api/clinics/${clinicId}/connections/stedi/credentials`,
    { fields: { api_key: 'test-key-12345678', environment: 'sandbox' } }, ownerCookie);

  // --- referral flow -----------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicId}/referral`, undefined, ownerCookie);
  check('referral: GET /referral returns the clinic code + link + $50 credit',
    r.status === 200 && r.json.referral.code && r.json.referral.link === referralLink(r.json.referral.code)
    && r.json.referral.creditCents === 5000);
  const referrerCode = r.json.referral.code;
  r = await req('POST', '/api/public/start-signup', {
    clinicName: 'Referred ABA Clinic', name: 'Ref', email: 'ref@clinic.com', password: 'Zenvy!2026-Secure', referralCode: referrerCode,
  }, null, ip(22));
  check('referral: a signup carrying the referral code is created (201)',
    r.status === 201 && r.json.clinic && r.json.clinic.id);
  const referredClinicId = r.json.clinic.id;
  const referralRow = (await q('SELECT * FROM clinic_referrals WHERE referred_clinic_id = $1', [referredClinicId])).rows[0];
  check('referral: the signup creates a pending referral (referrer, code, $50 credit amount)',
    referralRow && referralRow.referrer_clinic_id === clinicId && referralRow.referral_code === referrerCode
    && referralRow.status === 'pending' && referralRow.credit_amount_cents === 5000);
  const walletBefore = (await q('SELECT balance_cents FROM claim_wallets WHERE clinic_id = $1', [clinicId])).rows[0];
  r = await req('POST', `/api/admin/clinics/${referredClinicId}/activate-paid`, {}, ownerCookie);
  check('referral: activating the referred clinic paid reports the credit',
    r.status === 200 && r.json.referralCredited === true);
  const referralAfter = (await q('SELECT * FROM clinic_referrals WHERE id = $1', [referralRow.id])).rows[0];
  const walletAfter = (await q('SELECT balance_cents FROM claim_wallets WHERE clinic_id = $1', [clinicId])).rows[0];
  check('referral: the referred clinic paid → the referral is credited and the referrer wallet gains exactly $50',
    referralAfter.status === 'credited' && referralAfter.credited_at !== null
    && (Number(walletAfter.balance_cents) - Number(walletBefore.balance_cents)) === 5000);
  const walletTx = (await q(
    `SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'referral_credit' ORDER BY created_at DESC LIMIT 1`,
    [walletForCheck.id]
  )).rows[0];
  check('referral: the $50 is recorded as a referral_credit wallet transaction',
    walletTx && walletTx.amount_cents === 5000 && walletTx.status === 'completed');
  r = await req('POST', `/api/admin/clinics/${referredClinicId}/activate-paid`, {}, ownerCookie);
  const walletAfterSecond = (await q('SELECT balance_cents FROM claim_wallets WHERE clinic_id = $1', [clinicId])).rows[0];
  check('referral: a second activation never credits twice (idempotent)',
    r.status === 200 && Number(walletAfterSecond.balance_cents) === Number(walletAfter.balance_cents));
  r = await req('GET', `/api/clinics/${clinicId}/referral`, undefined, ownerCookie);
  check('referral: GET /referral now shows $50 earned and 1 credited clinic',
    r.status === 200 && r.json.referral.earnedCents === 5000 && r.json.referral.creditedCount === 1);

  // --- agency mode -------------------------------------------------------------
  r = await req('POST', '/api/auth/register', { name: 'Agency Owner', email: 'agency@billingco.com', password: 'password123', role: 'agency' }, ownerCookie);
  check('agency: an agency-role user can be created (role agency, no single clinic)',
    r.status === 201 && r.json.user.role === 'agency' && r.json.user.clinic_id === null);
  const agencyUserId = r.json.user.id;
  r = await req('POST', '/api/auth/login', { email: 'agency@billingco.com', password: 'password123' });
  check('agency: the agency user can sign in', r.status === 200 && !!r.setCookie);
  const agencyCookie = r.setCookie;
  r = await req('POST', '/api/agencies', { name: 'ABA Billing Co.' }, agencyCookie);
  check('agency: the agency user creates an agency (they become its owner)',
    r.status === 201 && r.json.agency.name === 'ABA Billing Co.' && r.json.agency.owner_user_id === agencyUserId);
  const agencyId = r.json.agency.id;
  // A clinic with a clinic-scoped owner — the referred clinic (activated
  // paid above, so its patients route is reachable) — links to the agency.
  const agencyClinicId = referredClinicId;
  r = await req('POST', `/api/agencies/${agencyId}/clinics/${agencyClinicId}/link`, {}, agencyCookie);
  check('agency: a clinic with an owner account links to the agency',
    r.status === 200 && r.json.clinic.agency_id === agencyId);
  r = await req('GET', `/api/agencies/${agencyId}/clinics`, undefined, agencyCookie);
  check('agency: the agency user lists their own agency clinics',
    r.status === 200 && r.json.clinics.length === 1 && r.json.clinics[0].id === agencyClinicId);
  r = await req('GET', '/api/clinics', undefined, agencyCookie);
  check('agency: GET /api/clinics (the switcher list) returns only the agency clinics for an agency user',
    r.status === 200 && r.json.clinics.length === 1 && r.json.clinics[0].id === agencyClinicId);
  // A second agency + clinic: the first agency user must NOT reach it.
  r = await req('POST', '/api/auth/register', { name: 'Other Agency', email: 'other@billingco.com', password: 'password123', role: 'agency' }, ownerCookie);
  const otherAgencyUserId = r.json.user.id;
  r = await req('POST', '/api/auth/login', { email: 'other@billingco.com', password: 'password123' });
  const otherAgencyCookie = r.setCookie;
  r = await req('POST', '/api/agencies', { name: 'Other Billing Co.' }, otherAgencyCookie);
  const otherAgencyId = r.json.agency.id;
  r = await req('POST', '/api/public/start-signup', {
    clinicName: 'Other Agency Clinic', name: 'Other', email: 'otherclinic@clinic.com', password: 'Zenvy!2026-Secure',
  }, null, ip(23));
  const otherClinicId = r.json.clinic.id;
  r = await req('POST', `/api/agencies/${otherAgencyId}/clinics/${otherClinicId}/link`, {}, otherAgencyCookie);
  check('agency: the second agency links its own clinic', r.status === 200);
  r = await req('GET', `/api/agencies/${otherAgencyId}/clinics`, undefined, agencyCookie);
  check('agency: an agency user CANNOT list another agency clinics (403)',
    r.status === 403);
  r = await req('GET', `/api/clinics/${otherClinicId}/patients`, undefined, agencyCookie);
  check('agency: an agency user CANNOT read another agency clinic data (403 — data stays isolated per clinic_id)',
    r.status === 403);
  r = await req('GET', `/api/clinics/${agencyClinicId}/patients`, undefined, agencyCookie);
  check('agency: an agency user CAN read their own agency clinic data (200)',
    r.status === 200);

  // --- audit log ---------------------------------------------------------------
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('audit: a fresh login succeeds', r.status === 200 && !!r.setCookie);
  const freshOwnerCookie = r.setCookie;
  const loginAudit = (await q(
    `SELECT * FROM audit_log WHERE action = 'login' ORDER BY created_at DESC LIMIT 1`
  )).rows[0];
  check('audit: the login is recorded WITH an IP address',
    loginAudit && loginAudit.ip_address !== null && loginAudit.ip_address !== '');
  r = await req('GET', `/api/clinics/${clinicId}/patients/${patientId}`, undefined, freshOwnerCookie);
  check('audit: opening a patient record succeeds', r.status === 200);
  const viewAudit = (await q(
    `SELECT * FROM audit_log WHERE action = 'view' AND entity = 'patient' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [patientId]
  )).rows[0];
  check('audit: opening a patient record is audited (patient record access)',
    viewAudit && viewAudit.clinic_id === clinicId);
  r = await req('GET', '/api/admin/audit-log', undefined, freshOwnerCookie);
  check('audit: the Super Admin all-clinics endpoint lists entries (200)',
    r.status === 200 && Array.isArray(r.json.audit) && r.json.total >= 1);
  r = await req('GET', '/api/admin/audit-log?action=login', undefined, freshOwnerCookie);
  check('audit: the action filter returns only login entries',
    r.status === 200 && r.json.audit.length >= 1 && r.json.audit.every((a) => a.action === 'login'));
  r = await req('GET', `/api/admin/audit-log?clinicId=${clinicId}`, undefined, freshOwnerCookie);
  check('audit: the clinic filter returns only that clinic entries',
    r.status === 200 && r.json.audit.length >= 1 && r.json.audit.every((a) => a.clinic_id === clinicId || a.clinic_id === null));
  r = await req('GET', '/api/admin/audit-log?q=stedi-submit', undefined, freshOwnerCookie);
  check('audit: the text search finds entries by action',
    r.status === 200 && r.json.audit.every((a) => /stedi-submit/i.test(`${a.action} ${a.entity} ${a.actor_name}`)));
  // A clinic user must NOT reach the admin audit endpoint. (The referred
  // clinic's user is unverified at signup, so the test verifies them
  // directly — the same state a real verified clinic user has.)
  await q(`UPDATE users SET email_verified = TRUE WHERE email = 'ref@clinic.com'`);
  const clinicCookie = await (async () => {
    const login = await req('POST', '/api/auth/login', { email: 'ref@clinic.com', password: 'Zenvy!2026-Secure' });
    return login.setCookie;
  })();
  r = await req('GET', '/api/admin/audit-log', undefined, clinicCookie);
  check('audit: a clinic user is refused the admin audit endpoint (403 — only the platform owner sees all clinics)',
    r.status === 403);

  // ------------------------------------------------- vm render checks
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
      if (u.includes('/api/clinics/1/subscription')) return { ok: true, subscription: { status: 'active', priceMonthly: 500, planName: 'Core Clinic', plan: 'core', autoRenew: true, paymentMethodLast4: '4242' } };
      if (u.includes('/api/config')) return { ok: true, paddle: { configured: false, clientToken: null } };
      if (u.includes('/api/clinics/1/wallet')) return { ok: true, wallet: { balanceCents: 5000, lowBalance: false, plan: 'core', planName: 'Core Clinic', monthlyPriceCents: 50000, annualPriceCents: 500000, billingPeriod: 'monthly', overageRateCents: 45, usedClaims: 10, includedClaims: 1000, remainingClaims: 990, pendingPlan: null, billingMode: 'wallet', autoReloadEnabled: false, autoReloadAmountCents: 5000, plans: [], recentTransactions: [] } };
      if (u.includes('/api/clinics/1/baa')) return { ok: true, signed: false, baaSigned: false, termsVersion: 'v1', text: BAA_TEXT };
      if (u.includes('/api/clinics/1/referral')) return { ok: true, referral: { code: 'ABC12345', link: referralLink('ABC12345'), creditCents: 5000, earnedCents: 0, creditedCount: 0, pendingCount: 0, recent: [] } };
      if (u.includes('/api/admin/audit-log')) return { ok: true, audit: [{ id: 1, actor_name: 'Zenvy Owner', actor_role: 'owner', clinic_id: 1, entity: 'user', entity_id: 1, action: 'login', detail: {}, ip_address: '127.0.0.1', created_at: '2026-12-05T07:00:00.000Z' }], total: 1, limit: 200, offset: 0 };
      if (u.includes('/api/admin/test-pass-requests')) return { ok: true, requests: [{ id: 7, clinic_name: 'Gmail Clinic', doctor_name: 'Dr. Gmail', email: 'dr@gmail.com', phone: '2145550100', npi: '1234567890', business_email: 'dr@gmail.com', npi_verification_status: 'manual_review', preferred_duration_hours: 24, status: 'pending', created_at: '2026-12-05T07:00:00.000Z' }], counts: { pending: 1, approved: 0, rejected: 0 } };
      if (u.includes('/api/admin/clinics/overview')) return { ok: true, active: [], expired: [], paid: [{ id: 1, name: 'Sunrise ABA Therapy', contact_email: 'ana@sunriseaba.com', live_stedi_unlocked: false }], counts: { pendingRequests: 1, activeTestPass: 0, expired: 0, paid: 1 } };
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
  const combined = appJs + '\n;globalThis.__test = { renderSubscribe, renderAudit, renderTestPasses, state, esc };';
  vm.runInContext(combined, sandbox, { filename: 'pass21-vm-bundle.js' });
  check('vm: frontend app.js loads without throwing', true);
  const T = sandbox.__test;
  T.state.user = { id: 1, name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', role: 'owner', clinic_id: null };
  T.state.clinicId = 1;
  T.state.clinics = [{ id: 1, name: 'Sunrise ABA Therapy', city: 'Dallas', state: 'TX', baa_signed: false }];
  T.state.branding = {};
  T.state.cache = {};

  let html = await T.renderSubscribe();
  check('vm: Subscribe tab shows the BAA signing section (full text + Sign button) when unsigned',
    html.includes('Sign the HIPAA BAA') && html.includes('data-action="baa-sign"') && html.includes('solely legally responsible'));
  check('vm: Subscribe tab shows the "Refer & Earn $50" card with the referral link + Copy button',
    html.includes('Refer &amp; Earn $50') && html.includes('https://zenvydigitals.online/?ref=ABC12345')
    && html.includes('data-action="copy-referral-link"'));

  html = await T.renderAudit();
  check('vm: Audit Log tab (platform owner) shows the filter bar (search / action / clinic / dates) + the append-only pill',
    html.includes('id="auditQ"') && html.includes('data-action="audit-search"') && html.includes('append-only')
    && html.includes('127.0.0.1'));

  html = await T.renderTestPasses();
  check('vm: Test Passes tab shows the NPI column + the "Free email — manual review" tag + the Mark NPI verified button',
    html.includes('NPI') && html.includes('1234567890') && html.includes('Free email — manual review')
    && html.includes('data-action="tp-verify-npi"'));
  check('vm: Test Passes tab shows the paid clinic with a Locked pill + the Unlock live Stedi button',
    html.includes('Unlock live Stedi') && html.includes('data-action="tp-unlock-live"') && html.includes('Locked'));

  server.close();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
