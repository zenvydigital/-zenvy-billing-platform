'use strict';

/**
 * Subscriptions (Pass 3, $500/month per clinic — trial REMOVED Pass 11,
 * owner order 2026-12-02: the free trial has ended, new clinics pay
 * first, no free days anywhere).
 *
 * Lifecycle per clinic (all owner-only, all recorded in the audit log):
 *   none → active → paused → active (resume)
 *   any of active / paused → cancelled (month-to-month, cancel anytime)
 *   cancelled → active again (re-subscribe)
 * 'trial' is a LEGACY status only: clinics that started a trial before
 * the trial ended keep it until their trial_ends_at, then fall under
 * the subscription gate like 'none'. No new trial can start anywhere —
 * POST /subscriptions/trial returns 410, and the public signup creates
 * status 'none' (see routes/public.js).
 *
 * Paddle is the payment processor (sandbox first, clearly labelled).
 * The Subscribe button in the UI opens Paddle.js checkout (price
 * pri_01m8vc7jaa99zxdj0ah34cbq55, $500/month, no trial in Paddle);
 * the Paddle webhook (routes/paddle-webhook.js) activates the clinic
 * once payment succeeds. The /activate endpoint below stays as the
 * MANUAL (owner) fallback and for tests — the UI never calls it to
 * activate a clinic without payment. No card data is ever stored here.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow, isoDate } = require('../util');
const { requireAuth, requireWrite, requireClinicOwner, loadClinic } = require('../middleware');
const { audit } = require('../audit');
const { paddleMode, paddleConfigured, getSubscriptionPaymentLast4, createPortalSession, cancelSubscriptionAtPeriodEnd } = require('../paddle');
const { getClientIp } = require('../security');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic);

const PRICE_MONTHLY = 500;

// Friendly plan name shown to clinics. The stored code ('platform-500')
// is internal and must never leak into the UI (Pass 16).
const PLAN_DISPLAY_NAME = 'Zenvy Billing';

function todayPlus(days) {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}

/**
 * Public subscription view (Pass 8.3 billing screen data).
 *
 *   autoRenew — true when the subscription renews on its own: 'active'
 *     and not scheduled to cancel at period end. False for 'trial' now:
 *     a legacy trial never auto-converts — the clinic activates itself
 *     through Paddle checkout when it is ready to pay. False for
 *     'cancelled' / 'paused' / 'none'. Paddle subscriptions auto-renew
 *     monthly by default — this surfaces that, it does not rebuild
 *     billing.
 *   nextBillingDate — paddle_next_billed_at when known, else null.
 *     A legacy trial has NO billing date (it has not paid yet) — the
 *     trial end date is returned separately as trialEndsAt and must
 *     never be labelled a billing date (Pass 16: it showed a past
 *     date as "Next billing date" for expired trials).
 *   trialExpired — true when a legacy trial's end date has passed.
 *     The UI reads this (not the raw status) so an expired trial
 *     says "Trial ended", not "Trial".
 *   planName — the friendly plan name ("Zenvy Billing"). The stored
 *     plan code ('platform-500') is internal and is not shown.
 *   paymentMethodLast4 — the stored last4 when known; otherwise, when
 *     Paddle is configured and the clinic has a Paddle customer id, a
 *     best-effort fetch from Paddle's payment-methods API, cached on the
 *     clinic row. A failed fetch leaves it null — it never fails the GET.
 *     When Paddle is not configured it is null (the UI says to use the
 *     Paddle customer portal).
 *   cancelAtPeriodEnd — a cancel is scheduled at Paddle for the end of
 *     the current period; access continues until then.
 *   manageBilling — { configured } only; the portal URL itself comes
 *     from GET /billing-portal (portal links are temporary, minted per
 *     click, never stored).
 */
