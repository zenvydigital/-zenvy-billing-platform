'use strict';

/**
 * Payment confirmation email (Pass 8.4) — sent best-effort from the
 * Paddle webhook when a transaction.completed event resolves to a clinic.
 *
 * Pass 9: built on the shared branded layout (src/email-layout.js) —
 * Google-style white header with the logo, clean white body, footer
 * with billing@zenvydigitals.online and zenvydigitals.online — plus a
 * plain-text fallback carrying the same facts (amount, period, next
 * billing date). renderPaymentEmail() returns { subject, html, text }
 * and is pure — renderable offline for tests. The clinic's own
 * name/tagline/accent still appear inside the body (white-label), but
 * the email itself is unmistakably Zenvy's.
 *
 * The email is the Zenvy copy for the clinic's records — Paddle also
 * sends its own receipt automatically, and the email says so honestly.
 * Amounts are always the real amount passed in (dollars, from Paddle's
 * details.totals.total in minor units); the subject carries it too.
 *
 * sendPaymentConfirmation() NEVER throws and NEVER fails the webhook:
 * a missing Resend key or a failed send returns { delivered: false,
 * error } instead of throwing.
 */

const { sendEmail } = require('./resend');
const { brandingFor, poweredByLine } = require('./branding');
const { isoDate, toMoney } = require('./util');
const {
  LOGO_URL, SUPPORT_EMAIL, BLUE, esc, emailLayout, textFooter,
} = require('./email-layout');

const APP_URL = process.env.APP_BASE_URL || 'https://app.zenvydigitals.online';

function money(n) {
  return `$${toMoney(n).toFixed(2)}`;
}

function paymentBodyHtml({ clinic, amount, currency, periodStart, periodEnd, nextBillingDate, branding }) {
  const b = branding || { name: clinic.name, tagline: null, accentColor: null };
  const accent = b.accentColor || '#1a73e8';
  const clinicLine = `<p style="margin:0 0 16px 0;border-left:4px solid ${esc(accent)};padding-left:12px;"><strong style="color:${esc(accent)}">${esc(b.name || clinic.name)}</strong>${b.tagline ? ` — ${esc(b.tagline)}` : ''}</p>`;
  const period = periodStart && periodEnd
    ? `${esc(isoDate(periodStart))} → ${esc(isoDate(periodEnd))}`
    : '—';
  const next = nextBillingDate ? esc(isoDate(nextBillingDate)) : '—';
  return `${clinicLine}
<p>Hello,</p>
<p>Thank you — your payment to Zenvy Digitals has been received.</p>
<ul>
<li><strong>Amount paid:</strong> ${esc(money(amount))}${currency ? ` ${esc(currency)}` : ''}</li>
<li><strong>Clinic:</strong> ${esc(clinic.name)}</li>
<li><strong>Billing period:</strong> ${period}</li>
<li><strong>Next billing date:</strong> ${next}</li>
</ul>
<p>Your subscription continues at <strong>$500/month</strong>, month-to-month. You can manage billing — update your card or cancel at the end of the current period — from the billing portal in the app: <a href="${esc(APP_URL)}" style="color:${BLUE};">${esc(APP_URL)}</a></p>
<p>Paddle also sends its own receipt automatically — this is the Zenvy copy for your records.</p>
<p>Questions? Reply to this email or write to billing@zenvydigitals.online.</p>
<p>— Zenvy Digitals · ABA Billing, Handled Properly</p>`;
}

function paymentText({ clinic, amount, currency, periodStart, periodEnd, nextBillingDate }) {
  const period = periodStart && periodEnd
    ? `${isoDate(periodStart)} to ${isoDate(periodEnd)}`
    : '—';
  const next = nextBillingDate ? isoDate(nextBillingDate) : '—';
  return `Zenvy Digitals — Payment receipt

Hello,

Thank you — your payment to Zenvy Digitals has been received.

- Amount paid: ${money(amount)}${currency ? ` ${currency}` : ''}
- Clinic: ${clinic.name}
- Billing period: ${period}
- Next billing date: ${next}

Your subscription continues at $500/month, month-to-month. You can manage billing — update your card or cancel at the end of the current period — from the billing portal in the app: ${APP_URL}

Paddle also sends its own receipt automatically — this is the Zenvy copy for your records.

Questions? Reply to this email or write to billing@zenvydigitals.online.

— Zenvy Digitals · ABA Billing, Handled Properly${textFooter('You received this email because a payment was made for your clinic on the Zenvy Billing Platform.')}`;
}

/** Branded payment receipt HTML (kept export for callers/tests that used it). */
function paymentHtml(args) {
  return emailLayout({
    title: `Payment received — ${money(args.amount)}`,
    bodyHtml: paymentBodyHtml(args),
    reason: 'You received this email because a payment was made for your clinic on the Zenvy Billing Platform.',
  });
}

/** Pure renderer: { subject, html, text }. Subject unchanged from Pass 8. */
function renderPaymentEmail(args) {
  return {
    subject: `Your Zenvy payment receipt — ${money(args.amount)}`,
    html: paymentHtml(args),
    text: paymentText(args),
  };
}

/**
 * Send the payment confirmation. `amount` is in dollars (the real amount
 * from the Paddle transaction). Returns the sendEmail outcome
 * ({ delivered, id } or { delivered: false, error }). Never throws.
 */
async function sendPaymentConfirmation({ clinic, ownerEmail, amount, currency, periodStart, periodEnd, nextBillingDate }) {
  try {
    if (!ownerEmail) {
      return { delivered: false, error: 'No owner email — payment confirmation not sent.' };
    }
    const branding = brandingFor(clinic);
    const rendered = renderPaymentEmail({ clinic, amount, currency, periodStart, periodEnd, nextBillingDate, branding });
    const result = await sendEmail({
      to: ownerEmail,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
    if (result.delivered) console.log(`[payment] receipt sent to ${ownerEmail} for clinic ${clinic.id} (${result.id || 'no id'})`);
    else console.error(`[payment] receipt NOT sent to ${ownerEmail} for clinic ${clinic.id}: ${result.error}`);
    return result;
  } catch (err) {
    console.error(`[payment] receipt failed for clinic ${clinic.id}: ${err.message}`);
    return { delivered: false, error: err.message };
  }
}

module.exports = {
  sendPaymentConfirmation, paymentHtml, paymentText, renderPaymentEmail, money,
  LOGO_URL, SUPPORT_EMAIL, poweredByLine,
};
