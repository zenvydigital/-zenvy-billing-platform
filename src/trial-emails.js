'use strict';

/**
 * Paid signup emails (Pass 5 follow-up #2, trial wording REMOVED Pass 11
 * — owner order 2026-12-02: the free trial has ended, new clinics pay
 * $500/month first) — sent best-effort AFTER a public signup commits,
 * through the same Resend helper the Pass 3 alert digests use
 * (src/resend.js: same sender billing@zenvydigitals.online, same "never
 * throws" contract — a missing key or a failed send returns
 * { delivered: false, error } instead of throwing).
 *
 *   (a) Welcome email to the clinic's work email: complete the
 *       $500/month subscription to start using Zenvy, what to do first
 *       (Quick-Start checklist, sample data already loaded), contact
 *       billing@zenvydigitals.online. No trial wording anywhere.
 *   (b) Notification email to billing@zenvydigitals.online: a new
 *       signup — clinic name, contact name, work email, time.
 *   (c) Verification / password-reset code email (Pass 8.1 + 8.2).
 *
 * Pass 9: every email is built on the shared branded layout
 * (src/email-layout.js) — Google-style white header with the logo,
 * clean white body, footer with billing@zenvydigitals.online and
 * zenvydigitals.online — and carries a plain-text fallback with the
 * same facts (code, dates, links). The render functions
 * (renderCodeEmail / renderWelcomeEmail / renderNotifyEmail) return
 * { subject, html, text } and are pure — renderable offline for tests.
 * The clinic's own name/tagline/accent still appear inside the body
 * (white-label), but the email itself is unmistakably Zenvy's.
 *
 * sendTrialEmails() NEVER throws and NEVER fails the signup: each send is
 * raced against an 8-second timeout so a hung Resend cannot stall the
 * response, and every outcome is logged honestly (sent vs failed +
 * reason). The caller reports the real outcome — never an invented
 * "sent" status. Emails only send when RESEND_API_KEY is set in the
 * environment (Vercel dashboard in production); without it the signup
 * still returns 201 and the log says the key is missing.
 *
 * NOTE: the function/file names still say "trial" (sendTrialEmails,
 * trial-emails.js) because the callers and tests import them — the
 * WORDING they produce is paid-only. Renaming the module is a
 * coordinator decision, not a Pass 11 behaviour change.
 */

const { sendEmail } = require('./resend');
const { brandingFor, poweredByLine } = require('./branding');
const {
  LOGO_URL, APP_URL, SUPPORT_EMAIL, esc, emailLayout, codeBlock, ctaButton, textFooter,
} = require('./email-layout');

const NOTIFY_TO = 'billing@zenvydigitals.online';
const SEND_TIMEOUT_MS = 8000;

/** Small white-label line for the clinic inside a Zenvy email body. */
function clinicLine(branding, clinicName) {
  const b = branding || { name: clinicName, tagline: null, accentColor: null };
  const accent = b.accentColor || '#1a73e8';
  const tagline = b.tagline ? ` — ${esc(b.tagline)}` : '';
  return `<p style="margin:0 0 16px 0;border-left:4px solid ${esc(accent)};padding-left:12px;"><strong style="color:${esc(accent)}">${esc(b.name || clinicName)}</strong>${tagline}</p>`;
}

