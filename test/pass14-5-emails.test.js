'use strict';

/**
 * Pass 14.5 verification — Google-style emails.
 *
 * The platform's emails are redesigned like Google's own emails
 * (white, minimal, Google blue #1a73e8 buttons/links, Roboto):
 *
 *   (a) No navy header and no gold anywhere in any email's HTML:
 *       no #0b1f3a, no #c9a227.
 *   (b) The CTA button / links use Google blue #1a73e8.
 *   (c) The code email still carries the code as ONE contiguous
 *       6-digit string in a single element, and NO all-digit 6-hex
 *       colour appears before it in the HTML (the /(\d{6})/
 *       extraction must find the code first).
 *   (d) The plain-text fallback carries the same code / link / facts
 *       as the HTML.
 *   (e) The logo used is the dark logo.png (visible on white), never
 *       logo-light.png (only for the old navy header).
 *
 * Pass 14.6: the code line now reads "Your verification code is
 * <code>" (the canonical phrase Gmail's code-card detection looks
 * for) for BOTH purposes, the code box is labelled "YOUR
 * VERIFICATION CODE", and the plain-text fallback carries the code
 * in the same wording and order as the HTML.
 *
 * Pure render tests (no DB, no network, no real email).
 *
 * Run with: node test/pass14-5-emails.test.js
 */

process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;

const assert = require('node:assert/strict');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const {
  LOGO_URL, LOGO_LIGHT_URL, APP_URL, BLUE, emailLayout, codeBlock, ctaButton,
} = require('../src/email-layout');
const {
  renderCodeEmail, renderWelcomeEmail, renderNotifyEmail,
} = require('../src/trial-emails');
const { renderPaymentEmail } = require('../src/payment-emails');
const { renderDigestEmail } = require('../src/digest');

const APP = 'https://app.zenvydigitals.online';

function sixDigitRuns(s) {
  return s.match(/\d{6}/g) || [];
}