async function subView(clinic) {
  const status = clinic.subscription_status;
  const cancelAtPeriodEnd = clinic.paddle_cancel_at_period_end === true;
  const autoRenew = status === 'active' && !cancelAtPeriodEnd;
  // A billing date exists only once Paddle has billed (or will bill) —
  // a trial has not paid, so it has no billing date at all.
  const nextBillingDate = clinic.paddle_next_billed_at
    ? isoDate(clinic.paddle_next_billed_at)
    : null;
  const trialEndsAt = clinic.trial_ends_at ? isoDate(clinic.trial_ends_at) : null;
  const today = new Date().toISOString().slice(0, 10);
  const trialExpired = status === 'trial' && !!trialEndsAt && trialEndsAt < today;

  let paymentMethodLast4 = clinic.paddle_payment_last4 || null;
  if (!paymentMethodLast4 && paddleConfigured() && clinic.paddle_customer_id) {
    try {
      const r = await getSubscriptionPaymentLast4(clinic.paddle_subscription_id, clinic.paddle_customer_id);
      if (r.ok && r.last4) {
        paymentMethodLast4 = r.last4;
        await query('UPDATE clinics SET paddle_payment_last4 = $1, updated_at = now() WHERE id = $2', [r.last4, clinic.id]);
      }
    } catch (err) {
      console.error(`[subscription] last4 lookup failed for clinic ${clinic.id}: ${err.message}`);
    }
  }

  return cleanRow(
    {
      clinic_id: clinic.id,
      clinic: clinic.name,
      status,
      plan: clinic.subscription_plan,
      planName: PLAN_DISPLAY_NAME,
      priceMonthly: PRICE_MONTHLY,
      trialEndsAt: clinic.trial_ends_at,
      trialExpired,
      paddleCustomerId: clinic.paddle_customer_id,
      paddleSubscriptionId: clinic.paddle_subscription_id,
      autoRenew,
      nextBillingDate,
      paymentMethodLast4,
      cancelAtPeriodEnd,
      manageBilling: { configured: paddleConfigured() && !!clinic.paddle_customer_id },
      paddle: { mode: paddleMode(), configured: paddleConfigured() },
    },
    [],
    ['trialEndsAt', 'nextBillingDate']
  );
}

async function setSubscription(req, clinic, nextStatus, { trialEndsAt, action, detail }) {
  const newTrialEnds = trialEndsAt === undefined ? clinic.trial_ends_at : trialEndsAt;
  const { rows } = await query(
    `UPDATE clinics SET subscription_status = $1, trial_ends_at = $2, updated_at = now()
      WHERE id = $3 RETURNING *`,
    [nextStatus, newTrialEnds, clinic.id]
  );
  const updated = rows[0];
  await audit(query, {
    ip: getClientIp(req),
    actor: req.user,
    clinicId: clinic.id,
    entity: 'subscription',
    entityId: clinic.id,
    action,
    detail: { from: clinic.subscription_status, to: nextStatus, ...(detail || {}) },
  });
  return updated;
}

router.get('/', async (req, res, next) => {
  try {
    res.json({ ok: true, subscription: await subView(req.clinic) });
  } catch (err) {
    next(err);
  }
});

/**
 * Billing portal link (Pass 8.3) — mints a fresh Paddle customer portal
 * session for this clinic. Portal links are temporary, so the URL is
 * minted per click and never stored. When Paddle is not set up yet (or
 * the clinic has no Paddle customer), returns configured:false with a
 * plain note instead of inventing a portal URL.
 */
