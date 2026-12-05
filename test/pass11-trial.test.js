'use strict';

/**
 * Pass 11 verification test — THE FREE TRIAL ENDED (owner order
 * 2026-12-02): new signups pay first ($500/month via Paddle), no free
 * days anywhere. Runs the real Express app over HTTP against an
 * in-memory Postgres (pg-mem). No live DB, no network, no real data.
 *
 * Covers:
 *   - POST /api/public/start-signup creates a clinic with status
 *     'none' and trial_ends_at NULL (no trialEndsAt in the response),
 *     + a scoped 'clinic' owner user, email verification flow
 *     unchanged, sample data auto-loaded, one signup per email.
 *   - POST /api/public/start-trial is gone: 410 with the plain
 *     message "The free trial has ended — subscribe for $500/month
 *     to start" (and the frontend #trial hash renders the subscribe
 *     page with that notice).
 *   - POST /api/clinics/:id/subscription/trial is gone: 410 with
 *     "Free trial has ended — subscribe to start."
 *   - Access gate: a status-'none' clinic can sign in, verify email
 *     and use the Subscribe screen + Settings basics, but the
 *     dashboard / patients / claims are 402 until it subscribes.
 *   - Legacy trial clinic (status 'trial', trial_ends_at in the
 *     future) keeps full access; once trial_ends_at passes it is
 *     gated (402) like 'none', and can still sign in + subscribe.
 *   - GET /api/config has NO trialDays.
 *   - Welcome + notify emails have NO trial wording (pure renders
 *     and the live verify-email send): welcome subject is the paid
 *     welcome, notify subject is "New signup — …".
 *   - Paddle subscription.created webhook flips a 'none' clinic to
 *     'active' (trial_ends_at stays NULL).
 *   - Frontend + legal pages: no "7-day free trial" / "Start free
 *     trial" wording, no trial banner; Terms + Refund say "No free
 *     trial" and keep "no refund for the current paid month".
 *
 * Run with: node test/pass11-trial.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass11-trial-only';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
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

  // --- bootstrap ------------------------------------------------------
  let r = await req('GET', '/health');
  check('health answers', r.status === 200 && r.json.db === 'up');
  r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;

  // --- 1. pay-first signup: status 'none', NO trial --------------------
  r = await req('POST', '/api/public/start-signup',
    { clinicName: 'Bright Steps ABA', name: 'Summit Clinic', email: 'new@brightsteps.com', password: 'Zenvy!2026-Secure' },
    null, ip(1));
  check('signup returns 201 with a clinic', r.status === 201 && r.json.clinic.name === 'Bright Steps ABA');
  check('signup creates status none (NOT trial)', r.json.clinic.subscription_status === 'none');
  check('signup creates NO trial_ends_at', r.json.clinic.trial_ends_at === null);
  check('signup response carries no trialEndsAt field', r.json.trialEndsAt === undefined);
  check('signup note says complete the $500/month subscription', /\$500\/month subscription/.test(r.json.note || ''));
  check('signup needs verification and does NOT sign in', r.json.needsVerification === true && !r.setCookie);
  check('signup auto-loads sample data', r.json.sampleDataLoaded === true);
  const newClinicId = r.json.clinic.id;

  // One signup per email still enforced — but an UNVERIFIED account
  // resumes instead of erroring (Pass 16): the owner started signing
  // up and never finished, so a fresh code is sent and the response
  // puts them on the verification screen.
  r = await req('POST', '/api/public/start-signup',
    { clinicName: 'Other Clinic', name: 'Second Try', email: 'new@brightsteps.com', password: 'Zenvy!2026-Secure' },
    null, ip(2));
  check('unverified duplicate resumes signup with a fresh code (not a 400)',
    r.status === 200 && r.json.ok === true && r.json.needsVerification === true && r.json.resumed === true && r.json.email === 'new@brightsteps.com');

  // --- 2. start-trial is gone (410) ------------------------------------
  r = await req('POST', '/api/public/start-trial',
    { clinicName: 'Old Link Clinic', name: 'Old Link', email: 'oldlink@example.com', password: 'password123' },
    null, ip(3));
  check('POST /start-trial returns 410', r.status === 410);
  check('410 message is the plain trial-ended message', r.json.error === 'The free trial has ended — subscribe for $500/month to start.');
  check('410 points at the subscribe flow', r.json.subscribeUrl === '/#subscribe');
  const oldLinkRows = await memPool.query("SELECT id FROM clinics WHERE contact_email = 'oldlink@example.com'");
  check('410 created no clinic and no user', oldLinkRows.rows.length === 0);

  // --- 3. /subscriptions/trial is gone (410) ---------------------------
  r = await req('POST', `/api/clinics/${newClinicId}/subscription/trial`, {}, ownerCookie);
  check('POST /subscription/trial returns 410', r.status === 410);
  check('410 message says the free trial has ended', /Free trial has ended/.test(r.json.error || ''));

  // --- 4. gate: 'none' can sign in + subscribe + settings, not billing -
  // (no Resend key in this phase, so verify the account in the DB and
  // sign in — the verify-code flow itself is covered by pass8-auth.)
  await memPool.query("UPDATE users SET email_verified = TRUE WHERE email = 'new@brightsteps.com'");
  r = await req('POST', '/api/auth/login', { email: 'new@brightsteps.com', password: 'Zenvy!2026-Secure' });
  check('unsubscribed clinic user can still sign in', r.status === 200 && !!r.setCookie);
  const newCookie = r.setCookie;
  // A VERIFIED duplicate is still rejected (one signup per email).
  r = await req('POST', '/api/public/start-signup',
    { clinicName: 'Other Clinic', name: 'Second Try', email: 'new@brightsteps.com', password: 'Zenvy!2026-Secure' },
    null, ip(2));
  check('verified duplicate email rejected', r.status === 400 && /already exists/.test(r.json.error || ''));
  r = await req('GET', `/api/clinics/${newClinicId}/subscription`, undefined, newCookie);
  check('Subscribe screen works for an unsubscribed clinic', r.status === 200 && r.json.subscription.status === 'none' && r.json.subscription.priceMonthly === 500);
  r = await req('PATCH', `/api/clinics/${newClinicId}`, { city: 'Columbus' }, newCookie);
  check('Settings basics work for an unsubscribed clinic', r.status === 200 && r.json.clinic.city === 'Columbus');
  r = await req('GET', `/api/clinics/${newClinicId}/dashboard`, undefined, newCookie);
  check('dashboard is gated for an unsubscribed clinic (402)', r.status === 402 && /subscribe/i.test(r.json.error || ''));
  r = await req('GET', `/api/clinics/${newClinicId}/patients`, undefined, newCookie);
  check('patients are gated for an unsubscribed clinic (402)', r.status === 402);
  r = await req('GET', `/api/clinics/${newClinicId}/claims`, undefined, newCookie);
  check('claims are gated for an unsubscribed clinic (402)', r.status === 402);
  r = await req('GET', '/api/portal', undefined, newCookie);
  check('portal is gated for an unsubscribed clinic (402)', r.status === 402);

  // --- 5. legacy trial: full access until trial_ends_at, then gated -----
  r = await req('POST', '/api/clinics', { name: 'Legacy Trial Clinic', state: 'OH' }, ownerCookie);
  check('legacy clinic created by the owner', r.status === 201);
  const legacyId = r.json.clinic.id;
  await memPool.query("UPDATE clinics SET subscription_status = 'trial', trial_ends_at = $1 WHERE id = $2", [d(7), legacyId]);
  r = await req('POST', '/api/auth/register',
    { name: 'Legacy Owner', email: 'legacy@example.com', password: 'password123', role: 'clinic', clinic_id: legacyId },
    ownerCookie);
  check('legacy clinic owner account created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'legacy@example.com', password: 'password123' });
  check('legacy clinic owner signs in', r.status === 200 && !!r.setCookie);
  const legacyCookie = r.setCookie;
  r = await req('GET', `/api/clinics/${legacyId}/dashboard`, undefined, legacyCookie);
  check('legacy trial keeps dashboard access until trial_ends_at', r.status === 200);
  r = await req('GET', `/api/clinics/${legacyId}/subscription`, undefined, legacyCookie);
  check('legacy trial still shows trialEndsAt + autoRenew false', r.status === 200
    && r.json.subscription.status === 'trial' && r.json.subscription.trialEndsAt === d(7)
    && r.json.subscription.autoRenew === false);
  // The trial ends: the same clinic is now gated.
  await memPool.query("UPDATE clinics SET trial_ends_at = $1 WHERE id = $2", [d(-1), legacyId]);
  r = await req('GET', `/api/clinics/${legacyId}/dashboard`, undefined, legacyCookie);
  check('expired legacy trial is gated from the dashboard (402)', r.status === 402 && /subscribe/i.test(r.json.error || ''));
  r = await req('GET', `/api/clinics/${legacyId}/patients`, undefined, legacyCookie);
  check('expired legacy trial is gated from patients (402)', r.status === 402);
  r = await req('POST', '/api/auth/login', { email: 'legacy@example.com', password: 'password123' });
  check('expired-trial user can still sign in', r.status === 200 && !!r.setCookie);
  r = await req('GET', `/api/clinics/${legacyId}/subscription`, undefined, legacyCookie);
  check('expired-trial user can still open the Subscribe screen', r.status === 200 && r.json.subscription.status === 'trial');
  // …and subscribing re-opens everything.
  r = await req('POST', `/api/clinics/${legacyId}/subscription/activate`, {}, legacyCookie);
  check('expired-trial clinic activates', r.status === 200 && r.json.subscription.status === 'active' && r.json.subscription.trialEndsAt === null);
  r = await req('GET', `/api/clinics/${legacyId}/dashboard`, undefined, legacyCookie);
  check('dashboard works again once active', r.status === 200);

  // --- 6. /api/config has no trialDays ----------------------------------
  r = await req('GET', '/api/config');
  check('config answers', r.status === 200 && r.json.ok === true);
  check('config has NO trialDays', !('trialDays' in r.json.paddle));
  check('config still carries price + catalogue', r.json.paddle.priceMonthly === 500
    && r.json.paddle.priceId === 'pri_01m8vc7jaa99zxdj0ah34cbq55');

  // --- 7. emails: paid welcome, no trial wording ------------------------
  const { renderWelcomeEmail, renderNotifyEmail } = require('../src/trial-emails');
  const welcome = renderWelcomeEmail({
    clinicName: 'Bright Steps ABA', name: 'Summit Clinic', sampleDataLoaded: true,
    branding: { name: 'Bright Steps ABA', tagline: 'Care that counts', accentColor: '#1a73e8' },
  });
  check('welcome subject is the paid welcome', welcome.subject === 'Welcome to Zenvy — complete your $500/month subscription, Bright Steps ABA');
  check('welcome HTML has NO trial wording', !/trial/i.test(welcome.html));
  check('welcome text has NO trial wording', !/trial/i.test(welcome.text));
  check('welcome says complete the $500/month subscription to start', /Complete your \$500\/month subscription to start using Zenvy/.test(welcome.html));
  const notify = renderNotifyEmail({
    clinicName: 'Bright Steps ABA', name: 'Summit Clinic', email: 'new@brightsteps.com',
    startedAt: '2026-12-02T22:00:00.000Z', sampleDataLoaded: true,
  });
  check('notify subject is the new-signup subject', notify.subject === 'New signup — Bright Steps ABA');
  check('notify has NO trial wording', !/trial/i.test(notify.subject) && !/trial/i.test(notify.html) && !/trial/i.test(notify.text));

  // Live send: the welcome email at verification carries no trial wording.
  process.env.RESEND_API_KEY = 're_test_key_for_pass11';
  const resendCalls = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com/')) {
      const body = JSON.parse(opts.body);
      resendCalls.push({ to: body.to, subject: body.subject, html: body.html, text: body.text });
      return { ok: true, status: 200, json: async () => ({ id: 're_test123' }) };
    }
    return realFetch(url, opts);
  };
  try {
    r = await req('POST', '/api/public/start-signup',
      { clinicName: 'Mailed Clinic', name: 'Mia Mailed', email: 'mailed11@example.com', password: 'Zenvy!2026-Secure' },
      null, ip(4));
    check('live signup returns 201', r.status === 201 && r.json.clinic.subscription_status === 'none');
    const codeCall = resendCalls.find((c) => (c.to || []).includes('mailed11@example.com') && /verification code/i.test(c.subject || ''));
    const mailedCode = codeCall.html.match(/(\d{6})/)[1];
    r = await req('POST', '/api/public/verify-email', { email: 'mailed11@example.com', code: mailedCode });
    check('live verification signs in', r.status === 200 && !!r.setCookie);
    const liveWelcome = resendCalls.find((c) => (c.to || []).includes('mailed11@example.com') && /Welcome to Zenvy/i.test(c.subject || ''));
    check('live welcome email sent at verification', !!liveWelcome);
    check('live welcome email has NO trial wording', !!liveWelcome && !/trial/i.test(liveWelcome.html) && !/trial/i.test(liveWelcome.text || ''));
    const liveNotify = resendCalls.find((c) => (c.to || []).includes('billing@zenvydigitals.online'));
    check('live notify email is the new-signup one', !!liveNotify && liveNotify.subject === 'New signup — Mailed Clinic');
  } finally {
    global.fetch = realFetch;
    delete process.env.RESEND_API_KEY;
  }

  // --- 8. Paddle subscription.created → active ---------------------------
  process.env.PADDLE_WEBHOOK_SECRET = 'test-webhook-secret';
  const webhookBody = (eventType, status, customData) => JSON.stringify({
    event_type: eventType,
    data: {
      id: 'sub_test_11', customer_id: 'ctm_test_11', status,
      custom_data: customData,
      current_billing_period: { ends_at: `${d(30)}T00:00:00Z` },
    },
  });
  const paddleSig = (secret, rawBody) => {
    const ts = Math.floor(Date.now() / 1000);
    const h1 = crypto.createHmac('sha256', secret).update(`${ts}:${rawBody}`).digest('hex');
    return `ts=${ts};h1=${h1}`;
  };
  const createdBody = webhookBody('subscription.created', 'active', { clinic_id: newClinicId });
  r = await req('POST', '/api/paddle/webhook', JSON.parse(createdBody), undefined, { 'Paddle-Signature': paddleSig('test-webhook-secret', createdBody) });
  check('subscription.created webhook handled', r.status === 200 && r.json.handled === true && r.json.status === 'active');
  r = await req('GET', `/api/clinics/${newClinicId}/subscription`, undefined, newCookie);
  check('webhook flipped the clinic to active', r.json.subscription.status === 'active' && r.json.subscription.trialEndsAt === null);
  r = await req('GET', `/api/clinics/${newClinicId}/dashboard`, undefined, newCookie);
  check('dashboard works once Paddle activates the clinic', r.status === 200);
  delete process.env.PADDLE_WEBHOOK_SECRET;

  // --- 9. frontend + legal pages: no trial wording ----------------------
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  check('frontend has a #subscribe signup screen', appJs.includes("location.hash === '#subscribe'") && appJs.includes('function showSubscribe'));
  check('frontend #trial hash renders subscribe with the ended notice', appJs.includes("showSubscribe('The free trial has ended — subscribe for $500/month to start.')"));
  check('frontend has NO "7-day free trial" wording', !appJs.includes('7-day free trial'));
  check('frontend has NO "Start free trial" wording', !appJs.includes('Start free trial'));
  check('frontend has NO trial banner', !appJs.includes('trial-banner') && !appJs.includes('trial-days'));
  check('frontend has NO "Start 7-day free trial" button', !appJs.includes('Start 7-day free trial'));
  check('frontend Subscribe screen says pay $500/month to start', appJs.includes('pay $500/month to start using Zenvy'));
  check('frontend has NO sub-trial action', !appJs.includes('sub-trial'));
  const styleCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  check('CSS has no trial-banner rules left', !styleCss.includes('trial-banner'));
  const terms = fs.readFileSync(path.join(__dirname, '..', 'public', 'terms.html'), 'utf8');
  check('Terms says "No free trial"', terms.includes('No free trial'));
  check('Terms has no other trial wording', !/trial/i.test(terms.replace(/No free trial/g, '')));
  const refund = fs.readFileSync(path.join(__dirname, '..', 'public', 'refund.html'), 'utf8');
  check('Refund says "Pay first — no free trial"', refund.includes('Pay first — no free trial'));
  check('Refund keeps "no refund for the current paid month"', refund.includes('We do not refund the month you have already paid for.'));
  check('Refund has no other free-trial wording', !/free trial/i.test(refund.replace(/no free trial/gi, '')));

  server.close();
  await memPool.end();
  console.log(`\n[test] pass11-trial: ${passed} checks passed`);
}

main().catch((err) => {
  global.fetch = realFetch;
  console.error('[test] pass11-trial FAILED:', err.message);
  process.exit(1);
});
