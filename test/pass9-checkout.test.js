'use strict';

/**
 * Pass 9 regression test — Paddle checkout fixes.
 *
 * Rza hit a red toast "[PADDLE] Unknown option parameter 'environment'"
 * on "Activate — $500/month" and no overlay ever opened. Root causes:
 *   1. public/app.js passed `environment` to Paddle.Initialize — not a
 *      valid Paddle.js option (live is the default; sandbox is selected
 *      via Paddle.Environment.set('sandbox')).
 *   2. The CSP named the wrong Paddle frame host (checkout.paddle.com)
 *      — the live checkout frame comes from buy.paddle.com — and blocked
 *      Paddle's stylesheet (cdn.paddle.com) and ProfitWell snippet
 *      (public.profitwell.com).
 *
 * Static checks only (no live DB, no network, no real keys).
 */

const fs = require('fs');
const path = require('path');

const { CONTENT_SECURITY_POLICY } = require('../src/security.js');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const securityJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'security.js'), 'utf8');

let passed = 0;
let failed = 0;
function check(name, ok) {
  if (ok) { passed += 1; console.log(`ok - ${name}`); }
  else { failed += 1; console.log(`FAIL - ${name}`); }
}

// --- 1. Paddle.Initialize must never receive an `environment` option ----
const initBlock = appJs.slice(appJs.indexOf('window.Paddle.Initialize('));
check('checkout: Paddle.Initialize call exists', initBlock.startsWith('window.Paddle.Initialize('));
check('checkout: Initialize does NOT pass an environment option',
  !/window\.Paddle\.Initialize\(\{\s*[^}]*environment\s*:/s.test(appJs));
check('checkout: Initialize passes the client token',
  /window\.Paddle\.Initialize\(\{\s*token:\s*p\.clientToken/s.test(appJs));
check('checkout: sandbox is selected via Paddle.Environment.set, only for sandbox',
  appJs.includes("if (p.environment === 'sandbox') window.Paddle.Environment.set('sandbox');"));
check('checkout: Checkout.open still uses the configured priceId',
  appJs.includes('items: [{ priceId: p.priceId, quantity: 1 }]'));

// --- 2. CSP must allow the real Paddle checkout origins ------------------
check('csp: frame-src is buy.paddle.com + sandbox-buy.paddle.com',
  CONTENT_SECURITY_POLICY.includes('frame-src https://buy.paddle.com https://sandbox-buy.paddle.com'));
check('csp: frame-src does NOT name checkout.paddle.com',
  !CONTENT_SECURITY_POLICY.includes('checkout.paddle.com'));
check('csp: script-src allows cdn.paddle.com and public.profitwell.com',
  CONTENT_SECURITY_POLICY.includes('https://cdn.paddle.com')
  && CONTENT_SECURITY_POLICY.includes('https://public.profitwell.com'));
check('csp: style-src allows cdn.paddle.com and sandbox-cdn.paddle.com',
  CONTENT_SECURITY_POLICY.includes("style-src 'self' 'unsafe-inline' https://cdn.paddle.com https://sandbox-cdn.paddle.com"));
check('csp: connect-src allows buy.paddle.com + sandbox-buy.paddle.com',
  CONTENT_SECURITY_POLICY.includes('https://buy.paddle.com')
  && CONTENT_SECURITY_POLICY.includes('https://sandbox-buy.paddle.com'));
check('csp: comment states the correct frame host',
  securityJs.includes('buy.paddle.com (sandbox-buy.paddle.com in sandbox)'));

console.log(`\npass9-checkout: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
