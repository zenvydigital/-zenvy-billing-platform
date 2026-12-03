'use strict';

/**
 * Shared Google-style email layout (Pass 14.5).
 *
 * Every email the platform sends — verification / reset codes, paid
 * welcome, new-signup notification to Zenvy, payment receipts, alert
 * digests — is built on this one layout, modelled on Google's own
 * emails (white, minimal, lots of whitespace):
 *
 *   - White header: the DARK Zenvy logo
 *     (https://app.zenvydigitals.online/logo.png — the navy Z monogram
 *     is clearly visible on white) with the "Zenvy Digitals" wordmark
 *     in near-black and the tagline in grey. NO navy band, NO gold
 *     rule — the old navy/gold branding is gone (Pass 14.5, owner
 *     order: emails like Google's).
 *   - Clean white body card on a light Google-style grey page
 *     (#f8f9fa), near-black text, 15px readable type, Roboto font.
 *   - Google blue (#1a73e8) links and buttons, white button text.
 *   - Footer: billing@zenvydigitals.online, zenvydigitals.online,
 *     the "Powered by Zenvy Digitals" credit, and a short
 *     "you received this because…" line supplied per email.
 *
 * Layout is pure string building — no network, no DB — so every
 * template is renderable offline for tests. Each email module still
 * owns its own subject + body content and its plain-text fallback;
 * the plain text always carries the same facts as the HTML (code,
 * links, amounts, dates).
 *
 * Pass 10: the code emails look like Meta/Google login-code emails —
 * a labelled, oversized code box plus a call-to-action button
 * ("Verify my account" / "Reset my password") that opens the app.
 * Pass 14.5: the button is Google blue, the code box is light grey.
 * The code stays ONE contiguous 6-digit string inside a single
 * element (never split into per-digit spans): Gmail's "Code
 * Requested" card and Pass 8's /(\d{6})/ extraction both need the
 * plain run, and letter-spacing is CSS only, so it copies cleanly
 * as one token. The button URL carries no digits, so no other
 * 6-digit run can appear before the code in the HTML.
 *
 * Pass 14.6 (Gmail code-card detection): the "Copy code" button is
 * Gmail's OWN UI ("Code Requested" card) — an email cannot add a
 * working copy button itself, Gmail strips JavaScript, so no fake
 * button is ever added here. The card appears when Gmail
 * confidently detects a verification code in plain text near the
 * top, so code emails are built for maximum detection: the code
 * line is the FIRST thing in the body (right after "Hello,"), it
 * uses the canonical phrase "Your verification code is <code>"
 * (the same wording Google's own verification emails use), the
 * code box is labelled "YOUR VERIFICATION CODE", and the visible
 * heading is omitted for code emails only (hideTitle) so nothing
 * pushes the code down. The code still appears twice (plain line +
 * box) — both runs are the same value, per Pass 10: the plain line
 * is the extraction anchor Gmail reads, the box is the visual
 * prominence. Removing either would weaken detection or the look,
 * and there is no evidence the duplication itself confuses Gmail.
 * Whether the card appears can ONLY be confirmed by opening the
 * live email in Gmail — no test can see Gmail's UI.
 *
 * CODE-SAFETY RULE (load-bearing, do not break it): no ALL-DIGIT
 * 6-hex colour (e.g. #202124, #000000) may appear in the HTML
 * BEFORE the code — /(\d{6})/ would match it first. That is why
 * the ink (#202124, Google near-black) is written as
 * rgb(32, 33, 36) and why every hex colour in this file contains a
 * letter (a–f): #1a73e8, #5f6368, #dadce0, #f8f9fa, #f1f3f4,
 * #ffffff. Never introduce an all-digit hex here.
 *
 * Nothing here sends email and nothing here logs a code. The
 * "never throws / never half-activates" contract lives in
 * src/resend.js and the callers (src/trial-emails.js,
 * src/payment-emails.js, src/digest.js).
 */

const LOGO_URL = 'https://app.zenvydigitals.online/logo.png';
// The light logo variant (public/logo-light.png) was only for the old
// navy header — the Google-style header is white, so the dark logo is
// the right asset. LOGO_LIGHT_URL stays exported for backwards
// compatibility only; no email HTML references it.
const LOGO_LIGHT_URL = 'https://app.zenvydigitals.online/logo-light.png';
const APP_URL = process.env.APP_BASE_URL || 'https://app.zenvydigitals.online';
const BRAND_NAME = 'Zenvy Digitals';
const SUPPORT_EMAIL = 'billing@zenvydigitals.online';
const WEBSITE_URL = 'https://zenvydigitals.online';
const TAGLINE = 'ABA Billing, Handled Properly';

// Google palette (Pass 14, public/style.css): Google blue primary,
// near-black ink, grey text, light borders, grey page.
const BLUE = '#1a73e8';
// Brand ink is #202124 (Google near-black) — written here as
// rgb(32, 33, 36) so the HTML never contains a 6-digit run before the
// verification code (see the CODE-SAFETY RULE above).
const INK_CSS = 'rgb(32, 33, 36)';
const MUTED = '#5f6368';
const LINE = '#dadce0';
const PAGE_BG = '#f8f9fa';
const CODE_BG = '#f1f3f4';

