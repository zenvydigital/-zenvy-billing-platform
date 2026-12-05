'use strict';

/**
 * Pass 16 — Professional polish: Subscribe page + signup resume (Rza's
 * live pass test, 2026-12-04).
 *
 * THE COMPLAINTS (Rza, looking at the live Subscribe page for clinic
 * "yahya", trial ended 2026-11-30):
 *   (1) The page showed the internal plan code "platform-500" to the
 *       clinic ("Plan: platform-500") — an internal identifier, never
 *       meant for customers. Professional companies show a plan NAME.
 *   (2) The trial had ENDED (30 Nov) but the page still said "trial"
 *       and "Next billing date: 2026-11-30" — a PAST date labelled as
 *       the NEXT billing date. A trial has not paid, so it has no
 *       billing date at all; the trial end date is a separate fact.
 *   (3) Jargon: "Checkout ready — Paddle (live)", "charged by
 *       Paddle", "Paddle customer portal", "Manage billing (Paddle
 *       portal)". Clinics do not care which processor runs checkout.
 *   (4) "Auto-renew: OFF." on a trial — meaningless for a clinic
 *       with no subscription yet.
 *   (5) A big red "Cancel" button next to "Activate" for a trial
 *       clinic — cancelling a trial is a footnote, not a co-equal
 *       action.
 *   (6) Signup with an email that already started (but never
 *       verified) hit a dead-end "already exists" error instead of
 *       resuming — a fresh code + the verification screen, the way
 *       proper companies handle a returning signup.
 *
 * THE FIX (this pass):
 *   Backend (src/routes/subscriptions.js — subView):
 *     - planName: "Zenvy Billing" (friendly name); the stored code
 *       stays internal.
 *     - nextBillingDate: ONLY paddle_next_billed_at when known, else
 *       null. A trial's end date is NOT a billing date.
 *     - trialExpired: true when a legacy trial's end date has passed.
 *   Frontend (public/app.js — renderSubscribe + Settings line):
 *     - Friendly plan name + friendly US dates ("November 30, 2026",
 *       never raw YYYY-MM-DD) via friendlyDate() (hand-parsed, so no
 *       timezone shift moves the day).
 *     - Status pill in plain English: "Trial ended" for an expired
 *       trial, "Not subscribed" for none — never a raw status word.
 *     - One clear status line per state; billing facts only for the
 *       lines true in that state (no "Next billing date" and no
 *       "Auto-renew: OFF" on a trial).
 *     - "Secure checkout — your card is charged $500/month. Cancel
 *       anytime." No processor name, no environment label.
 *     - "Manage billing" (not "Manage billing (Paddle portal)");
 *       payment line says "add one at checkout", no portal jargon.
 *     - Trial "Cancel" is a quiet ghost button ("Cancel trial").
 *   Signup resume (src/routes/public.js — start-signup):
 *     - Existing UNVERIFIED email: send a fresh code, return
 *       { needsVerification: true, resumed: true } — the frontend
 *       shows the verification screen (same as a fresh signup).
 *     - Existing VERIFIED email: still 400 "already exists" (one
 *       signup per email, unchanged).
 *   Frontend (subscribe handler + showLogin):
 *     - A resumed signup toasts "Welcome back — we sent a fresh
 *       6-digit code to your email."
 *     - A verified-duplicate signup takes the user to sign-in with
 *       the email filled in ("You already have an account — sign in
 *       below.") instead of a 4-second toast they can miss.
 *     - showLogin(email, notice) prefills the email + shows a
 *       persistent notice (backwards-compatible: no args = old view).
 *
 * WHAT THIS TEST PROVES:
 *   - Backend (pg-mem + HTTP): planName/trialExpired/nextBillingDate
 *     for an active trial, an expired trial, and an active paid
 *     subscription; signup resume for an unverified duplicate and
 *     400 for a verified duplicate (no extra clinic created by the
 *     resume).
 *   - Frontend (vm): friendlyDate + planDisplayName; renderSubscribe
 *     for an expired trial / active trial / active subscription —
 *     exact strings present and absent (no "platform-500", no
 *     "Paddle", no past "Next billing date", no "Auto-renew: OFF"
 *     on a trial).
 *   - Static: the signup handler resumes + routes verified
 *     duplicates to showLogin; showLogin accepts email + notice.
 *
 * Run with: node test/pass16-polish.test.js
 */

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const subJs = fs.readFileSync(path.join(root, 'src', 'routes', 'subscriptions.js'), 'utf8');
const pubJs = fs.readFileSync(path.join(root, 'src', 'routes', 'public.js'), 'utf8');