function welcomeBodyHtml({ clinicName, name, sampleDataLoaded, branding }) {
  const sampleLine = sampleDataLoaded
    ? '<li><strong>Sample data is already loaded</strong> in your clinic — 3 sample patients, 4 claims (one clean, one the scrubber catches, one paid, one denied), an open denial and AR to explore. It is clearly marked SAMPLE DATA and you can remove it in one click from the dashboard checklist.</li>'
    : '<li>Your clinic starts empty — load the one-click sample data from the dashboard checklist to see the platform working before you add real data.</li>';
  return `${clinicLine(branding, clinicName)}
<p>Hello ${esc(name)},</p>
<p>Welcome to Zenvy Digitals — your account for <strong>${esc(clinicName)}</strong> is ready.</p>
<ul>
<li><strong>Complete your $500/month subscription to start using Zenvy</strong> — sign in, open the Subscribe page and pay through Paddle. Your subscription starts the moment payment is confirmed: $500/month per clinic, month-to-month, cancel any time.</li>
${sampleLine}
<li><strong>What to do first:</strong> follow the Quick-Start checklist on your dashboard — record your BAA, add your first patient (initials only), add an authorization, create a claim, and watch the scrubber catch mistakes before a payer does.</li>
<li><strong>Real patient data stays blocked until your BAA is signed</strong> — record it from Settings when you are ready.</li>
</ul>
<p>Questions? Reply to this email or write to ${NOTIFY_TO} — the Zenvy team helps with onboarding and data import, free.</p>
<p>— Zenvy Digitals · ABA Billing, Handled Properly</p>`;
}

function welcomeText({ clinicName, name, sampleDataLoaded }) {
  const sampleLine = sampleDataLoaded
    ? 'Sample data is already loaded in your clinic — 3 sample patients, 4 claims (one clean, one the scrubber catches, one paid, one denied), an open denial and AR to explore. It is clearly marked SAMPLE DATA and you can remove it in one click from the dashboard checklist.'
    : 'Your clinic starts empty — load the one-click sample data from the dashboard checklist to see the platform working before you add real data.';
  return `Zenvy Digitals — Welcome — complete your subscription to start

Hello ${name},

Welcome to Zenvy Digitals — your account for ${clinicName} is ready.

- Complete your $500/month subscription to start using Zenvy — sign in, open the Subscribe page and pay through Paddle. Your subscription starts the moment payment is confirmed: $500/month per clinic, month-to-month, cancel any time.
- ${sampleLine}
- What to do first: follow the Quick-Start checklist on your dashboard — record your BAA, add your first patient (initials only), add an authorization, create a claim, and watch the scrubber catch mistakes before a payer does.
- Real patient data stays blocked until your BAA is signed — record it from Settings when you are ready.

Questions? Reply to this email or write to ${NOTIFY_TO} — the Zenvy team helps with onboarding and data import, free.

— Zenvy Digitals · ABA Billing, Handled Properly${textFooter('You received this email because an account was created for your clinic on the Zenvy Billing Platform.')}`;
}

/** Branded welcome HTML (kept export for callers/tests that used it). */
function welcomeHtml(args) {
  return emailLayout({
    title: 'Welcome to Zenvy — complete your subscription',
    bodyHtml: welcomeBodyHtml(args),
    reason: 'You received this email because an account was created for your clinic on the Zenvy Billing Platform.',
  });
}

function renderWelcomeEmail(args) {
  return {
    subject: `Welcome to Zenvy — complete your $500/month subscription, ${args.clinicName}`,
    html: welcomeHtml(args),
    text: welcomeText(args),
  };
}

function notifyBodyHtml({ clinicName, name, email, startedAt, sampleDataLoaded }) {
  return `<p>A new signup started on the Zenvy Billing Platform.</p>
<ul>
<li><strong>Clinic:</strong> ${esc(clinicName)}</li>
<li><strong>Contact:</strong> ${esc(name)} (${esc(email)})</li>
<li><strong>Started:</strong> ${esc(startedAt)}</li>
<li><strong>Sample data:</strong> ${sampleDataLoaded ? 'loaded' : 'NOT loaded (load failed — see server log)'}</li>
</ul>
<p>Plan: platform-500 ($500/month). No payment yet — the clinic subscribes from the Subscribe page after verifying email.</p>`;
}

function notifyText({ clinicName, name, email, startedAt, sampleDataLoaded }) {
  return `Zenvy Digitals — New signup

A new signup started on the Zenvy Billing Platform.

- Clinic: ${clinicName}
- Contact: ${name} (${email})
- Started: ${startedAt}
- Sample data: ${sampleDataLoaded ? 'loaded' : 'NOT loaded (load failed — see server log)'}

Plan: platform-500 ($500/month). No payment yet — the clinic subscribes from the Subscribe page after verifying email.${textFooter('You received this email because a new signup started on the Zenvy Billing Platform.')}`;
}

