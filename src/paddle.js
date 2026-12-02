'use strict';

/**
 * Paddle helpers (Pass 3: subscriptions).
 *
 * Paddle keys come from the environment ONLY (PADDLE_API_KEY,
 * PADDLE_WEBHOOK_SECRET, PADDLE_ENV). No real keys in the repo, ever.
 * Until Rza's Paddle account is verified and the keys are set, the
 * platform runs in sandbox / not-configured mode and says so honestly
 * wherever the subscription is shown.
 *
 * Webhook verification follows Paddle's documented scheme:
 *   Paddle-Signature: ts=<unix seconds>;h1=<hmac-sha256 hex>
 *   h1 = HMAC-SHA256(webhook_secret, "<ts>:<raw request body>")
 * Several h1 values may be present (key rotation) — any match accepts.
 */

const crypto = require('node:crypto');

/**
 * Paddle API client (Pass 8.3) — small, no new dependencies (global fetch).
 *
 * Verified against Paddle's developer docs (developer.paddle.com, checked
 * 2026-12-02):
 *   - Base URLs: sandbox https://sandbox-api.paddle.com, live
 *     https://api.paddle.com; auth `Authorization: Bearer <API key>`;
 *     responses are `{ data, meta }`, errors `{ error: { type, code,
 *     detail } }`.
 *   - GET /customers/{customer_id}/payment-methods — paginated list of
 *     saved payment methods; a card method carries `card.last4`.
 *     The docs show NO `default` / `is_default` flag on a payment method,
 *     so the code prefers a method that carries such a flag if Paddle
 *     ever returns one, else takes the first card method with a last4 —
 *     and returns ok:false honestly when no card last4 is found.
 *   - POST /customers/{customer_id}/portal-sessions — creates a customer
 *     portal session; the authenticated overview link is
 *     `data.urls.general.overview` (per-subscription deep links live in
 *     `data.urls.subscriptions[]`). The token in the link is temporary —
 *     sessions are minted per click, never cached or stored.
 *   - POST /subscriptions/{subscription_id}/cancel with
 *     `{ effective_from: 'next_billing_period' }` — cancels at the end of
 *     the current period; Paddle creates a `scheduled_change` and the
 *     subscription keeps its status until the effective date. (There is
 *     NO PATCH-with-status cancel: Paddle's update-subscription docs say
 *     status is set automatically and to use the cancel operation.)
 *   - Subscription entity: `current_billing_period: { starts_at,
 *     ends_at }`, `next_billed_at`, and `scheduled_change: { action:
 *     'cancel' | 'pause' | 'resume', effective_at }`.
 *   - Transaction entity: `billing_period: { starts_at, ends_at }`,
 *     `subscription_id`, `currency_code`, and
 *     `details.totals.total` (a string in the smallest currency unit,
 *     e.g. "50000" = $500.00).
 *
 * NOT verified, so NOT used: no last4 field could be verified on the
 * transaction entity / transaction.completed webhook payload, so the
 * webhook never stores a last4 from a transaction — the payment-methods
 * API fetch is the only source of last4. No public (non-authenticated)
 * customer-portal sign-in URL could be verified, so no generic portal
 * URL is ever invented as a fallback.
 *
 * Every helper below never throws and never calls Paddle without an API
 * key — it returns { ok: false, error } instead.
 */

/**
 * The live Paddle catalogue (created 2026-12-02 in the Paddle dashboard):
 * product "Zenvy Digitals Billing Platform", recurring $500.00 USD/month,
 * no trial in Paddle — the price was created with no trial period, and
 * no trial parameter is passed anywhere in the checkout or API calls
 * below (Pass 11 verified). The old 7-day free trial was managed inside
 * the app and is gone; new clinics pay first.
 */
const PADDLE_PRODUCT_ID = 'pro_01m8vc6vhtt5t90fb6xhv1xtxq';
const PADDLE_PRICE_ID = 'pri_01m8vc7jaa99zxdj0ah34cbq55';
const PRICE_MONTHLY = 500;

