'use strict';

/**
 * Pass 8.3 + 8.4 verification test — billing screen data + Zenvy-branded
 * payment email.
 *
 * Runs the real Express app over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real keys, no real data.
 * Paddle API + Resend are stubbed by intercepting global fetch (like
 * pass5-emails): api.paddle.com / sandbox-api.paddle.com calls get
 * canned JSON (and are recorded), api.resend.com calls are recorded,
 * everything else (localhost) goes to the real fetch.
 *
 * Covers:
 *   - GET subscription shows autoRenew, nextBillingDate and
 *     paymentMethodLast4 from the stored columns (no Paddle call).
 *   - payment last4 fetched from the mocked Paddle API when the column
 *     is empty, and cached on the clinic row.
 *   - billing-portal returns the mocked portal URL when configured,
 *     and configured:false + a plain note when PADDLE_API_KEY is unset
 *     (or the clinic has no Paddle customer).
 *   - cancel with a Paddle subscription → POST /subscriptions/{id}/cancel
 *     with effective_from next_billing_period (the verified Paddle
 *     cancel operation), local status STAYS active,
 *     paddle_cancel_at_period_end true, note names the real
 *     next-billing date.
 *   - cancel without a Paddle subscription id → immediate local cancel
 *     (old behaviour, audit via 'manual-no-paddle').
 *   - cancel with a Paddle subscription id but no API key → 503 honest,
 *     local status unchanged.
 *   - transaction.completed webhook (signed like pass3) → clinic
 *     paddle_next_billed_at updated, payment email sent via mocked
 *     Resend containing the amount, period and next billing date,
 *     audit has a payment-received row, webhook returns 200.
 *   - transaction.completed with mocked Resend failing (500) → webhook
 *     STILL returns 200.
 *   - subscription.updated carrying scheduled_change cancel →
 *     paddle_cancel_at_period_end stored true (autoRenew false).
 *   - unknown-clinic transaction → acknowledged 200, no crash.
 *   - payment email falls back to the clinic user's email when the
 *     clinic has no contact_email.
 *   - legacy trial clinics show autoRenew false, nextBillingDate null
 *     (a trial has not paid — it has no billing date; the trial end
 *     is trialEndsAt, Pass 16), and trialExpired false while the
 *     trial is still running.
 *
 * Run with: node test/pass8-billing.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass8-only';
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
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

  // --- stub fetch: Paddle API + Resend recorded, localhost real -------
  process.env.PADDLE_API_KEY = 'test_paddle_api_key';
  process.env.PADDLE_ENV = 'sandbox';
  process.env.RESEND_API_KEY = 're_test_key_for_pass8';
  process.env.PADDLE_WEBHOOK_SECRET = 'test-webhook-secret';
  const paddleCalls = [];
  const resendCalls = [];
  let resendMode = 'ok'; // 'ok' | 'fail'
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://sandbox-api.paddle.com/') || u.startsWith('https://api.paddle.com/')) {
      const body = opts && opts.body ? JSON.parse(opts.body) : undefined;
      paddleCalls.push({ method: opts ? opts.method : 'GET', url: u, body });
      if (u.includes('/payment-methods')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'paymtd_test_1', type: 'card', card: { type: 'visa', last4: '4242', expiry_month: 12, expiry_year: 2028, cardholder_name: 'Test Owner' } }], meta: { pagination: { per_page: 10, has_more: false } } }) };
      }
      if (u.includes('/portal-sessions')) {
        return { ok: true, status: 201, json: async () => ({ data: { id: 'cpls_test_1', customer_id: 'ctm_test_123', urls: { general: { overview: 'https://customer-portal.paddle.com/cpl_test?action=overview&token=test-token' }, subscriptions: [] } } }) };
      }
      if (u.includes('/subscriptions/') && u.endsWith('/cancel')) {
        return { ok: true, status: 200, json: async () => ({ data: { id: 'sub_test_123', status: 'active', scheduled_change: { action: 'cancel', effective_at: '2026-12-31T00:00:00Z' } } }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: { type: 'not_found', detail: 'mock: unknown Paddle path' } }) };
    }
    if (u.startsWith('https://api.resend.com/')) {
      const body = JSON.parse(opts.body);
      resendCalls.push({ url: u, to: body.to, subject: body.subject, html: body.html, from: body.from });
      if (resendMode === 'fail') {
        return { ok: false, status: 500, json: async () => ({ message: 'mock Resend failure' }) };
      }
      return { ok: true, status: 200, json: async () => ({ id: 're_test123' }) };
    }
    return realFetch(url, opts);
  };

  const app = require('../src/index');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  let cookie = '';
  async function req(method, path, body, useCookie, extraHeaders) {
    const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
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
  const d = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const ts = (n) => new Date(Date.now() + n * 86400000).toISOString();
  const paddleSig = (secret, rawBody) => {
    const t = Math.floor(Date.now() / 1000);
    const h1 = crypto.createHmac('sha256', secret).update(`${t}:${rawBody}`).digest('hex');
    return `ts=${t};h1=${h1}`;
  };
  async function postWebhook(payloadObj) {
    const raw = JSON.stringify(payloadObj);
    return req('POST', '/api/paddle/webhook', JSON.parse(raw), undefined, { 'Paddle-Signature': paddleSig('test-webhook-secret', raw) });
  }
  async function clinicRow(id) {
    const { rows } = await memPool.query('SELECT * FROM clinics WHERE id = $1', [id]);
    return rows[0];
  }

  // --- bootstrap ------------------------------------------------------
  let r = await req('GET', '/health');
  check('health answers, db up, version pass8', r.status === 200 && r.json.ok && r.json.db === 'up' && r.json.version === '0.7.0-pass8');

  r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('owner login works', r.status === 200 && !!cookie);
  const ownerCookie = cookie;

  // --- clinic A: Paddle clinic (seeded billing columns) ----------------
  r = await req('POST', '/api/clinics', { name: 'Paddle Clinic A', city: 'Columbus', state: 'OH' }, ownerCookie);
  check('clinic A created', r.status === 201);
  const clinicA = r.json.clinic.id;
  r = await req('PATCH', `/api/clinics/${clinicA}`, { contact_email: 'owner@clinica.example' }, ownerCookie);
  check('clinic A contact email set', r.status === 200 && r.json.clinic.contact_email === 'owner@clinica.example');
  await memPool.query(
    `UPDATE clinics SET subscription_status = 'active', paddle_customer_id = 'ctm_test_123',
       paddle_subscription_id = 'sub_test_123', paddle_next_billed_at = $2,
       paddle_payment_last4 = '9876', paddle_cancel_at_period_end = FALSE WHERE id = $1`,
    [clinicA, ts(30)]
  );

  // --- GET subscription: stored columns, no Paddle call ----------------
  const pmBefore = paddleCalls.filter((c) => c.url.includes('/payment-methods')).length;
  r = await req('GET', `/api/clinics/${clinicA}/subscription`, undefined, ownerCookie);
  check('GET subscription shows autoRenew true for active', r.status === 200 && r.json.subscription.autoRenew === true);
  check('GET subscription shows nextBillingDate from stored column', r.json.subscription.nextBillingDate === d(30));
  check('GET subscription shows paymentMethodLast4 from stored column', r.json.subscription.paymentMethodLast4 === '9876');
  check('GET subscription shows cancelAtPeriodEnd false', r.json.subscription.cancelAtPeriodEnd === false);
  check('GET subscription shows manageBilling configured', r.json.subscription.manageBilling && r.json.subscription.manageBilling.configured === true);
  check('stored last4 does NOT call the Paddle API', paddleCalls.filter((c) => c.url.includes('/payment-methods')).length === pmBefore);

  // --- last4 fetched from Paddle when the column is empty, then cached --
  await memPool.query('UPDATE clinics SET paddle_payment_last4 = NULL WHERE id = $1', [clinicA]);
  r = await req('GET', `/api/clinics/${clinicA}/subscription`, undefined, ownerCookie);
  check('empty last4 column is fetched from the Paddle API', r.status === 200 && r.json.subscription.paymentMethodLast4 === '4242');
  check('Paddle payment-methods endpoint was called for the customer', paddleCalls.some((c) => c.method === 'GET' && c.url === 'https://sandbox-api.paddle.com/customers/ctm_test_123/payment-methods'));
  check('fetched last4 is cached on the clinic row', (await clinicRow(clinicA)).paddle_payment_last4 === '4242');

  // --- billing portal ---------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/subscription/billing-portal`, undefined, ownerCookie);
  check('billing-portal returns the mocked Paddle portal URL', r.status === 200 && r.json.ok === true && r.json.url === 'https://customer-portal.paddle.com/cpl_test?action=overview&token=test-token');
  check('portal session was created with the subscription id', paddleCalls.some((c) => c.method === 'POST' && c.url.endsWith('/portal-sessions') && JSON.stringify(c.body || {}).includes('sub_test_123')));

  delete process.env.PADDLE_API_KEY;
  r = await req('GET', `/api/clinics/${clinicA}/subscription/billing-portal`, undefined, ownerCookie);
  check('billing-portal without API key returns configured:false + plain note', r.status === 200 && r.json.configured === false && r.json.url === null && /Paddle checkout is not set up yet/.test(r.json.note || '') && /billing@zenvydigitals\.online/.test(r.json.note || ''));
  process.env.PADDLE_API_KEY = 'test_paddle_api_key';

  // --- cancel via Paddle (period end) ------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/subscription/cancel`, {}, ownerCookie);
  check('Paddle cancel returns 200', r.status === 200 && r.json.ok === true);
  check('Paddle cancel calls POST /subscriptions/{id}/cancel with effective_from next_billing_period',
    paddleCalls.some((c) => c.method === 'POST' && c.url === 'https://sandbox-api.paddle.com/subscriptions/sub_test_123/cancel' && c.body && c.body.effective_from === 'next_billing_period'));
  check('Paddle cancel keeps local status active', r.json.subscription.status === 'active');
  check('Paddle cancel sets cancelAtPeriodEnd true', r.json.subscription.cancelAtPeriodEnd === true);
  check('Paddle cancel flips autoRenew off', r.json.subscription.autoRenew === false);
  check('Paddle cancel note names the real next-billing date', typeof r.json.note === 'string' && r.json.note.includes(d(30)));
  check('Paddle cancel persisted on the clinic row', (await clinicRow(clinicA)).paddle_cancel_at_period_end === true);

  r = await req('GET', `/api/clinics/${clinicA}/audit?limit=500`, undefined, ownerCookie);
  const cancelAudit = r.json.audit.find((a) => a.entity === 'subscription' && a.action === 'cancel');
  check('audit records the Paddle cancel', !!cancelAudit && cancelAudit.detail && cancelAudit.detail.via === 'paddle' && cancelAudit.detail.effective === 'next_billing_period');

  // --- cancel without API key → 503, status unchanged ----------------------
  delete process.env.PADDLE_API_KEY;
  r = await req('POST', `/api/clinics/${clinicA}/subscription/cancel`, {}, ownerCookie);
  check('cancel with Paddle subscription but no API key → 503 honest', r.status === 503 && /Paddle is not connected/.test(r.json.error || ''));
  check('503 cancel leaves local status unchanged', (await clinicRow(clinicA)).subscription_status === 'active');
  process.env.PADDLE_API_KEY = 'test_paddle_api_key';

  // --- transaction.completed webhook → email + next billing date ----------
  const txnPayload = {
    event_type: 'transaction.completed',
    event_id: 'evt_test_txn_1',
    data: {
      id: 'txn_test_1', status: 'completed', customer_id: 'ctm_test_123', subscription_id: 'sub_test_123',
      currency_code: 'USD', custom_data: { clinic_id: clinicA },
      billing_period: { starts_at: ts(0), ends_at: ts(30) },
      details: { totals: { subtotal: '50000', tax: '0', total: '50000', currency_code: 'USD' } },
    },
  };
  const resendBefore = resendCalls.length;
  r = await postWebhook(txnPayload);
  check('transaction.completed webhook returns 200 handled', r.status === 200 && r.json.handled === true);
  check('transaction updates paddle_next_billed_at', (await clinicRow(clinicA)).paddle_next_billed_at !== null
    && new Date((await clinicRow(clinicA)).paddle_next_billed_at).toISOString().slice(0, 10) === d(30));
  check('payment email was sent via Resend', resendCalls.length === resendBefore + 1);
  const receipt = resendCalls[resendCalls.length - 1];
  check('payment email goes to the clinic owner email', (receipt.to || []).includes('owner@clinica.example'));
  check('payment email subject carries the real amount', receipt.subject === 'Your Zenvy payment receipt — $500.00');
  check('payment email body has amount, period and next billing date',
    receipt.html.includes('$500.00') && receipt.html.includes(d(0)) && receipt.html.includes(d(30)));
  check('payment email says Paddle also sends its own receipt', /Paddle also sends its own receipt automatically/.test(receipt.html));
  check('payment email links the app', receipt.html.includes('https://app.zenvydigitals.online'));
  r = await req('GET', `/api/clinics/${clinicA}/audit?limit=500`, undefined, ownerCookie);
  const payAudit = r.json.audit.find((a) => a.entity === 'subscription' && a.action === 'payment-received');
  check('audit has a payment-received row with amount + transaction id',
    !!payAudit && payAudit.detail && payAudit.detail.amount === 500 && payAudit.detail.paddle_transaction_id === 'txn_test_1');

  // --- Resend failing → webhook STILL 200 ----------------------------------
  resendMode = 'fail';
  const txnPayload2 = { ...txnPayload, event_id: 'evt_test_txn_2', data: { ...txnPayload.data, id: 'txn_test_2' } };
  r = await postWebhook(txnPayload2);
  check('transaction.completed with Resend failing still returns 200', r.status === 200 && r.json.handled === true);
  resendMode = 'ok';

  // --- subscription.updated with scheduled_change cancel -------------------
  await memPool.query('UPDATE clinics SET paddle_cancel_at_period_end = FALSE WHERE id = $1', [clinicA]);
  const updPayload = {
    event_type: 'subscription.updated',
    event_id: 'evt_test_upd_1',
    data: {
      id: 'sub_test_123', customer_id: 'ctm_test_123', status: 'active',
      custom_data: { clinic_id: clinicA },
      current_billing_period: { starts_at: ts(0), ends_at: ts(30) },
      scheduled_change: { action: 'cancel', effective_at: ts(30) },
    },
  };
  r = await postWebhook(updPayload);
  check('subscription.updated with scheduled_change cancel → 200', r.status === 200 && r.json.handled === true);
  r = await req('GET', `/api/clinics/${clinicA}/subscription`, undefined, ownerCookie);
  check('scheduled_change cancel stored as cancelAtPeriodEnd true', r.json.subscription.cancelAtPeriodEnd === true);
  check('scheduled cancel flips autoRenew off', r.json.subscription.autoRenew === false);
  check('subscription.updated also refreshes nextBillingDate', r.json.subscription.nextBillingDate === d(30));

  // --- unknown-clinic transaction → acknowledged, no crash ------------------
  r = await postWebhook({
    event_type: 'transaction.completed', event_id: 'evt_test_txn_9',
    data: { id: 'txn_test_9', status: 'completed', currency_code: 'USD', custom_data: { clinic_id: 999999 }, billing_period: { starts_at: ts(0), ends_at: ts(30) }, details: { totals: { total: '50000' } } },
  });
  check('unknown-clinic transaction acknowledged 200, not crashed', r.status === 200 && r.json.handled === false);

  // --- clinic B: no Paddle subscription → immediate local cancel ------------
  r = await req('POST', '/api/clinics', { name: 'Manual Clinic B', state: 'OH' }, ownerCookie);
  check('clinic B created', r.status === 201);
  const clinicB = r.json.clinic.id;
  r = await req('POST', `/api/clinics/${clinicB}/subscription/activate`, {}, ownerCookie);
  check('clinic B activated manually', r.status === 200 && r.json.subscription.status === 'active');
  r = await req('POST', `/api/clinics/${clinicB}/subscription/cancel`, {}, ownerCookie);
  check('cancel without Paddle subscription → immediate local cancel', r.status === 200 && r.json.subscription.status === 'cancelled');
  r = await req('GET', `/api/clinics/${clinicB}/audit?limit=500`, undefined, ownerCookie);
  const manualCancel = r.json.audit.find((a) => a.entity === 'subscription' && a.action === 'cancel');
  check('manual cancel audited via manual-no-paddle', !!manualCancel && manualCancel.detail && manualCancel.detail.via === 'manual-no-paddle');
  r = await req('GET', `/api/clinics/${clinicB}/subscription/billing-portal`, undefined, ownerCookie);
  check('billing-portal with no Paddle customer returns configured:false', r.status === 200 && r.json.configured === false && r.json.url === null);

  // --- clinic C: no contact_email → email falls back to clinic user ---------
  r = await req('POST', '/api/clinics', { name: 'Fallback Clinic C', state: 'OH' }, ownerCookie);
  check('clinic C created', r.status === 201);
  const clinicC = r.json.clinic.id;
  r = await req('POST', '/api/auth/register', { name: 'Clara Clinic', email: 'c-owner@clinicc.example', password: 'password123', role: 'clinic', clinic_id: clinicC }, ownerCookie);
  check('clinic C user (role clinic) created', r.status === 201);
  const resendBeforeC = resendCalls.length;
  r = await postWebhook({
    event_type: 'transaction.completed', event_id: 'evt_test_txn_c',
    data: { id: 'txn_test_c', status: 'completed', currency_code: 'USD', custom_data: { clinic_id: clinicC }, billing_period: { starts_at: ts(0), ends_at: ts(30) }, details: { totals: { total: '50000' } } },
  });
  check('transaction for clinic C returns 200 handled', r.status === 200 && r.json.handled === true);
  check('payment email falls back to the clinic user email',
    resendCalls.length === resendBeforeC + 1 && (resendCalls[resendCalls.length - 1].to || []).includes('c-owner@clinicc.example'));

  // --- legacy trial clinic: autoRenew false, NO billing date (Pass 16) ---
  // Pass 11: no new trial can start (410), so a legacy trial is seeded
  // directly in the DB — the state a pre-Pass-11 trial clinic is in.
  r = await req('POST', '/api/clinics', { name: 'Legacy Trial Clinic D', state: 'OH' }, ownerCookie);
  check('clinic D created', r.status === 201);
  const clinicD = r.json.clinic.id;
  r = await req('POST', `/api/clinics/${clinicD}/subscription/trial`, {}, ownerCookie);
  check('starting a trial is gone (410)', r.status === 410 && /Free trial has ended/.test(r.json.error || ''));
  await memPool.query("UPDATE clinics SET subscription_status = 'trial', trial_ends_at = $1 WHERE id = $2", [d(7), clinicD]);
  r = await req('GET', `/api/clinics/${clinicD}/subscription`, undefined, ownerCookie);
  check('legacy trial shows autoRenew false, no billing date, trial end separate, not expired',
    r.json.subscription.status === 'trial' && r.json.subscription.autoRenew === false && r.json.subscription.nextBillingDate === null && r.json.subscription.trialEndsAt === d(7) && r.json.subscription.trialExpired === false && r.json.subscription.planName === 'Zenvy Billing');

  server.close();
  await memPool.end();
  global.fetch = realFetch;
  delete process.env.PADDLE_API_KEY;
  delete process.env.PADDLE_ENV;
  delete process.env.RESEND_API_KEY;
  delete process.env.PADDLE_WEBHOOK_SECRET;
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  global.fetch = realFetch;
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