/** Branded notification HTML (kept export for callers/tests that used it). */
function notifyHtml(args) {
  return emailLayout({
    title: 'New signup',
    bodyHtml: notifyBodyHtml(args),
    reason: 'You received this email because a new signup started on the Zenvy Billing Platform.',
  });
}

function renderNotifyEmail(args) {
  return {
    subject: `New signup — ${args.clinicName}`,
    html: notifyHtml(args),
    text: notifyText(args),
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ delivered: false, error: `${label} timed out after ${ms}ms` }), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Send both signup emails. Returns { welcome, notify } with each entry
 * the sendEmail outcome ({ delivered, id } or { delivered: false,
 * error }). Never throws. trialEndsAt is accepted for legacy callers
 * and ignored — the paid welcome never mentions a trial.
 */
async function sendTrialEmails({ clinic, user, sampleDataLoaded }) {
  const startedAt = new Date().toISOString();
  const branding = brandingFor(clinic);
  const welcome = renderWelcomeEmail({
    clinicName: clinic.name, name: user.name, sampleDataLoaded, branding,
  });
  const notify = renderNotifyEmail({
    clinicName: clinic.name, name: user.name, email: user.email, startedAt, sampleDataLoaded,
  });
  const jobs = [
    ['welcome', sendEmail({ to: user.email, subject: welcome.subject, html: welcome.html, text: welcome.text })],
    ['notify', sendEmail({ to: NOTIFY_TO, subject: notify.subject, html: notify.html, text: notify.text })],
  ];
  const outcomes = {};
  await Promise.all(jobs.map(async ([key, p]) => {
    const r = await withTimeout(p, SEND_TIMEOUT_MS, `signup ${key} email`);
    outcomes[key] = r;
    if (r.delivered) console.log(`[signup] ${key} email sent for clinic ${clinic.id} (${r.id || 'no id'})`);
    else console.error(`[signup] ${key} email NOT sent for clinic ${clinic.id}: ${r.error}`);
  }));
  return outcomes;
}

/**
 * Render the verification / password-reset code email (pure, offline).
 * Returns { subject, html, text }. The 6-digit code is shown large and
 * clear, expires in 30 minutes, and the email says to ignore it if it
 * was not requested. Purpose 'password_reset' gets its own subject
 * and wording. Subjects unchanged from Pass 8. Pass 10 adds the
 * call-to-action button ("Verify my account" / "Reset my password")
 * that opens the app — Pass 14.5 makes it Google blue; the code
 * stays the only 6-digit run in the HTML.
 *
 * Pass 14.6 (Gmail code-card detection — the "Copy code" button is
 * Gmail's own "Code Requested" card, it cannot be forced from the
 * email, so the email is built for maximum detection): the code line
 * is the FIRST thing in the body, right after "Hello," — no
 * explanatory sentence before it — and it uses the canonical phrase
 * "Your verification code is <code>" for BOTH purposes (the same
 * wording Google's own verification emails use; the reset context
 * is carried by the subject, the title and the sentence that
 * follows). The visible heading is omitted (hideTitle) so nothing
 * pushes the code down, and the code box is labelled "YOUR
 * VERIFICATION CODE". The code still appears twice (plain line +
 * box), both runs the same value: the plain line is the extraction
 * anchor Gmail reads, the box is the visual prominence (Pass 10
 * reasoning — no evidence the duplication itself confuses Gmail).
 * The plain-text fallback mirrors the same order: greeting, code
 * line, explanation. Whether Gmail's card appears can ONLY be
 * confirmed by opening the live email in Gmail.
 */