/** 'sandbox' | 'live' | 'not-configured'. Sandbox until Paddle is live. */
function paddleMode() {
  if (!process.env.PADDLE_API_KEY) return 'not-configured';
  return process.env.PADDLE_ENV === 'live' ? 'live' : 'sandbox';
}

function paddleConfigured() {
  return !!process.env.PADDLE_API_KEY;
}

/**
 * What the browser needs to open Paddle.js checkout (GET /api/config).
 * The client-side token is a PUBLISHABLE token (Paddle docs: safe to ship
 * in frontend code — it can only open checkouts, never call the API).
 * It is NOT set yet: get it from Paddle dashboard → Developer Tools →
 * Authentication → client-side token, then set PADDLE_CLIENT_TOKEN as a
 * Vercel env var (and locally in .env). Until it is set, the Subscribe
 * button shows a clear "checkout is not set up yet" message instead of
 * opening a dead checkout. The token must match PADDLE_ENV (a sandbox
 * token only works with environment 'sandbox', a live token with 'live').
 */
function paddleCheckoutConfig() {
  return {
    configured: !!process.env.PADDLE_CLIENT_TOKEN,
    clientToken: process.env.PADDLE_CLIENT_TOKEN || null,
    environment: process.env.PADDLE_ENV === 'live' ? 'live' : 'sandbox',
    productId: PADDLE_PRODUCT_ID,
    priceId: PADDLE_PRICE_ID,
    priceMonthly: PRICE_MONTHLY,
  };
}

/**
 * Verify a Paddle webhook signature against the raw request body.
 * Returns { ok: true } or { ok: false, error }.
 */
function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = process.env.PADDLE_WEBHOOK_SECRET;
  if (!secret) {
    return { ok: false, error: 'Paddle webhook is not configured — set PADDLE_WEBHOOK_SECRET in the environment.' };
  }
  if (!signatureHeader) {
    return { ok: false, error: 'Missing Paddle-Signature header.' };
  }
  const parts = String(signatureHeader).split(';').map((s) => s.trim());
  const ts = (parts.find((p) => p.startsWith('ts=')) || '').slice(3);
  const h1s = parts.filter((p) => p.startsWith('h1=')).map((p) => p.slice(3));
  if (!ts || h1s.length === 0) {
    return { ok: false, error: 'Paddle-Signature header is malformed.' };
  }
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${ts}:${rawBody.toString('utf8')}`)
    .digest('hex');
  const ok = h1s.some(
    (h) => h.length === expected.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(expected))
  );
  return ok
    ? { ok: true }
    : { ok: false, error: 'Paddle webhook signature does not match — event rejected.' };
}

/** Map a Paddle subscription status to our clinic subscription_status.
 *  'trialing' maps to legacy 'trial' only — the Paddle price has no
 *  trial, so no new trialing subscription can be created; the mapping
 *  stays so a legacy event is never misread. */
function mapPaddleStatus(paddleStatus) {
  switch (paddleStatus) {
    case 'trialing':
      return 'trial';
    case 'active':
      return 'active';
    case 'paused':
      return 'paused';
    case 'canceled':
      return 'cancelled';
    case 'past_due':
      return null; // payment failed — Paddle retries; keep the current status
    default:
      return null;
  }
}

/** Paddle API base URL for the configured mode, or null when unconfigured. */
function paddleApiBase() {
  if (!process.env.PADDLE_API_KEY) return null;
  return process.env.PADDLE_ENV === 'live' ? 'https://api.paddle.com' : 'https://sandbox-api.paddle.com';
}

/**
 * One Paddle API call. Returns { ok: true, data } (Paddle's `data`
 * payload) or { ok: false, error }. Never throws, never calls Paddle
 * without an API key.
 */
async function paddleApi(path, method = 'GET', body) {
  const base = paddleApiBase();
  if (!base) {
    return { ok: false, error: 'Paddle is not configured — set PADDLE_API_KEY in the environment.' };
  }
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${process.env.PADDLE_API_KEY}`,
        'Content-Type': 'application/json',
        'Paddle-Version': '1',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    return { ok: false, error: `Could not reach Paddle: ${err.message}` };
  }
  let json = {};
  try {
    json = await res.json();
  } catch {
    json = {};
  }
  if (!res.ok) {
    const detail = (json.error && (json.error.detail || json.error.message))
      || `Paddle API error (${res.status})`;
    return { ok: false, error: String(detail) };
  }
  return { ok: true, data: json.data !== undefined ? json.data : json };
}

