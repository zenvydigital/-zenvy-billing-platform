'use strict';

/**
 * Pass 10 verification — Meta/Google-style code emails.
 *
 * The verification / password-reset code emails now look like a real
 * company's login-code email (Meta/Google style):
 *
 *   - White header with the dark Zenvy logo + wordmark (shared
 *     Google-style layout, Pass 14.5).
 *   - Labelled, oversized code box: "YOUR VERIFICATION CODE" above
 *     one bordered box with big letter-spaced digits.
 *   - Google blue call-to-action button: "Verify my account" (signup) /
 *     "Reset my password" (reset), linking to the app.
 *
 * Extraction safety (the whole point of the exercise — Rza showed a
 * Meta email whose "Copy code" button is Gmail's own "Code Requested"
 * card, which appears automatically when Gmail detects a clean code):
 *
 *   - The code is ONE contiguous 6-digit string inside a single
 *     element — never split into per-digit spans — in the HTML AND
 *     in the plain-text fallback, so Gmail's card and Pass 8's
 *     /(\d{6})/ extraction keep working.
 *   - The code is the ONLY 6-digit run in the HTML and in the text:
 *     the button URL carries no digits.
 *   - No all-digit 6-hex colour appears before the code: the ink is
 *     rgb(32, 33, 36) and every hex in the layout contains a letter.
 *
 * Pass 10 fix (Rza's live Gmail screenshot, 2 Dec 21:34 PKT):
 *   (1) The navy Z logo was INVISIBLE on the navy header — the header
 *       then used logo-light.png. SUPERSEDED by Pass 14.5: the header
 *       is white now, so the DARK logo.png is the right asset and the
 *       light variant is no longer used in any email.
 *   (2) Gmail did NOT show its "Code Requested" card above our reset
 *       email. That card is Gmail's own UI and cannot be forced — it
 *       appears when Gmail detects a clean code in plain text near the
 *       top, Meta-style — so the code email now also carries a plain
 *       unstyled line ("Your verification code is 482913") early in
 *       the body, before the styled code box. The code therefore
 *       appears twice in the HTML (plain line + box), but it is still
 *       the ONLY 6-digit VALUE anywhere: every 6-digit run found is
 *       the same code, and the first match is still the code (Pass 8
 *       extraction). The plain-text fallback still carries the code
 *       once ("Your verification code is 482913").
 *
 * Pass 14.6 (Rza, 4 Dec: the card STILL did not appear on the live
 * reset email — Google's own emails show the copy button): the code
 * line is now FIRST in the body (right after "Hello,") in both the
 * HTML and the plain text, it uses the canonical phrase "Your
 * verification code is <code>" for BOTH purposes, the box is
 * labelled "YOUR VERIFICATION CODE", and the visible heading is
 * omitted for code emails so nothing pushes the code down. The code
 * still appears twice (plain line + box, same value) — the plain
 * line is the extraction anchor, the box the visual prominence.
 * Whether Gmail's card appears can ONLY be confirmed by opening
 * the live email in Gmail.
 *
 * Also confirms the "New signup" notification email renders
 * with the Pass 9 branded layout (the plain-looking version Rza
 * screenshotted was sent 19:55 PKT, before Pass 9 went live at
 * 20:22 PKT — the branded rebuild is what renders now).
 *
 * Run with: node test/pass10-emails.test.js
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
  LOGO_URL, LOGO_LIGHT_URL, APP_URL, SUPPORT_EMAIL, BLUE,
  emailLayout, codeBlock, ctaButton,
} = require('../src/email-layout');
const {
  renderCodeEmail, renderNotifyEmail, sendCodeEmail,
} = require('../src/trial-emails');

const APP = 'https://app.zenvydigitals.online';

function sixDigitRuns(s) {
  return s.match(/\d{6}/g) || [];
}

// Distinct 6-digit VALUES in a string. The code may legitimately appear
// twice in the code-email HTML (plain line + styled box) — both runs are
// the same code, so the distinct set must still have exactly one member.
function distinctSixDigitRuns(s) {
  return [...new Set(sixDigitRuns(s))];
}

async function main() {
  // --- shared building blocks -------------------------------------------
  check('layout: APP_URL is the live app', APP_URL === APP);
  check('layout: button URL carries no digits', !/\d/.test(APP_URL));
  const btn = ctaButton({ label: 'Verify my account', url: APP_URL });
  check('ctaButton: renders the label', btn.includes('Verify my account'));
  check('ctaButton: links to the app', btn.includes(`href="${APP}"`));
  check('ctaButton: uses the Google blue background', btn.includes(BLUE));
  check('ctaButton: uses white text on blue', btn.includes('color:#ffffff'));
  check('ctaButton: has no 6-digit run', sixDigitRuns(btn).length === 0);

  const block = codeBlock('482913');
  check('codeBlock: shows the code as one contiguous string', block.includes('>482913<'));
  check('codeBlock: has the YOUR VERIFICATION CODE label', block.includes('YOUR VERIFICATION CODE'));
  check('codeBlock: code is large and letter-spaced', /font-size:32px/.test(block) && /letter-spacing:8px/.test(block));
  check('codeBlock: no per-digit spans (code never split)', !/>4</.test(block) && !/>8</.test(block));
  check('codeBlock: has no other 6-digit run', sixDigitRuns(block).length === 1);

  // --- (a) signup verification code, Meta style --------------------------
  const code = renderCodeEmail({ code: '482913', purpose: 'signup_verify' });
  check('code email (signup): subject unchanged from Pass 8', code.subject === 'Your Zenvy verification code');
  check('code email (signup): HTML has the Zenvy logo (dark variant, visible on white)', code.html.includes(LOGO_URL) && code.html.includes('logo.png') && !code.html.includes('logo-light.png'));
  check('code email (signup): header does NOT use the light logo (only for the old navy header)', !code.html.includes(LOGO_LIGHT_URL));
  check('code email (signup): HTML has NO navy header and NO gold', !code.html.includes('#0b1f3a') && !code.html.includes('#c9a227'));
  check('code email (signup): HTML has the blue Verify my account button', code.html.includes('Verify my account') && code.html.includes(`href="${APP}"`) && code.html.includes(`background-color:${BLUE}`));
  check('code email (signup): HTML shows the labelled code box', code.html.includes('YOUR VERIFICATION CODE') && code.html.includes('>482913<'));
  check('code email (signup): HTML has the plain Meta-style code line, early in the body',
    code.html.includes('<p>Your verification code is 482913</p>'));
  check('code email (signup): the plain code line comes before the code box',
    code.html.indexOf('Your verification code is 482913') < code.html.indexOf('YOUR VERIFICATION CODE'));
  check('code email (signup): the plain code line comes right after "Hello," (before the explanation)',
    code.html.indexOf('Your verification code is 482913') < code.html.indexOf('To finish creating'));
  check('code email (signup): no visible heading pushes the code down (hideTitle), but the document title stays',
    !code.html.includes('<h1') && code.html.includes('<title>Verify your email</title>'));
  check('code email (signup): the code is the ONLY 6-digit VALUE in the HTML (plain line + box, same code)',
    sixDigitRuns(code.html).length === 2
    && distinctSixDigitRuns(code.html).length === 1
    && distinctSixDigitRuns(code.html)[0] === '482913');
  check('code email (signup): first 6-digit run in the HTML is the code (Pass 8 extraction)',
    code.html.match(/(\d{6})/)[1] === '482913');
  check('code email (signup): HTML says it expires in 30 minutes', /30 minutes/.test(code.html));
  check('code email (signup): HTML says to ignore it if not requested', /If you did not ask for this code/.test(code.html));
  check('code email (signup): plain text carries the code as one token', code.text.includes('Your verification code is 482913'));
  check('code email (signup): plain text puts the code line right after "Hello," (before the explanation)',
    code.text.indexOf('Your verification code is 482913') < code.text.indexOf('To finish creating'));
  check('code email (signup): plain text carries the Verify my account link', code.text.includes(`Verify my account: ${APP}`));
  check('code email (signup): the code is the ONLY 6-digit run in the text',
    sixDigitRuns(code.text).length === 1 && sixDigitRuns(code.text)[0] === '482913');
  check('code email (signup): plain text carries the 30-minute expiry + support email',
    /30 minutes/.test(code.text) && code.text.includes(SUPPORT_EMAIL));

  // --- (b) password-reset code, Meta style --------------------------------
  const reset = renderCodeEmail({ code: '771204', purpose: 'password_reset' });
  check('code email (reset): subject unchanged from Pass 8', reset.subject === 'Your Zenvy password reset code');
  check('code email (reset): HTML has the Zenvy logo (dark variant) + no navy + no gold', reset.html.includes(LOGO_URL) && !reset.html.includes('logo-light.png') && !reset.html.includes('#0b1f3a') && !reset.html.includes('#c9a227'));
  check('code email (reset): header does NOT use the light logo (only for the old navy header)', !reset.html.includes(LOGO_LIGHT_URL));
  check('code email (reset): HTML has the blue Reset my password button', reset.html.includes('Reset my password') && reset.html.includes(`href="${APP}"`) && reset.html.includes(`background-color:${BLUE}`));
  check('code email (reset): HTML shows the labelled code box', reset.html.includes('YOUR VERIFICATION CODE') && reset.html.includes('>771204<'));
  check('code email (reset): HTML has the plain Meta-style code line, early in the body',
    reset.html.includes('<p>Your verification code is 771204</p>'));
  check('code email (reset): the plain code line comes before the code box',
    reset.html.indexOf('Your verification code is 771204') < reset.html.indexOf('YOUR VERIFICATION CODE'));
  check('code email (reset): the plain code line comes right after "Hello," (before the explanation)',
    reset.html.indexOf('Your verification code is 771204') < reset.html.indexOf('You asked to reset'));
  check('code email (reset): no visible heading pushes the code down (hideTitle), but the document title stays',
    !reset.html.includes('<h1') && reset.html.includes('<title>Reset your password</title>'));
  check('code email (reset): the code is the ONLY 6-digit VALUE in the HTML (plain line + box, same code)',
    sixDigitRuns(reset.html).length === 2
    && distinctSixDigitRuns(reset.html).length === 1
    && distinctSixDigitRuns(reset.html)[0] === '771204');
  check('code email (reset): HTML wording is about resetting the password', /reset the password/.test(reset.html));
  check('code email (reset): plain text carries the code + Reset link', reset.text.includes('Your verification code is 771204') && reset.text.includes(`Reset my password: ${APP}`));
  check('code email (reset): plain text puts the code line right after "Hello," (before the explanation)',
    reset.text.indexOf('Your verification code is 771204') < reset.text.indexOf('You asked to reset'));
  check('code email (reset): the code is the ONLY 6-digit run in the text',
    sixDigitRuns(reset.text).length === 1 && sixDigitRuns(reset.text)[0] === '771204');

  // --- (c) new-signup notification renders branded (not the old plain one) --
  const notify = renderNotifyEmail({
    clinicName: 'Brretha Aba', name: 'Muhammad Anis', email: 'aniskhanoffline@gmail.com',
    startedAt: '2026-12-02T14:54:53.974Z', sampleDataLoaded: true,
  });
  check('notify: subject is the new-signup subject (Pass 11)', notify.subject === 'New signup — Brretha Aba');
  check('notify: NO trial wording anywhere', !/trial/i.test(notify.subject) && !/trial/i.test(notify.html) && !/trial/i.test(notify.text));
  check('notify: HTML is the Google-style layout (dark logo + blue links, no navy/gold)', notify.html.includes(LOGO_URL) && !notify.html.includes('logo-light.png') && !notify.html.includes('#0b1f3a') && !notify.html.includes('#c9a227') && notify.html.includes(BLUE));
  check('notify: HTML has the Zenvy header, not a bare paragraph', notify.html.startsWith('<!DOCTYPE html>') && notify.html.includes('Zenvy Digitals'));
  check('notify: HTML footer says why the email arrived', /You received this email because/.test(notify.html));
  for (const fact of ['Brretha Aba', 'Muhammad Anis', 'aniskhanoffline@gmail.com', '2026-12-02T14:54:53.974Z', '$500/month']) {
    check(`notify: HTML carries ${fact}`, notify.html.includes(fact));
    check(`notify: plain text carries ${fact}`, notify.text.includes(fact));
  }

  // --- graceful failure unchanged (Pass 8 contract) ------------------------
  check('no Resend key is set for the failure phase', !process.env.RESEND_API_KEY);
  const r = await sendCodeEmail({ to: 'a@example.com', code: '482913', purpose: 'signup_verify' });
  check('sendCodeEmail with no key returns delivered:false, never throws', r.delivered === false && typeof r.error === 'string');

  console.log(`\n[test] pass10-emails: ${passed} checks passed`);
}

main().catch((err) => {
  console.error('[test] pass10-emails FAILED:', err.message);
  process.exit(1);
});