function renderCodeEmail({ code, purpose }) {
  const isReset = purpose === 'password_reset';
  const isMagic = purpose === 'magic_signup';
  const subject = isReset ? 'Your Zenvy password reset code' : 'Your Zenvy verification code';
  const line = isReset
    ? 'You asked to reset the password for your Zenvy Billing Platform account. Enter this verification code to set a new password:'
    : isMagic
      ? 'You started a 1-to-3-day test pass for your clinic. Enter this verification code to activate it — the code expires in 10 minutes:'
      : 'To finish creating your Zenvy Billing Platform account, enter this verification code:';
  const reason = isReset
    ? 'You received this email because someone asked to reset the password for a Zenvy Billing Platform account with this email address.'
    : isMagic
      ? 'You received this email because someone started a Zenvy test-pass signup with this email address.'
      : 'You received this email because someone started creating a Zenvy Billing Platform account with this email address.';
  // Meta/Google style (Pass 10): labelled code box + blue button that
  // opens the app, where the code is entered. The button URL carries
  // no digits, so the code stays the first (and only) 6-digit run in
  // the HTML — Gmail's code card and /(\d{6})/ extraction keep working.
  const ctaLabel = isReset ? 'Reset my password' : 'Verify my account';
  // Pass 10 fix, strengthened by Pass 14.6: a plain, unstyled line
  // with the code, FIRST in the body (right after "Hello,") —
  // "Your verification code is 123456", the exact phrase Google's
  // own verification emails use. Gmail's "Code Requested" card is
  // Gmail's own UI and cannot be forced from the email — it appears
  // when Gmail detects a clean code in plain text near the top,
  // which is what this line is for. The styled code box stays below
  // it. The code now appears twice in the HTML (plain line + box)
  // but it is still the ONLY 6-digit VALUE anywhere — both runs are
  // the same code, so /(\d{6})/ extraction still finds the code
  // first, and no other 6-digit token exists.
  const plainCodeLine = `Your verification code is ${esc(code)}`;
  const html = emailLayout({
    title: isReset ? 'Reset your password' : 'Verify your email',
    hideTitle: true,
    bodyHtml: `<p>Hello,</p>
<p>${plainCodeLine}</p>
<p>${line}</p>
${codeBlock(code)}
${ctaButton({ label: ctaLabel, url: APP_URL })}
<p>This code expires in <strong>30 minutes</strong>. If you did not ask for this code, ignore this email — your account is unchanged.</p>
<p>Questions? Write to ${NOTIFY_TO}.</p>
<p>— Zenvy Digitals · ABA Billing, Handled Properly</p>`,
    reason,
  });
  const text = `Zenvy Digitals — ${isReset ? 'Reset your password' : 'Verify your email'}

Hello,

Your verification code is ${code}

${line}

${ctaLabel}: ${APP_URL}

This code expires in 30 minutes. If you did not ask for this code, ignore this email — your account is unchanged.

Questions? Write to ${NOTIFY_TO}.

— Zenvy Digitals · ABA Billing, Handled Properly${textFooter(reason)}`;
  return { subject, html, text };
}

/**
 * Verification / password-reset code email (Pass 8.1 + 8.2).
 * Same "never throws" contract as sendTrialEmails: raced against the
 * 8-second timeout, returns the sendEmail outcome ({ delivered, id }
 * or { delivered: false, error }). The code itself is never logged.
 */
async function sendCodeEmail({ to, code, purpose }) {
  const isReset = purpose === 'password_reset';
  const rendered = renderCodeEmail({ code, purpose });
  const r = await withTimeout(
    sendEmail({ to, subject: rendered.subject, html: rendered.html, text: rendered.text }),
    SEND_TIMEOUT_MS,
    'verification code email'
  );
  if (r.delivered) console.log(`[signup] ${isReset ? 'reset' : 'verification'} code email sent to ${to} (${r.id || 'no id'})`);
  else console.error(`[signup] ${isReset ? 'reset' : 'verification'} code email NOT sent to ${to}: ${r.error}`);
  return r;
}

module.exports = {
  sendTrialEmails, sendCodeEmail, NOTIFY_TO,
  welcomeHtml, notifyHtml, welcomeText, notifyText,
  renderCodeEmail, renderWelcomeEmail, renderNotifyEmail,
  LOGO_URL, SUPPORT_EMAIL, poweredByLine,
};