/**
 * Last 4 digits of the card on file for a Paddle customer.
 * GET /customers/{customerId}/payment-methods (verified Paddle endpoint;
 * a card method carries `card.last4`). Prefers a method flagged default
 * if Paddle returns one, else the first card method with a last4.
 * Returns { ok: true, last4 } or { ok: false, error } — never invents a
 * last4. subscriptionId is accepted for callers that only know the
 * subscription; the lookup itself is by customer.
 */
async function getSubscriptionPaymentLast4(subscriptionId, customerId) {
  if (!customerId) {
    return { ok: false, error: 'No Paddle customer id — no payment method to look up.' };
  }
  const r = await paddleApi(`/customers/${encodeURIComponent(customerId)}/payment-methods`, 'GET');
  if (!r.ok) return r;
  const methods = Array.isArray(r.data) ? r.data : [];
  const withCard = methods.filter((m) => m && m.card && typeof m.card.last4 === 'string' && m.card.last4);
  if (withCard.length === 0) {
    return { ok: false, error: 'Paddle returned no saved card for this customer.' };
  }
  const preferred = withCard.find((m) => m.default === true || m.is_default === true) || withCard[0];
  return { ok: true, last4: preferred.card.last4 };
}

/**
 * Create a Paddle customer portal session (verified endpoint
 * POST /customers/{customerId}/portal-sessions). Returns
 * { ok: true, url } with the authenticated overview link
 * (data.urls.general.overview), or { ok: false, error }. The URL is
 * temporary — mint it per click, never store it.
 */
async function createPortalSession(customerId, subscriptionId) {
  if (!customerId) {
    return { ok: false, error: 'No Paddle customer id — no customer portal to open.' };
  }
  const body = subscriptionId ? { subscription_ids: [subscriptionId] } : {};
  const r = await paddleApi(`/customers/${encodeURIComponent(customerId)}/portal-sessions`, 'POST', body);
  if (!r.ok) return r;
  const url = r.data && r.data.urls && r.data.urls.general && r.data.urls.general.overview;
  if (typeof url !== 'string' || !url) {
    return { ok: false, error: 'Paddle did not return a customer portal link.' };
  }
  return { ok: true, url };
}

/**
 * Cancel a subscription at the end of the current billing period
 * (verified Paddle operation: POST /subscriptions/{id}/cancel with
 * { effective_from: 'next_billing_period' }). Paddle keeps the
 * subscription's status until the effective date and records a
 * scheduled_change. Returns { ok: true } or { ok: false, error }.
 */
async function cancelSubscriptionAtPeriodEnd(subscriptionId) {
  if (!subscriptionId) {
    return { ok: false, error: 'No Paddle subscription id — nothing to cancel at Paddle.' };
  }
  const r = await paddleApi(
    `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`,
    'POST',
    { effective_from: 'next_billing_period' }
  );
  if (!r.ok) return r;
  return { ok: true };
}

module.exports = {
  paddleMode, paddleConfigured, verifyWebhookSignature, mapPaddleStatus,
  paddleCheckoutConfig, PADDLE_PRODUCT_ID, PADDLE_PRICE_ID, PRICE_MONTHLY,
  paddleApi, getSubscriptionPaymentLast4, createPortalSession, cancelSubscriptionAtPeriodEnd,
};
