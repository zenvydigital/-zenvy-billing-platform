'use strict';

/**
 * Pass 19 Paddle wiring — one-time charge for wallet top-ups + auto-reload.
 *
 * The wallet (Pass 19) is funded by charging the clinic's SAVED
 * payment method once through Paddle (POST /transactions,
 * collection_mode 'automatic', a one-time price for the exact total).
 * The top-up amount is $50 or $100; a card pays a 4.5% convenience
 * fee ($52.25 / $104.50 charged), ACH pays 0% ($50.00 / $100.00).
 * The wallet is credited the TOP-UP AMOUNT ONLY — the fee is
 * Paddle's cut, never wallet credit. A declined card is a friendly
 * 402 with NOTHING credited; no saved card is a 400; a
 * configuration problem (Paddle not configured, or the one-time
 * price for this total not set up) is a 503. Auto-reload charges
 * the saved card the same way and never throws inside the submit
 * path. The charge helper NEVER charges more than the requested
 * total: it buys exactly one unit of the one-time price for that
 * total (Paddle transactions need a catalog price — there is no
 * ad-hoc amount on the endpoint; verified against Paddle's
 * developer docs, developer.paddle.com/build/transactions/
 * create-transaction, 2026-12-05).
 *
 * Covers:
 *   - src/paddle.js chargeSavedCard: the correct endpoint + body
 *     (POST /transactions, the one-time price for the total,
 *     customer_id, collection_mode 'automatic', currency USD);
 *     success returns the transaction id + 'completed' + the total;
 *     a past_due transaction throws PaddleChargeError
 *     'paddle_payment_failed'; a Paddle API error throws
 *     'paddle_api_error' with the Paddle detail preserved; a total
 *     with no configured price throws 'paddle_no_price'; no API
 *     key throws 'paddle_not_configured'; no customer id throws
 *     'paddle_no_customer'; a bad amount throws;
 *   - POST /wallet/topup: $50 ACH completes and credits $50.00
 *     (fee $0); $50 card completes, charges $52.25, credits $50.00
 *     ONLY; $100 card charges $104.50, credits $100.00; $100 ACH
 *     charges $100.00, credits $100.00; the completed top_up
 *     transaction carries the Paddle transaction id; a declined
 *     card is 402 with the friendly message (no raw Paddle
 *     internals), NOTHING credited, a 'failed' top_up recorded;
 *     no saved card is 400 (attach a card first), nothing
 *     recorded; Paddle not configured is 503, nothing credited;
 *     a $25 top-up is still 400 (only $50/$100);
 *   - maybeAutoReload: below $10 + on + a saved card charges and
 *     credits the reload amount (an 'auto_reload' completed row);
 *     a declined reload returns ok:false with the reason, credits
 *     NOTHING, records 'auto_reload_failed', and does NOT throw;
 *     a second call within 24h is deduped; no saved card records
 *     a failure with the 'no saved card' reason; at/above $10 and
 *     off are not attempted;
 *   - the submit integration: an overage submit that drops the
 *     wallet below $10 with auto-reload ON reloads it ($50) inside
 *     the submit — the submit still succeeds (200) and the wallet
 *     ends funded.
 *
 * Run with: node test/pass19-paddle.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass19-paddle-only';
process.env.NODE_ENV = 'test';
process.env.CREDENTIALS_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');
process.env.PADDLE_API_KEY = 'test-paddle-api-key-for-tests-only';
process.env.PADDLE_ENV = 'sandbox';
const PADDLE_PRICE_IDS = {
  5000: 'pri_test_topup_5000',
  5225: 'pri_test_topup_5225',
  10000: 'pri_test_topup_10000',
  10450: 'pri_test_topup_10450',
};
process.env.PADDLE_TOPUP_PRICE_5000 = PADDLE_PRICE_IDS[5000];
process.env.PADDLE_TOPUP_PRICE_5225 = PADDLE_PRICE_IDS[5225];
process.env.PADDLE_TOPUP_PRICE_10000 = PADDLE_PRICE_IDS[10000];
process.env.PADDLE_TOPUP_PRICE_10450 = PADDLE_PRICE_IDS[10450];

const assert = require('node:assert/strict');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const paddle = require('../src/paddle');
const { chargeSavedCard, PaddleChargeError, topUpPriceIdForAmount } = paddle;
const { maybeAutoReload } = require('../src/wallet');

// ---------------------------------------------------------------- mock Paddle
let paddleScenario = 'ok'; // 'ok' | 'declined' | 'api-error'
const paddleCalls = [];
function mockPaddleResponse(status, body) {
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: () => null },
    json: async () => body, text: async () => JSON.stringify(body),
  };
}
async function mockPaddleFetch(url, opts = {}) {
  const u = String(url);
  paddleCalls.push({ url: u, method: opts.method || 'GET', body: opts.body || null });
  if (u.includes('paddle.com') && u.endsWith('/transactions') && (opts.method || 'GET') === 'POST') {
    const body = JSON.parse(opts.body || '{}');
    const priceId = body.items && body.items[0] && body.items[0].price_id;
    const total = Number(Object.keys(PADDLE_PRICE_IDS).find((k) => PADDLE_PRICE_IDS[k] === priceId) || 0);
    if (paddleScenario === 'declined') {
      return mockPaddleResponse(201, {
        id: 'txn_test_declined', status: 'past_due', currency_code: 'USD',
        details: { totals: { total: String(total) } },
      });
    }
    if (paddleScenario === 'api-error') {
      return mockPaddleResponse(400, {
        error: { type: 'request_error', code: 'invalid_price', detail: 'Price not found in mock.' },
      });
    }
    return mockPaddleResponse(201, {
      id: `txn_test_${total}`, status: 'completed', currency_code: 'USD',
      details: { totals: { total: String(total) } },
    });
  }
  return mockPaddleResponse(404, { error: { type: 'request_error', code: 'not_found', detail: 'Not found in mock Paddle.' } });
}
paddle.__setFetchForTests(mockPaddleFetch);
function lastPaddleCall() {
  return paddleCalls[paddleCalls.length - 1];
}
function lastPaddleBody() {
  const c = lastPaddleCall();
  return c && c.body ? JSON.parse(c.body) : {};
}

// ---------------------------------------------------------------- mock Stedi (submit integration only)
const stediCalls = [];
async function mockStediFetch(url, opts = {}) {
  const u = String(url);
  stediCalls.push({ url: u, method: opts.method || 'GET', body: opts.body || null });
  if (u.includes('/raw-x12-submission')) {
    return {
      ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify({
        claimReference: { correlationId: 'corr-paddle-1', patientControlNumber: '1', payerID: '62308' },
        controlNumber: '000000001', editStatus: 'ACCEPTED', errors: [],
        warnings: [], status: 'accepted', tradingPartnerServiceId: '62308',
        x12: 'ISA*00*          *00*          *ZZ*STEDITEST      *ZZ*ZENVY          *261204*1620*U*00501*000000001*0*T*:~',
      }),
    };
  }
  return { ok: false, status: 404, headers: { get: () => null }, text: async () => JSON.stringify({ message: 'Not found in mock' }) };
}

const CUSTOMER_ID = 'ctm_test_paddle_123';
const PROVIDER = { npi: '1234567890', taxId: '123456789', taxonomy: '103K00000X', diagnosis: 'F84.0' };

async function main() {
  // ------------------------------------------------- charge helper (unit)
  check('topUpPriceIdForAmount: the 4 totals map to their one-time prices (5000/5225/10000/10450)',
    topUpPriceIdForAmount(5000) === PADDLE_PRICE_IDS[5000]
    && topUpPriceIdForAmount(5225) === PADDLE_PRICE_IDS[5225]
    && topUpPriceIdForAmount(10000) === PADDLE_PRICE_IDS[10000]
    && topUpPriceIdForAmount(10450) === PADDLE_PRICE_IDS[10450]
    && topUpPriceIdForAmount(2500) === null && topUpPriceIdForAmount(9999) === null);

  paddleCalls.length = 0;
  paddleScenario = 'ok';
  let charged = await chargeSavedCard({ customerId: CUSTOMER_ID, amountCents: 5225, description: 'Wallet top-up $50.00 by card' });
  check('chargeSavedCard $52.25: returns the transaction id + completed + the exact total',
    charged.transactionId === 'txn_test_5225' && charged.status === 'completed'
    && charged.totalCents === 5225 && charged.currencyCode === 'USD');
  check('chargeSavedCard: POSTs to /transactions with the one-time price for the total, the customer, collection_mode automatic, USD, quantity 1',
    lastPaddleCall().url.endsWith('/transactions') && lastPaddleCall().method === 'POST'
    && lastPaddleBody().items[0].price_id === PADDLE_PRICE_IDS[5225]
    && lastPaddleBody().items[0].quantity === 1
    && lastPaddleBody().customer_id === CUSTOMER_ID
    && lastPaddleBody().collection_mode === 'automatic'
    && lastPaddleBody().currency_code === 'USD'
    && lastPaddleBody().custom_data && lastPaddleBody().custom_data.kind === 'wallet_top_up');
  check('chargeSavedCard: it NEVER charges more than the requested total (the price IS the total — one unit, no extra line)',
    lastPaddleBody().items.length === 1
    && Object.keys(PADDLE_PRICE_IDS).find((k) => PADDLE_PRICE_IDS[k] === lastPaddleBody().items[0].price_id) === '5225');

  charged = await chargeSavedCard({ customerId: CUSTOMER_ID, amountCents: 5000, description: 'Wallet top-up $50.00 by ACH' });
  check('chargeSavedCard $50.00 (ACH): uses the $50 price, not the $52.25 card price',
    charged.totalCents === 5000 && lastPaddleBody().items[0].price_id === PADDLE_PRICE_IDS[5000]);

  paddleScenario = 'declined';
  let threw = null;
  try { await chargeSavedCard({ customerId: CUSTOMER_ID, amountCents: 5225, description: 'declined' }); } catch (err) { threw = err; }
  check('chargeSavedCard: a past_due transaction throws PaddleChargeError "paddle_payment_failed" (a decline)',
    threw instanceof PaddleChargeError && threw.code === 'paddle_payment_failed'
    && /declined/i.test(threw.message));

  paddleScenario = 'api-error';
  threw = null;
  try { await chargeSavedCard({ customerId: CUSTOMER_ID, amountCents: 5225, description: 'api error' }); } catch (err) { threw = err; }
  check('chargeSavedCard: a Paddle API error throws "paddle_api_error" with the Paddle detail preserved',
    threw instanceof PaddleChargeError && threw.code === 'paddle_api_error'
    && /Price not found in mock/i.test(threw.message));

  paddleScenario = 'ok';
  delete process.env.PADDLE_TOPUP_PRICE_5225;
  threw = null;
  try { await chargeSavedCard({ customerId: CUSTOMER_ID, amountCents: 5225, description: 'no price' }); } catch (err) { threw = err; }
  check('chargeSavedCard: a total with no configured one-time price throws "paddle_no_price" (fails loudly, never charges a wrong amount)',
    threw instanceof PaddleChargeError && threw.code === 'paddle_no_price'
    && /PADDLE_TOPUP_PRICE_5225/i.test(threw.message));
  process.env.PADDLE_TOPUP_PRICE_5225 = PADDLE_PRICE_IDS[5225];

  const savedKey = process.env.PADDLE_API_KEY;
  delete process.env.PADDLE_API_KEY;
  threw = null;
  try { await chargeSavedCard({ customerId: CUSTOMER_ID, amountCents: 5000, description: 'no key' }); } catch (err) { threw = err; }
  check('chargeSavedCard: no PADDLE_API_KEY throws "paddle_not_configured"',
    threw instanceof PaddleChargeError && threw.code === 'paddle_not_configured');
  process.env.PADDLE_API_KEY = savedKey;

  threw = null;
  try { await chargeSavedCard({ customerId: null, amountCents: 5000, description: 'no customer' }); } catch (err) { threw = err; }
  check('chargeSavedCard: no customer id throws "paddle_no_customer"',
    threw instanceof PaddleChargeError && threw.code === 'paddle_no_customer');
  threw = null;
  try { await chargeSavedCard({ customerId: CUSTOMER_ID, amountCents: 0, description: 'bad amount' }); } catch (err) { threw = err; }
  check('chargeSavedCard: a non-positive amount throws (never charges $0 or a negative amount)',
    threw instanceof PaddleChargeError);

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
  const stedi = require('../src/stedi');
  stedi.__setFetchForTests(mockStediFetch);

  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function req(method, p, body, useCookie) {
    const h = { 'Content-Type': 'application/json' };
    if (useCookie) h.Cookie = useCookie;
    const r = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const setCookie = r.headers.get('set-cookie');
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }

  // --- setup: owner + paid clinic + a saved Paddle customer -------------------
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
  r = await req('GET', `/api/clinics/${clinicId}/wallet`, undefined, ownerCookie);
  check('setup: wallet row exists (Core, $0 balance)', r.status === 200 && r.json.wallet.balanceCents === 0);
  const walletId = (await q('SELECT id FROM claim_wallets WHERE clinic_id = $1', [clinicId])).rows[0].id;
  const balance = async () => (await q('SELECT balance_cents FROM claim_wallets WHERE clinic_id = $1', [clinicId])).rows[0].balance_cents;
  const txCount = async (type, status) => (await q(
    `SELECT count(*)::int AS n FROM wallet_transactions WHERE wallet_id = $1 AND type = $2 AND ($3::text IS NULL OR status = $3)`,
    [walletId, type, status || null]
  )).rows[0].n;
  const setCustomer = async (id) => q('UPDATE claim_wallets SET paddle_customer_id = $2 WHERE clinic_id = $1', [clinicId, id]);
  await setCustomer(CUSTOMER_ID);

  // --- top-up success: ACH $50 -------------------------------------------------
  paddleCalls.length = 0;
  paddleScenario = 'ok';
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 5000, paymentMethod: 'ach' }, ownerCookie);
  check('POST /wallet/topup $50 ACH: 200, completed, $0 fee, $50 total, balance credited $50.00',
    r.status === 200 && r.json.status === 'completed' && r.json.amountCents === 5000
    && r.json.feeCents === 0 && r.json.totalCents === 5000 && r.json.paymentMethod === 'ach'
    && r.json.wallet.balanceCents === 5000 && r.json.paddleTransactionId === 'txn_test_5000'
    && /completed/i.test(r.json.note || ''));
  check('top-up ACH: Paddle was called with the $50 price (not the $52.25 card price) — ACH charges 0% extra',
    lastPaddleBody().items[0].price_id === PADDLE_PRICE_IDS[5000]
    && lastPaddleBody().customer_id === CUSTOMER_ID);
  check('top-up ACH: a completed top_up transaction (+5000) is recorded with the Paddle transaction id',
    (await txCount('top_up', 'completed')) === 1
    && (await q(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'top_up' ORDER BY id DESC LIMIT 1`, [walletId])).rows[0].amount_cents === 5000
    && (await q(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'top_up' ORDER BY id DESC LIMIT 1`, [walletId])).rows[0].balance_after_cents === 5000
    && /txn_test_5000/.test((await q(`SELECT description FROM wallet_transactions WHERE wallet_id = $1 AND type = 'top_up' ORDER BY id DESC LIMIT 1`, [walletId])).rows[0].description || ''));

  // --- top-up success: card $50 (fee is charged, NOT credited) ------------------
  paddleCalls.length = 0;
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 5000, paymentMethod: 'card' }, ownerCookie);
  check('POST /wallet/topup $50 card: 200, completed, $2.25 fee (4.5%), $52.25 total, balance credited $50.00 ONLY (not $52.25)',
    r.status === 200 && r.json.status === 'completed' && r.json.feeCents === 225
    && r.json.totalCents === 5225 && r.json.chargedCents === 5225
    && r.json.wallet.balanceCents === 10000 && r.json.paddleTransactionId === 'txn_test_5225');
  check('top-up card: Paddle was called with the $52.25 price (the fee is charged, not absorbed)',
    lastPaddleBody().items[0].price_id === PADDLE_PRICE_IDS[5225]);
  check('top-up card: the balance went $50.00 → $100.00 (the $2.25 fee was NOT credited)',
    (await balance()) === 10000);

  // --- top-up success: card $100 + ACH $100 ---------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 10000, paymentMethod: 'card' }, ownerCookie);
  check('POST /wallet/topup $100 card: $4.50 fee (4.5%), $104.50 total, balance credited $100.00 (now $200.00)',
    r.status === 200 && r.json.feeCents === 450 && r.json.totalCents === 10450
    && r.json.wallet.balanceCents === 20000 && lastPaddleBody().items[0].price_id === PADDLE_PRICE_IDS[10450]);
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 10000, paymentMethod: 'ach' }, ownerCookie);
  check('POST /wallet/topup $100 ACH: $0 fee, $100 total, balance credited $100.00 (now $300.00)',
    r.status === 200 && r.json.feeCents === 0 && r.json.totalCents === 10000
    && r.json.wallet.balanceCents === 30000 && lastPaddleBody().items[0].price_id === PADDLE_PRICE_IDS[10000]);

  // --- top-up failure: declined card -------------------------------------------------
  paddleScenario = 'declined';
  const balBeforeDecline = await balance();
  const failedBefore = await txCount('top_up', 'failed');
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 5000, paymentMethod: 'card' }, ownerCookie);
  check('POST /wallet/topup with a declined card: 402 with the FRIENDLY message (no raw Paddle internals)',
    r.status === 402 && /declined/i.test(r.json.error || '')
    && !/past_due/i.test(r.json.error || '') && !/txn_/i.test(r.json.error || ''));
  check('declined card: NOTHING is credited (balance unchanged) and a failed top_up is recorded',
    (await balance()) === balBeforeDecline
    && (await txCount('top_up', 'failed')) === failedBefore + 1
    && (await q(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'top_up' AND status = 'failed' ORDER BY id DESC LIMIT 1`, [walletId])).rows[0].balance_after_cents === balBeforeDecline);
  paddleScenario = 'ok';

  // --- top-up failure: no saved card ---------------------------------------------------
  await setCustomer(null);
  const topUpsBefore = (await q(`SELECT count(*)::int AS n FROM wallet_transactions WHERE wallet_id = $1 AND type = 'top_up'`, [walletId])).rows[0].n;
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 5000, paymentMethod: 'ach' }, ownerCookie);
  check('POST /wallet/topup with no saved card: 400 — attach a card in Billing Settings first',
    r.status === 400 && /card on file|attach a card/i.test(r.json.error || ''));
  check('no saved card: NOTHING is credited and NO top-up transaction is recorded (a validation error, not a charge attempt)',
    (await balance()) === balBeforeDecline
    && (await q(`SELECT count(*)::int AS n FROM wallet_transactions WHERE wallet_id = $1 AND type = 'top_up'`, [walletId])).rows[0].n === topUpsBefore);
  await setCustomer(CUSTOMER_ID);

  // --- top-up failure: Paddle not configured --------------------------------------------
  delete process.env.PADDLE_API_KEY;
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 5000, paymentMethod: 'ach' }, ownerCookie);
  check('POST /wallet/topup with Paddle not configured: 503 (a configuration problem, not a card decline)',
    r.status === 503 && /not configured/i.test(r.json.error || ''));
  check('Paddle not configured: NOTHING is credited and the failed attempt is recorded',
    (await balance()) === balBeforeDecline
    && (await txCount('top_up', 'failed')) === failedBefore + 2);
  process.env.PADDLE_API_KEY = 'test-paddle-api-key-for-tests-only';

  // --- top-up validation still first -------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 2500, paymentMethod: 'ach' }, ownerCookie);
  check('POST /wallet/topup $25: 400 — only $50 or $100 (validation runs before any charge)',
    r.status === 400 && /50|100/.test(r.json.error || ''));

  // --- maybeAutoReload: success ---------------------------------------------------------------
  await q('UPDATE claim_wallets SET balance_cents = 500, auto_reload_enabled = true, auto_reload_amount_cents = 5000, auto_reload_threshold_cents = 1000 WHERE clinic_id = $1', [clinicId]);
  paddleScenario = 'ok';
  let reloaded = await maybeAutoReload(q, clinicId);
  check('maybeAutoReload: balance $5.00 (below $10) + on + saved card → charged $52.25, credited $50.00 (balance $55.00), ok true',
    reloaded && reloaded.attempted === true && reloaded.ok === true
    && reloaded.transactionId === 'txn_test_5225' && reloaded.newBalanceCents === 5500
    && reloaded.amountCents === 5000 && reloaded.totalCents === 5225
    && (await balance()) === 5500);
  check('maybeAutoReload success: a completed auto_reload transaction (+5000) is recorded with the Paddle transaction id',
    (await txCount('auto_reload', 'completed')) === 1
    && (await q(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'auto_reload' ORDER BY id DESC LIMIT 1`, [walletId])).rows[0].amount_cents === 5000
    && /txn_test_5225/.test((await q(`SELECT description FROM wallet_transactions WHERE wallet_id = $1 AND type = 'auto_reload' ORDER BY id DESC LIMIT 1`, [walletId])).rows[0].description || ''));

  // --- maybeAutoReload: declined (never throws) ----------------------------------------------------
  await q('UPDATE claim_wallets SET balance_cents = 500 WHERE clinic_id = $1', [clinicId]);
  paddleScenario = 'declined';
  let didThrow = false;
  try { reloaded = await maybeAutoReload(q, clinicId); } catch { didThrow = true; }
  check('maybeAutoReload: a declined reload does NOT throw (the submit path must never crash on a reload)',
    didThrow === false && reloaded && reloaded.attempted === true && reloaded.ok === false
    && /declined/i.test(reloaded.reason || ''));
  check('maybeAutoReload declined: NOTHING is credited (balance still $5.00) and the failure is recorded once',
    (await balance()) === 500 && (await txCount('auto_reload_failed', 'failed')) === 1);
  reloaded = await maybeAutoReload(q, clinicId);
  check('maybeAutoReload: a second call within 24h is deduped — no second failed row, no second charge attempt',
    reloaded && reloaded.attempted === true && reloaded.ok === false && reloaded.deduped === true
    && (await txCount('auto_reload_failed', 'failed')) === 1);
  paddleScenario = 'ok';

  // --- maybeAutoReload: no saved card ----------------------------------------------------------------
  await q(`DELETE FROM wallet_transactions WHERE wallet_id = $1 AND type = 'auto_reload_failed'`, [walletId]);
  await setCustomer(null);
  reloaded = await maybeAutoReload(q, clinicId);
  check('maybeAutoReload: no saved card → attempted, ok false, "no saved card" reason, balance untouched',
    reloaded && reloaded.attempted === true && reloaded.ok === false
    && /no saved card/i.test(reloaded.reason || '')
    && (await balance()) === 500
    && (await txCount('auto_reload_failed', 'failed')) === 1);
  await setCustomer(CUSTOMER_ID);

  // --- maybeAutoReload: not attempted ------------------------------------------------------------------
  await q('UPDATE claim_wallets SET balance_cents = 1500 WHERE clinic_id = $1', [clinicId]);
  await q(`DELETE FROM wallet_transactions WHERE wallet_id = $1 AND type = 'auto_reload_failed'`, [walletId]);
  reloaded = await maybeAutoReload(q, clinicId);
  check('maybeAutoReload: balance $15.00 (at/above $10) → not attempted, no failed row',
    reloaded && reloaded.attempted === false && reloaded.ok === false
    && (await txCount('auto_reload_failed', 'failed')) === 0);
  await q('UPDATE claim_wallets SET balance_cents = 500, auto_reload_enabled = false WHERE clinic_id = $1', [clinicId]);
  reloaded = await maybeAutoReload(q, clinicId);
  check('maybeAutoReload: auto-reload OFF + low balance → not attempted, no failed row',
    reloaded && reloaded.attempted === false && reloaded.ok === false
    && (await txCount('auto_reload_failed', 'failed')) === 0);

  // --- submit integration: an overage submit reloads a low wallet inside the submit ----------------------
  // The submit route needs the clinic's Stedi credentials saved first.
  const STEDI_KEY = 'st_test_FAKEKEY_for_tests_only_12345678';
  r = await req('POST', `/api/clinics/${clinicId}/connections/stedi/credentials`,
    { fields: { api_key: STEDI_KEY, environment: 'sandbox' } }, ownerCookie);
  check('setup: Stedi credentials saved (sandbox) for the submit integration', r.status === 201);
  const patient = (await q(
    `INSERT INTO patients (clinic_id, initials, payer, member_id,
       first_name, last_name, date_of_birth, gender,
       address_line1, city, state, zip)
     VALUES ($1, 'L.M.', 'Cigna', 'M12345', 'Liam', 'Morgan', '2018-03-15', 'M',
       '456 Oak St', 'Fort Lauderdale', 'FL', '33301') RETURNING *`,
    [clinicId]
  )).rows[0];
  await q("INSERT INTO verifications (clinic_id, patient_id, payer, status) VALUES ($1, $2, 'Cigna', 'eligible')", [clinicId, patient.id]);
  const auth = (await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes,
       total_units, units_used, start_date, end_date, status)
     VALUES ($1, $2, 'AUTH-987', 'Cigna', '97153,97155', 1000, 0, '2026-01-01', '2027-12-31', 'active') RETURNING *`,
    [clinicId, patient.id]
  )).rows[0];
  const claim = (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code,
                         units, billed_amount, status)
     VALUES ($1, $2, $3, '2026-11-15', '97153', 4, 240.00, 'ready') RETURNING *`,
    [clinicId, patient.id, auth.id]
  )).rows[0];
  // Core, 1,000 used (the next claim is overage), $1.00 in the wallet,
  // auto-reload ON ($50): the submit deducts $0.45 (balance $0.55,
  // below $10) and the reload charges $52.25 + credits $50.00.
  await q("UPDATE clinics SET plan = 'core', claims_used_this_month = 1000 WHERE id = $1", [clinicId]);
  await q('UPDATE claim_wallets SET balance_cents = 100, auto_reload_enabled = true, auto_reload_amount_cents = 5000 WHERE clinic_id = $1', [clinicId]);
  const reloadsBefore = await txCount('auto_reload', 'completed');
  const dedsBefore = await txCount('claim_deduction', 'completed');
  paddleScenario = 'ok';
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [claim.id], payerId: '62308', ...PROVIDER }, ownerCookie);
  check('submit integration: an overage submit with auto-reload ON still succeeds (200) and Stedi IS called',
    r.status === 200 && stediCalls.some((c) => c.url.includes('/raw-x12-submission')));
  check('submit integration: the overage deducted $0.45 AND the reload credited $50.00 (balance $1.00 → $50.55)',
    (await balance()) === 5055
    && (await txCount('claim_deduction', 'completed')) === dedsBefore + 1
    && (await txCount('auto_reload', 'completed')) === reloadsBefore + 1);

  server.close();
  stedi.__setFetchForTests(null);
  paddle.__setFetchForTests(null);

  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
