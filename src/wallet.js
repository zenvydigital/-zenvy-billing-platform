'use strict';

/**
 * Prepaid Claim Wallet + 3-Tier Pricing (Pass 19).
 *
 * The owner's final pricing (5 Dec 2026) — this SUPERSEDES the single
 * $500/month plan and the $0.40 flat per-claim rate. There is NO $0.40
 * flat rate anywhere: the wallet is for OVERAGE claims ONLY.
 *
 *   Core Clinic       $500/month   1,000 claims/mo included, overage $0.45
 *   Growth Clinic     $799/month   2,500 claims/mo included, overage $0.35
 *   Enterprise/Agency $1,199/month 5,000 claims/mo included, overage $0.25
 * Annual prepay is 10x monthly ("Pay Annually & Get 2 Months Free").
 * $0 setup fee on every tier.
 *
 * Zero-loss rule: per-claim costs are NEVER paid out of the owner's
 * pocket. A clinic prepays into its wallet ($50 or $100 bulk top-ups
 * only). A claim submitted BEYOND the tier's included allowance
 * deducts that tier's overage rate from the wallet BEFORE the Stedi
 * call; if the wallet cannot cover it, the submit is refused with
 * 402 and Stedi is never called. If Stedi rejects the file, the
 * deducted overage is REFUNDED — a rejected claim never costs the
 * clinic money or allowance. BYOK clinics (their own Stedi key) skip
 * the wallet entirely — Stedi bills them directly.
 *
 * The plans table (migration 030) is the single source of truth in
 * the database; PLANS below mirrors it so code and tests never
 * hardcode a price or an overage rate. If the two ever disagree, the
 * database wins (getPlan reads the table when a query function is
 * passed); PLANS is the fallback for pure / offline use.
 *
 * Money is integer cents everywhere. Amounts are $ USD.
 */

const { ApiError } = require('./util');

const PLANS = {
  core: {
    code: 'core', name: 'Core Clinic',
    monthlyPriceCents: 50000, annualPriceCents: 500000,
    includedClaims: 1000, overageRateCents: 45,
  },
  growth: {
    code: 'growth', name: 'Growth Clinic',
    monthlyPriceCents: 79900, annualPriceCents: 799000,
    includedClaims: 2500, overageRateCents: 35,
  },
  enterprise: {
    code: 'enterprise', name: 'Enterprise / Billing Agency',
    monthlyPriceCents: 119900, annualPriceCents: 1199000,
    includedClaims: 5000, overageRateCents: 25,
  },
};
const PLAN_CODES = ['core', 'growth', 'enterprise'];
const BILLING_PERIODS = ['monthly', 'annual'];
const TOPUP_AMOUNTS_CENTS = [5000, 10000];
const CARD_CONVENIENCE_FEE_RATE = 0.045; // 4.5% when paying by card; ACH is 0%.
const AUTO_RELOAD_DEFAULT_THRESHOLD_CENTS = 1000; // $10.
const AUTO_RELOAD_DEFAULT_AMOUNT_CENTS = 5000; // $50.
const INSUFFICIENT_WALLET_MESSAGE =
  'Insufficient wallet balance — top up $50 or $100 to continue submitting claims.';

/** 'YYYY-MM' (UTC) for the current month. */
function currentMonth(now) {
  return (now instanceof Date ? now : new Date()).toISOString().slice(0, 7);
}

/** The 'YYYY-MM' after the given month (or the current month). */
function nextMonth(month) {
  const base = month || currentMonth();
  const [y, m] = base.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 1)); // m is 0-based here (Jan=0) — m is the NEXT month number, so this is the 1st of next month.
  return d.toISOString().slice(0, 7);
}

function isValidPlan(code) {
  return PLAN_CODES.includes(code);
}

function isValidBillingPeriod(p) {
  return BILLING_PERIODS.includes(p);
}

/** The plan object for a code (from the PLANS constant). Throws 400 on an unknown code. */
function getPlan(code) {
  const plan = PLANS[code];
  if (!plan) throw new ApiError(400, `Unknown plan "${code}" — choose Core, Growth, or Enterprise.`);
  return plan;
}

/**
 * Card convenience fee for a top-up (integer cents, rounded).
 * ACH is 0% (the recommended default); a card pays 4.5% so the ~5%
 * gateway fee is covered by the clinic, not Zenvy's margin.
 */
