'use strict';

/**
 * Pass 9 verification — branded Zenvy emails.
 *
 * Pure render tests (no DB, no network, no real email) plus stubbed
 * Resend behaviour tests:
 *
 *   - Shared layout (src/email-layout.js, Pass 14.5 Google-style):
 *     white header with the dark Zenvy logo + wordmark, Google blue
 *     links and buttons, footer with billing@zenvydigitals.online
 *     + zenvydigitals.online + a "you received this because…" line.
 *     NO navy header, NO gold anywhere.
 *   - Every email type renders branded HTML AND a plain-text fallback
 *     carrying the same facts: verification code, reset code, paid welcome
 *     date, $500/month, payment amount + period + next billing date,
 *     digest items + date. Subjects unchanged from Pass 3 / 5 / 8.
 *   - The 6-digit code is prominent, copy-friendly, and the FIRST
 *     6-digit run in the code email HTML (Pass 8 tests extract it
 *     with /(\d{6})/).
 *   - User-controlled text (clinic name, contact name) is escaped.
 *   - Graceful failure unchanged (Pass 8 contract): no Resend key,
 *     Resend rejecting, or fetch throwing → { delivered: false, error },
 *     never a throw; a successful send carries the plain-text body.
 *
 * Run with: node test/pass9-emails.test.js
 */

process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;

const assert = require('node:assert/strict');

const realFetch = global.fetch;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const {
  LOGO_URL, SUPPORT_EMAIL, BLUE, emailLayout, codeBlock,
} = require('../src/email-layout');
const {
  renderCodeEmail, renderWelcomeEmail, renderNotifyEmail, sendCodeEmail,
} = require('../src/trial-emails');
const { renderPaymentEmail } = require('../src/payment-emails');
const { renderDigestEmail } = require('../src/digest');
const { sendEmail } = require('../src/resend');

const CLINIC = { name: 'Bright Path ABA', tagline: 'Care that counts', accent_color: '#1a73e8' };

function brandedHtmlChecks(label, html) {
  check(`${label}: HTML contains the Zenvy logo URL (dark variant, visible on white)`, html.includes(LOGO_URL));
  check(`${label}: HTML does NOT use the light logo (only for the old navy header)`, !html.includes('logo-light.png'));
  check(`${label}: HTML contains the Zenvy Digitals wordmark`, html.includes('Zenvy Digitals'));
  check(`${label}: HTML has NO navy header`, !html.includes('#0b1f3a'));
  check(`${label}: HTML has NO gold anywhere`, !html.includes('#c9a227'));
  check(`${label}: HTML uses Google blue for links/buttons`, html.includes(BLUE));
  check(`${label}: HTML footer has the support email`, html.includes(SUPPORT_EMAIL));
  check(`${label}: HTML footer links zenvydigitals.online`, html.includes('zenvydigitals.online'));
  check(`${label}: HTML footer says why the email arrived`, /You received this email because/i.test(html));
  check(`${label}: HTML is a full document`, html.startsWith('<!DOCTYPE html>'));
}