// Env must be set BEFORE migrate() runs: the migrator skips
// REAL-POSTGRES-ONLY files (triggers) only when NODE_ENV is 'test'.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-pass16';
process.env.NODE_ENV = 'test';
process.env.PADDLE_API_KEY = process.env.PADDLE_API_KEY || '';
process.env.PADDLE_ENV = 'sandbox';
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || '';

/* ------------------------------------------------------------------ */
/* Static: the fixes exist and the old strings are gone.               */
/* ------------------------------------------------------------------ */
function staticChecks() {
  check('backend: subView returns planName (friendly plan name)',
    subJs.includes('planName: PLAN_DISPLAY_NAME'));
  check('backend: PLAN_DISPLAY_NAME is "Zenvy Billing"',
    subJs.includes("const PLAN_DISPLAY_NAME = 'Zenvy Billing'"));
  check('backend: nextBillingDate is paddle_next_billed_at only (no trial fallback)',
    subJs.includes('const nextBillingDate = clinic.paddle_next_billed_at')
    && !subJs.includes("(status === 'trial' ? isoDate(clinic.trial_ends_at) : null)"));
  check('backend: subView computes trialExpired from trialEndsAt < today',
    subJs.includes('trialExpired') && subJs.includes('trialEndsAt < today'));
  check('backend: signup resumes an unverified duplicate (resumed: true)',
    pubJs.includes('resumed: true') && pubJs.includes('!existing.rows[0].email_verified'));
  check('backend: verified duplicate still 400 "already exists"',
    pubJs.includes("An account with that email already exists — sign in instead, or use a different work email."));
  check('frontend: friendlyDate helper exists (hand-parsed, no timezone shift)',
    appJs.includes('function friendlyDate(iso)'));
  check('frontend: planDisplayName helper exists',
    appJs.includes('function planDisplayName(code)'));
  check('frontend: renderSubscribe uses planName (never the raw plan code)',
    appJs.includes('s.planName || planDisplayName(s.plan)'));
  check('frontend: Subscribe page has no "Paddle (live)" jargon',
    !appJs.includes('Paddle (live)') && !appJs.includes('Checkout ready — Paddle'));
  check('frontend: Subscribe page has no "Paddle customer portal" jargon',
    !appJs.includes('Paddle customer portal') && !appJs.includes('Manage billing (Paddle portal)'));
  check('frontend: Subscribe page has no "charged by Paddle" jargon',
    !appJs.includes('charged by Paddle'));
  check('frontend: Subscribe page says "Secure checkout"',
    appJs.includes('Secure checkout — your card is charged $500/month. Cancel anytime.'));
  check('frontend: trial Cancel is a quiet ghost button ("Cancel trial")',
    appJs.includes('Cancel trial'));
  check('frontend: subscribe handler toasts a "Welcome back" line on resume',
    appJs.includes("r.resumed ? 'Welcome back — we sent a fresh 6-digit code to your email.'"));
  check('frontend: subscribe handler routes a verified duplicate to sign-in',
    appJs.includes("showLogin(data.email, 'You already have an account — sign in below.')"));
  check('frontend: showLogin accepts an email + notice (prefill + persistent message)',
    appJs.includes('function showLogin(prefillEmail, notice)'));
  check('frontend: Settings subscription line uses friendly plan name + date',
    appJs.includes('planDisplayName(c.subscription_plan)') && appJs.includes('friendlyDate(c.trial_ends_at)'));
  check('frontend: Clinic Portal subscription line uses the friendly trial date',
    appJs.includes('trial ends ${esc(friendlyDate(portal.subscription.trialEndsAt))}'));
  check('frontend: no raw "platform-500" in any rendered Subscribe/Settings string',
    !/Plan:.*platform-500/.test(appJs) && !/\$\{esc\(s\.plan\)\}/.test(appJs));
}

