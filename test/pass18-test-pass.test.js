'use strict';

/**
 * Pass 18 — 1-to-3-Day Test Pass tests.
 *
 * The owner's strict rule: NO standard free trials (no 7/14/30-day).
 * The ONLY trial-like access is a 1-day (24h) or 3-day (72h) Test Pass,
 * granted by the Super Admin (platform owner). Once it expires the
 * account auto-locks: writes are refused (402 + the upgrade message),
 * reads of the clinic's own data stay available. The words "Free Trial"
 * never appear in any Test Pass copy — it is always a "Test Pass" /
 * "Test Access".
 *
 * Covers:
 *   - migration 029: the test_pass_* columns on clinics + the
 *     test_pass_requests table exist;
 *   - src/test-pass.js helpers: testPassState (paid / live pass /
 *     expired / none / legacy trial backfill), isValidDuration (24/72
 *     only), formatTestPassRemaining, isTestPassExpired, grantTestPass,
 *     activatePaid, sweepExpiredTestPasses;
 *   - POST /api/public/test-pass-request: validation (bad email, bad
 *     duration, missing fields rejected) + a valid request stores a
 *     pending row;
 *   - admin routes (platform owner only): list requests, approve
 *     (creates the clinic + a 24h/72h pass), a second approve of the
 *     same request is 409, a second request for the same email reuses
 *     the same clinic (no duplicate), reject (+ 409 on a second
 *     reject), (re)grant/extend for an existing clinic, activate-paid
 *     clears the expiry, overview counts; a clinic user gets 403 on
 *     every admin route;
 *   - signup reuses an approved Test Pass clinic (no duplicate clinic)
 *     and the signup note names the live pass + its expiry date;
 *   - auto-lock gate: a write (POST /claims) while the pass is live
 *     succeeds; once the expiry has passed the same write is 402 with
 *     the exact upgrade message, while a read (GET /claims) still
 *     works; the daily sweep (runDailySweep) flips expired passes to
 *     'expired';
 *   - frontend (vm): the countdown banner renders with the right
 *     hours (47 Hours 12 Minutes / 32 Minutes), turns urgent under
 *     6 hours, shows the upgrade prompt when expired, shows nothing
 *     for a paid clinic or a clinic that never had a pass, and never
 *     says "Free Trial"; the Test Passes tab renders (Approve 24h /
 *     Approve 72h / Reject, Extend, Activate paid) and is hidden for
 *     non-platform-owners (visibleTabs).
 *
 * Run with: node test/pass18-test-pass.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass18-only';
process.env.NODE_ENV = 'test';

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
  TEST_PASS_DURATIONS,
  TEST_PASS_EXPIRED_MESSAGE,
  isValidDuration,
  testPassState,
  testPassHoursRemaining,
  formatTestPassRemaining,
  isTestPassExpired,
  grantTestPass,
  activatePaid,
  sweepExpiredTestPasses,
} = require('../src/test-pass');

async function main() {
  // ------------------------------------------------- helpers (pure units)
  check('durations are exactly 24 and 72 (nothing else, under any circumstances)',
    JSON.stringify(TEST_PASS_DURATIONS) === '[24,72]');
  check('isValidDuration accepts 24 and 72 only',
    isValidDuration(24) && isValidDuration(72)
    && !isValidDuration(48) && !isValidDuration(7) && !isValidDuration(14)
    && !isValidDuration(30) && !isValidDuration(0) && !isValidDuration('24'));
  check('the expired-pass message names the 1-to-3-day pass + the $500/month plan',
    TEST_PASS_EXPIRED_MESSAGE === 'Your 1-to-3-day test pass has expired — upgrade to the paid $500/month plan to continue using your data.');
  check('the expired-pass message never says "Free Trial"',
    !/free trial/i.test(TEST_PASS_EXPIRED_MESSAGE));

  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  check('testPassState: paying clinic is paid (subscription_status active wins)',
    testPassState({ subscription_status: 'active', access_status: 'test_pass', test_pass_expires_at: iso(now + 3600000) }) === 'paid');
  check('testPassState: live pass with a future expiry is test_pass',
    testPassState({ subscription_status: 'none', access_status: 'test_pass', test_pass_expires_at: iso(now + 3600000) }) === 'test_pass');
  check('testPassState: pass whose expiry has passed is expired',
    testPassState({ subscription_status: 'none', access_status: 'test_pass', test_pass_expires_at: iso(now - 1000) }) === 'expired');
  check('testPassState: a clinic that never had a pass (no expiry) is none, not expired',
    testPassState({ subscription_status: 'none', access_status: 'test_pass', test_pass_expires_at: null }) === 'none'
    && testPassState({ subscription_status: 'none', access_status: null, test_pass_expires_at: null }) === 'none');
  check('testPassState: legacy trial with a future trial_ends_at reads as test_pass (backfill)',
    testPassState({ subscription_status: 'trial', trial_ends_at: '2099-01-01', access_status: null, test_pass_expires_at: null }) === 'test_pass');
  check('testPassState: legacy trial that already ended reads as expired',
    testPassState({ subscription_status: 'trial', trial_ends_at: '2020-01-01', access_status: null, test_pass_expires_at: null }) === 'expired');
  check('testPassHoursRemaining: 47h12m left reads ~47.2 hours',
    (() => { const h = testPassHoursRemaining({ access_status: 'test_pass', test_pass_expires_at: iso(now + (47 * 60 + 12) * 60000) }, now); return h !== null && h > 47.1 && h < 47.3; })());
  check('testPassHoursRemaining: no expiry (or no pass) is null',
    testPassHoursRemaining({ access_status: 'test_pass', test_pass_expires_at: null }, now) === null
    && testPassHoursRemaining({ access_status: 'paid', test_pass_expires_at: iso(now + 3600000) }, now) === null);
  check('formatTestPassRemaining: 47 Hours 12 Minutes Remaining',
    formatTestPassRemaining({ access_status: 'test_pass', test_pass_expires_at: iso(now + (47 * 60 + 12) * 60000) }, now) === '47 Hours 12 Minutes Remaining');
  check('formatTestPassRemaining: 32 Minutes Remaining (under an hour)',
    formatTestPassRemaining({ access_status: 'test_pass', test_pass_expires_at: iso(now + 32 * 60000) }, now) === '32 Minutes Remaining');
  check('formatTestPassRemaining: singular Hour / Minute',
    formatTestPassRemaining({ access_status: 'test_pass', test_pass_expires_at: iso(now + 61 * 60000) }, now) === '1 Hour 1 Minute Remaining');
  check('formatTestPassRemaining: no pass / no expiry is null',
    formatTestPassRemaining({ access_status: 'none', test_pass_expires_at: null }, now) === null);
  check('isTestPassExpired: true only when a pass was granted and ran out',
    isTestPassExpired({ access_status: 'test_pass', test_pass_expires_at: iso(now - 1000) }, now) === true
    && isTestPassExpired({ access_status: 'test_pass', test_pass_expires_at: iso(now + 3600000) }, now) === false
    && isTestPassExpired({ access_status: 'none', test_pass_expires_at: null }, now) === false
    && isTestPassExpired({ access_status: 'paid', test_pass_expires_at: iso(now - 1000) }, now) === false);

  // ------------------------------------------------- route tests (pg-mem)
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

  // --- migration 029 columns exist (information_schema — pg-mem
  // returns no field metadata for a LIMIT 0 select, so the schema
  // catalog is the reliable check here)
  const clinicCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'clinics'`
  )).rows.map((r) => r.column_name);
  check('migration 029: clinics carries access_status + test_pass_started_at/expires_at/duration_hours/granted_by',
    ['access_status', 'test_pass_started_at', 'test_pass_expires_at', 'test_pass_duration_hours', 'test_pass_granted_by'].every((c) => clinicCols.includes(c)));
  const reqCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'test_pass_requests'`
  )).rows.map((r) => r.column_name);
  check('migration 029: test_pass_requests table exists with all columns',
    ['id', 'clinic_name', 'doctor_name', 'email', 'phone', 'preferred_duration_hours', 'status', 'clinic_id', 'created_at', 'decided_at', 'decided_by'].every((c) => reqCols.includes(c)));

  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  // Pass 21: the test-pass request now verifies the NPI live against the
  // NPPES registry. Mock it (a real registry call has no place in a
  // unit test) — 1234567890 is a valid active NPI, anything else is
  // unknown.
  const { __setNppesFetchForTests } = require('../src/npi');
  __setNppesFetchForTests(async () => ({
    ok: true,
    json: async () => ({
      result_count: 1,
      results: [{
        basic: { name: 'Sunrise ABA Therapy', status: 'A' },
        addresses: [{ address_1: '123 Main St', city: 'Dallas', state: 'TX', postal_code: '75201' }],
        taxonomies: [{ desc: 'Behavior Analyst' }],
      }],
    }),
  }));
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
  // a fresh IP per public call (same pattern as pass11).
  const ip = (n) => ({ 'X-Forwarded-For': `10.0.0.${n}` });

  // --- bootstrap: platform owner
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('setup: bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;

  // --- public request: validation ---------------------------------------
  r = await req('POST', '/api/public/test-pass-request',
    { clinicName: 'Sunrise ABA Therapy', doctorName: 'Dr. Ana Ray', email: 'ana@sunriseaba.com', phone: '2145550100', npi: '1234567890', businessEmail: 'ana@sunriseaba.com', preferredDurationHours: 24 },
    null, ip(11));
  check('request: a valid request stores a pending row (201 + requestId)',
    r.status === 201 && r.json.ok === true && Number.isInteger(r.json.requestId));
  const requestId = r.json.requestId;
  r = await req('POST', '/api/public/test-pass-request',
    { clinicName: 'Bad Email Clinic', doctorName: 'Dr. X', email: 'not-an-email', phone: '2145550100', preferredDurationHours: 24 },
    null, ip(12));
  check('request: a bad email is rejected (400)', r.status === 400 && /email/i.test(r.json.error || ''));
  r = await req('POST', '/api/public/test-pass-request',
    { clinicName: 'Bad Duration Clinic', doctorName: 'Dr. X', email: 'ok@example.com', phone: '2145550100', preferredDurationHours: 48 },
    null, ip(13));
  check('request: a 48-hour duration is rejected — only 24 or 72 (400)',
    r.status === 400 && /24|72/.test(r.json.error || ''));
  r = await req('POST', '/api/public/test-pass-request',
    { clinicName: 'No Phone Clinic', doctorName: 'Dr. X', email: 'ok2@example.com', preferredDurationHours: 24 },
    null, ip(14));
  check('request: a missing field (phone) is rejected (400)', r.status === 400);
  r = await req('POST', '/api/public/test-pass-request',
    { clinicName: 'Seven Day Clinic', doctorName: 'Dr. X', email: 'ok3@example.com', phone: '2145550100', preferredDurationHours: 168 },
    null, ip(15));
  check('request: a 7-day (168h) duration is rejected — no standard trial length',
    r.status === 400);

  // --- admin list (owner) ------------------------------------------------
  r = await req('GET', '/api/admin/test-pass-requests', undefined, ownerCookie);
  check('admin list: the pending request is listed (newest first) with counts',
    r.status === 200 && r.json.requests.length === 1 && r.json.requests[0].status === 'pending'
    && r.json.requests[0].email === 'ana@sunriseaba.com' && r.json.counts.pending === 1);

  // --- approve: creates the clinic + a 24h pass --------------------------
  const before = Date.now();
  r = await req('POST', `/api/admin/test-pass-requests/${requestId}/approve`, { durationHours: 24 }, ownerCookie);
  const after = Date.now();
  check('approve: 200, request approved, clinic created with access_status test_pass',
    r.status === 200 && r.json.request.status === 'approved'
    && r.json.clinic.access_status === 'test_pass' && r.json.clinic.name === 'Sunrise ABA Therapy');
  check('approve: the pass expires ~24h from now (not 7/14/30 days)',
    (() => {
      const exp = new Date(r.json.clinic.test_pass_expires_at).getTime();
      return exp > before + 23 * 3600000 && exp < after + 25 * 3600000;
    })());
  check('approve: duration stored as 24, granted_by is the owner',
    r.json.clinic.test_pass_duration_hours === 24 && r.json.clinic.test_pass_granted_by === 1);
  const clinicId = r.json.clinic.id;
  const clinicRow = (await q('SELECT * FROM clinics WHERE id = $1', [clinicId])).rows[0];
  check('approve: the clinic row itself carries the pass (started_at + expires_at + duration)',
    clinicRow.access_status === 'test_pass' && clinicRow.test_pass_duration_hours === 24
    && clinicRow.test_pass_started_at && clinicRow.test_pass_expires_at);
  // The admin approve also leaves a full-ISO expiry on the row (the
  // countdown needs the exact hour/minute — a date-only value would
  // put the expiry at midnight).
  check('approve: the stored expiry is a full datetime (hour/minute kept), not date-only',
    String(clinicRow.test_pass_expires_at).includes('T') || clinicRow.test_pass_expires_at instanceof Date);

  // --- a second approve of the same request is refused --------------------
  r = await req('POST', `/api/admin/test-pass-requests/${requestId}/approve`, { durationHours: 72 }, ownerCookie);
  check('approve again: 409 (already decided — no second pass from one request)',
    r.status === 409 && /already approved/.test(r.json.error || ''));

  // --- a second request for the same email reuses the clinic --------------
  r = await req('POST', '/api/public/test-pass-request',
    { clinicName: 'Sunrise ABA Therapy', doctorName: 'Dr. Ana Ray', email: 'ana@sunriseaba.com', phone: '2145550100', npi: '1234567890', businessEmail: 'ana@sunriseaba.com', preferredDurationHours: 72 },
    null, ip(16));
  check('request: a second request for the same email is accepted', r.status === 201);
  const requestId2 = r.json.requestId;
  r = await req('POST', `/api/admin/test-pass-requests/${requestId2}/approve`, { durationHours: 72 }, ownerCookie);
  check('approve (second request, same email): reuses the same clinic — no duplicate',
    r.status === 200 && r.json.clinic.id === clinicId);
  check('approve (second request): the pass is re-granted at 72h',
    r.json.clinic.test_pass_duration_hours === 72
    && new Date(r.json.clinic.test_pass_expires_at).getTime() > Date.now() + 70 * 3600000);
  const clinicCount = (await q('SELECT count(*)::int AS n FROM clinics WHERE lower(contact_email) = $1', ['ana@sunriseaba.com'])).rows[0].n;
  check('no duplicate clinic exists for the email (exactly 1 row)',
    clinicCount === 1);

  // --- reject ---------------------------------------------------------------
  r = await req('POST', '/api/public/test-pass-request',
    { clinicName: 'Nope Clinic', doctorName: 'Dr. No', email: 'no@nopeclinic.com', phone: '2145550100', npi: '1234567890', businessEmail: 'no@nopeclinic.com', preferredDurationHours: 24 },
    null, ip(17));
  const requestId3 = r.json.requestId;
  r = await req('POST', `/api/admin/test-pass-requests/${requestId3}/reject`, {}, ownerCookie);
  check('reject: 200, request rejected, no clinic created for it',
    r.status === 200 && r.json.request.status === 'rejected'
    && (await q("SELECT count(*)::int AS n FROM clinics WHERE contact_email = 'no@nopeclinic.com'")).rows[0].n === 0);
  r = await req('POST', `/api/admin/test-pass-requests/${requestId3}/reject`, {}, ownerCookie);
  check('reject again: 409 (already decided)', r.status === 409);

  // --- signup reuses the approved Test Pass clinic -------------------------
  r = await req('POST', '/api/public/start-signup',
    { clinicName: 'Sunrise ABA Therapy', name: 'Dr. Ana Ray', email: 'ana@sunriseaba.com', password: 'Zenvy!2026-Secure' },
    null, ip(18));
  check('signup: reuses the approved Test Pass clinic (same id, no new clinic)',
    r.status === 201 && r.json.clinic.id === clinicId);
  check('signup: the clinic still has its live Test Pass (access_status test_pass + expiry)',
    r.json.clinic.access_status === 'test_pass' && !!r.json.clinic.test_pass_expires_at);
  check('signup: the note names the live test pass + its expiry date (MM/DD/YYYY)',
    /test pass/i.test(r.json.note || '') && /\d{2}\/\d{2}\/\d{4}/.test(r.json.note || ''));
  check('signup: the note never says "Free Trial"',
    !/free trial/i.test(r.json.note || ''));
  const clinicCount2 = (await q('SELECT count(*)::int AS n FROM clinics WHERE lower(contact_email) = $1', ['ana@sunriseaba.com'])).rows[0].n;
  check('signup: still exactly 1 clinic for the email after signup', clinicCount2 === 1);
  // Verify the clinic user in the DB (no Resend key in tests — same
  // pattern as pass11) and sign in.
  await q("UPDATE users SET email_verified = TRUE WHERE email = 'ana@sunriseaba.com'");
  r = await req('POST', '/api/auth/login', { email: 'ana@sunriseaba.com', password: 'Zenvy!2026-Secure' });
  check('clinic user can sign in after verification', r.status === 200 && !!r.setCookie);
  const clinicCookie = r.setCookie;

  // --- admin routes refuse a clinic user (403) ------------------------------
  r = await req('GET', '/api/admin/test-pass-requests', undefined, clinicCookie);
  check('admin list as a clinic user: 403', r.status === 403);
  r = await req('POST', `/api/admin/clinics/${clinicId}/activate-paid`, {}, clinicCookie);
  check('activate-paid as a clinic user: 403', r.status === 403);
  r = await req('GET', '/api/admin/clinics/overview', undefined, clinicCookie);
  check('overview as a clinic user: 403', r.status === 403);
  r = await req('GET', '/api/admin/test-pass-requests', undefined, undefined);
  check('admin list with no session at all: 401', r.status === 401);

  // --- overview (owner) ------------------------------------------------------
  r = await req('GET', '/api/admin/clinics/overview', undefined, ownerCookie);
  check('overview: the live 72h pass is listed as active with hours remaining',
    r.status === 200 && r.json.active.length === 1 && r.json.active[0].id === clinicId
    && typeof r.json.active[0].testPassHoursRemaining === 'number'
    && r.json.active[0].testPassHoursRemaining > 70 && r.json.active[0].testPassHoursRemaining <= 72);
  check('overview: counts match (1 active, 0 expired, 0 paid, 0 pending)',
    r.json.counts.activeTestPass === 1 && r.json.counts.expired === 0
    && r.json.counts.paid === 0 && r.json.counts.pendingRequests === 0);

  // --- (re)grant / extend for an existing clinic ------------------------------
  r = await req('POST', `/api/admin/clinics/${clinicId}/test-pass`, { durationHours: 24 }, ownerCookie);
  check('(re)grant: a 24h pass replaces the 72h one (expiry ~24h out)',
    r.status === 200 && r.json.clinic.test_pass_duration_hours === 24
    && new Date(r.json.clinic.test_pass_expires_at).getTime() > Date.now() + 23 * 3600000
    && new Date(r.json.clinic.test_pass_expires_at).getTime() < Date.now() + 25 * 3600000);
  r = await req('POST', `/api/admin/clinics/${clinicId}/test-pass`, { durationHours: 48 }, ownerCookie);
  check('(re)grant: a 48-hour duration is refused (400)', r.status === 400);

  // --- auto-lock gate: write works while the pass is live ----------------------
  // The clinic needs a signed BAA before patient data (same as live).
  await q('UPDATE clinics SET baa_signed = true WHERE id = $1', [clinicId]);
  const patient = (await q(
    `INSERT INTO patients (clinic_id, initials, payer, member_id,
       first_name, last_name, date_of_birth, gender,
       address_line1, city, state, zip)
     VALUES ($1, 'L.M.', 'Cigna', 'M12345', 'Liam', 'Morgan', '2018-03-15', 'M',
       '456 Oak St', 'Fort Lauderdale', 'FL', '33301') RETURNING *`,
    [clinicId]
  )).rows[0];
  r = await req('POST', `/api/clinics/${clinicId}/claims`,
    { patient_id: patient.id, cpt_code: '97153', date_of_service: '2026-11-15', units: 4, billed_amount: 240 },
    clinicCookie);
  check('gate: a billing write WORKS while the Test Pass is live (201)',
    r.status === 201 && r.json.claim && r.json.claim.status === 'draft');

  // --- expire the pass, then the same write is refused -------------------------
  await q("UPDATE clinics SET test_pass_expires_at = '2020-01-01T00:00:00Z' WHERE id = $1", [clinicId]);
  r = await req('POST', `/api/clinics/${clinicId}/claims`,
    { patient_id: patient.id, cpt_code: '97153', date_of_service: '2026-11-16', units: 4, billed_amount: 240 },
    clinicCookie);
  check('gate: a billing write is REFUSED once the pass expired (402 + the exact upgrade message)',
    r.status === 402 && r.json.error === TEST_PASS_EXPIRED_MESSAGE);
  r = await req('GET', `/api/clinics/${clinicId}/claims`, undefined, clinicCookie);
  check('gate: a read of the clinic’s own data still WORKS after expiry (200 — see what they would lose)',
    r.status === 200 && Array.isArray(r.json.claims)
    // The signup auto-loads sample data, so the list holds the sample
    // claims too — the claim created while the pass was live must be
    // among them (DOS 2026-11-15, CPT 97153, $240).
    && r.json.claims.some((c) => c.date_of_service === '2026-11-15' && c.cpt_code === '97153' && Number(c.billed_amount) === 240));
  r = await req('GET', `/api/admin/clinics/overview`, undefined, ownerCookie);
  check('overview: the expired pass is listed under expired even before the sweep runs',
    r.json.expired.length === 1 && r.json.expired[0].id === clinicId && r.json.active.length === 0);

  // --- the daily sweep flips expired passes to 'expired' -------------------------
  // (The other automation rules are switched off for this check so the
  // sweep only does the Test Pass work — the rules themselves are not
  // under test here.)
  await q('UPDATE automation_rules SET enabled = false');
  const { runDailySweep } = require('../src/automation');
  const sweep = await runDailySweep(q, { id: 1, role: 'owner', clinic_id: null, name: 'Zenvy Owner' });
  check('sweep: runDailySweep includes the Test Pass sweep in its summary',
    sweep && sweep.testPassSweep && sweep.testPassSweep.expired === 1);
  const afterSweep = (await q('SELECT access_status FROM clinics WHERE id = $1', [clinicId])).rows[0];
  check('sweep: the expired pass is now access_status expired in the DB',
    afterSweep.access_status === 'expired');
  // A second sweep is a no-op (the pass is already flipped).
  const sweep2 = await sweepExpiredTestPasses(q);
  check('sweep: a second sweep finds nothing left to flip', sweep2.expired === 0);

  // --- activate-paid clears the expiry -------------------------------------------
  r = await req('POST', `/api/admin/clinics/${clinicId}/activate-paid`, {}, ownerCookie);
  check('activate-paid: access_status paid, expiry + duration cleared',
    r.status === 200 && r.json.clinic.access_status === 'paid'
    && r.json.clinic.test_pass_expires_at === null && r.json.clinic.test_pass_duration_hours === null);
  r = await req('POST', `/api/clinics/${clinicId}/claims`,
    { patient_id: patient.id, cpt_code: '97153', date_of_service: '2026-11-17', units: 4, billed_amount: 240 },
    clinicCookie);
  check('activate-paid: billing writes work again once paid (201)',
    r.status === 201);
  r = await req('GET', '/api/admin/clinics/overview', undefined, ownerCookie);
  check('overview: the clinic is now listed as paid (0 active, 0 expired, 1 paid)',
    r.json.counts.activeTestPass === 0 && r.json.counts.expired === 0 && r.json.counts.paid === 1
    && r.json.paid.length === 1 && r.json.paid[0].id === clinicId);

  server.close();

  // ------------------------------------------------- frontend (vm renders)
  await vmRenderChecks();

  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

async function vmRenderChecks() {
  const root = path.join(__dirname, '..');
  const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const styleCss = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
  check('index.html carries the Test Pass banner slot (#testPassBanner)',
    indexHtml.includes('id="testPassBanner"'));
  check('style.css carries the Test Pass banner styles (+ urgent variant)',
    styleCss.includes('#testPassBanner') && styleCss.includes('#testPassBanner.show.urgent'));

  // Minimal sandbox (same pattern as pass17): only what the renders need.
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
      if (u.includes('/api/admin/test-pass-requests')) {
        return {
          ok: true,
          requests: [
            { id: 1, clinic_name: 'Sunrise ABA Therapy', doctor_name: 'Dr. Ana Ray', email: 'ana@sunriseaba.com', phone: '2145550100', preferred_duration_hours: 24, status: 'pending', created_at: '2026-12-05T00:00:00.000Z' },
            { id: 2, clinic_name: 'Nope Clinic', doctor_name: 'Dr. No', email: 'no@nopeclinic.com', phone: '2145550100', preferred_duration_hours: 72, status: 'rejected', created_at: '2026-12-04T00:00:00.000Z', decided_at: '2026-12-04T01:00:00.000Z' },
          ],
          counts: { pending: 1, approved: 0, rejected: 1 },
        };
      }
      if (u.includes('/api/admin/clinics/overview')) {
        return {
          ok: true,
          active: [{ id: 1, name: 'Sunrise ABA Therapy', contact_email: 'ana@sunriseaba.com', access_status: 'test_pass', test_pass_started_at: '2026-12-05T00:00:00.000Z', test_pass_expires_at: '2026-12-08T00:00:00.000Z', testPassHoursRemaining: 47.2 }],
          expired: [{ id: 2, name: 'Old Clinic', contact_email: 'old@example.com', access_status: 'expired', test_pass_expires_at: '2026-12-01T00:00:00.000Z', testPassHoursRemaining: null }],
          paid: [{ id: 3, name: 'Paid Clinic', contact_email: 'paid@example.com', access_status: 'paid' }],
          counts: { activeTestPass: 1, expired: 1, paid: 1, pendingRequests: 1 },
        };
      }
      return { ok: true };
    };
    return { ok: true, status: 200, json, headers: { get: () => null } };
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fetchStub,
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
  const combined = appJs + '\n;globalThis.__test = { testPassBannerHtml, refreshTestPassBanner, renderTestPasses, visibleTabs, state, esc };';
  vm.runInContext(combined, sandbox, { filename: 'pass18-vm-bundle.js' });
  check('vm: frontend app.js loads without throwing', true);
  const T = sandbox.__test;
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();

  // --- banner: live pass ---------------------------------------------------
  let out = T.testPassBannerHtml(
    { subscription_status: 'none', access_status: 'test_pass', test_pass_expires_at: iso(now + (47 * 60 + 12) * 60000) }, now);
  check('vm: banner shows the live countdown — "Test Access Active: 47 Hours 12 Minutes Remaining"',
    out && out.html.includes('Test Access Active: <strong>47 Hours 12 Minutes Remaining</strong>') && out.urgent === false);
  out = T.testPassBannerHtml(
    { subscription_status: 'none', access_status: 'test_pass', test_pass_expires_at: iso(now + 32 * 60000) }, now);
  check('vm: banner under an hour shows "32 Minutes Remaining"',
    out && out.html.includes('32 Minutes Remaining'));
  out = T.testPassBannerHtml(
    { subscription_status: 'none', access_status: 'test_pass', test_pass_expires_at: iso(now + 5 * 3600000) }, now);
  check('vm: banner under 6 hours is urgent (red)',
    out && out.urgent === true && out.html.includes('pill bad'));
  out = T.testPassBannerHtml(
    { subscription_status: 'none', access_status: 'test_pass', test_pass_expires_at: iso(now + 7 * 3600000) }, now);
  check('vm: banner over 6 hours is NOT urgent',
    out && out.urgent === false && out.html.includes('pill ok'));
  check('vm: the live banner never says "Free Trial"',
    !/free trial/i.test(T.testPassBannerHtml(
      { subscription_status: 'none', access_status: 'test_pass', test_pass_expires_at: iso(now + 3600000) }, now).html));

  // --- banner: expired / paid / never-had-a-pass ------------------------------
  out = T.testPassBannerHtml(
    { subscription_status: 'none', access_status: 'expired', test_pass_expires_at: iso(now - 3600000) }, now);
  check('vm: banner for an expired pass shows the upgrade prompt + Subscribe button',
    out && out.urgent === true && out.html.includes('Test Pass Expired')
    && out.html.includes('Upgrade to $500/month') && out.html.includes('data-action="goto-tab" data-tab="subscribe"'));
  check('vm: the expired banner never says "Free Trial"',
    !/free trial/i.test(out.html));
  check('vm: banner is hidden for a paid clinic (null)',
    T.testPassBannerHtml({ subscription_status: 'active', access_status: 'paid', test_pass_expires_at: null }, now) === null);
  check('vm: banner is hidden for a clinic that never had a pass (null)',
    T.testPassBannerHtml({ subscription_status: 'none', access_status: 'none', test_pass_expires_at: null }, now) === null);

  // --- banner: refresh writes into the shell slot -------------------------------
  // The expiry gets +30s of slack: refreshTestPassBanner uses the real
  // clock at call time, and an expiry set to exactly 47h12m00s would
  // tick down to 47h11m in the milliseconds the vm call takes.
  T.state.user = { id: 2, role: 'clinic', clinic_id: 1, name: 'Dr. Ana Ray' };
  T.state.clinics = [{ id: 1, name: 'Sunrise ABA Therapy', subscription_status: 'none', access_status: 'test_pass', test_pass_expires_at: iso(Date.now() + (47 * 60 + 12) * 60000 + 30000) }];
  T.state.clinicId = 1;
  T.refreshTestPassBanner();
  check('vm: refreshTestPassBanner fills #testPassBanner with the live countdown',
    elFor('testPassBanner').innerHTML.includes('47 Hours 12 Minutes Remaining'));
  T.state.clinics = [{ id: 1, name: 'Paid Clinic', subscription_status: 'active', access_status: 'paid', test_pass_expires_at: null }];
  T.refreshTestPassBanner();
  check('vm: refreshTestPassBanner clears the banner for a paid clinic',
    elFor('testPassBanner').innerHTML === '');

  // --- admin tab: visible only to the platform owner ------------------------------
  T.state.user = { id: 1, role: 'owner', clinic_id: null, name: 'Zenvy Owner' };
  T.state.clinicId = null;
  check('vm: visibleTabs includes "test-passes" for the platform owner',
    T.visibleTabs().some(([k]) => k === 'test-passes'));
  T.state.user = { id: 2, role: 'clinic', clinic_id: 1, name: 'Dr. Ana Ray' };
  T.state.clinicId = 1;
  check('vm: visibleTabs HIDES "test-passes" for a clinic user',
    !T.visibleTabs().some(([k]) => k === 'test-passes'));
  T.state.user = { id: 3, role: 'biller', clinic_id: 1, name: 'Biller' };
  check('vm: visibleTabs HIDES "test-passes" for a biller too',
    !T.visibleTabs().some(([k]) => k === 'test-passes'));

  // --- admin tab: render ----------------------------------------------------------
  T.state.user = { id: 1, role: 'owner', clinic_id: null, name: 'Zenvy Owner' };
  T.state.clinicId = null;
  const html = await T.renderTestPasses();
  check('vm: Test Passes tab lists pending requests with Approve 24h / Approve 72h / Reject',
    html.includes('Pending requests') && html.includes('Sunrise ABA Therapy')
    && html.includes('data-action="tp-approve" data-id="1" data-duration="24"')
    && html.includes('data-action="tp-approve" data-id="1" data-duration="72"')
    && html.includes('data-action="tp-reject" data-id="1"'));
  check('vm: Test Passes tab lists active passes with hours remaining + Extend 24h/72h + Activate paid',
    html.includes('Active test passes') && html.includes('47h')
    && html.includes('data-action="tp-extend" data-id="1" data-duration="24"')
    && html.includes('data-action="tp-extend" data-id="1" data-duration="72"')
    && html.includes('data-action="tp-activate-paid" data-id="1"'));
  check('vm: Test Passes tab lists expired / locked clinics with Activate paid',
    html.includes('Expired / locked') && html.includes('Old Clinic')
    && html.includes('data-action="tp-activate-paid" data-id="2"'));
  check('vm: Test Passes tab shows the strict 1-day / 3-day rule (no free trial)',
    html.includes('1-day (24h)') && html.includes('3-day (72h)') && !/free trial/i.test(html));
  check('vm: Test Passes tab shows the paid clinics + counts',
    html.includes('Paid clinics') && html.includes('Paid Clinic')
    && html.includes('1</strong> pending request(s)') && html.includes('1</strong> active test pass(es)'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
