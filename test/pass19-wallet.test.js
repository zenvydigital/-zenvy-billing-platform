'use strict';

/**
 * Pass 19 — Prepaid Claim Wallet + 3-Tier Pricing tests.
 *
 * The owner's rules: three tiers (Core $500/mo / 1,000 claims,
 * Growth $799/mo / 2,500 claims, Enterprise $1,199/mo / 5,000
 * claims), NO $0.40 flat rate anywhere. The wallet is for OVERAGE
 * claims only — included claims are free and only deduct from the
 * tier's allowance. Per-claim costs are NEVER paid out of the
 * owner's pocket: the clinic prepays $50 or $100 at a time, and an
 * overage claim deducts the tier's rate ($0.45 / $0.35 / $0.25).
 * ACH top-ups are free; a card pays a 4.5% convenience fee. Annual
 * billing is 2 months free (10x monthly). BYOK clinics skip the
 * wallet entirely. A Stedi rejection refunds the overage in full —
 * a rejected claim never costs the clinic. An empty wallet blocks
 * the submit with 402 and Stedi is NEVER called (zero-loss).
 *
 * Covers:
 *   - migration 030: the plans table seeded with the 3 tiers (exact
 *     prices + included claims + overage rates), claim_wallets +
 *     wallet_transactions tables, and the
 *     plan/billing_mode/billing_period/claims_used_this_month/
 *     claims_month/pending_* columns on clinics;
 *   - src/wallet.js helpers: PLANS, cardFeeCents (4.5% card, 0%
 *     ACH), validateTopUpAmount (only 5000/10000), getPlan /
 *     isValidPlan / isValidBillingPeriod, nextMonth / currentMonth;
 *   - routes: GET /wallet (balance, plan, included/used/remaining,
 *     overage rate, auto-reload, recent transactions, all 3 plans);
 *     POST /wallet/topup (ach 0% fee, card 4.5% fee, invalid amount
 *     400, PENDING — the balance is NOT credited, because no Paddle
 *     one-time charge helper exists); POST /wallet/auto-reload;
 *     POST /wallet/billing-mode (byok needs Stedi credentials first,
 *     else 400); POST /wallet/plan (recorded as PENDING, applies
 *     next month, counter not reset); GET /api/admin/wallets
 *     (platform owner only, low-balance flags; a clinic user 403;
 *     a viewer 403 on writes, 200 on reads);
 *   - maybeAutoReload: below $10 + on → an attempt is recorded as
 *     failed (no Paddle charge helper) and the balance is untouched;
 *     at/above $10 → no attempt; off → no attempt; a second call
 *     within 24h is deduped (no second attempt row);
 *   - the submit hook (src/routes/stedi.js): the 1,000th Core claim
 *     is free (no deduction, counter increments); the 1,001st with
 *     an empty wallet is 402 with the exact message and Stedi is NOT
 *     called; with a funded wallet the 1,001st deducts $0.45;
 *     Growth deducts $0.35, Enterprise $0.25; a Stedi rejection
 *     refunds the overage in full (balance + counter restored);
 *     BYOK skips the wallet entirely (no deduction, no counter);
 *     an expired Test Pass still gets the 402 test-pass message
 *     (the wallet never runs for a locked clinic) and Stedi is NOT
 *     called; the monthly counter resets on month rollover and a
 *     pending plan applies from its month;
 *   - frontend (vm): walletSectionHtml renders the balance (big,
 *     tabular-nums), the plan card + included/used/remaining + the
 *     progress bar, the overage rate, Top Up $50 / $100 with the ACH
 *     default + the 4.5% card fee, the Auto-Reload toggle, the
 *     Wallet/BYOK toggle, the 3-tier plan switcher with the annual
 *     prices, and the recent-transactions table — and never shows
 *     the old $0.40 flat rate; renderSubscribe wires the wallet
 *     section into the Subscribe tab.
 *
 * Run with: node test/pass19-wallet.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass19-only';
process.env.NODE_ENV = 'test';
process.env.CREDENTIALS_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');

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
  PLANS, PLAN_CODES, INSUFFICIENT_WALLET_MESSAGE,
  cardFeeCents, validateTopUpAmount, getPlan,
  isValidPlan, isValidBillingPeriod, nextMonth, currentMonth,
  maybeAutoReload,
} = require('../src/wallet');
const { TEST_PASS_EXPIRED_MESSAGE } = require('../src/test-pass');

const STEDI_KEY = 'st_test_FAKEKEY_for_tests_only_12345678';
const PROVIDER = { npi: '1234567890', taxId: '123456789', taxonomy: '103K00000X', diagnosis: 'F84.0' };

// ---------------------------------------------------------------- mock Stedi
const stediCalls = [];
let scenario = 'ok';
function mockResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) };
}
async function mockStediFetch(url, opts = {}) {
  const u = String(url);
  stediCalls.push({ url: u, method: opts.method || 'GET', body: opts.body || null });
  if (u.includes('/raw-x12-submission')) {
    if (scenario === 'edit-rejected') {
      return mockResponse(200, {
        claimReference: { correlationId: null, patientControlNumber: '1', payerID: '62308' },
        controlNumber: '000000001', editStatus: 'REJECTED',
        errors: ['Loop 2300 CLM02 is missing'], warnings: [], status: 'rejected',
        tradingPartnerServiceId: '62308', x12: null,
      });
    }
    return mockResponse(200, {
      claimReference: { correlationId: 'corr-abc-123', patientControlNumber: '1', payerID: '62308' },
      controlNumber: '000000001', editStatus: 'ACCEPTED', errors: [],
      warnings: [], status: 'accepted', tradingPartnerServiceId: '62308',
      x12: 'ISA*00*          *00*          *ZZ*STEDITEST      *ZZ*ZENVY          *261204*1620*U*00501*000000001*0*T*:~',
    });
  }
  return mockResponse(404, { message: 'Not found in mock' });
}
function callsTo(fragment) { return stediCalls.filter((c) => c.url.includes(fragment)); }

async function main() {
  const stedi = require('../src/stedi');
  stedi.__setFetchForTests(mockStediFetch);

  // ------------------------------------------------- helpers (pure units)
  check('PLANS: exactly 3 tiers — core, growth, enterprise',
    JSON.stringify(PLAN_CODES) === '["core","growth","enterprise"]');
  check('PLANS Core: $500/mo, $5,000/yr (2 months free), 1,000 claims, $0.45 overage',
    PLANS.core.monthlyPriceCents === 50000 && PLANS.core.annualPriceCents === 500000
    && PLANS.core.includedClaims === 1000 && PLANS.core.overageRateCents === 45);
  check('PLANS Growth: $799/mo, $7,990/yr, 2,500 claims, $0.35 overage',
    PLANS.growth.monthlyPriceCents === 79900 && PLANS.growth.annualPriceCents === 799000
    && PLANS.growth.includedClaims === 2500 && PLANS.growth.overageRateCents === 35);
  check('PLANS Enterprise: $1,199/mo, $11,990/yr, 5,000 claims, $0.25 overage',
    PLANS.enterprise.monthlyPriceCents === 119900 && PLANS.enterprise.annualPriceCents === 1199000
    && PLANS.enterprise.includedClaims === 5000 && PLANS.enterprise.overageRateCents === 25);
  check('PLANS: the annual price is 10x monthly on every tier (2 months free)',
    PLAN_CODES.every((c) => PLANS[c].annualPriceCents === PLANS[c].monthlyPriceCents * 10));
  check('PLANS: there is NO $0.40 flat rate anywhere (40 cents is not an overage rate)',
    PLAN_CODES.every((c) => PLANS[c].overageRateCents !== 40));
  check('cardFeeCents: a card pays 4.5% ($2.25 on $50, $4.50 on $100); ACH pays 0%; a missing method is rejected',
    cardFeeCents(5000, 'card') === 225 && cardFeeCents(10000, 'card') === 450
    && cardFeeCents(5000, 'ach') === 0 && cardFeeCents(10000, 'ach') === 0
    && (() => { try { cardFeeCents(5000); return false; } catch { return true; } })());
  check('validateTopUpAmount: only $50 (5000) and $100 (10000) — nothing else (a string "5000" coerces, as form values do)',
    validateTopUpAmount(5000) === 5000 && validateTopUpAmount(10000) === 10000
    && validateTopUpAmount('5000') === 5000
    && (() => { let bad = 0; for (const a of [0, 100, 2500, 7500, 20000, -5000, null, 'abc']) { try { validateTopUpAmount(a); } catch { bad += 1; } } return bad === 8; })());
  check('getPlan / isValidPlan: core/growth/enterprise only; anything else is rejected',
    getPlan('core').code === 'core' && getPlan('growth').name === 'Growth Clinic'
    && getPlan('enterprise').name === 'Enterprise / Billing Agency'
    && isValidPlan('core') && !isValidPlan('basic') && !isValidPlan('pro') && !isValidPlan('')
    && (() => { try { getPlan('basic'); return false; } catch { return true; } })());
  check('isValidBillingPeriod: monthly / annual only',
    isValidBillingPeriod('monthly') && isValidBillingPeriod('annual')
    && !isValidBillingPeriod('weekly') && !isValidBillingPeriod(''));
  check('currentMonth / nextMonth: YYYY-MM, and nextMonth rolls the year over (2026-12 → 2027-01)',
    /^\d{4}-\d{2}$/.test(currentMonth()) && nextMonth('2026-12') === '2027-01'
    && nextMonth('2026-01') === '2026-02' && nextMonth('2026-11') === '2026-12');
  check('the insufficient-wallet message is the exact agreed wording',
    INSUFFICIENT_WALLET_MESSAGE === 'Insufficient wallet balance — top up $50 or $100 to continue submitting claims.');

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

  // --- migration 030 ------------------------------------------------------
  const planRows = (await q('SELECT * FROM plans ORDER BY monthly_price_cents ASC')).rows;
  check('migration 030: the plans table is seeded with exactly the 3 tiers',
    planRows.length === 3
    && planRows[0].code === 'core' && planRows[0].monthly_price_cents === 50000
    && planRows[0].annual_price_cents === 500000 && planRows[0].included_claims === 1000
    && planRows[0].overage_rate_cents === 45
    && planRows[1].code === 'growth' && planRows[1].monthly_price_cents === 79900
    && planRows[1].annual_price_cents === 799000 && planRows[1].included_claims === 2500
    && planRows[1].overage_rate_cents === 35
    && planRows[2].code === 'enterprise' && planRows[2].monthly_price_cents === 119900
    && planRows[2].annual_price_cents === 1199000 && planRows[2].included_claims === 5000
    && planRows[2].overage_rate_cents === 25);
  const walletCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'claim_wallets'`
  )).rows.map((r) => r.column_name);
  check('migration 030: claim_wallets exists with balance + auto-reload columns',
    ['id', 'clinic_id', 'balance_cents', 'auto_reload_enabled', 'auto_reload_amount_cents', 'auto_reload_threshold_cents', 'paddle_customer_id', 'created_at', 'updated_at'].every((c) => walletCols.includes(c)));
  const txCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'wallet_transactions'`
  )).rows.map((r) => r.column_name);
  check('migration 030: wallet_transactions exists with type/amount/claim/balance_after',
    ['id', 'wallet_id', 'type', 'amount_cents', 'claim_id', 'balance_after_cents', 'description', 'status', 'created_at'].every((c) => txCols.includes(c)));
  const clinicCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'clinics'`
  )).rows.map((r) => r.column_name);
  check('migration 030: clinics carries plan/billing_mode/billing_period/claims_used_this_month/claims_month/pending_*',
    ['plan', 'billing_mode', 'billing_period', 'claims_used_this_month', 'claims_month', 'pending_plan', 'pending_billing_period', 'pending_plan_month'].every((c) => clinicCols.includes(c)));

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

  // --- setup: owner + paid clinic ------------------------------------------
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

  // --- GET /wallet (creates the wallet row, Core defaults) -------------------
  r = await req('GET', `/api/clinics/${clinicId}/wallet`, undefined, ownerCookie);
  check('GET /wallet: 200, Core plan, 1,000 included, 0 used, 1,000 remaining, $0.45 overage, $0 balance',
    r.status === 200 && r.json.wallet.plan === 'core' && r.json.wallet.planName === 'Core Clinic'
    && r.json.wallet.includedClaims === 1000 && r.json.wallet.usedClaims === 0
    && r.json.wallet.remainingClaims === 1000 && r.json.wallet.overageRateCents === 45
    && r.json.wallet.balanceCents === 0 && r.json.wallet.autoReloadEnabled === false
    && r.json.wallet.autoReloadAmountCents === 5000 && r.json.wallet.autoReloadThresholdCents === 1000
    && r.json.wallet.lowBalance === true && Array.isArray(r.json.wallet.plans)
    && r.json.wallet.plans.length === 3 && Array.isArray(r.json.wallet.recentTransactions));
  check('GET /wallet: the plans list carries all 3 tiers with their overage rates',
    r.json.wallet.plans.some((p) => p.code === 'core' && p.overageRateCents === 45)
    && r.json.wallet.plans.some((p) => p.code === 'growth' && p.overageRateCents === 35)
    && r.json.wallet.plans.some((p) => p.code === 'enterprise' && p.overageRateCents === 25));
  const walletId = (await q('SELECT id FROM claim_wallets WHERE clinic_id = $1', [clinicId])).rows[0].id;

  // --- top-up: ACH (0% fee), PENDING, balance NOT credited -------------------
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 5000, paymentMethod: 'ach' }, ownerCookie);
  check('POST /wallet/topup $50 ACH: 200, pending, $0 fee, $50 total, balance NOT credited (no Paddle one-time charge helper exists)',
    r.status === 200 && r.json.status === 'pending' && r.json.amountCents === 5000
    && r.json.feeCents === 0 && r.json.totalCents === 5000 && r.json.paymentMethod === 'ach'
    && r.json.wallet.balanceCents === 0 && /pending/i.test(r.json.note || ''));
  check('top-up ACH: a pending top_up transaction is recorded (+5000, status pending)',
    (await q(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'top_up'`, [walletId])).rows.length === 1
    && (await q(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'top_up'`, [walletId])).rows[0].amount_cents === 5000
    && (await q(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'top_up'`, [walletId])).rows[0].status === 'pending');
  check('top-up ACH: the balance is still $0 in the DB (nothing was faked)',
    (await q('SELECT balance_cents FROM claim_wallets WHERE id = $1', [walletId])).rows[0].balance_cents === 0);

  // --- top-up: card (4.5% fee) ----------------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 5000, paymentMethod: 'card' }, ownerCookie);
  check('POST /wallet/topup $50 card: 200, pending, $2.25 fee (4.5%), $52.25 total',
    r.status === 200 && r.json.status === 'pending' && r.json.feeCents === 225 && r.json.totalCents === 5225);
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 10000, paymentMethod: 'card' }, ownerCookie);
  check('POST /wallet/topup $100 card: $4.50 fee (4.5%), $104.50 total',
    r.status === 200 && r.json.feeCents === 450 && r.json.totalCents === 10450);
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 10000, paymentMethod: 'ach' }, ownerCookie);
  check('POST /wallet/topup $100 ACH: $0 fee, $100 total',
    r.status === 200 && r.json.feeCents === 0 && r.json.totalCents === 10000);
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 2500, paymentMethod: 'ach' }, ownerCookie);
  check('POST /wallet/topup $25: 400 — only $50 or $100',
    r.status === 400 && /50|100/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 20000, paymentMethod: 'ach' }, ownerCookie);
  check('POST /wallet/topup $200: 400 — only $50 or $100', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 5000, paymentMethod: 'crypto' }, ownerCookie);
  check('POST /wallet/topup with a bad payment method: 400 (ach or card only)',
    r.status === 400);

  // --- auto-reload -----------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/wallet/auto-reload`, { enabled: true, amountCents: 10000 }, ownerCookie);
  check('POST /wallet/auto-reload: on, $100 reload amount',
    r.status === 200 && r.json.wallet.autoReloadEnabled === true && r.json.wallet.autoReloadAmountCents === 10000);
  r = await req('POST', `/api/clinics/${clinicId}/wallet/auto-reload`, { enabled: true, amountCents: 2500 }, ownerCookie);
  check('POST /wallet/auto-reload $25: 400 — only $50 or $100', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicId}/wallet/auto-reload`, { enabled: false, amountCents: 5000 }, ownerCookie);
  check('POST /wallet/auto-reload: off again (so the submit tests start clean)',
    r.status === 200 && r.json.wallet.autoReloadEnabled === false);

  // --- maybeAutoReload (no Paddle charge helper) ------------------------------
  // The real contract (src/wallet.js): it returns an object
  // { attempted, ok, reason?/deduped? } — ok is false whenever the
  // reload did not happen — and it NEVER throws. A failed attempt is
  // recorded as a wallet_transactions row of type 'auto_reload_failed'
  // (the task spec's wording), not retried silently.
  await q('UPDATE claim_wallets SET balance_cents = 500, auto_reload_enabled = true, auto_reload_amount_cents = 5000 WHERE id = $1', [walletId]);
  let reloaded = await maybeAutoReload(q, clinicId);
  check('maybeAutoReload: balance $5.00 (below $10) + on → attempted, ok false (no Paddle one-time charge helper), balance untouched',
    reloaded && reloaded.attempted === true && reloaded.ok === false
    && /no Paddle one-time charge helper/i.test(reloaded.reason || '')
    && (await q('SELECT balance_cents FROM claim_wallets WHERE id = $1', [walletId])).rows[0].balance_cents === 500);
  let failedTx = (await q(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'auto_reload_failed'`, [walletId])).rows;
  check('maybeAutoReload: the failed attempt is LOGGED as an auto_reload_failed transaction (not retried silently) with the honest reason',
    failedTx.length === 1 && failedTx[0].status === 'failed' && failedTx[0].amount_cents === 0
    && /No Paddle one-time charge helper/i.test(failedTx[0].description || ''));
  reloaded = await maybeAutoReload(q, clinicId);
  check('maybeAutoReload: a second call within 24h is deduped — no second failed row',
    reloaded && reloaded.attempted === true && reloaded.ok === false && reloaded.deduped === true
    && (await q(`SELECT count(*)::int AS n FROM wallet_transactions WHERE wallet_id = $1 AND type = 'auto_reload_failed'`, [walletId])).rows[0].n === 1);
  await q('UPDATE claim_wallets SET balance_cents = 1500 WHERE id = $1', [walletId]);
  await q(`DELETE FROM wallet_transactions WHERE wallet_id = $1 AND type = 'auto_reload_failed'`, [walletId]);
  reloaded = await maybeAutoReload(q, clinicId);
  check('maybeAutoReload: balance $15.00 (at/above $10) → not attempted, no failed row',
    reloaded && reloaded.attempted === false && reloaded.ok === false
    && (await q(`SELECT count(*)::int AS n FROM wallet_transactions WHERE wallet_id = $1 AND type = 'auto_reload_failed'`, [walletId])).rows[0].n === 0);
  await q('UPDATE claim_wallets SET balance_cents = 500, auto_reload_enabled = false WHERE id = $1', [walletId]);
  reloaded = await maybeAutoReload(q, clinicId);
  check('maybeAutoReload: auto-reload OFF + low balance → not attempted, no failed row',
    reloaded && reloaded.attempted === false && reloaded.ok === false
    && (await q(`SELECT count(*)::int AS n FROM wallet_transactions WHERE wallet_id = $1 AND type = 'auto_reload_failed'`, [walletId])).rows[0].n === 0);
  // Reset the wallet to a clean state for the submit tests.
  await q('UPDATE claim_wallets SET balance_cents = 0 WHERE id = $1', [walletId]);

  // --- billing-mode: BYOK needs Stedi credentials first -----------------------
  r = await req('POST', `/api/clinics/${clinicId}/wallet/billing-mode`, { mode: 'byok' }, ownerCookie);
  check('POST /wallet/billing-mode byok with NO Stedi key saved: 400 (save the key first)',
    r.status === 400 && /Stedi/i.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicId}/connections/stedi/credentials`,
    { fields: { api_key: STEDI_KEY, environment: 'sandbox' } }, ownerCookie);
  check('setup: Stedi credentials saved (sandbox)', r.status === 201);
  r = await req('POST', `/api/clinics/${clinicId}/wallet/billing-mode`, { mode: 'byok' }, ownerCookie);
  check('POST /wallet/billing-mode byok with a Stedi key saved: 200',
    r.status === 200 && r.json.wallet.billingMode === 'byok');
  r = await req('POST', `/api/clinics/${clinicId}/wallet/billing-mode`, { mode: 'wallet' }, ownerCookie);
  check('POST /wallet/billing-mode back to wallet: 200',
    r.status === 200 && r.json.wallet.billingMode === 'wallet');
  r = await req('POST', `/api/clinics/${clinicId}/wallet/billing-mode`, { mode: 'cash' }, ownerCookie);
  check('POST /wallet/billing-mode with a bad mode: 400 (wallet or byok only)',
    r.status === 400);

  // --- plan change: recorded as PENDING, applies next month -------------------
  const expectedNext = nextMonth();
  r = await req('POST', `/api/clinics/${clinicId}/wallet/plan`, { plan: 'growth', billingPeriod: 'annual' }, ownerCookie);
  check('POST /wallet/plan growth + annual: 200, pending (not live yet), effective next month',
    r.status === 200 && r.json.wallet.plan === 'core' && r.json.wallet.pendingPlan === 'growth'
    && r.json.wallet.pendingBillingPeriod === 'annual' && r.json.wallet.pendingPlanMonth === expectedNext
    && r.json.effectiveMonth === expectedNext && /next month|takes effect/i.test(r.json.note || ''));
  check('plan change: the DB still has plan core + the pending fields (the counter is not reset by a plan change)',
    (await q('SELECT plan, pending_plan, pending_billing_period, pending_plan_month, claims_used_this_month FROM clinics WHERE id = $1', [clinicId])).rows[0].plan === 'core'
    && (await q('SELECT pending_plan FROM clinics WHERE id = $1', [clinicId])).rows[0].pending_plan === 'growth');
  r = await req('POST', `/api/clinics/${clinicId}/wallet/plan`, { plan: 'pro', billingPeriod: 'monthly' }, ownerCookie);
  check('POST /wallet/plan with a bad plan: 400', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicId}/wallet/plan`, { plan: 'growth', billingPeriod: 'weekly' }, ownerCookie);
  check('POST /wallet/plan with a bad billing period: 400', r.status === 400);
  // Clear the pending plan so the submit tests run on Core.
  await q("UPDATE clinics SET pending_plan = NULL, pending_billing_period = NULL, pending_plan_month = NULL WHERE id = $1", [clinicId]);

  // --- admin wallets (owner) + clinic user + viewer ----------------------------
  r = await req('GET', '/api/admin/wallets', undefined, ownerCookie);
  check('GET /api/admin/wallets (owner): 200, lists the clinic with plan + balance + low-balance flag',
    r.status === 200 && r.json.wallets.length === 1 && r.json.wallets[0].clinicId === clinicId
    && r.json.wallets[0].plan === 'core' && r.json.wallets[0].balanceCents === 0
    && r.json.wallets[0].lowBalance === true && r.json.wallets[0].includedClaims === 1000
    && r.json.counts.total === 1 && r.json.counts.lowBalance === 1);
  // A clinic user (signed up against the same clinic by email) is 403 on admin.
  r = await req('POST', '/api/public/start-signup',
    { clinicName: 'Sunrise ABA Therapy', name: 'Dr. Ana Ray', email: 'ana@sunriseaba.com', password: 'password123' },
    null);
  check('setup: clinic user signed up against the same clinic (no duplicate clinic)',
    r.status === 201 && r.json.clinic.id === clinicId);
  await q("UPDATE users SET email_verified = TRUE WHERE email = 'ana@sunriseaba.com'");
  r = await req('POST', '/api/auth/login', { email: 'ana@sunriseaba.com', password: 'password123' });
  check('setup: clinic user can sign in', r.status === 200 && !!r.setCookie);
  const clinicCookie = r.setCookie;
  r = await req('GET', '/api/admin/wallets', undefined, clinicCookie);
  check('GET /api/admin/wallets as a clinic user: 403', r.status === 403);
  r = await req('GET', '/api/admin/wallets', undefined, undefined);
  check('GET /api/admin/wallets with no session: 401', r.status === 401);
  // A viewer can READ the wallet but cannot WRITE it.
  await q("UPDATE users SET role = 'viewer' WHERE email = 'ana@sunriseaba.com'");
  r = await req('POST', '/api/auth/login', { email: 'ana@sunriseaba.com', password: 'password123' });
  const viewerCookie = r.setCookie;
  r = await req('GET', `/api/clinics/${clinicId}/wallet`, undefined, viewerCookie);
  check('GET /wallet as a viewer: 200 (reads are allowed)', r.status === 200);
  r = await req('POST', `/api/clinics/${clinicId}/wallet/topup`, { amountCents: 5000, paymentMethod: 'ach' }, viewerCookie);
  check('POST /wallet/topup as a viewer: 403 (requireWrite — viewers are read-only)',
    r.status === 403);
  await q("UPDATE users SET role = 'clinic' WHERE email = 'ana@sunriseaba.com'");

  // --- submit hook: setup (patient + verification + auth, 1,000-unit auth) -----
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
  let claimSeq = 0;
  const mkReadyClaim = async () => {
    claimSeq += 1;
    const dos = `2026-11-${String(10 + claimSeq).padStart(2, '0')}`;
    return (await q(
      `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code,
                           units, billed_amount, status)
       VALUES ($1, $2, $3, $4, '97153', 4, 240.00, 'ready') RETURNING *`,
      [clinicId, patient.id, auth.id, dos]
    )).rows[0];
  };
  const submit = async (claimId) => req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [claimId], payerId: '62308', ...PROVIDER }, ownerCookie);
  const walletRow = async () => (await q('SELECT balance_cents FROM claim_wallets WHERE clinic_id = $1', [clinicId])).rows[0];
  const clinicRow = async () => (await q('SELECT plan, billing_mode, claims_used_this_month, claims_month FROM clinics WHERE id = $1', [clinicId])).rows[0];
  const txCount = async (type) => (await q('SELECT count(*)::int AS n FROM wallet_transactions WHERE wallet_id = $1 AND type = $2', [walletId, type])).rows[0].n;

  // --- the 1,000th Core claim is FREE (included, no deduction) ------------------
  await q('UPDATE clinics SET claims_used_this_month = 999 WHERE id = $1', [clinicId]);
  stediCalls.length = 0;
  scenario = 'ok';
  const claim1 = await mkReadyClaim();
  r = await submit(claim1.id);
  check('submit hook: the 1,000th Core claim submits (200) and Stedi IS called once',
    r.status === 200 && callsTo('/raw-x12-submission').length === 1);
  check('submit hook: the included claim deducts NOTHING (balance still $0, counter 999 → 1,000)',
    (await walletRow()).balance_cents === 0 && (await clinicRow()).claims_used_this_month === 1000
    && (await txCount('claim_deduction')) === 0);

  // --- the 1,001st claim with an EMPTY wallet: 402, Stedi NOT called ------------
  const claim2 = await mkReadyClaim();
  const callsBefore = callsTo('/raw-x12-submission').length;
  r = await submit(claim2.id);
  check('submit hook: the 1,001st claim with an empty wallet is 402 with the EXACT message',
    r.status === 402 && r.json.error === INSUFFICIENT_WALLET_MESSAGE);
  check('submit hook: Stedi is NOT called when the wallet blocks (zero-loss — no Stedi credit burned)',
    callsTo('/raw-x12-submission').length === callsBefore);
  check('submit hook: the blocked claim does not consume the counter (still 1,000) and stays ready',
    (await clinicRow()).claims_used_this_month === 1000
    && (await q('SELECT status FROM claims WHERE id = $1', [claim2.id])).rows[0].status === 'ready');

  // --- the 1,001st claim with a FUNDED wallet: deducts $0.45 --------------------
  await q('UPDATE claim_wallets SET balance_cents = 100 WHERE clinic_id = $1', [clinicId]);
  r = await submit(claim2.id);
  check('submit hook: the 1,001st claim with $1.00 in the wallet submits (200)',
    r.status === 200 && callsTo('/raw-x12-submission').length === callsBefore + 1);
  check('submit hook: the overage claim deducts $0.45 (balance $1.00 → $0.55, counter 1,000 → 1,001)',
    (await walletRow()).balance_cents === 55 && (await clinicRow()).claims_used_this_month === 1001
    && (await txCount('claim_deduction')) === 1);
  const dedTx = (await q(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'claim_deduction' ORDER BY created_at DESC LIMIT 1`, [walletId])).rows[0];
  check('submit hook: the deduction transaction is −45 cents, linked to the claim, balance after $0.55',
    dedTx.amount_cents === -45 && dedTx.claim_id === claim2.id && dedTx.balance_after_cents === 55
    && dedTx.status === 'completed');

  // --- a Stedi REJECTION refunds the overage in full ------------------------------
  scenario = 'edit-rejected';
  const claim3 = await mkReadyClaim();
  const balBeforeReject = (await walletRow()).balance_cents;
  const usedBeforeReject = (await clinicRow()).claims_used_this_month;
  r = await submit(claim3.id);
  check('submit hook: a Stedi rejection is 400 (the claim was not submitted)',
    r.status === 400 && /rejected/i.test(r.json.error || ''));
  check('submit hook: the rejected claim REFUNDS the overage in full (balance + counter restored)',
    (await walletRow()).balance_cents === balBeforeReject
    && (await clinicRow()).claims_used_this_month === usedBeforeReject);
  check('submit hook: a refund transaction (+45) is recorded for the rejected claim',
    (await txCount('refund')) === 1
    && (await q(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'refund' ORDER BY created_at DESC LIMIT 1`, [walletId])).rows[0].amount_cents === 45
    && (await q(`SELECT * FROM wallet_transactions WHERE wallet_id = $1 AND type = 'refund' ORDER BY created_at DESC LIMIT 1`, [walletId])).rows[0].claim_id === claim3.id);
  scenario = 'ok';
  // Incremental overage (the double-charge guard): the clinic is
  // already 1 claim over its allowance (used 1,001). Resubmitting the
  // same claim must cost exactly $0.45 — NOT $0.90 (the already-paid
  // 1,001st claim must not be billed again).
  r = await submit(claim3.id);
  check('submit hook: a claim submitted while ALREADY over the allowance costs exactly one overage ($0.45), never the already-paid overage again',
    r.status === 200 && (await walletRow()).balance_cents === 10
    && (await clinicRow()).claims_used_this_month === 1002);

  // --- Growth overage is $0.35 ----------------------------------------------------
  await q("UPDATE clinics SET plan = 'growth', claims_used_this_month = 2500 WHERE id = $1", [clinicId]);
  await q('UPDATE claim_wallets SET balance_cents = 100 WHERE clinic_id = $1', [clinicId]);
  const claim4 = await mkReadyClaim();
  r = await submit(claim4.id);
  check('submit hook: Growth overage is $0.35 (balance $1.00 → $0.65, counter 2,500 → 2,501)',
    r.status === 200 && (await walletRow()).balance_cents === 65
    && (await clinicRow()).claims_used_this_month === 2501);

  // --- Enterprise overage is $0.25 -------------------------------------------------
  await q("UPDATE clinics SET plan = 'enterprise', claims_used_this_month = 5000 WHERE id = $1", [clinicId]);
  await q('UPDATE claim_wallets SET balance_cents = 100 WHERE clinic_id = $1', [clinicId]);
  const claim5 = await mkReadyClaim();
  r = await submit(claim5.id);
  check('submit hook: Enterprise overage is $0.25 (balance $1.00 → $0.75, counter 5,000 → 5,001)',
    r.status === 200 && (await walletRow()).balance_cents === 75
    && (await clinicRow()).claims_used_this_month === 5001);

  // --- BYOK skips the wallet entirely ----------------------------------------------
  await q("UPDATE clinics SET billing_mode = 'byok', claims_used_this_month = 5000 WHERE id = $1", [clinicId]);
  await q('UPDATE claim_wallets SET balance_cents = 0 WHERE clinic_id = $1', [clinicId]);
  const dedBeforeByok = await txCount('claim_deduction');
  const claim6 = await mkReadyClaim();
  r = await submit(claim6.id);
  check('submit hook: BYOK submits (200) with an EMPTY wallet — Stedi bills the clinic directly',
    r.status === 200 && callsTo('/raw-x12-submission').length > 0);
  check('submit hook: BYOK deducts NOTHING and does not consume the counter (balance $0, counter still 5,000)',
    (await walletRow()).balance_cents === 0 && (await clinicRow()).claims_used_this_month === 5000
    && (await txCount('claim_deduction')) === dedBeforeByok);
  await q("UPDATE clinics SET billing_mode = 'wallet' WHERE id = $1", [clinicId]);

  // --- an expired Test Pass still gets the 402 test-pass message --------------------
  // The platform owner BYPASSES the subscription gate (clinic_id NULL
  // → next()), so this check submits as the CLINIC user — the expired
  // pass must lock THEM out. A fresh sign-in (the role was flipped to
  // 'viewer' and back to 'clinic' earlier in this file).
  await q("UPDATE clinics SET subscription_status = 'none', access_status = 'expired', test_pass_expires_at = '2020-01-01T00:00:00Z' WHERE id = $1", [clinicId]);
  r = await req('POST', '/api/auth/login', { email: 'ana@sunriseaba.com', password: 'password123' });
  const clinicCookie2 = r.setCookie;
  const callsBeforeExpired = callsTo('/raw-x12-submission').length;
  const claim7 = await mkReadyClaim();
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [claim7.id], payerId: '62308', ...PROVIDER }, clinicCookie2);
  check('submit hook: an expired Test Pass gets the 402 TEST-PASS message (not the wallet message)',
    r.status === 402 && r.json.error === TEST_PASS_EXPIRED_MESSAGE);
  check('submit hook: Stedi is NOT called for a locked clinic',
    callsTo('/raw-x12-submission').length === callsBeforeExpired);
  await q("UPDATE clinics SET subscription_status = 'active', access_status = 'paid', test_pass_expires_at = NULL WHERE id = $1", [clinicId]);

  // --- monthly rollover + pending plan applies --------------------------------------
  const cur = currentMonth();
  const prev = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  await q(
    `UPDATE clinics SET plan = 'core', billing_period = 'monthly',
       claims_month = $2, claims_used_this_month = 999,
       pending_plan = 'growth', pending_billing_period = 'annual', pending_plan_month = $3
     WHERE id = $1`,
    [clinicId, prev, cur]
  );
  r = await req('GET', `/api/clinics/${clinicId}/wallet`, undefined, ownerCookie);
  check('rollover: the counter resets when the month rolls over (999 → 0) and the month is now current',
    r.status === 200 && r.json.wallet.usedClaims === 0 && r.json.wallet.claimsMonth === cur
    && r.json.wallet.remainingClaims === 2500);
  check('rollover: a pending plan whose month has arrived APPLIES (Core → Growth, annual) and the pending fields clear',
    r.json.wallet.plan === 'growth' && r.json.wallet.billingPeriod === 'annual'
    && r.json.wallet.planName === 'Growth Clinic' && r.json.wallet.includedClaims === 2500
    && r.json.wallet.overageRateCents === 35 && r.json.wallet.pendingPlan === null
    && (await q('SELECT plan, billing_period, pending_plan FROM clinics WHERE id = $1', [clinicId])).rows[0].plan === 'growth');

  server.close();
  stedi.__setFetchForTests(null);

  // ------------------------------------------------- frontend (vm renders)
  await vmRenderChecks();

  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

async function vmRenderChecks() {
  const root = path.join(__dirname, '..');
  const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const styleCss = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
  check('style.css carries the tabular-nums classes the wallet uses (.stat .n / .big)',
    styleCss.includes('.stat .n') && styleCss.includes('.big'));
  check('style.css carries the progress bar the wallet uses (.task-progress)',
    styleCss.includes('.task-progress'));

  // Minimal sandbox (same pattern as pass18): only what the renders need.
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
  const walletView = {
    clinicId: 1, plan: 'core', planName: 'Core Clinic', monthlyPriceCents: 50000,
    annualPriceCents: 500000, billingPeriod: 'monthly', pendingPlan: null,
    pendingBillingPeriod: null, pendingPlanMonth: null, billingMode: 'wallet',
    includedClaims: 1000, overageRateCents: 45, usedClaims: 250, remainingClaims: 750,
    claimsMonth: '2026-12', balanceCents: 5500, autoReloadEnabled: false,
    autoReloadAmountCents: 5000, autoReloadThresholdCents: 1000,
    paddleCustomerId: null, lowBalance: false,
    plans: [
      { code: 'core', name: 'Core Clinic', monthlyPriceCents: 50000, annualPriceCents: 500000, includedClaims: 1000, overageRateCents: 45 },
      { code: 'growth', name: 'Growth Clinic', monthlyPriceCents: 79900, annualPriceCents: 799000, includedClaims: 2500, overageRateCents: 35 },
      { code: 'enterprise', name: 'Enterprise / Billing Agency', monthlyPriceCents: 119900, annualPriceCents: 1199000, includedClaims: 5000, overageRateCents: 25 },
    ],
    recentTransactions: [
      { id: 1, type: 'top_up', amountCents: 5000, claimId: null, balanceAfterCents: 5500, description: 'Wallet top-up $50.00 via ACH (no fee).', status: 'pending', createdAt: '2026-12-05T00:00:00.000Z' },
      { id: 2, type: 'claim_deduction', amountCents: -45, claimId: 7, balanceAfterCents: 5455, description: 'Overage claim #7 (Core, $0.45).', status: 'completed', createdAt: '2026-12-05T01:00:00.000Z' },
    ],
  };
  const fetchStub = async (url) => {
    const u = String(url);
    // No session in the harness — boot() must not proceed to showApp()
    // (which needs a real clinics list). Same branch as pass18.
    if (u.includes('/api/auth/me') || u.includes('/api/auth/status')) {
      return { ok: false, status: 401, json: async () => ({}), headers: { get: () => null } };
    }
    const json = async () => {
      if (u.includes('/wallet')) return { ok: true, wallet: walletView };
      if (u.includes('/subscription')) {
        return {
          ok: true,
          subscription: {
            status: 'active', plan: 'platform-500', planName: 'Zenvy Billing',
            priceMonthly: 500, trialEndsAt: null, autoRenew: true,
            nextBillingDate: '2027-01-01', paymentMethodLast4: '4242',
            manageBilling: { configured: false }, cancelAtPeriodEnd: false,
          },
        };
      }
      if (u.includes('/api/config')) return { ok: true, paddle: { configured: true, clientToken: 'tok_test' } };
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
  const combined = appJs + '\n;globalThis.__test = { walletSectionHtml, renderSubscribe, state, esc, money, pillFor, clinic, cid };';
  vm.runInContext(combined, sandbox, { filename: 'pass19-vm-bundle.js' });
  check('vm: frontend app.js loads without throwing', true);
  const T = sandbox.__test;

  // --- wallet section: balance + plan + usage --------------------------------
  let html = T.walletSectionHtml(walletView);
  check('vm: wallet section shows the balance big ($55.00) under "Prepaid Claim Wallet"',
    html.includes('Prepaid Claim Wallet') && html.includes('$55.00'));
  check('vm: wallet section shows the plan card (Core Clinic, $500.00/mo, $0.45/claim overage)',
    html.includes('Core Clinic plan') && html.includes('$500.00') && html.includes('$0.45/claim'));
  check('vm: wallet section shows claims used / included (250 / 1,000) + 750 remaining + a 25% progress bar',
    html.includes('250 / 1,000') && html.includes('750 included claims left')
    && html.includes('task-progress') && html.includes('width:25%'));
  check('vm: wallet section explains the overage-only rule (included claims are free, only overage touches the wallet)',
    /included claims are free/i.test(html) && /only overage/i.test(html));

  // --- wallet section: top-up --------------------------------------------------
  check('vm: wallet section has Top Up $50 / Top Up $100 buttons (data-action wallet-topup, amounts 5000/10000)',
    html.includes('data-action="wallet-topup" data-amount="5000"') && html.includes('Top Up $50')
    && html.includes('data-action="wallet-topup" data-amount="10000"') && html.includes('Top Up $100'));
  check('vm: wallet section defaults to ACH (0% fee, recommended) and shows the 4.5% card fee',
    html.includes('id="walletPayMethod"') && html.includes('ACH Bank Transfer — 0% fee')
    && html.includes('4.5%') && html.includes('$2.25 on $50'));

  // --- wallet section: auto-reload + billing mode -------------------------------
  check('vm: wallet section has the Auto-Reload toggle (data-action wallet-auto-reload) + the $50/$100 amount select',
    html.includes('data-action="wallet-auto-reload"') && html.includes('id="walletReloadAmount"')
    && html.includes('below $10'));
  check('vm: wallet section has the Wallet / BYOK toggle (data-action wallet-billing-mode) with the "Stedi bills you directly" note',
    html.includes('data-action="wallet-billing-mode" data-mode="wallet"')
    && html.includes('data-action="wallet-billing-mode" data-mode="byok"')
    && /Stedi bills you directly/i.test(html));

  // --- wallet section: plan switcher ---------------------------------------------
  check('vm: wallet section shows the 3-tier plan switcher (Core / Growth / Enterprise) with prices + included claims + annual prices',
    html.includes('Core Clinic') && html.includes('Growth Clinic') && html.includes('Enterprise / Billing Agency')
    && html.includes('$799.00') && html.includes('$1199.00')
    && html.includes('2,500 claims included') && html.includes('5,000 claims included')
    && html.includes('$5000.00/yr') && html.includes('$7990.00/yr') && html.includes('$11990.00/yr'));
  check('vm: wallet section shows the per-tier overage rates ($0.45 / $0.35 / $0.25) on the plan cards',
    html.includes('$0.45 overage') && html.includes('$0.35 overage') && html.includes('$0.25 overage'));
  check('vm: wallet section has Switch buttons for the other tiers + a Current plan pill for Core',
    html.includes('data-action="wallet-plan" data-plan="growth"')
    && html.includes('data-action="wallet-plan" data-plan="enterprise"')
    && html.includes('Current plan'));
  check('vm: wallet section has the annual billing-period select (2 months free)',
    html.includes('id="walletBillingPeriod"') && html.includes('Annual — 2 months free'));

  // --- wallet section: transactions + the old rate is gone -------------------------
  check('vm: wallet section shows the recent-transactions table (top-up + deduction, amounts, status)',
    html.includes('Recent wallet activity') && html.includes('top_up') && html.includes('claim_deduction')
    && html.includes('+$50.00') && html.includes('−$0.45') && html.includes('$55.00'));
  check('vm: the wallet section NEVER shows the old $0.40 flat rate',
    !html.includes('$0.40') && !html.includes('0.40/claim') && !html.includes('40 cents'));
  check('vm: wallet section with a null view renders nothing (the Subscribe tab falls back to a note)',
    T.walletSectionHtml(null) === '');

  // --- low balance + pending plan ---------------------------------------------------
  const low = { ...walletView, balanceCents: 500, lowBalance: true };
  html = T.walletSectionHtml(low);
  check('vm: a low balance ($5.00, below $10) shows the "Low — top up or turn on Auto-Reload" warning',
    html.includes('$5.00') && html.includes('Low — top up or turn on Auto-Reload') && html.includes('warn'));
  const pending = { ...walletView, pendingPlan: 'growth', pendingBillingPeriod: 'annual', pendingPlanMonth: '2027-01' };
  html = T.walletSectionHtml(pending);
  check('vm: a pending plan change shows "Plan change pending: growth (annual) takes effect from 2027-01"',
    html.includes('Plan change pending') && html.includes('growth') && html.includes('2027-01')
    && html.includes('counter is not reset'));

  // --- renderSubscribe wires the wallet section into the Subscribe tab --------------
  T.state.user = { id: 1, role: 'owner', clinic_id: null, name: 'Zenvy Owner' };
  T.state.clinics = [{ id: 1, name: 'Sunrise ABA Therapy' }];
  T.state.clinicId = 1;
  const subHtml = await T.renderSubscribe();
  check('vm: renderSubscribe includes the Billing & Wallet section (balance + Top Up + plan switcher)',
    subHtml.includes('Billing &amp; Wallet') && subHtml.includes('Prepaid Claim Wallet')
    && subHtml.includes('Top Up $50') && subHtml.includes('Growth Clinic'));
  check('vm: renderSubscribe still shows the subscription card (Subscribe — Zenvy Billing Platform)',
    subHtml.includes('Subscribe — Zenvy Billing Platform') && subHtml.includes('$500'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