/* ------------------------------------------------------------------ */
/* VM: friendlyDate + planDisplayName + renderSubscribe output.         */
/* ------------------------------------------------------------------ */
function vmChecks() {
  // Minimal sandbox: only what renderSubscribe + the helpers need.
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
  // Subscription payload the vm render will see (swapped per case).
  let subPayload = null;
  const fetchStub = async (url) => {
    const u = String(url);
    const json = async () => {
      if (u.includes('/subscription')) return { ok: true, subscription: subPayload };
      if (u.includes('/api/config')) return { ok: true, paddle: { configured: true, clientToken: 'test-token', environment: 'live', productId: 'pro_test', priceId: 'pri_test', priceMonthly: 500 } };
      return {};
    };
    if (u.includes('/subscription') || u.includes('/api/config')) {
      return { ok: true, status: 200, json, headers: { get: () => null } };
    }
    return { ok: false, status: 401, json: async () => ({}), headers: { get: () => null } };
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
  const combined = appJs + '\n;globalThis.__test = { renderSubscribe, friendlyDate, planDisplayName, state, esc };';
  vm.runInContext(combined, sandbox, { filename: 'pass16-vm-bundle.js' });
  check('vm: frontend app.js loads without throwing', true);
  const T = sandbox.__test;
  T.state.user = { id: 1, role: 'owner', clinic_id: 1, name: 'Test Owner' };
  T.state.clinics = [{ id: 1, name: 'Yahya Clinic', city: 'Columbus', state: 'OH', baa_signed: false, alerts_enabled: true, is_demo: false, subscription_status: 'trial', subscription_plan: 'platform-500', trial_ends_at: '2026-11-30' }];
  T.state.clinicId = 1;
  T.state.branding = null;

  check('vm: friendlyDate("2026-11-30") is "November 30, 2026"',
    T.friendlyDate('2026-11-30') === 'November 30, 2026');
  check('vm: friendlyDate("2026-12-09") is "December 9, 2026"',
    T.friendlyDate('2026-12-09') === 'December 9, 2026');
  check('vm: friendlyDate("") is empty (no crash on missing date)',
    T.friendlyDate('') === '' && T.friendlyDate(null) === '');
  check('vm: planDisplayName("platform-500") is "Zenvy Billing"',
    T.planDisplayName('platform-500') === 'Zenvy Billing');
  check('vm: planDisplayName(null) is "Zenvy Billing"',
    T.planDisplayName(null) === 'Zenvy Billing');

  return { T, setSub: (s) => { subPayload = s; } };
}

async function vmRenderChecks() {
  const { T, setSub } = vmChecks();
  // --- expired trial (the "yahya" case: trial ended 2026-11-30) -------
  setSub({
    clinic_id: 1, clinic: 'Yahya Clinic', status: 'trial', plan: 'platform-500', planName: 'Zenvy Billing',
    priceMonthly: 500, trialEndsAt: '2026-11-30', trialExpired: true, autoRenew: false,
    nextBillingDate: null, paymentMethodLast4: null, cancelAtPeriodEnd: false,
    manageBilling: { configured: false }, paddle: { mode: 'live', configured: true },
  });
  let html = await T.renderSubscribe();
  check('vm: expired trial pill says "Trial ended" (not "trial")',
    html.includes('Trial ended') && !/<span class="pill[^"]*">trial<\/span>/.test(html));
  check('vm: expired trial shows the friendly end date "November 30, 2026"',
    html.includes('November 30, 2026') && !html.includes('2026-11-30'));
  check('vm: expired trial has NO "Next billing date" line (a trial never billed)',
    !html.includes('Next billing date'));
  check('vm: expired trial has NO "Auto-renew: OFF" line',
    !html.includes('Auto-renew'));
  check('vm: expired trial says "Subscribe now to restore access"',
    html.includes('Subscribe now to restore access'));
  check('vm: expired trial shows "Activate — $500/month" + quiet "Cancel trial"',
    html.includes('Activate — $500/month') && html.includes('Cancel trial') && !html.includes('>Cancel</button>'));
  check('vm: expired trial shows the friendly plan name, never "platform-500"',
    html.includes('Zenvy Billing') && !html.includes('platform-500'));
  check('vm: expired trial has no Paddle jargon anywhere',
    !html.includes('Paddle') && html.includes('Secure checkout'));
  check('vm: expired trial payment line has no portal jargon',
    html.includes('No card on file — add one at checkout.') && !html.includes('customer portal'));
  check('vm: expired trial FAQ hides the "Free trial: none" item (it sits beside trial messaging)',
    !html.includes('Free trial'));

  // --- active trial (ends in the future) ------------------------------
  setSub({
    clinic_id: 1, clinic: 'Yahya Clinic', status: 'trial', plan: 'platform-500', planName: 'Zenvy Billing',
    priceMonthly: 500, trialEndsAt: '2026-12-09', trialExpired: false, autoRenew: false,
    nextBillingDate: null, paymentMethodLast4: null, cancelAtPeriodEnd: false,
    manageBilling: { configured: false }, paddle: { mode: 'live', configured: true },
  });
  html = await T.renderSubscribe();
  check('vm: active trial pill says "Trial" and shows "Trial ends: December 9, 2026"',
    html.includes('>Trial<') && html.includes('Trial ends:') && html.includes('December 9, 2026'));
  check('vm: active trial has NO "Next billing date" and NO "Auto-renew" line',
    !html.includes('Next billing date') && !html.includes('Auto-renew'));

  // --- active paid subscription ---------------------------------------
  setSub({
    clinic_id: 1, clinic: 'Yahya Clinic', status: 'active', plan: 'platform-500', planName: 'Zenvy Billing',
    priceMonthly: 500, trialEndsAt: null, trialExpired: false, autoRenew: true,
    nextBillingDate: '2027-01-04', paymentMethodLast4: '4242', cancelAtPeriodEnd: false,
    manageBilling: { configured: true }, paddle: { mode: 'live', configured: true },
  });
  html = await T.renderSubscribe();
  check('vm: active subscription shows "Next billing date: January 4, 2027"',
    html.includes('Next billing date:') && html.includes('January 4, 2027'));
  check('vm: active subscription shows "Auto-renew: ON" and the card last4',
    html.includes('Auto-renew:') && html.includes('ON') && html.includes('Card ending in 4242'));
  check('vm: active subscription "Manage billing" has no Paddle label',
    html.includes('Manage billing') && !html.includes('Paddle portal'));
  check('vm: active subscription shows no trial language at all',
    !html.includes('Trial ends') && !html.includes('Trial ended'));

  // --- not subscribed (status 'none'): the "Free trial" FAQ item ------ 
  // is shown here — this is the audience that needs to know there is
  // no free trial for new signups.
  setSub({
    clinic_id: 1, clinic: 'Yahya Clinic', status: 'none', plan: 'platform-500', planName: 'Zenvy Billing',
    priceMonthly: 500, trialEndsAt: null, trialExpired: false, autoRenew: false,
    nextBillingDate: null, paymentMethodLast4: null, cancelAtPeriodEnd: false,
    manageBilling: { configured: false }, paddle: { mode: 'live', configured: true },
  });
  html = await T.renderSubscribe();
  check('vm: not-subscribed pill says "Not subscribed"',
    html.includes('Not subscribed'));
  check('vm: not-subscribed FAQ SHOWS the "Free trial: none" item',
    html.includes('Free trial:') && html.includes('new clinics pay $500/month first to start'));
}

/* ------------------------------------------------------------------ */
/* Backend (pg-mem + HTTP): subView + signup resume.                   */
/* ------------------------------------------------------------------ */
async function backendChecks() {
  const { newDb } = require('pg-mem');
  const db = newDb();
  db.public.registerFunction({ name: 'char_length', args: ['text'], returns: 'int', implementation: (s) => (s === null || s === undefined ? null : [...s].length) });
  db.public.registerFunction({ name: 'length', args: ['text'], returns: 'int', implementation: (s) => (s === null || s === undefined ? null : [...s].length) });
  const { Pool } = db.adapters.createPg();
  const memPool = new Pool();
  const dbMod = require('../src/db');
  dbMod.setPool(memPool);
  const { migrate } = require('../src/migrate');
  await migrate();
  console.log('[test] migrations applied to in-memory DB');

  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://api.resend.com/')) {
      return { ok: true, status: 200, json: async () => ({ id: 're_test16' }) };
    }
    return realFetch(url, opts);
  };
  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  async function req(method, path, body, useCookie, extraHeaders) {
    const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
    const c = useCookie !== undefined ? useCookie : cookie;
    if (c) headers.Cookie = c;
    const r = await realFetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  const d = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const ip = (n) => ({ 'X-Forwarded-For': `10.16.0.${n}` });

  // Bootstrap owner.
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('backend: bootstrap owner created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('backend: owner login works', r.status === 200 && !!cookie);
  const ownerCookie = cookie;

  // --- expired trial: planName friendly, trialExpired true, no billing date
  r = await req('POST', '/api/clinics', { name: 'Expired Trial Clinic', state: 'OH' }, ownerCookie);
  check('backend: expired-trial clinic created', r.status === 201);
  const expId = r.json.clinic.id;
  await memPool.query("UPDATE clinics SET subscription_status = 'trial', trial_ends_at = $1 WHERE id = $2", [d(-4), expId]);
  r = await req('GET', `/api/clinics/${expId}/subscription`, undefined, ownerCookie);
  check('backend: expired trial returns planName "Zenvy Billing" (not the code)',
    r.json.subscription.planName === 'Zenvy Billing');
  check('backend: expired trial returns trialExpired true',
    r.json.subscription.trialExpired === true);
  check('backend: expired trial returns nextBillingDate null (a trial never billed)',
    r.json.subscription.nextBillingDate === null);
  check('backend: expired trial still returns trialEndsAt (the separate fact)',
    r.json.subscription.trialEndsAt === d(-4));

  // --- active trial: trialExpired false, still no billing date --------
  r = await req('POST', '/api/clinics', { name: 'Active Trial Clinic', state: 'OH' }, ownerCookie);
  const actId = r.json.clinic.id;
  await memPool.query("UPDATE clinics SET subscription_status = 'trial', trial_ends_at = $1 WHERE id = $2", [d(5), actId]);
  r = await req('GET', `/api/clinics/${actId}/subscription`, undefined, ownerCookie);
  check('backend: active trial returns trialExpired false',
    r.json.subscription.trialExpired === false && r.json.subscription.nextBillingDate === null);

  // --- active paid subscription: billing date present ------------------
  r = await req('POST', '/api/clinics', { name: 'Paid Clinic', state: 'OH' }, ownerCookie);
  const paidId = r.json.clinic.id;
  await memPool.query(
    `UPDATE clinics SET subscription_status = 'active', paddle_customer_id = 'ctm_test_16',
       paddle_subscription_id = 'sub_test_16', paddle_next_billed_at = $2,
       paddle_payment_last4 = '4242', paddle_cancel_at_period_end = FALSE WHERE id = $1`,
    [paidId, new Date(Date.now() + 30 * 86400000).toISOString()]
  );
  r = await req('GET', `/api/clinics/${paidId}/subscription`, undefined, ownerCookie);
  check('backend: active paid subscription returns its real next billing date',
    r.json.subscription.nextBillingDate === d(30) && r.json.subscription.autoRenew === true && r.json.subscription.planName === 'Zenvy Billing');

  // --- signup resume: unverified duplicate resumes, no extra clinic ---
  r = await req('POST', '/api/public/start-signup',
    { clinicName: 'Resume Clinic', name: 'Rae Sume', email: 'resume16@example.com', password: 'Zenvy!2026-Secure' },
    null, ip(11));
  check('backend: first signup succeeds (unverified)', r.status === 201 && r.json.needsVerification === true);
  const before = await memPool.query("SELECT COUNT(*)::int AS n FROM clinics WHERE contact_email = 'resume16@example.com'");
  r = await req('POST', '/api/public/start-signup',
    { clinicName: 'Resume Clinic Again', name: 'Rae Sume', email: 'resume16@example.com', password: 'Zenvy!2026-Secure' },
    null, ip(12));
  check('backend: unverified duplicate resumes (200, needsVerification, resumed) — not a 400',
    r.status === 200 && r.json.ok === true && r.json.needsVerification === true && r.json.resumed === true && r.json.email === 'resume16@example.com');
  const after = await memPool.query("SELECT COUNT(*)::int AS n FROM clinics WHERE contact_email = 'resume16@example.com'");
  check('backend: resume created NO extra clinic (one signup per email still holds)',
    before.rows[0].n === 1 && after.rows[0].n === 1);

  // --- verified duplicate: still 400 -----------------------------------
  await memPool.query("UPDATE users SET email_verified = TRUE WHERE email = 'resume16@example.com'");
  r = await req('POST', '/api/public/start-signup',
    { clinicName: 'Resume Clinic Third', name: 'Rae Sume', email: 'resume16@example.com', password: 'Zenvy!2026-Secure' },
    null, ip(13));
  check('backend: verified duplicate still rejected with 400 "already exists"',
    r.status === 400 && /already exists/.test(r.json.error || ''));

  server.close();
  await memPool.end();
  global.fetch = realFetch;
}

async function main() {
  staticChecks();
  await vmRenderChecks();
  await backendChecks();
  console.log(`\nPASS16: ${passed} checks passed.`);
}

main().catch((err) => { console.error(err); process.exit(1); });
