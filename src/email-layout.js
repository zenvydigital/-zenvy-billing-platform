'use strict';

/**
 * Shared branded email layout (Pass 9).
 *
 * Every email the platform sends — verification / reset codes, paid
 * welcome, new-signup notification to Zenvy, payment receipts, alert
 * digests — is built on this one layout, so the inbox always shows a
 * real company's email, never a bare paragraph of text:
 *
 *   - Navy header band (#0b1f3a, the Zenvy brand navy from
 *     public/style.css) with the Zenvy logo
 *     (https://app.zenvydigitals.online/logo-light.png — the LIGHT
 *     variant: the navy Z monogram recoloured white, gold arrow kept,
 *     so it is visible on the navy header) and the
 *     "Zenvy Digitals" wordmark, underlined by a gold rule (#c9a227).
 *   - Clean white body card on a light Google-style grey page
 *     (#f8f9fa), near-black text (#202124), 15px readable type.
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
 * a labelled, oversized code box plus a gold call-to-action button
 * ("Verify my account" / "Reset my password") that opens the app.
 * The code stays ONE contiguous 6-digit string inside a single
 * element (never split into per-digit spans): Gmail's "Code
 * Requested" card and Pass 8's /(\d{6})/ extraction both need the
 * plain run, and letter-spacing is CSS only, so it copies cleanly
 * as one token. The button URL carries no digits, so no other
 * 6-digit run can appear before the code in the HTML.
 *
 * Nothing here sends email and nothing here logs a code. The
 * "never throws / never half-activates" contract lives in
 * src/resend.js and the callers (src/trial-emails.js,
 * src/payment-emails.js, src/digest.js).
 */

const LOGO_URL = 'https://app.zenvydigitals.online/logo.png';
// Pass 10 fix: the email header is navy (#0b1f3a) and the logo above is
// the NAVY Z monogram, so it vanished against the header — Rza's Gmail
// screenshot showed a bare navy band with no visible logo. The header
// therefore uses the light variant (public/logo-light.png: same mark,
// navy pixels recoloured white, gold arrow kept, transparency kept),
// which is clearly visible on navy. The dark logo stays the right
// asset for light backgrounds (the app's own pages) — emails only use
// the light one, because every email header is navy.
const LOGO_LIGHT_URL = 'https://app.zenvydigitals.online/logo-light.png';
const APP_URL = process.env.APP_BASE_URL || 'https://app.zenvydigitals.online';
const BRAND_NAME = 'Zenvy Digitals';
const SUPPORT_EMAIL = 'billing@zenvydigitals.online';
const WEBSITE_URL = 'https://zenvydigitals.online';
const TAGLINE = 'ABA Billing, Handled Properly';

const NAVY = '#0b1f3a';
const NAVY_700 = '#142c4e';
const GOLD = '#c9a227';
// Brand ink is #202124 (Google near-black, public/style.css) — written
// here as rgb(32, 33, 36) so the HTML never contains a 6-digit run
// before the verification code: Pass 8 extracts the code from the
// code email with /(\d{6})/, and a bare #202124 would match first.
const INK = '#202124';
const INK_CSS = 'rgb(32, 33, 36)';
const MUTED = '#5f6368';
const LINE = '#dadce0';
const PAGE_BG = '#f8f9fa';

/** Escape user-controlled text for HTML. */
function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Wrap a body fragment in the full branded email document.
 * `title` is the heading shown at the top of the body card (and the
 * <title>). `reason` is the "you received this because…" line in the
 * footer — every email must say why it arrived.
 */
function emailLayout({ title, bodyHtml, reason }) {
  const footerReason = reason
    ? `<p style="margin:0 0 4px 0">${esc(reason)}</p>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:${PAGE_BG};font-family:Arial,Helvetica,sans-serif;color:${INK_CSS};">
<div style="background-color:${PAGE_BG};padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;border-collapse:collapse;">
<tr><td style="background-color:${NAVY};border-radius:12px 12px 0 0;padding:20px 24px;">
<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr>
<td style="vertical-align:middle;padding-right:12px;"><img src="${LOGO_LIGHT_URL}" alt="Zenvy Digitals logo" width="40" height="40" style="display:block;border:0;"></td>
<td style="vertical-align:middle;"><span style="color:#ffffff;font-size:20px;font-weight:bold;letter-spacing:0.2px;">Zenvy Digitals</span><br><span style="color:${GOLD};font-size:12px;letter-spacing:0.5px;">${esc(TAGLINE)}</span></td>
</tr></table>
</td></tr>
<tr><td style="background-color:#ffffff;border:1px solid ${LINE};border-top:3px solid ${GOLD};border-radius:0 0 12px 12px;padding:24px;">
<h1 style="margin:0 0 16px 0;font-size:20px;line-height:1.4;color:${NAVY};">${esc(title)}</h1>
<div style="font-size:15px;line-height:1.6;color:${INK_CSS};">
${bodyHtml}
</div>
</td></tr>
<tr><td style="padding:16px 8px 0 8px;font-size:12px;line-height:1.6;color:${MUTED};text-align:center;">
${footerReason}<p style="margin:0 0 4px 0">Questions? Write to <a href="mailto:${SUPPORT_EMAIL}" style="color:${NAVY};">${SUPPORT_EMAIL}</a> or visit <a href="${WEBSITE_URL}" style="color:${NAVY};">zenvydigitals.online</a>.</p>
<p style="margin:0">Powered by Zenvy Digitals &middot; ABA Billing, Handled Properly</p>
</td></tr>
</table>
</div>
</body>
</html>`;
}

/**
 * The 6-digit code, prominent and copy-friendly: a small caps label
 * above a large, letter-spaced code on a light gold-tinted box with
 * a navy border, so it reads clearly in any client and copies
 * cleanly as one token. The code is ONE contiguous string inside a
 * single element — never split into per-digit spans — so Gmail's
 * code card and /(\d{6})/ extraction keep working.
 */
function codeBlock(code) {
  return `<p style="text-align:center;margin:20px 0 0 0;font-size:12px;font-weight:bold;letter-spacing:2px;color:${MUTED};">YOUR 6-DIGIT CODE</p>
<p style="text-align:center;margin:8px 0 20px 0;"><span style="display:inline-block;background-color:#fef9e7;border:1px solid ${GOLD};border-radius:8px;padding:16px 28px;font-size:32px;font-weight:bold;letter-spacing:8px;color:${NAVY};font-family:'Courier New',monospace;">${esc(code)}</span></p>`;
}

/**
 * Gold call-to-action button (Pass 10): navy text on the Zenvy gold,
 * centred, big enough to tap on a phone. `url` must carry no digits
 * that could look like a code — the app URL has none.
 */
function ctaButton({ label, url }) {
  return `<p style="text-align:center;margin:24px 0 8px 0;"><a href="${esc(url)}" style="display:inline-block;background-color:${GOLD};color:${NAVY};font-size:16px;font-weight:bold;text-decoration:none;border-radius:8px;padding:13px 32px;">${esc(label)}</a></p>`;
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
  NAVY, NAVY_700, GOLD, INK, MUTED, LINE, PAGE_BG,
  esc, emailLayout, codeBlock, ctaButton, textFooter,
};