/** Escape user-controlled text for HTML. */
function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Wrap a body fragment in the full Google-style email document.
 * `title` is the heading shown at the top of the body card (and the
 * <title>). `reason` is the "you received this because…" line in the
 * footer — every email must say why it arrived. `hideTitle` (code
 * emails only, Pass 14.6) omits the visible <h1> so the code line is
 * the first thing in the body — Gmail's code-card detection reads
 * the code best when nothing pushes it down; the <title> stays.
 */
function emailLayout({ title, bodyHtml, reason, hideTitle }) {
  const footerReason = reason
    ? `<p style="margin:0 0 4px 0">${esc(reason)}</p>`
    : '';
  const heading = hideTitle
    ? ''
    : `<h1 style="margin:0 0 16px 0;font-size:20px;font-weight:500;line-height:1.4;color:${INK_CSS};">${esc(title)}</h1>\n`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:${PAGE_BG};font-family:Roboto, Arial, Helvetica, sans-serif;color:${INK_CSS};">
<div style="background-color:${PAGE_BG};padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;border-collapse:collapse;">
<tr><td style="background-color:#ffffff;border:1px solid ${LINE};border-radius:8px;padding:24px;">
<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-bottom:20px;"><tr>
<td style="vertical-align:middle;padding-right:12px;"><img src="${LOGO_URL}" alt="Zenvy Digitals logo" width="36" height="36" style="display:block;border:0;"></td>
<td style="vertical-align:middle;"><span style="color:${INK_CSS};font-size:20px;font-weight:500;">Zenvy Digitals</span><br><span style="color:${MUTED};font-size:12px;">${esc(TAGLINE)}</span></td>
</tr></table>
<div style="border-top:1px solid ${LINE};margin:0 0 20px 0;"></div>
${heading}<div style="font-size:15px;line-height:1.6;color:${INK_CSS};">
${bodyHtml}
</div>
</td></tr>
<tr><td style="padding:16px 8px 0 8px;font-size:12px;line-height:1.6;color:${MUTED};text-align:center;">
${footerReason}<p style="margin:0 0 4px 0">Questions? Write to <a href="mailto:${SUPPORT_EMAIL}" style="color:${BLUE};">${SUPPORT_EMAIL}</a> or visit <a href="${WEBSITE_URL}" style="color:${BLUE};">zenvydigitals.online</a>.</p>
<p style="margin:0">Powered by Zenvy Digitals &middot; ABA Billing, Handled Properly</p>
</td></tr>
</table>
</div>
</body>
</html>`;
}

/**
 * The 6-digit code, prominent and copy-friendly: a small caps label
 * above a large, letter-spaced code on a light grey box, so it reads
 * clearly in any client and copies cleanly as one token. The code is
 * ONE contiguous string inside a single element — never split into
 * per-digit spans — so Gmail's code card and /(\d{6})/ extraction
 * keep working. The label says "YOUR VERIFICATION CODE" (Pass 14.6):
 * it is the phrase Gmail's code-card detection looks for, right
 * above the code itself.
 */
function codeBlock(code) {
  return `<p style="text-align:center;margin:20px 0 0 0;font-size:12px;font-weight:500;letter-spacing:2px;color:${MUTED};">YOUR VERIFICATION CODE</p>
<p style="text-align:center;margin:8px 0 20px 0;"><span style="display:inline-block;background-color:${CODE_BG};border:1px solid ${LINE};border-radius:8px;padding:16px 28px;font-size:32px;font-weight:bold;letter-spacing:8px;color:${INK_CSS};font-family:'Courier New',monospace;">${esc(code)}</span></p>`;
}

/**
 * Google blue call-to-action button (Pass 14.5): white text on
 * Google blue #1a73e8, centred, big enough to tap on a phone.
 * `url` must carry no digits that could look like a code — the app
 * URL has none.
 */
function ctaButton({ label, url }) {
  return `<p style="text-align:center;margin:24px 0 8px 0;"><a href="${esc(url)}" style="display:inline-block;background-color:${BLUE};color:#ffffff;font-size:16px;font-weight:500;text-decoration:none;border-radius:4px;padding:12px 24px;">${esc(label)}</a></p>`;
}

/**
 * Shared plain-text footer. `reason` mirrors the HTML footer's
 * "you received this because…" line.
 */
function textFooter(reason) {
  const lines = ['', '—'];
  if (reason) lines.push(reason);
  lines.push(
    `Questions? Write to ${SUPPORT_EMAIL} or visit ${WEBSITE_URL}.`,
    'Powered by Zenvy Digitals · ABA Billing, Handled Properly'
  );
  return lines.join('\n');
}

module.exports = {
  LOGO_URL, LOGO_LIGHT_URL, APP_URL, BRAND_NAME, SUPPORT_EMAIL, WEBSITE_URL, TAGLINE,
  BLUE, INK_CSS, MUTED, LINE, PAGE_BG, CODE_BG,
  esc, emailLayout, codeBlock, ctaButton, textFooter,
};
