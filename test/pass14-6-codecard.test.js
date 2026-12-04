'use strict';

/**
 * Pass 14.6 verification — the code email triggers Gmail's "Copy
 * code" button (Gmail's own "Code Requested" card).
 *
 * The copy button is GMAIL'S OWN UI, not part of the email — an
 * email cannot add a working copy button itself (Gmail strips
 * JavaScript), so NO fake/non-functional "Copy" button is ever added
 * here. The card appears when Gmail confidently detects a
 * verification code in plain text near the top, so the code email is
 * built for maximum detection:
 *
 *   (a) The code is the ONLY 6-digit run in the HTML and in the
 *       plain text, and the ONLY 6-digit VALUE anywhere (the plain
 *       line + the styled box are the same code).
 *   (b) The code appears EARLY: in the HTML it is the first thing in
 *       the body (right after "Hello,"), before the explanatory
 *       sentence, before "30 minutes" and before the button URL; in
 *       the plain text it is within the first lines, before the
 *       explanatory sentence.
 *   (c) The subject and body clearly say "verification code": the
 *       code line itself reads "Your verification code is <code>"
 *       for BOTH purposes (the exact phrase Google's own
 *       verification emails use), and the explanatory sentence says
 *       "this verification code".
 *   (d) No all-digit 6-hex colour appears before the code (the
 *       /(\d{6})/ extraction must find the code first).
 *   (e) The layout is still Google-style: white header, dark logo,
 *       Google blue #1a73e8 CTA, Roboto — no navy, no gold.
 *   (f) The visible heading is omitted for code emails only
 *       (hideTitle) so nothing pushes the code down; the document
 *       <title> stays, and non-code emails still render their H1.
 *   (g) The code box is labelled "YOUR VERIFICATION CODE" and the
 *       code is one contiguous string in a single element, never
 *       split into per-digit spans.
 *
 * Whether Gmail's card actually appears can ONLY be confirmed by
 * opening the live email in Gmail — no test can see Gmail's UI.
 * These checks prove the email is built the way Gmail's detector
 * reads best.
 *
 * Pure render tests (no DB, no network, no real email).
 *
 * Run with: node test/pass14-6-codecard.test.js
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
  LOGO_URL, LOGO_LIGHT_URL, APP_URL, BLUE, emailLayout, codeBlock,
} = require('../src/email-layout');
const {
  renderCodeEmail, renderWelcomeEmail,
} = require('../src/trial-emails');

const APP = 'https://app.zenvydigitals.online';

function sixDigitRuns(s) {
  return s.match(/\d{6}/g) || [];
}

function distinctSixDigitRuns(s) {
  return [...new Set(sixDigitRuns(s))];
}

// Every all-digit 6-hex colour in a string — used to prove no such
// colour (e.g. #202124) hides before the code.
function allDigitHexes(s) {
  return s.match(/#[0-9]{6}\b/g) || [];
}

async function main() {
  const signup = renderCodeEmail({ code: '482913', purpose: 'signup_verify' });
  const reset = renderCodeEmail({ code: '771204', purpose: 'password_reset' });

  // --- (c) the wording says "verification code" -------------------------
  check('signup: subject says "verification code"', signup.subject === 'Your Zenvy verification code');
  check('reset: subject says "reset code"', reset.subject === 'Your Zenvy password reset code');
  for (const [label, email, codeValue] of [
    ['signup', signup, '482913'],
    ['reset', reset, '771204'],
  ]) {
    check(`${label}: code line reads "Your verification code is <code>" in the HTML`,
      email.html.includes(`<p>Your verification code is ${codeValue}</p>`));
    check(`${label}: code line reads "Your verification code is <code>" in the plain text`,
      email.text.includes(`Your verification code is ${codeValue}`));
    check(`${label}: explanatory sentence says "this verification code"`,
      email.html.includes('this verification code') && email.text.includes('this verification code'));
    check(`${label}: body never says "password reset code" next to the code line`,
      !email.html.includes(`Your password reset code is ${codeValue}`));
  }

  // --- (g) the code box --------------------------------------------------
  const block = codeBlock('482913');
  check('codeBlock: label is "YOUR VERIFICATION CODE"', block.includes('YOUR VERIFICATION CODE'));
  check('codeBlock: old "YOUR 6-DIGIT CODE" label is gone', !block.includes('YOUR 6-DIGIT CODE'));
  check('codeBlock: code is one contiguous string in a single element', block.includes('>482913<'));
  check('codeBlock: no per-digit spans (code never split)', !/>4</.test(block) && !/>8</.test(block));
  check('codeBlock: has no other 6-digit run', sixDigitRuns(block).length === 1);

  for (const [label, email, codeValue, explain] of [
    ['signup', signup, '482913', 'To finish creating'],
    ['reset', reset, '771204', 'You asked to reset'],
  ]) {
    // --- (a) the code is the only 6-digit value -------------------------
    check(`${label}: first 6-digit run in the HTML is the code`, email.html.match(/(\d{6})/)[1] === codeValue);
    check(`${label}: every 6-digit run in the HTML is the code`, sixDigitRuns(email.html).every((r) => r === codeValue));
    check(`${label}: the code is the ONLY 6-digit VALUE in the HTML (plain line + box, same code)`,
      distinctSixDigitRuns(email.html).length === 1 && distinctSixDigitRuns(email.html)[0] === codeValue);
    check(`${label}: the code is the ONLY 6-digit run in the plain text`,
      sixDigitRuns(email.text).length === 1 && sixDigitRuns(email.text)[0] === codeValue);

    // --- (b) the code appears EARLY ------------------------------------
    const firstCodeHtml = email.html.indexOf(codeValue);
    check(`${label}: code comes before the explanatory sentence in the HTML`,
      firstCodeHtml < email.html.indexOf(explain));
    check(`${label}: code comes before the code box in the HTML`,
      firstCodeHtml < email.html.indexOf('YOUR VERIFICATION CODE'));
    check(`${label}: code comes before "30 minutes" in the HTML`,
      firstCodeHtml < email.html.indexOf('30 minutes'));
    check(`${label}: code comes before the button URL in the HTML`,
      firstCodeHtml < email.html.indexOf(`href="${APP}"`));
    check(`${label}: code comes right after "Hello," in the HTML`,
      email.html.indexOf(codeValue) < email.html.indexOf(explain)
      && email.html.indexOf('<p>Hello,</p>') < firstCodeHtml);
    const firstCodeText = email.text.indexOf(codeValue);
    check(`${label}: code is within the first lines of the plain text`, firstCodeText > 0 && firstCodeText < 150);
    check(`${label}: code comes before the explanatory sentence in the plain text`,
      firstCodeText < email.text.indexOf(explain));
    check(`${label}: code comes before "30 minutes" in the plain text`,
      firstCodeText < email.text.indexOf('30 minutes'));
    check(`${label}: code comes before the button URL in the plain text`,
      firstCodeText < email.text.indexOf(APP));

    // --- (d) no all-digit 6-hex before the code -------------------------
    check(`${label}: NO all-digit 6-hex colour appears before the code`,
      allDigitHexes(email.html.slice(0, firstCodeHtml)).length === 0);
    check(`${label}: NO all-digit 6-hex colour anywhere in the HTML`,
      allDigitHexes(email.html).length === 0);

    // --- (e) still Google-style -----------------------------------------
    check(`${label}: HTML has NO navy (#0b1f3a) and NO gold (#c9a227)`,
      !email.html.includes('#0b1f3a') && !email.html.includes('#c9a227'));
    check(`${label}: CTA button is Google blue with white text`,
      email.html.includes(`background-color:${BLUE}`) && email.html.includes('color:#ffffff'));
    check(`${label}: header is white with the dark logo, never the light logo`,
      email.html.includes('background-color:#ffffff') && email.html.includes(LOGO_URL)
      && !email.html.includes('logo-light.png') && !email.html.includes(LOGO_LIGHT_URL));
    check(`${label}: uses the Roboto font stack`, email.html.includes('Roboto'));

    // --- (f) no visible heading pushes the code down ---------------------
    check(`${label}: HTML has NO visible <h1> (hideTitle)`,
      !email.html.includes('<h1'));
    check(`${label}: document <title> is still present`,
      email.html.includes(`<title>${label === 'signup' ? 'Verify your email' : 'Reset your password'}</title>`));
  }

  // --- (f) non-code emails still render their heading ----------------------
  const welcome = renderWelcomeEmail({
    clinicName: 'Bright Path ABA', name: 'Ana Owner',
    sampleDataLoaded: true, branding: { name: 'Bright Path ABA', tagline: 'Care that counts', accentColor: '#1a73e8' },
  });
  check('welcome: H1 still renders (hideTitle is code-emails only)', welcome.html.includes('<h1'));
  check('layout: hideTitle defaults to a visible H1',
    emailLayout({ title: 'Sample', bodyHtml: '<p>Body.</p>', reason: 'Because.' }).includes('<h1'));

  console.log(`\n[test] pass14-6-codecard: ${passed} checks passed`);
}

main().catch((err) => {
  console.error('[test] pass14-6-codecard FAILED:', err.message);
  process.exit(1);
});