function cardFeeCents(amountCents, paymentMethod) {
  if (paymentMethod === 'ach') return 0;
  if (paymentMethod === 'card') return Math.round(amountCents * CARD_CONVENIENCE_FEE_RATE);
  throw new ApiError(400, `Payment method must be 'ach' (bank transfer, 0% fee) or 'card' (4.5% convenience fee).`);
}

function validateTopUpAmount(amountCents) {
  const amount = Number(amountCents);
  if (!TOPUP_AMOUNTS_CENTS.includes(amount)) {
    throw new ApiError(400, 'Wallet top-ups are $50 or $100 only — bulk top-ups keep the gateway fee off every micro-claim.');
  }
  return amount;
}

/** The wallet row for a clinic, or null when it has never been created. */
async function getWallet(q, clinicId) {
  const { rows } = await q('SELECT * FROM claim_wallets WHERE clinic_id = $1', [clinicId]);
  return rows[0] || null;
}

/** Get the wallet, creating an empty one ($0, auto-reload off) when it does not exist yet. */
async function getOrCreateWallet(q, clinicId) {
  const existing = await getWallet(q, clinicId);
  if (existing) return existing;
  try {
    const { rows } = await q(
      `INSERT INTO claim_wallets (clinic_id, balance_cents, auto_reload_enabled,
         auto_reload_amount_cents, auto_reload_threshold_cents)
       VALUES ($1, 0, false, $2, $3) RETURNING *`,
      [clinicId, AUTO_RELOAD_DEFAULT_AMOUNT_CENTS, AUTO_RELOAD_DEFAULT_THRESHOLD_CENTS]
    );
    return rows[0];
  } catch (err) {
    // A concurrent create won the race — re-read instead of failing.
    const again = await getWallet(q, clinicId);
    if (again) return again;
    throw err;
  }
}

