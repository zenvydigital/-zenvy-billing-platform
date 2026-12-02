'use strict';

/**
 * Payment confirmation email (Pass 8.4) — sent best-effort from the
 * Paddle webhook when a transaction.completed event resolves to a clinic.
 *
 * Zenvy-branded with the same accent-header pattern as the trial welcome
 * email (src/trial-emails.js): brandingFor(clinic) for the clinic name /
 * tagline / accent colour, poweredByLine() in the footer, same sender
 * billing@zenvydigitals.online via src/resend.js.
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

const APP_URL = process.env.APP_BASE_URL || 'https://app.zenvydigitals.online';

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function money(n) {
  return `$${toMoney(n).toFixed(2)}`;
}

function paymentHtml({ clinic, amount, currency, periodStart, periodEnd, nextBillingDate, branding }) {
  const b = branding || { name: clinic.name, tagline: null, accentColor: null };
  const accent = b.accentColor || '#1a73e8';
  const header = `<div style="border-left:4px solid ${esc(accent)};padding-left:12px"><p style="margin:0"><strong style="color:${esc(accent)}">${esc(b.name || clinic.name)}</strong>${b.tagline ? ` — ${esc(b.tagline)}` : ''}</p></div>`;
  const period = periodStart && periodEnd
    ? `${esc(isoDate(periodStart))} → ${esc(isoDate(periodEnd))}`
    : '—';
  const next = nextBillingDate ? esc(isoDate(nextBillingDate)) : '—';
  return `${header}
<p>Hello,</p>
<p>Thank you — your payment to Zenvy Digitals has been received.</p>
<ul>
<li><strong>Amount paid:</strong> ${esc(money(amount))}${currency ? ` ${esc(currency)}` : ''}</li>
<li><strong>Clinic:</strong> ${esc(clinic.name)}</li>
<li><strong>Billing period:</strong> ${period}</li>
<li><strong>Next billing date:</strong> ${next}</li>
</ul>
<p>Your subscription continues at <strong>$500/month</strong>, month-to-month. You can manage billing — update your card or cancel at the end of the current period — from the billing portal in the app: <a href="${esc(APP_URL)}">${esc(APP_URL)}</a></p>
<p>Paddle also sends its own receipt automatically — this is the Zenvy copy for your records.</p>
<p>Questions? Reply to this email or write to billing@zenvydigitals.online.</p>
<p>— Zenvy Digitals · ABA Billing, Handled Properly</p>
<p style="color:#888;font-size:12px">${esc(poweredByLine())}</p>`;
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
    const result = await sendEmail({
      to: ownerEmail,
      subject: `Your Zenvy payment receipt — ${money(amount)}`,
      html: paymentHtml({ clinic, amount, currency, periodStart, periodEnd, nextBillingDate, branding }),
    });
    if (result.delivered) console.log(`[payment] receipt sent to ${ownerEmail} for clinic ${clinic.id} (${result.id || 'no id'})`);
    else console.error(`[payment] receipt NOT sent to ${ownerEmail} for clinic ${clinic.id}: ${result.error}`);
    return result;
  } catch (err) {
    console.error(`[payment] receipt failed for clinic ${clinic.id}: ${err.message}`);
    return { delivered: false, error: err.message };
  }
}

module.exports = { sendPaymentConfirmation, paymentHtml, money };
