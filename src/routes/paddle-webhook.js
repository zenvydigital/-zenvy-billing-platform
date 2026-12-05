'use strict';

/**
 * Paddle webhook (Pass 3, extended Pass 8.3/8.4): POST /api/paddle/webhook.
 *
 * Mounted BEFORE the JSON body parser in src/app.js with
 * express.raw() so the signature can be verified against the exact
 * request bytes. If PADDLE_WEBHOOK_SECRET is not set, the endpoint
 * refuses with 503 — it never accepts an unverified event.
 *
 * Handled events (Paddle Billing):
 *   subscription.created / subscription.updated / subscription.paused /
 *   subscription.canceled — mapped onto the clinic's subscription_status
 *   using custom_data.clinic_id (set at checkout). past_due keeps the
 *   current status (Paddle retries the payment); anything else is
 *   acknowledged and ignored. The same UPDATE also stores
 *   current_billing_period.ends_at → paddle_next_billed_at and
 *   scheduled_change → paddle_cancel_at_period_end (true only when a
 *   scheduled change exists with action 'cancel'). Unknown clinics are
 *   acknowledged, not crashed — a webhook must never 500 on a mapping
 *   problem.
 *   transaction.completed — a payment landed. Resolves the clinic from
 *   custom_data.clinic_id first, else by paddle_subscription_id =
 *   data.subscription_id. Stores billing_period.ends_at →
 *   paddle_next_billed_at, audits 'payment-received', and sends the
 *   Zenvy-branded payment confirmation email (src/payment-emails.js)
 *   best-effort — an email failure never fails the webhook, which
 *   always returns 200. The last4 is NOT stored from the transaction:
 *   no last4 field on the transaction payload could be verified against
 *   Paddle's docs, so the payment-methods API fetch in
 *   routes/subscriptions.js stays the only source of last4.
 *
 * All other event types are acknowledged and ignored.
 */

const express = require('express');
const { query } = require('../db');
const { isoDate, toMoney } = require('../util');
const { audit } = require('../audit');
const { verifyWebhookSignature, mapPaddleStatus, PRICE_MONTHLY } = require('../paddle');
const { maybeCreditReferral } = require('../referrals');
const { sendPaymentConfirmation } = require('../payment-emails');

const router = express.Router();

/**
 * Amount paid, in dollars, from a Paddle transaction payload.
 * Paddle reports totals in the smallest currency unit as a string
 * (e.g. details.totals.total "50000" = $500.00). Falls back to
 * grand_total, then to the known $500/month catalogue price — the
 * fallback is flagged in the audit detail so it is never mistaken for
 * a Paddle-reported amount.
 */
function transactionAmount(data) {
  const totals = (data.details && data.details.totals) || {};
  const raw = totals.total !== undefined && totals.total !== null ? totals.total : totals.grand_total;
  const n = Number(raw);
  if (Number.isFinite(n)) return { amount: n / 100, source: 'paddle-totals' };
  return { amount: PRICE_MONTHLY, source: 'catalogue-fallback' };
}

/** Owner email for a clinic: contact_email first, else the clinic's own user account. */
async function ownerEmailFor(clinic) {
  if (clinic.contact_email) return clinic.contact_email;
  const { rows } = await query(
    `SELECT email FROM users WHERE clinic_id = $1 AND role IN ('clinic', 'owner') ORDER BY id LIMIT 1`,
    [clinic.id]
  );
  return rows.length > 0 ? rows[0].email : null;
}

async function handleTransactionCompleted(event, data) {
  const clinicId = data.custom_data && data.custom_data.clinic_id
    ? Number(data.custom_data.clinic_id)
    : null;
  let clinic = null;
  if (clinicId) {
    const { rows } = await query('SELECT * FROM clinics WHERE id = $1', [clinicId]);
    clinic = rows[0] || null;
  }
  if (!clinic && data.subscription_id) {
    const { rows } = await query('SELECT * FROM clinics WHERE paddle_subscription_id = $1', [data.subscription_id]);
    clinic = rows[0] || null;
  }
  if (!clinic) {
    return { ok: true, handled: false, note: 'No clinic resolves for this transaction — event acknowledged.' };
  }

  const period = data.billing_period || {};
  const periodStart = period.starts_at || null;
  const periodEnd = period.ends_at || null;
  const { amount, source } = transactionAmount(data);
  const currency = data.currency_code || 'USD';

  if (periodEnd) {
    await query(
      'UPDATE clinics SET paddle_next_billed_at = $1, updated_at = now() WHERE id = $2',
      [periodEnd, clinic.id]
    );
  }
  await audit(query, {
    actor: null, clinicId: clinic.id, entity: 'subscription', entityId: clinic.id,
    action: 'payment-received',
    detail: {
      event_type: 'transaction.completed',
      paddle_transaction_id: data.id || null,
      amount: toMoney(amount),
      currency,
      amount_source: source,
      billing_period_start: periodStart ? isoDate(periodStart) : null,
      billing_period_end: periodEnd ? isoDate(periodEnd) : null,
    },
  });

  // Best-effort receipt email — it must never fail the webhook.
  try {
    const ownerEmail = await ownerEmailFor(clinic);
    if (!ownerEmail) {
      console.error(`[payment] no owner email for clinic ${clinic.id} — receipt not sent.`);
    } else {
      const outcome = await sendPaymentConfirmation({
        clinic, ownerEmail, amount, currency,
        periodStart, periodEnd, nextBillingDate: periodEnd,
      });
      if (!outcome.delivered) console.error(`[payment] receipt email failed for clinic ${clinic.id}: ${outcome.error}`);
    }
  } catch (err) {
    console.error(`[payment] receipt email error for clinic ${clinic.id}: ${err.message}`);
  }

  return { ok: true, handled: true, clinic_id: clinic.id, amount: toMoney(amount), currency };
}

