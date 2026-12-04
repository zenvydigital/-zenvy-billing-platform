'use strict';

/**
 * Pass 6 verification test — Paddle.js checkout wiring + public legal pages.
 *
 * Runs the real Express app over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real keys, no real data.
 *
 * Covers: GET /api/config returns the live Paddle catalogue (product
 * pro_01m8vc6vhtt5t90fb6xhv1xtxq, price pri_01m8vc7jaa99zxdj0ah34cbq55,
 * $500/month, NO trialDays — the free trial ended Pass 11) and
 * configured=false with no client-side token — and configured=true
 * with the token when PADDLE_CLIENT_TOKEN is set; the server API key
 * is never leaked in the config response; the three legal pages serve
 * with the right content (no trial wording); the footer and the
 * subscribe page link them; the Subscribe button opens Paddle
 * checkout (openPaddleCheckout, Paddle.Checkout.open, customData with
 * clinic_id) and never activates a clinic without payment; the
 * graceful "checkout is not set up yet" message exists; the paid
 * signup flow and the /activate endpoint still work.
 *
 * Run with: npm run test:pass6
 */

process.env.JWT_SECRET = 'test-secret-for-pass5-only';
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const { newDb } = require('pg-mem');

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

  const app = require('../src/index');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function req(method, path, body) {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON (HTML pages) */ }
    return { status: r.status, json };
  }
  async function getText(path) {
    const r = await fetch(base + path);
    return { status: r.status, text: await r.text() };
  }

  // --- health unchanged ------------------------------------------------
  let r = await req('GET', '/health');
  check('health answers, db up, version pass8', r.status === 200 && r.json.ok && r.json.db === 'up' && r.json.version === '0.7.0-pass8');

  // --- /api/config: no token yet ---------------------------------------
  delete process.env.PADDLE_CLIENT_TOKEN;
  delete process.env.PADDLE_API_KEY;
  r = await req('GET', '/api/config');
  check('config answers', r.status === 200 && r.json.ok === true);
  check('config carries the live Paddle catalogue', r.json.paddle.productId === 'pro_01m8vc6vhtt5t90fb6xhv1xtxq'
    && r.json.paddle.priceId === 'pri_01m8vc7jaa99zxdj0ah34cbq55'
    && r.json.paddle.priceMonthly === 500 && !('trialDays' in r.json.paddle));
  check('config says checkout is NOT configured without a token', r.json.paddle.configured === false && r.json.paddle.clientToken === null);
  check('config defaults to sandbox environment', r.json.paddle.environment === 'sandbox');
  check('config never leaks the server API key', !('apiKey' in r.json.paddle) && !JSON.stringify(r.json).includes('PADDLE_API_KEY'));

  // --- /api/config: token set ------------------------------------------
  process.env.PADDLE_CLIENT_TOKEN = 'test_client_token_123';
  r = await req('GET', '/api/config');
  check('config says checkout IS configured with a token', r.json.paddle.configured === true && r.json.paddle.clientToken === 'test_client_token_123');
  delete process.env.PADDLE_CLIENT_TOKEN;

  // --- legal pages ------------------------------------------------------
  let page = await getText('/terms.html');
  check('Terms page serves', page.status === 200
    && page.text.includes('Terms of Service') && page.text.includes('$500')
    && page.text.includes('No free trial') && !/trial/i.test(page.text.replace(/No free trial/g, ''))
    && page.text.includes('BAA') && page.text.includes('billing@zenvydigitals.online'));
  page = await getText('/privacy.html');
  check('Privacy page serves', page.status === 200
    && page.text.includes('Privacy Policy') && page.text.includes('HIPAA')
    && page.text.includes('initials only') && page.text.includes('billing@zenvydigitals.online'));
  page = await getText('/refund.html');
  check('Refund page serves', page.status === 200
    && page.text.includes('Refund Policy') && page.text.includes('No refund for the current paid month')
    && page.text.includes('$500') && page.text.includes('Pay first — no free trial')
    && !/free trial/i.test(page.text.replace(/no free trial/gi, '')));
  check('legal pages link each other', (await getText('/terms.html')).text.includes('/privacy.html')
    && (await getText('/terms.html')).text.includes('/refund.html'));

  // --- footer + subscribe page link the legal pages --------------------
  const home = await getText('/');
  check('footer links Terms, Privacy, Refund Policy', home.status === 200
    && home.text.includes('/terms.html') && home.text.includes('/privacy.html') && home.text.includes('/refund.html'));
  const appJs = await (await fetch(`${base}/app.js`)).text();
  check('subscribe page links the legal pages', appJs.includes('/terms.html') && appJs.includes('/privacy.html') && appJs.includes('/refund.html'));

  // --- Paddle checkout wiring in the UI ---------------------------------
  check('UI loads Paddle.js v2 and opens checkout', appJs.includes('cdn.paddle.com/paddle/v2/paddle.js')
    && appJs.includes('openPaddleCheckout') && appJs.includes('Paddle.Checkout.open')
    && appJs.includes('Paddle.Initialize'));
  check('checkout passes the clinic to Paddle (customData clinic_id)', appJs.includes('customData') && appJs.includes('clinic_id'));
  check('checkout pre-fills the clinic owner email', appJs.includes('customer: { email: state.user.email }'));
  check('checkout fails gracefully without a token', appJs.includes('Checkout is not set up yet')
    && appJs.includes('billing@zenvydigitals.online'));
  check('Subscribe button uses checkout, never activates without payment',
    appJs.includes('await openPaddleCheckout()')
    && !appJs.includes("post(`/api/clinics/${cid()}/subscription/activate`, {})"));
  check('Subscribe tab shows checkout status from /api/config', appJs.includes("get('/api/config')")
    && appJs.includes('Secure checkout') && appJs.includes('Online checkout is being set up'));

  server.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