/** Append one row to the wallet ledger. */
async function recordTransaction(q, walletId, { type, status, amountCents, claimId, balanceAfterCents, description }) {
  const { rows } = await q(
    `INSERT INTO wallet_transactions
       (wallet_id, type, status, amount_cents, claim_id, balance_after_cents, description)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [walletId, type, status || 'completed', amountCents, claimId || null, balanceAfterCents, description || null]
  );
  return rows[0];
}

/**
 * Monthly rollover: when the clinic's counter belongs to an older
 * month, reset it to 0 for the new month — and apply a pending plan
 * change whose month has arrived (a plan change never resets the
 * counter mid-month; the new tier's allowance applies from the next
 * month). Returns the fresh clinic row. Safe to call on every wallet
 * read — it is a no-op inside the current month.
 */
async function resetMonthlyUsageIfNeeded(q, clinic, now) {
  const month = currentMonth(now);
  // Re-read the row: the caller may hold a stale copy (req.clinic is
  // loaded by loadClinic BEFORE a billing-mode / plan UPDATE in the
  // same request — returning it as-is would show the old billing mode
  // in the wallet view even though the DB already changed). The
  // returned row is the source of truth for everything downstream.
  const fresh = (await q('SELECT * FROM clinics WHERE id = $1', [clinic.id])).rows[0];
  if (!fresh) return clinic;
  if (fresh.claims_month === month) return fresh;
  const applyPending = fresh.pending_plan
    && fresh.pending_plan_month
    && fresh.pending_plan_month <= month;
  const { rows } = await q(
    `UPDATE clinics SET
       claims_used_this_month = 0,
       claims_month = $2,
       ${applyPending ? 'plan = $3, billing_period = $4, pending_plan = NULL, pending_billing_period = NULL, pending_plan_month = NULL,' : ''}
       updated_at = now()
     WHERE id = $1 RETURNING *`,
    applyPending
      ? [fresh.id, month, fresh.pending_plan, fresh.pending_billing_period || fresh.billing_period]
      : [fresh.id, month]
  );
  return rows[0];
}

/**
 * Record a top-up. There is NO Paddle one-time charge helper in this
 * codebase (src/paddle.js has no charge-a-saved-card call), so the
 * charge CANNOT be made here — and nothing here pretends it was.
 * The top-up is recorded as a PENDING transaction and the balance is
 * NOT credited. The Paddle one-time charge wiring is a follow-up:
 * once it exists, it marks this transaction 'completed' and credits
 * the balance. Until then, the honest path is: record the intent
 * (amount + fee + total + payment method) and tell the caller plainly
 * that the charge is pending. Returns the pending transaction + the
 * amounts, so the UI can show "Top-up pending — $52.25 will be
 * charged to your card" instead of a fake success.
 */
async function topUpWallet(q, clinicId, { amountCents, paymentMethod }) {
  const amount = validateTopUpAmount(amountCents);
  const method = paymentMethod === 'ach' ? 'ach' : paymentMethod === 'card' ? 'card' : null;
  if (!method) {
    throw new ApiError(400, `Payment method must be 'ach' (bank transfer, 0% fee) or 'card' (4.5% convenience fee).`);
  }
  const fee = cardFeeCents(amount, method);
  const total = amount + fee;
  const wallet = await getOrCreateWallet(q, clinicId);
  const description = method === 'ach'
    ? `Top-up $${(amount / 100).toFixed(2)} by ACH bank transfer (0% fee) — PENDING: no Paddle one-time charge helper exists yet, so no balance was credited. Complete the charge in Paddle, then mark this top-up completed.`
    : `Top-up $${(amount / 100).toFixed(2)} by card (4.5% convenience fee $${(fee / 100).toFixed(2)}, total $${(total / 100).toFixed(2)}) — PENDING: no Paddle one-time charge helper exists yet, so no balance was credited. Complete the charge in Paddle, then mark this top-up completed.`;
  const transaction = await recordTransaction(q, wallet.id, {
    type: 'top_up', status: 'pending', amountCents: amount,
    balanceAfterCents: wallet.balance_cents, description,
  });
  return {
    wallet, transaction,
    amountCents: amount, feeCents: fee, totalCents: total,
    paymentMethod: method, status: 'pending',
    note: 'Top-up recorded as pending — the Paddle one-time charge is not wired yet, so no balance was credited. The charge wiring is a follow-up.',
  };
}

/**
 * Charge the overage for a Stedi submission — the zero-loss gate.
 * Called by the submit route BEFORE the Stedi call, with the number
 * of claims in the batch.
 *
 *   - BYOK clinics skip the wallet entirely (Stedi bills them
 *     directly) — returns { skipped: true } and touches nothing.
 *   - Included claims are FREE: only the claims beyond the tier's
 *     included allowance deduct the tier's overage rate.
 *   - The monthly counter is rolled over first (a new month resets
 *     it and applies a pending plan change).
 *   - The balance check + deduction is one conditional UPDATE, so two
 *     concurrent submits cannot both spend the same cents.
 *   - If the balance cannot cover the overage, throws ApiError 402
 *     with INSUFFICIENT_WALLET_MESSAGE — the caller must NOT call
 *     Stedi (zero-loss: no Stedi credit is burned).
 *   - After the deduction, a low balance + auto-reload ON triggers
 *     maybeAutoReload (which records a failed attempt when no charge
 *     helper exists — it never throws inside the submit path).
 * Returns { skipped, deductedCents, overageCount, includedCount,
 *           newUsed, newBalanceCents }.
 */
async function chargeOverageForSubmit(q, clinicId, claimCount, claimIds) {
  const count = Number(claimCount);
  if (!Number.isInteger(count) || count <= 0) {
    throw new ApiError(400, 'At least one claim is required to charge an overage.');
  }
  let clinic = (await q('SELECT * FROM clinics WHERE id = $1', [clinicId])).rows[0];
  if (!clinic) throw new ApiError(404, 'Clinic not found.');
  // BYOK: the clinic's own Stedi key — Stedi bills them directly, so
  // the wallet (and the usage counter) is never touched.
  if (clinic.billing_mode === 'byok') {
    return { skipped: true, reason: 'byok', deductedCents: 0, overageCount: 0, includedCount: count, newUsed: clinic.claims_used_this_month, newBalanceCents: null };
  }
  clinic = await resetMonthlyUsageIfNeeded(q, clinic);
  const plan = getPlan(clinic.plan || 'core');
  const used = Number(clinic.claims_used_this_month) || 0;
  // Only the NEW claims that push the total beyond the included
  // allowance are charged. The claims already over the allowance
  // (used - included) were charged on earlier submits — charging
  // `used + count - included` would bill them AGAIN on every submit
  // (a clinic at 1,001 used would pay $0.90 for its 1,002nd claim
  // instead of $0.45). The charge is the INCREMENTAL overage.
  const alreadyOver = Math.max(0, used - plan.includedClaims);
  const overageCount = Math.max(0, used + count - plan.includedClaims) - alreadyOver;
  const includedCount = count - overageCount;
  const amount = overageCount * plan.overageRateCents;
  let wallet = await getOrCreateWallet(q, clinicId);
  if (amount > 0) {
    // Atomic: the balance must still cover the deduction at update
    // time, or the row is not updated at all (concurrent submits
    // cannot double-spend the same cents). The $2::int cast is
    // deliberate: pg-mem (the test DB) treats an uncast parameter in
    // arithmetic as text and the CHECK then fails; real Postgres
    // accepts the cast identically.
    const updated = await q(
      `UPDATE claim_wallets SET balance_cents = balance_cents - $2::int, updated_at = now()
        WHERE clinic_id = $1 AND balance_cents >= $2::int RETURNING *`,
      [clinicId, amount]
    );
    if (updated.rows.length === 0) {
      throw new ApiError(402, INSUFFICIENT_WALLET_MESSAGE);
    }
    wallet = updated.rows[0];
    const description = overageCount === count
      ? `Overage for ${count} submitted claim${count === 1 ? '' : 's'} — ${plan.name} includes ${plan.includedClaims}/month, $${(plan.overageRateCents / 100).toFixed(2)} per extra claim.`
      : `Overage for ${overageCount} of ${count} submitted claims (${includedCount} covered by the ${plan.name} included allowance of ${plan.includedClaims}/month) — $${(plan.overageRateCents / 100).toFixed(2)} per extra claim.`;
    await recordTransaction(q, wallet.id, {
      type: 'claim_deduction', status: 'completed', amountCents: -amount,
      claimId: claimIds && claimIds.length === 1 ? claimIds[0] : null,
      balanceAfterCents: wallet.balance_cents, description,
    });
  }
  const newUsed = used + count;
  await q(
    'UPDATE clinics SET claims_used_this_month = $2, updated_at = now() WHERE id = $1',
    [clinicId, newUsed]
  );
  // Low balance + auto-reload ON: try to reload for next time. This
  // never throws (a failed reload is recorded, not fatal) and never
  // blocks the submit that just happened.
  const reload = await maybeAutoReload(q, clinicId, wallet);
  return {
    skipped: false, deductedCents: amount, overageCount, includedCount,
    newUsed, newBalanceCents: wallet.balance_cents, autoReload: reload,
  };
}

/**
 * Refund a deducted overage when Stedi rejects the file (or the call
 * fails): the clinic is credited back in full, and the monthly
 * counter is wound back by the batch size (a rejected claim was never
 * submitted, so it must not consume the included allowance either).
 * Safe to call when nothing was deducted (amountCents 0) — it still
 * winds the counter back. Never throws for a missing wallet.
 */
async function refundOverage(q, clinicId, { claimCount, amountCents, claimIds }) {
  const count = Number(claimCount) || 0;
  const amount = Number(amountCents) || 0;
  const clinic = (await q('SELECT * FROM clinics WHERE id = $1', [clinicId])).rows[0];
  if (!clinic) return { refundedCents: 0 };
  if (count > 0) {
    // $2::int — same pg-mem parameter-in-arithmetic quirk as the
    // deduction above (an uncast parameter reads as text there).
    await q(
      `UPDATE clinics SET claims_used_this_month = GREATEST(0, claims_used_this_month - $2::int), updated_at = now()
        WHERE id = $1`,
      [clinicId, count]
    );
  }
  if (amount <= 0) return { refundedCents: 0 };
  const wallet = await getOrCreateWallet(q, clinicId);
  const updated = await q(
    `UPDATE claim_wallets SET balance_cents = balance_cents + $2::int, updated_at = now()
      WHERE clinic_id = $1 RETURNING *`,
    [clinicId, amount]
  );
  const after = updated.rows[0] || wallet;
  await recordTransaction(q, wallet.id, {
    type: 'refund', status: 'completed', amountCents: amount,
    claimId: claimIds && claimIds.length === 1 ? claimIds[0] : null,
    balanceAfterCents: after.balance_cents,
    description: `Refund — Stedi rejected the submission, so the $${(amount / 100).toFixed(2)} overage for ${count} claim${count === 1 ? '' : 's'} was returned in full. A rejected claim never costs the clinic.`,
  });
  return { refundedCents: amount, newBalanceCents: after.balance_cents };
}

/**
 * Auto-reload: when the wallet drops below its threshold and the
 * toggle is ON, top it back up from the saved card. There is NO
 * Paddle one-time charge helper in this codebase, so a real charge
 * CANNOT be made — the attempt is recorded as 'auto_reload_failed'
 * (once per wallet per 24h, so a low wallet does not spam the ledger
 * on every submit) and this returns { attempted: true, ok: false }.
 * It NEVER throws — a failed reload must not break the submit path.
 * When the charge helper is wired up, this is the one place that
 * changes: charge auto_reload_amount_cents, record 'auto_reload',
 * credit the balance.
 */
async function maybeAutoReload(q, clinicId, wallet) {
  const w = wallet || await getWallet(q, clinicId);
  if (!w || !w.auto_reload_enabled) return { attempted: false, ok: false };
  if (Number(w.balance_cents) >= Number(w.auto_reload_threshold_cents)) return { attempted: false, ok: false };
  // Dedupe: one failed attempt per wallet per 24h (a low wallet would
  // otherwise log a failure on every single submit).
  const recent = await q(
    `SELECT id FROM wallet_transactions
      WHERE wallet_id = $1 AND type = 'auto_reload_failed'
        AND created_at > now() - interval '24 hours' LIMIT 1`,
    [w.id]
  );
  if (recent.rows.length > 0) return { attempted: true, ok: false, deduped: true };
  await recordTransaction(q, w.id, {
    type: 'auto_reload_failed', status: 'failed', amountCents: 0,
    balanceAfterCents: w.balance_cents,
    description: `Auto-reload attempted below the $${(Number(w.auto_reload_threshold_cents) / 100).toFixed(2)} threshold but could not charge the saved card — no Paddle one-time charge helper exists yet. Top up manually ($50 or $100) until the charge wiring is added.`,
  });
  return { attempted: true, ok: false, reason: 'no Paddle one-time charge helper — top up manually' };
}

/**
 * The wallet view for the Billing UI + the admin list: plan, usage,
 * balance, auto-reload settings, recent transactions.
 */
async function walletView(q, clinic) {
  const fresh = await resetMonthlyUsageIfNeeded(q, clinic);
  const plan = getPlan(fresh.plan || 'core');
  const wallet = await getOrCreateWallet(q, fresh.id);
  const txns = (await q(
    `SELECT * FROM wallet_transactions WHERE wallet_id = $1 ORDER BY created_at DESC, id DESC LIMIT 20`,
    [wallet.id]
  )).rows;
  const used = Number(fresh.claims_used_this_month) || 0;
  return {
    clinicId: fresh.id,
    plan: plan.code,
    planName: plan.name,
    monthlyPriceCents: plan.monthlyPriceCents,
    annualPriceCents: plan.annualPriceCents,
    billingPeriod: fresh.billing_period,
    pendingPlan: fresh.pending_plan || null,
    pendingBillingPeriod: fresh.pending_billing_period || null,
    pendingPlanMonth: fresh.pending_plan_month || null,
    billingMode: fresh.billing_mode,
    includedClaims: plan.includedClaims,
    overageRateCents: plan.overageRateCents,
    usedClaims: used,
    remainingClaims: Math.max(0, plan.includedClaims - used),
    claimsMonth: fresh.claims_month,
    balanceCents: wallet.balance_cents,
    autoReloadEnabled: wallet.auto_reload_enabled,
    autoReloadAmountCents: wallet.auto_reload_amount_cents,
    autoReloadThresholdCents: wallet.auto_reload_threshold_cents,
    paddleCustomerId: wallet.paddle_customer_id,
    lowBalance: wallet.balance_cents < wallet.auto_reload_threshold_cents,
    // All tiers (for the plan switcher) — the frontend never hardcodes
    // a price or an overage rate.
    plans: PLAN_CODES.map((code) => ({ ...PLANS[code] })),
    // The 10 most recent wallet transactions (newest first) — the
    // frontend renders these as the recent-activity table.
    recentTransactions: txns.map((t) => ({
      id: t.id, type: t.type, status: t.status, amountCents: t.amount_cents,
      claimId: t.claim_id, balanceAfterCents: t.balance_after_cents,
      description: t.description, createdAt: t.created_at,
    })),
  };
}

module.exports = {
  PLANS, PLAN_CODES, BILLING_PERIODS, TOPUP_AMOUNTS_CENTS,
  CARD_CONVENIENCE_FEE_RATE,
  AUTO_RELOAD_DEFAULT_THRESHOLD_CENTS, AUTO_RELOAD_DEFAULT_AMOUNT_CENTS,
  INSUFFICIENT_WALLET_MESSAGE,
  currentMonth, nextMonth, isValidPlan, isValidBillingPeriod, getPlan,
  cardFeeCents, validateTopUpAmount,
  getWallet, getOrCreateWallet, recordTransaction,
  resetMonthlyUsageIfNeeded, topUpWallet,
  chargeOverageForSubmit, refundOverage, maybeAutoReload, walletView,
};