// Every 6-digit run of digits in a string — used to prove no all-digit
// 6-hex colour (e.g. #202124) hides anywhere in the HTML.
function allDigitHexes(s) {
  return s.match(/#[0-9]{6}\b/g) || [];
}

function noNavyNoGold(label, html) {
  check(`${label}: HTML has NO navy (#0b1f3a)`, !html.includes('#0b1f3a'));
  check(`${label}: HTML has NO gold (#c9a227)`, !html.includes('#c9a227'));
  check(`${label}: HTML has NO all-digit 6-hex colour anywhere`, allDigitHexes(html).length === 0);
}

function googleLogo(label, html) {
  check(`${label}: HTML uses the dark logo (logo.png, visible on white)`, html.includes(LOGO_URL) && html.includes('logo.png'));
  check(`${label}: HTML does NOT use the light logo`, !html.includes('logo-light.png') && !html.includes(LOGO_LIGHT_URL));
}

async function main() {
  // --- shared layout ------------------------------------------------------
  check('layout: APP_URL is the live app', APP_URL === APP);
  check('layout: BLUE is Google blue #1a73e8', BLUE === '#1a73e8');
  const sample = emailLayout({ title: 'Sample', bodyHtml: '<p>Body.</p>', reason: 'You received this email because of a test.' });
  check('layout: uses the Roboto font stack', sample.includes('Roboto'));
  check('layout: page background is Google grey #f8f9fa', sample.includes('#f8f9fa'));
  check('layout: header is white (no navy band)', sample.includes('background-color:#ffffff'));
  noNavyNoGold('shared layout', sample);
  googleLogo('shared layout', sample);
  check('layout: footer links are Google blue', sample.includes(`color:${BLUE}`));
  check('layout: footer keeps the support email + website', sample.includes('billing@zenvydigitals.online') && sample.includes('zenvydigitals.online'));

  // --- CTA button -----------------------------------------------------------
  const btn = ctaButton({ label: 'Verify my account', url: APP_URL });
  check('ctaButton: background is Google blue', btn.includes(`background-color:${BLUE}`));
  check('ctaButton: text is white', btn.includes('color:#ffffff'));
  check('ctaButton: has no navy or gold', !btn.includes('#0b1f3a') && !btn.includes('#c9a227'));

  // --- code block ------------------------------------------------------------
  const block = codeBlock('482913');
  check('codeBlock: code is one contiguous string in a single element', block.includes('>482913<'));
  check('codeBlock: box is light grey, not gold-tinted', block.includes('#f1f3f4') && !block.includes('#fef9e7') && !block.includes('#c9a227'));

  // --- (a)–(e) across every email type ---------------------------------------
  const emails = [];
  const code = renderCodeEmail({ code: '482913', purpose: 'signup_verify' });
  emails.push(['code email (signup)', code]);
  const reset = renderCodeEmail({ code: '771204', purpose: 'password_reset' });
  emails.push(['code email (reset)', reset]);
  const welcome = renderWelcomeEmail({
    clinicName: 'Bright Path ABA', name: 'Ana Owner',
    sampleDataLoaded: true, branding: { name: 'Bright Path ABA', tagline: 'Care that counts', accentColor: '#1a73e8' },
  });
  emails.push(['welcome', welcome]);
  const notify = renderNotifyEmail({
    clinicName: 'Bright Path ABA', name: 'Ana Owner', email: 'ana@brightpath.example',
    startedAt: '2026-12-02T15:00:00.000Z', sampleDataLoaded: true,
  });
  emails.push(['notify', notify]);
  const receipt = renderPaymentEmail({
    clinic: { name: 'Bright Path ABA', tagline: 'Care that counts', accent_color: '#1a73e8' },
    amount: 500, currency: 'USD',
    periodStart: '2026-12-01', periodEnd: '2026-12-31', nextBillingDate: '2027-01-01',
    branding: { name: 'Bright Path ABA', tagline: 'Care that counts', accentColor: '#1a73e8' },
  });
  emails.push(['payment receipt', receipt]);
  const digest = renderDigestEmail(
    { name: 'Bright Path ABA', tagline: 'Care that counts', accent_color: '#1a73e8' },
    [{ text: 'Authorization AUTH-1 (J.D.) ends in 5 day(s) — 10 unit(s) left.' }],
    '2026-12-02',
  );
  emails.push(['digest', digest]);

  for (const [label, email] of emails) {
    noNavyNoGold(label, email.html);
    googleLogo(label, email.html);
    check(`${label}: footer links are Google blue`, email.html.includes(`color:${BLUE}`));
    check(`${label}: footer keeps the reason line`, /You received this email because/.test(email.html));
    check(`${label}: plain text keeps the footer reason`, /You received this email because/.test(email.text));
  }

  // --- (c) code extraction safety, both code emails ---------------------------
  for (const [label, email, codeValue] of [
    ['code email (signup)', code, '482913'],
    ['code email (reset)', reset, '771204'],
  ]) {
    check(`${label}: code is one contiguous string in a single element`, email.html.includes(`>${codeValue}<`));
    const before = email.html.slice(0, email.html.indexOf(codeValue));
    check(`${label}: NO all-digit 6-hex colour appears before the code`, allDigitHexes(before).length === 0);
    check(`${label}: first 6-digit run in the HTML is the code`, email.html.match(/(\d{6})/)[1] === codeValue);
    check(`${label}: every 6-digit run in the HTML is the code`, sixDigitRuns(email.html).every((r) => r === codeValue));
    check(`${label}: no per-digit spans (code never split)`, !new RegExp(`>${codeValue[0]}<`).test(email.html));
    check(`${label}: plain text carries the code as one token`, email.text.includes(`Your verification code is ${codeValue}`));
    check(`${label}: the code is the ONLY 6-digit run in the text`, sixDigitRuns(email.text).length === 1 && sixDigitRuns(email.text)[0] === codeValue);
  }

  // --- (d) plain-text fallback mirrors the HTML facts -------------------------
  check('code email (signup): text carries the Verify link', code.text.includes(`Verify my account: ${APP}`));
  check('code email (reset): text carries the Reset link', reset.text.includes(`Reset my password: ${APP}`));
  check('welcome: text carries the $500/month price like the HTML', welcome.text.includes('$500/month') && welcome.html.includes('$500/month'));
  check('receipt: text carries amount + period + next date like the HTML',
    receipt.text.includes('$500.00') && receipt.html.includes('$500.00')
    && receipt.text.includes('2026-12-01') && receipt.html.includes('2026-12-01')
    && receipt.text.includes('2027-01-01') && receipt.html.includes('2027-01-01'));
  check('receipt: text carries the billing portal link like the HTML',
    receipt.text.includes(APP) && receipt.html.includes(APP));
  check('digest: text carries the item like the HTML',
    digest.text.includes('AUTH-1') && digest.html.includes('AUTH-1'));

  // --- subjects unchanged -------------------------------------------------------
  check('code email (signup): subject unchanged', code.subject === 'Your Zenvy verification code');
  check('code email (reset): subject unchanged', reset.subject === 'Your Zenvy password reset code');
  check('receipt: subject unchanged', receipt.subject === 'Your Zenvy payment receipt — $500.00');
  check('digest: subject unchanged', digest.subject === 'Zenvy alert digest — Bright Path ABA (2026-12-02)');

  console.log(`\n[test] pass14-5-emails: ${passed} checks passed`);
}

main().catch((err) => {
  console.error('[test] pass14-5-emails FAILED:', err.message);
  process.exit(1);
});
