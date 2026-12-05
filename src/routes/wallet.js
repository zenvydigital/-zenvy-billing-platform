'use strict';

/**
 * Prepaid Claim Wallet + 3-Tier Pricing routes (Pass 19).
 *
 * Clinic router — mounted at /api/clinics/:clinicId (see src/app.js).
 * It is NOT behind requireActiveSubscription on purpose: the Subscribe
 * tab (which shows the wallet + plans) must load for unsubscribed
 * clinics too — a clinic that has not paid yet still needs to see its
 * plan, its wallet, and the top-up buttons. Writes need requireWrite
 * (viewers are read-only). The submit hook in src/routes/stedi.js is
 * the place that enforces the wallet on live/paid clinics; an expired
 * Test Pass still gets its 402 from requireActiveSubscription on the
 * Stedi router, before the wallet is ever consulted.
 *
 *   GET  /wallet                    — balance, plan, included/used/
 *                                     remaining claims, overage rate,
 *                                     auto-reload settings, recent
 *                                     transactions.
 *   POST /wallet/topup { amountCents: 5000|10000, paymentMethod: 'ach'|'card' }
 *        — charges the clinic's saved payment method once via Paddle
 *          (POST /transactions, one-time price for the exact total:
 *          $50/$100, or $52.25/$104.50 by card) and credits the
 *          wallet the top-up amount only (the fee is Paddle's cut).
 *          No saved card → 400. A declined card → 402 (friendly
 *          message, nothing credited, the attempt is recorded).
 *          A configuration problem → 503.
 *   POST /wallet/auto-reload { enabled, amountCents: 5000|10000 }
 *        — the auto-reload toggle + reload amount.
 *   POST /wallet/billing-mode { mode: 'wallet'|'byok' }
 *        — BYOK requires Stedi credentials already saved, else 400.
 *   POST /wallet/plan { plan, billingPeriod }
 *        — records the plan change as PENDING (applies from the next
 *          month; the counter is never reset by a plan change).
 *
 * Admin router — mounted at /api/admin (platform owner only):
 *   GET  /wallets — every clinic's balance + plan + usage + a
 *                    low-balance flag, so the owner can see at a
 *                    glance who is about to run out of wallet.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow } = require('../util');
const { requireAuth, requireWrite, loadClinic, requirePlatformOwner } = require('../middleware');
const { audit } = require('../audit');
const {
  PLANS, getPlan, isValidPlan, isValidBillingPeriod, nextMonth,
  validateTopUpAmount, cardFeeCents, getOrCreateWallet,
  topUpWallet, walletView,
} = require('../wallet');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic);

function cleanWalletView(w) {
  return cleanRow(w, [], []);
}

/** GET /wallet — the full billing view for this clinic. */
router.get('/wallet', async (req, res, next) => {
  try {
    res.json({ ok: true, wallet: cleanWalletView(await walletView(query, req.clinic)) });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /wallet/topup — charge a bulk top-up ($50 or $100) against
 * the clinic's saved payment method via Paddle and credit the
 * wallet. ACH is the default (0% fee); a card pays a 4.5%
 * convenience fee. The wallet is credited the top-up amount only
 * (the fee is Paddle's cut). No saved card → 400; a declined card
 * → 402 with a friendly message (nothing credited, the attempt is
 * recorded in the ledger); a configuration problem → 503.
 */
router.post('/wallet/topup', requireWrite, async (req, res, next) => {
  try {
    const amount = validateTopUpAmount(req.body.amountCents);
    const paymentMethod = req.body.paymentMethod;
    const result = await topUpWallet(query, req.clinic.id, { amountCents: amount, paymentMethod });
    const wallet = await getOrCreateWallet(query, req.clinic.id);
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'wallet', entityId: wallet.id,
      action: 'wallet-topup',
      detail: { amountCents: result.amountCents, feeCents: result.feeCents, totalCents: result.totalCents, paymentMethod: result.paymentMethod, transactionId: result.transaction.id, paddleTransactionId: result.paddleTransactionId },
    });
    res.json({
      ok: true,
      status: 'completed',
      amountCents: result.amountCents,
      feeCents: result.feeCents,
      totalCents: result.totalCents,
      chargedCents: result.chargedCents,
      paymentMethod: result.paymentMethod,
      transaction: result.transaction,
      paddleTransactionId: result.paddleTransactionId,
      wallet: cleanWalletView(await walletView(query, req.clinic)),
      note: result.note,
    });
  } catch (err) {
    next(err);
  }
});

/** POST /wallet/auto-reload — the toggle + the reload amount ($50 or $100). */
router.post('/wallet/auto-reload', requireWrite, async (req, res, next) => {
  try {
    const enabled = req.body.enabled === true;
    const amount = validateTopUpAmount(req.body.amountCents);
    const wallet = await getOrCreateWallet(query, req.clinic.id);
    const { rows } = await query(
      `UPDATE claim_wallets SET auto_reload_enabled = $2, auto_reload_amount_cents = $3,
         updated_at = now() WHERE clinic_id = $1 RETURNING *`,
      [req.clinic.id, enabled, amount]
    );
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'wallet', entityId: wallet.id,
      action: 'wallet-auto-reload',
      detail: { enabled, amountCents: amount },
    });
    res.json({ ok: true, wallet: cleanWalletView(await walletView(query, req.clinic)), autoReload: rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /wallet/billing-mode — 'wallet' (default: Zenvy's Stedi key,
 * overage deducted from the prepaid wallet) or 'byok' (the clinic's
 * own Stedi key — Stedi bills them directly, no wallet deduction).
 * BYOK requires Stedi credentials already saved, or the clinic would
 * switch to a mode with no key to submit with.
 */
router.post('/wallet/billing-mode', requireWrite, async (req, res, next) => {
  try {
    const mode = String(req.body.mode || '').trim();
    if (mode !== 'wallet' && mode !== 'byok') {
      throw new ApiError(400, `Billing mode must be 'wallet' (prepaid wallet) or 'byok' (your own Stedi key).`);
    }
    if (mode === 'byok') {
      const creds = await query(
        `SELECT id FROM clinic_vendor_credentials
          WHERE clinic_id = $1 AND vendor = 'stedi' AND name = 'credentials'`,
        [req.clinic.id]
      );
      if (creds.rows.length === 0) {
        throw new ApiError(400, 'BYOK needs your own Stedi API key first — save it in My Connections (Stedi), then switch to BYOK. Until then, the prepaid wallet covers your claims.');
      }
    }
    await query(
      'UPDATE clinics SET billing_mode = $2, updated_at = now() WHERE id = $1',
      [req.clinic.id, mode]
    );
    const wallet = await getOrCreateWallet(query, req.clinic.id);
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'wallet', entityId: wallet.id,
      action: 'wallet-billing-mode', detail: { mode },
    });
    res.json({ ok: true, wallet: cleanWalletView(await walletView(query, req.clinic)) });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /wallet/plan — change tier and/or billing period. The change
 * is recorded as PENDING and applies from the NEXT month (the monthly
 * counter is never reset by a plan change, and the current month
 * keeps the old tier's included allowance). The Paddle price for
 * Growth/Enterprise does not exist yet in the Paddle catalogue (only
 * the $500 Core price) — the plan is recorded here and the Paddle
 * billing for the new tier is a follow-up; the subscription charge
 * itself still goes through Paddle at the current price until then.
 */
router.post('/wallet/plan', requireWrite, async (req, res, next) => {
  try {
    const planCode = String(req.body.plan || '').trim();
    if (!isValidPlan(planCode)) {
      throw new ApiError(400, `Plan must be 'core' ($500/month), 'growth' ($799/month), or 'enterprise' ($1,199/month).`);
    }
    const period = String(req.body.billingPeriod || req.body.billing_period || 'monthly').trim();
    if (!isValidBillingPeriod(period)) {
      throw new ApiError(400, `Billing period must be 'monthly' or 'annual' (annual = 2 months free).`);
    }
    const plan = getPlan(planCode);
    const effectiveMonth = nextMonth();
    const { rows } = await query(
      `UPDATE clinics SET pending_plan = $2, pending_billing_period = $3,
         pending_plan_month = $4, updated_at = now() WHERE id = $1 RETURNING *`,
      [req.clinic.id, planCode, period, effectiveMonth]
    );
    const wallet = await getOrCreateWallet(query, req.clinic.id);
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'wallet', entityId: wallet.id,
      action: 'wallet-plan-change',
      detail: { fromPlan: rows[0].plan, toPlan: planCode, billingPeriod: period, effectiveMonth },
    });
    res.json({
      ok: true,
      wallet: cleanWalletView(await walletView(query, req.clinic)),
      plan: plan.code,
      planName: plan.name,
      effectiveMonth,
      note: `Your ${plan.name} plan takes effect from ${effectiveMonth} — the current month keeps your ${rows[0].plan} allowance of ${PLANS[rows[0].plan].includedClaims} claims, and the counter is not reset.`,
    });
  } catch (err) {
    next(err);
  }
});

// ------------------------------------------------------------ admin (platform owner only)
const adminRouter = express.Router();
adminRouter.use(requireAuth, requirePlatformOwner);

/** GET /api/admin/wallets — every clinic's wallet + plan + usage, low balances flagged. */
adminRouter.get('/wallets', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT c.id AS clinic_id, c.name AS clinic_name, c.plan, c.billing_mode,
              c.billing_period, c.claims_used_this_month, c.claims_month,
              c.subscription_status, c.access_status,
              w.balance_cents, w.auto_reload_enabled, w.auto_reload_amount_cents,
              w.auto_reload_threshold_cents
         FROM clinics c
         LEFT JOIN claim_wallets w ON w.clinic_id = c.id
        ORDER BY c.name ASC`
    );
    const wallets = rows.map((r) => {
      const plan = PLANS[r.plan] || PLANS.core;
      const balance = Number(r.balance_cents) || 0;
      const used = Number(r.claims_used_this_month) || 0;
      return {
        clinicId: r.clinic_id,
        clinicName: r.clinic_name,
        plan: r.plan,
        planName: plan.name,
        billingMode: r.billing_mode,
        billingPeriod: r.billing_period,
        subscriptionStatus: r.subscription_status,
        accessStatus: r.access_status,
        includedClaims: plan.includedClaims,
        overageRateCents: plan.overageRateCents,
        usedClaims: used,
        remainingClaims: Math.max(0, plan.includedClaims - used),
        claimsMonth: r.claims_month,
        balanceCents: balance,
        autoReloadEnabled: !!r.auto_reload_enabled,
        autoReloadAmountCents: r.auto_reload_amount_cents,
        autoReloadThresholdCents: r.auto_reload_threshold_cents,
        lowBalance: balance < (Number(r.auto_reload_threshold_cents) || 1000),
      };
    });
    res.json({
      ok: true,
      wallets,
      counts: {
        total: wallets.length,
        lowBalance: wallets.filter((w) => w.lowBalance).length,
        byok: wallets.filter((w) => w.billingMode === 'byok').length,
      },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = { router, adminRouter };