router.get('/billing-portal', requireClinicOwner, async (req, res, next) => {
  try {
    const c = req.clinic;
    if (paddleConfigured() && c.paddle_customer_id) {
      const r = await createPortalSession(c.paddle_customer_id, c.paddle_subscription_id);
      if (r.ok) return res.json({ ok: true, configured: true, url: r.url });
      return res.status(502).json({ ok: false, error: `Could not open the billing portal: ${r.error}` });
    }
    return res.json({
      ok: true,
      configured: false,
      url: null,
      note: 'Paddle checkout is not set up yet — the customer portal link appears once a subscription exists. For billing help, email billing@zenvydigitals.online.',
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /subscriptions/trial — GONE (Pass 11). The free trial has ended;
 * no new trial can start. 'trial' remains a valid LEGACY status only
 * for clinics that started one before the trial ended. Returns 410
 * with a plain message, whatever the current status is.
 */
router.post('/trial', requireClinicOwner, async (req, res, next) => {
  try {
    return res.status(410).json({
      ok: false,
      error: 'Free trial has ended — subscribe to start.',
    });
  } catch (err) {
    next(err);
  }
});

/** Activate the $500/month subscription — MANUAL (owner) fallback only.
 *  The UI activates through Paddle checkout; the webhook flips the clinic
 *  to active once payment succeeds. This endpoint exists so the owner can
 *  activate a clinic directly (e.g. a clinic that paid another way) and
 *  for tests. It must never be called by the Subscribe button. */
router.post('/activate', requireClinicOwner, async (req, res, next) => {
  try {
    const c = req.clinic;
    if (c.subscription_status === 'active') {
      throw new ApiError(409, 'This clinic already has an active subscription.');
    }
    const updated = await setSubscription(req, c, 'active', {
      trialEndsAt: null,
      action: 'activate',
      detail: { priceMonthly: PRICE_MONTHLY, paddleMode: paddleMode() },
    });
    res.json({ ok: true, subscription: await subView(updated), note: 'Subscription active — $500/month, month-to-month.' });
  } catch (err) {
    next(err);
  }
});

/** Pause billing (active subscriptions only — Pass 11: there is no
 *  trial to pause any more). Access returns on resume. */
router.post('/pause', requireClinicOwner, async (req, res, next) => {
  try {
    const c = req.clinic;
    if (c.subscription_status !== 'active') {
      throw new ApiError(409, `Only an active subscription can be paused (current: ${c.subscription_status}).`);
    }
    const updated = await setSubscription(req, c, 'paused', { action: 'pause', detail: {} });
    res.json({ ok: true, subscription: await subView(updated), note: 'Subscription paused — resume any time.' });
  } catch (err) {
    next(err);
  }
});

/** Resume a paused subscription (back to trial if the trial had not ended). */
router.post('/resume', requireClinicOwner, async (req, res, next) => {
  try {
    const c = req.clinic;
    if (c.subscription_status !== 'paused') {
      throw new ApiError(409, `Only a paused subscription can be resumed (current: ${c.subscription_status}).`);
    }
    const stillTrial = c.trial_ends_at && isoDate(c.trial_ends_at) >= todayPlus(0);
    const updated = await setSubscription(req, c, stillTrial ? 'trial' : 'active', {
      action: 'resume',
      detail: { resumedTo: stillTrial ? 'trial' : 'active' },
    });
    res.json({ ok: true, subscription: await subView(updated), note: stillTrial ? 'Trial resumed.' : 'Subscription resumed — active.' });
  } catch (err) {
    next(err);
  }
});

/**
 * Cancel (month-to-month, cancel anytime) — Pass 8.3 period-end matrix.
 *
 *   Paddle subscription + Paddle configured → cancel at Paddle for the
 *     end of the current period (POST /subscriptions/{id}/cancel,
 *     effective_from next_billing_period). The local status is KEPT —
 *     access continues until the period ends — and only
 *     paddle_cancel_at_period_end is flipped, with a 'cancel' audit.
 *   Paddle subscription but Paddle NOT configured → 503, honest: the
 *     cancellation cannot be sent to Paddle, and the local status is
 *     NOT flipped (that would lie about the Paddle side).
 *   No Paddle subscription (never went through Paddle — e.g. manual
 *     owner activation) → the old immediate local cancel.
 * 'already cancelled' / 'none' 409s stay as they are.
 */
router.post('/cancel', requireClinicOwner, async (req, res, next) => {
  try {
    const c = req.clinic;
    if (c.subscription_status === 'cancelled') {
      throw new ApiError(409, 'This subscription is already cancelled.');
    }
    if (c.subscription_status === 'none') {
      throw new ApiError(409, 'There is no subscription to cancel.');
    }
    if (c.paddle_subscription_id) {
      if (!paddleConfigured()) {
        return res.status(503).json({
          ok: false,
          error: 'Paddle is not connected, so the cancellation cannot be sent to Paddle — cancel from the Paddle dashboard, or email billing@zenvydigitals.online and Zenvy will cancel it.',
        });
      }
      const r = await cancelSubscriptionAtPeriodEnd(c.paddle_subscription_id);
      if (!r.ok) {
        return res.status(502).json({ ok: false, error: `Could not cancel at Paddle: ${r.error}` });
      }
      const { rows } = await query(
        `UPDATE clinics SET paddle_cancel_at_period_end = TRUE, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [c.id]
      );
      const updated = rows[0];
      await audit(query, {
        ip: getClientIp(req),
        actor: req.user,
        clinicId: c.id,
        entity: 'subscription',
        entityId: c.id,
        action: 'cancel',
        detail: {
          from: c.subscription_status,
          to: c.subscription_status,
          via: 'paddle',
          effective: 'next_billing_period',
          nextBillingDate: updated.paddle_next_billed_at ? isoDate(updated.paddle_next_billed_at) : null,
        },
      });
      const nextDate = updated.paddle_next_billed_at ? isoDate(updated.paddle_next_billed_at) : null;
      const note = nextDate
        ? `Subscription cancels at the end of the current period — access continues until ${nextDate}.`
        : 'Subscription cancels at the end of the current period — access continues until the period ends.';
      return res.json({ ok: true, subscription: await subView(updated), note });
    }
    const updated = await setSubscription(req, c, 'cancelled', { action: 'cancel', detail: { via: 'manual-no-paddle' } });
    res.json({ ok: true, subscription: await subView(updated), note: 'Subscription cancelled — the clinic can re-subscribe any time, and its data can be exported first.' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