async function main() {
  // --- shared layout ---------------------------------------------------
  const sample = emailLayout({ title: 'Sample', bodyHtml: '<p>Body.</p>', reason: 'You received this email because of a test.' });
  brandedHtmlChecks('shared layout', sample);
  check('shared layout: logo img has an alt text', /alt="Zenvy Digitals logo"/.test(sample));
  check('shared layout: code block shows the code large and letter-spaced',
    codeBlock('123456').includes('123456') && /font-size:32px/.test(codeBlock('123456')) && /letter-spacing:8px/.test(codeBlock('123456')));

  // --- (a) signup verification code -------------------------------------
  const code = renderCodeEmail({ code: '482913', purpose: 'signup_verify' });
  check('code email (signup): subject unchanged from Pass 8', code.subject === 'Your Zenvy verification code');
  brandedHtmlChecks('code email (signup)', code.html);
  check('code email (signup): HTML shows the code prominently', code.html.includes('482913') && /font-size:32px/.test(code.html));
  check('code email (signup): first 6-digit run in the HTML is the code',
    code.html.match(/(\d{6})/)[1] === '482913');
  check('code email (signup): HTML says it expires in 30 minutes', /30 minutes/.test(code.html));
  check('code email (signup): HTML says to ignore it if not requested', /If you did not ask for this code/.test(code.html));
  check('code email (signup): plain text carries the code', code.text.includes('482913'));
  check('code email (signup): plain text carries the 30-minute expiry', /30 minutes/.test(code.text));
  check('code email (signup): plain text carries the support email', code.text.includes(SUPPORT_EMAIL));
  check('code email (signup): plain text carries the footer reason', /You received this email because/.test(code.text));

  // --- (c) password-reset code ------------------------------------------
  const reset = renderCodeEmail({ code: '771204', purpose: 'password_reset' });
  check('code email (reset): subject unchanged from Pass 8', reset.subject === 'Your Zenvy password reset code');
  brandedHtmlChecks('code email (reset)', reset.html);
  check('code email (reset): HTML shows the reset code', reset.html.includes('771204'));
  check('code email (reset): HTML wording is about resetting the password', /reset the password/.test(reset.html));
  check('code email (reset): plain text carries the reset code + expiry', reset.text.includes('771204') && /30 minutes/.test(reset.text));

  // --- (b) welcome email -------------------------------------------------
  const welcome = renderWelcomeEmail({
    clinicName: 'Bright Path ABA', name: 'Ana Owner',
    sampleDataLoaded: true, branding: { name: 'Bright Path ABA', tagline: 'Care that counts', accentColor: '#1a73e8' },
  });
  check('welcome: subject is the paid welcome (Pass 11)', welcome.subject === 'Welcome to Zenvy — complete your $500/month subscription, Bright Path ABA');
  brandedHtmlChecks('welcome', welcome.html);
  check('welcome: HTML has NO trial wording', !/trial/i.test(welcome.html));
  check('welcome: HTML says complete the $500/month subscription', /Complete your \$500\/month subscription/.test(welcome.html));
  check('welcome: HTML says sample data is already loaded', /Sample data is already loaded/.test(welcome.html));
  check('welcome: HTML carries the $500/month price', welcome.html.includes('$500/month'));
  check('welcome: HTML keeps the clinic white-label line', welcome.html.includes('Bright Path ABA') && welcome.html.includes('Care that counts'));
  check('welcome: plain text has NO trial wording', !/trial/i.test(welcome.text));
  check('welcome: plain text carries sample data + price', /Sample data is already loaded/.test(welcome.text) && welcome.text.includes('$500/month'));
  check('welcome: plain text carries the support email', welcome.text.includes(SUPPORT_EMAIL));

  const welcomeEmpty = renderWelcomeEmail({
    clinicName: 'Empty Clinic', name: 'Bo Empty',
    sampleDataLoaded: false, branding: null,
  });
  check('welcome (empty clinic): HTML says the clinic starts empty', /starts empty/.test(welcomeEmpty.html));
  check('welcome (empty clinic): plain text says the clinic starts empty', /starts empty/.test(welcomeEmpty.text));

  // --- (e) new-signup notification to Zenvy ----------------------------
  const notify = renderNotifyEmail({
    clinicName: 'Bright Path ABA', name: 'Ana Owner', email: 'ana@brightpath.example',
    startedAt: '2026-12-02T15:00:00.000Z', sampleDataLoaded: true,
  });
  check('notify: subject is the new-signup subject (Pass 11)', notify.subject === 'New signup — Bright Path ABA');
  check('notify: subject + body have NO trial wording', !/trial/i.test(notify.subject) && !/trial/i.test(notify.html) && !/trial/i.test(notify.text));
  brandedHtmlChecks('notify', notify.html);
  for (const fact of ['Bright Path ABA', 'Ana Owner', 'ana@brightpath.example', '2026-12-02T15:00:00.000Z']) {
    check(`notify: HTML carries ${fact}`, notify.html.includes(fact));
    check(`notify: plain text carries ${fact}`, notify.text.includes(fact));
  }

  // --- (d) payment receipt -----------------------------------------------
  const receipt = renderPaymentEmail({
    clinic: CLINIC, amount: 500, currency: 'USD',
    periodStart: '2026-12-01', periodEnd: '2026-12-31', nextBillingDate: '2027-01-01',
    branding: { name: 'Bright Path ABA', tagline: 'Care that counts', accentColor: '#1a73e8' },
  });
  check('receipt: subject unchanged from Pass 8', receipt.subject === 'Your Zenvy payment receipt — $500.00');
  brandedHtmlChecks('receipt', receipt.html);
  for (const fact of ['$500.00', 'USD', 'Bright Path ABA', '2026-12-01', '2026-12-31', '2027-01-01', '$500/month', 'app.zenvydigitals.online']) {
    check(`receipt: HTML carries ${fact}`, receipt.html.includes(fact));
    check(`receipt: plain text carries ${fact}`, receipt.text.includes(fact));
  }
  check('receipt: HTML says Paddle also sends its own receipt', /Paddle also sends its own receipt/.test(receipt.html));
  check('receipt: plain text says Paddle also sends its own receipt', /Paddle also sends its own receipt/.test(receipt.text));

  // --- (f) alert digest ---------------------------------------------------
  const digest = renderDigestEmail(CLINIC, [
    { text: 'Authorization AUTH-1 (J.D.) ends in 5 day(s) — 10 unit(s) left.' },
    { text: 'Denial CO-97 on claim #12 — appeal deadline in 3 day(s) (2026-12-05).' },
  ], '2026-12-02');
  check('digest: subject unchanged from Pass 3', digest.subject === 'Zenvy alert digest — Bright Path ABA (2026-12-02)');
  brandedHtmlChecks('digest', digest.html);
  check('digest: HTML carries both items', digest.html.includes('AUTH-1') && digest.html.includes('CO-97'));
  check('digest: plain text carries both items', digest.text.includes('AUTH-1') && digest.text.includes('CO-97'));
  check('digest: plain text carries the digest date', digest.text.includes('2026-12-02'));
  const digestEmpty = renderDigestEmail(CLINIC, [], '2026-12-02');
  check('digest (empty): HTML says nothing expiring soon', /Nothing expiring soon/.test(digestEmpty.html));
  check('digest (empty): plain text says nothing expiring soon', /Nothing expiring soon/.test(digestEmpty.text));

  // --- escaping: user-controlled text never becomes raw HTML -------------
  const evil = renderWelcomeEmail({
    clinicName: '<script>alert(1)</script>', name: '<b>Bo</b>',
    sampleDataLoaded: false, branding: null,
  });
  check('escaping: clinic name is escaped in the welcome HTML', !evil.html.includes('<script>alert(1)</script>') && evil.html.includes('&lt;script&gt;'));
  check('escaping: contact name is escaped in the welcome HTML', !evil.html.includes('<b>Bo</b>') && evil.html.includes('&lt;b&gt;Bo&lt;/b&gt;'));

  // --- sendEmail / sendCodeEmail graceful failure -------------------------
  check('no Resend key is set for the failure phase', !process.env.RESEND_API_KEY);
  let r = await sendEmail({ to: 'a@example.com', subject: 't', html: '<p>x</p>', text: 'x' });
  check('sendEmail with no key returns delivered:false, never throws', r.delivered === false && /not configured/.test(r.error || ''));
  r = await sendCodeEmail({ to: 'a@example.com', code: '482913', purpose: 'signup_verify' });
  check('sendCodeEmail with no key returns delivered:false, never throws', r.delivered === false && typeof r.error === 'string');

  // Stubbed Resend: success carries the plain-text body; 401 + network
  // failure both return delivered:false without throwing.
  process.env.RESEND_API_KEY = 're_test_key_for_pass9';
  const resendCalls = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com/')) {
      const body = JSON.parse(opts.body);
      resendCalls.push(body);
      return { ok: true, status: 200, json: async () => ({ id: 're_test9' }) };
    }
    return realFetch(url, opts);
  };
  try {
    r = await sendCodeEmail({ to: 'b@example.com', code: '482913', purpose: 'signup_verify' });
    check('sendCodeEmail success returns delivered:true + id', r.delivered === true && r.id === 're_test9');
    check('successful send carries the plain-text fallback', resendCalls.length === 1 && typeof resendCalls[0].text === 'string' && resendCalls[0].text.includes('482913'));
    check('successful send carries branded HTML with the logo', resendCalls[0].html.includes(LOGO_URL));
    check('successful send subject is unchanged', resendCalls[0].subject === 'Your Zenvy verification code');

    global.fetch = async (url, opts) => {
      if (String(url).startsWith('https://api.resend.com/')) {
        return { ok: false, status: 401, json: async () => ({ message: 'Invalid API key' }) };
      }
      return realFetch(url, opts);
    };
    r = await sendCodeEmail({ to: 'b@example.com', code: '482913', purpose: 'signup_verify' });
    check('sendCodeEmail with Resend rejecting returns delivered:false, never throws', r.delivered === false && /401/.test(r.error || ''));

    global.fetch = async (url, opts) => {
      if (String(url).startsWith('https://api.resend.com/')) throw new Error('network down');
      return realFetch(url, opts);
    };
    r = await sendEmail({ to: 'a@example.com', subject: 't', html: '<p>x</p>', text: 'x' });
    check('sendEmail with fetch throwing returns delivered:false, never throws', r.delivered === false && /network down/.test(r.error || ''));
    r = await sendCodeEmail({ to: 'b@example.com', code: '482913', purpose: 'password_reset' });
    check('sendCodeEmail (reset) with fetch throwing returns delivered:false, never throws', r.delivered === false);
  } finally {
    global.fetch = realFetch;
    delete process.env.RESEND_API_KEY;
  }

  console.log(`\n[test] pass9-emails: ${passed} checks passed`);
}

main().catch((err) => {
  global.fetch = realFetch;
  console.error('[test] pass9-emails FAILED:', err.message);
  process.exit(1);
});