// Mounted at /api/paddle/webhook (see src/app.js) — this is POST / itself.
router.post('/', async (req, res) => {
  const secret = process.env.PADDLE_WEBHOOK_SECRET;
  if (!secret) {
    return res.status(503).json({ ok: false, error: 'Paddle webhook is not configured yet — set PADDLE_WEBHOOK_SECRET in the environment.' });
  }
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
  const check = verifyWebhookSignature(raw, req.headers['paddle-signature']);
  if (!check.ok) {
    return res.status(401).json({ ok: false, error: check.error });
  }
  let event;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    return res.status(400).json({ ok: false, error: 'Webhook body is not valid JSON.' });
  }

  const type = event.event_type || '';
  const data = event.data || {};

  // Transactions are not subscription events — handle before the
  // subscription-only early return below.
  if (type === 'transaction.completed') {
    try {
      const result = await handleTransactionCompleted(event, data);
      return res.json(result);
    } catch (err) {
      console.error(`[webhook] transaction.completed failed (acknowledged anyway): ${err.message}`);
      return res.json({ ok: true, handled: false, note: 'Transaction could not be processed — acknowledged so Paddle does not retry forever.' });
    }
  }

  if (!type.startsWith('subscription.')) {
    return res.json({ ok: true, handled: false, note: `Event type ${type} is not a subscription event — acknowledged and ignored.` });
  }

  const clinicId = data.custom_data && data.custom_data.clinic_id
    ? Number(data.custom_data.clinic_id)
    : null;
  if (!clinicId) {
    return res.json({ ok: true, handled: false, note: 'No clinic_id in custom_data — cannot map this subscription to a clinic.' });
  }
  const { rows } = await query('SELECT * FROM clinics WHERE id = $1', [clinicId]);
  if (rows.length === 0) {
    return res.json({ ok: true, handled: false, note: `Clinic ${clinicId} does not exist — event acknowledged.` });
  }
  const clinic = rows[0];
  const next = mapPaddleStatus(data.status);
  if (next === null) {
    await audit(query, {
      actor: null, clinicId, entity: 'subscription', entityId: clinic.id,
      action: 'webhook', detail: { event_type: type, paddle_status: data.status, note: 'Status kept — Paddle is retrying payment.' },
    });
    return res.json({ ok: true, handled: true, status: clinic.subscription_status, note: `Paddle status '${data.status}' — clinic status kept.` });
  }

  let trialEndsAt = clinic.trial_ends_at;
  if (next === 'trial') {
    const ends = data.current_billing_period && data.current_billing_period.ends_at;
    trialEndsAt = ends ? isoDate(ends) : clinic.trial_ends_at;
  } else if (next === 'active') {
    trialEndsAt = null;
  }
  const periodEnds = data.current_billing_period && data.current_billing_period.ends_at;
  const nextBilledAt = periodEnds || clinic.paddle_next_billed_at || null;
  const cancelAtPeriodEnd = !!(data.scheduled_change && data.scheduled_change.action === 'cancel');
  await query(
    `UPDATE clinics SET subscription_status = $1, trial_ends_at = $2,
       paddle_subscription_id = $3, paddle_customer_id = $4,
       paddle_next_billed_at = $5, paddle_cancel_at_period_end = $6, updated_at = now()
     WHERE id = $7`,
    [next, trialEndsAt, data.id || null, data.customer_id || null, nextBilledAt, cancelAtPeriodEnd, clinic.id]
  );
  // Pass 21 — a clinic that arrived with a referral link earns its
  // referrer $50 the moment its subscription becomes paid. Only a
  // flip TO active counts (a renewal is already active), and
  // maybeCreditReferral only processes a 'pending' referral, so a
  // clinic can never credit twice. A referral failure must never
  // fail the webhook (Paddle would retry forever).
  let referralCredited = false;
  if (next === 'active' && clinic.subscription_status !== 'active') {
    try {
      const credited = await maybeCreditReferral(query, clinic.id);
      referralCredited = !!credited;
    } catch (err) {
      console.error(`[webhook] referral credit failed for clinic ${clinic.id}: ${err.message}`);
    }
  }
  await audit(query, {
    actor: null, clinicId, entity: 'subscription', entityId: clinic.id,
    action: 'webhook', detail: { event_type: type, paddle_status: data.status, from: clinic.subscription_status, to: next, paddle_subscription_id: data.id || null, cancel_at_period_end: cancelAtPeriodEnd, referralCredited },
  });
  return res.json({ ok: true, handled: true, status: next });
});

module.exports = router;
