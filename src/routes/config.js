'use strict';

/**
 * Public config (no login) — what the browser needs to open checkout.
 *
 *   GET /api/config
 *   → { ok, paddle: { configured, clientToken, environment, productId,
 *       priceId, priceMonthly } }
 *   (Pass 11: trialDays was removed — the free trial has ended; new
 *   clinics pay $500/month first.)
 *
 * `configured` is false until PADDLE_CLIENT_TOKEN is set in the
 * environment (Paddle dashboard → Developer Tools → Authentication →
 * client-side token). The client-side token is PUBLISHABLE by design —
 * Paddle intends it to be shipped in frontend code; it can only open
 * checkouts, never call the Paddle API. The server-side API key
 * (PADDLE_API_KEY) is never returned here.
 */

const express = require('express');
const { paddleCheckoutConfig } = require('../paddle');

const router = express.Router();

router.get('/', (req, res) => {
  res.json({ ok: true, paddle: paddleCheckoutConfig() });
});

module.exports = router;
