'use strict';

/**
 * Alert digest pipeline (Pass 3): compose → queue → deliver → record.
 *
 * A digest covers, for one clinic:
 *   - authorizations ending within 30 days (status active or expiring)
 *   - open denials whose appeal deadline falls within 14 days
 * One digest per clinic per day, maximum. Delivery status is recorded
 * honestly on the alert_emails row: 'sent' only after Resend accepts
 * the email, 'failed' with the reason otherwise — never assumed.
 *
 * Used by the manual "send now" endpoint and by the alert_digest
 * automation rule (daily sweep).
 */

const { daysUntil, isoDate, asJson } = require('./util');
const { sendEmail } = require('./resend');
const { brandingFor, poweredByLine } = require('./branding');
const {
  LOGO_URL, SUPPORT_EMAIL, esc, emailLayout, textFooter,
} = require('./email-layout');

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function datePlus(days) {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}

/** Build the digest items for a clinic (no sending, no recording). */
async function composeDigest(q, clinic) {
  const auths = await q(
    `SELECT a.*, p.initials AS patient_initials FROM authorizations a
      JOIN patients p ON p.id = a.patient_id
     WHERE a.clinic_id = $1 AND a.status IN ('active', 'expiring')
       AND a.end_date <= $2
     ORDER BY a.end_date ASC`,
    [clinic.id, datePlus(30)]
  );
  const denials = await q(
    `SELECT d.*, c.date_of_service FROM denials d
      JOIN claims c ON c.id = d.claim_id
     WHERE d.clinic_id = $1 AND d.status = 'open'
       AND d.appeal_deadline <= $2
     ORDER BY d.appeal_deadline ASC`,
    [clinic.id, datePlus(14)]
  );
  // Credentialing: lapsed credentials (do not bill until renewed) and
  // credentials expiring within 30 days — same data as
  // GET /credentials/expiring, read directly here.
  let providers = { rows: [] };
  try {
    providers = await q(
      `SELECT * FROM providers WHERE clinic_id = $1 AND expiry_date <= $2 ORDER BY expiry_date ASC`,
      [clinic.id, datePlus(30)]
    );
  } catch {
    // Providers table predates this build on an old database — the
    // digest still goes out without the credentialing section.
    providers = { rows: [] };
  }
  const items = [];
  for (const a of auths.rows) {
    const left = (a.total_units || 0) - (a.units_used || 0);
    items.push({
      type: 'auth-expiry',
      auth_number: a.auth_number,
      patient_initials: a.patient_initials,
      days_left: daysUntil(a.end_date),
      units_remaining: left,
      end_date: isoDate(a.end_date),
      text: `Authorization ${a.auth_number} (${a.patient_initials}) ends in ${daysUntil(a.end_date)} day(s) — ${left} unit(s) left.`,
    });
  }
  for (const d of denials.rows) {
    items.push({
      type: 'appeal-deadline',
      claim_id: d.claim_id,
      denial_code: d.denial_code,
      days_left: daysUntil(d.appeal_deadline),
      appeal_deadline: isoDate(d.appeal_deadline),
      text: `Denial ${d.denial_code || ''} on claim #${d.claim_id} — appeal deadline in ${daysUntil(d.appeal_deadline)} day(s) (${isoDate(d.appeal_deadline)}).`,
    });
  }
  for (const p of providers.rows) {
    const left = daysUntil(p.expiry_date);
    if (left !== null && left < 0) {
      items.push({
        type: 'credential-lapsed',
        name: p.name,
        days_left: left,
        text: `LAPSED credential — ${p.name} (${p.role || 'provider'}) expired ${-left} day(s) ago (${isoDate(p.expiry_date)}). Do not bill under this credential until it is renewed.`,
      });
    } else {
      items.push({
        type: 'credential-expiring',
        name: p.name,
        days_left: left,
        text: `Credential expiring soon — ${p.name} (${p.role || 'provider'}) expires in ${left} day(s) (${isoDate(p.expiry_date)}).`,
      });
    }
  }
  return items;
}

/**
 * Branded digest HTML (Pass 14.5: shared Google-style layout from
 * src/email-layout.js). The clinic's own name/tagline/accent still
 * appear inside the body (white-label), but the email itself is
 * unmistakably Zenvy's. Item text is escaped — it carries payer /
 * auth data, never raw HTML.
 */
function digestHtml(clinic, items, digestDate) {
  const lines = items.length === 0
    ? '<li>Nothing expiring soon — no authorizations ending within 30 days and no appeal deadlines within 14 days.</li>'
    : items.map((i) => `<li>${esc(i.text)}</li>`).join('');
  const b = brandingFor(clinic);
  const accent = b.accentColor || '#1a73e8';
  const clinicLine = `<p style="margin:0 0 16px 0;border-left:4px solid ${esc(accent)};padding-left:12px;"><strong style="color:${esc(accent)}">${esc(b.name)}</strong>${b.tagline ? ` — ${esc(b.tagline)}` : ''}</p>`;
  return emailLayout({
    title: `Your daily alert digest — ${digestDate}`,
    bodyHtml: `${clinicLine}
<p>Hello ${esc(b.name)},</p>
<p>Your daily alert digest from Zenvy Digitals (${esc(digestDate)}):</p>
<ul>${lines}</ul>
<p>Authorizations ending within 30 days, appeal deadlines within 14 days and provider credentials expiring within 30 days are listed here. Manage alert settings in the platform (Settings).</p>
<p>— Zenvy Digitals · ABA Billing, Handled Properly · billing@zenvydigitals.online</p>`,
    reason: 'You received this email because alert digests are turned on for your clinic on the Zenvy Billing Platform.',
  });
}

/** Plain-text fallback — same facts as the HTML (items, date, clinic). */
function digestText(clinic, items, digestDate) {
  const b = brandingFor(clinic);
  const lines = items.length === 0
    ? '- Nothing expiring soon — no authorizations ending within 30 days and no appeal deadlines within 14 days.'
    : items.map((i) => `- ${i.text}`).join('\n');
  return `Zenvy Digitals — Your daily alert digest — ${digestDate}

Hello ${b.name},

Your daily alert digest from Zenvy Digitals (${digestDate}):

${lines}

Authorizations ending within 30 days, appeal deadlines within 14 days and provider credentials expiring within 30 days are listed here. Manage alert settings in the platform (Settings).

— Zenvy Digitals · ABA Billing, Handled Properly · billing@zenvydigitals.online${textFooter('You received this email because alert digests are turned on for your clinic on the Zenvy Billing Platform.')}`;
}

/** Pure renderer: { subject, html, text }. Subject unchanged from Pass 3. */
function renderDigestEmail(clinic, items, digestDate) {
  return {
    subject: `Zenvy alert digest — ${clinic.name} (${digestDate})`,
    html: digestHtml(clinic, items, digestDate),
    text: digestText(clinic, items, digestDate),
  };
}

/**
 * Queue today's digest for a clinic and attempt delivery.
 * Returns { digest, sent, items, note }.
 * - Already sent today → returns the existing row, no duplicate.
 * - Failed earlier today → re-attempts delivery with the stored items.
 * - Nothing to report → no row, no email (a digest with no items is noise).
 */
async function queueAndSendDigest(q, clinic) {
  const date = todayStr();
  const existing = await q(
    'SELECT * FROM alert_emails WHERE clinic_id = $1 AND digest_date = $2',
    [clinic.id, date]
  );
  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    if (row.status === 'sent') {
      return { digest: row, sent: false, items: asJson(row.items, []), note: 'Today’s digest was already sent — no duplicate sent.' };
    }
    const items = asJson(row.items, []);
    const rendered = renderDigestEmail(clinic, items, date);
    const attempt = await sendEmail({
      to: clinic.alert_email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
    const upd = await q(
      `UPDATE alert_emails SET status = $1, error = $2, sent_at = $3 WHERE id = $4 RETURNING *`,
      [attempt.delivered ? 'sent' : 'failed', attempt.error || null, attempt.delivered ? new Date().toISOString() : null, row.id]
    );
    return {
      digest: upd.rows[0],
      sent: attempt.delivered,
      items,
      note: attempt.delivered ? 'Digest re-sent.' : `Delivery failed again: ${attempt.error}`,
    };
  }

  const items = await composeDigest(q, clinic);
  if (items.length === 0) {
    return { digest: null, sent: false, items, note: 'Nothing to report today — no digest sent.' };
  }
  const ins = await q(
    `INSERT INTO alert_emails (clinic_id, digest_date, items, status) VALUES ($1, $2, $3, 'queued') RETURNING *`,
    [clinic.id, date, JSON.stringify(items)]
  );
  const rendered = renderDigestEmail(clinic, items, date);
  const attempt = await sendEmail({
    to: clinic.alert_email,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
  });
  const upd = await q(
    `UPDATE alert_emails SET status = $1, error = $2, sent_at = $3 WHERE id = $4 RETURNING *`,
    [attempt.delivered ? 'sent' : 'failed', attempt.error || null, attempt.delivered ? new Date().toISOString() : null, ins.rows[0].id]
  );
  return {
    digest: upd.rows[0],
    sent: attempt.delivered,
    items,
    note: attempt.delivered ? 'Digest sent.' : `Digest queued but delivery failed: ${attempt.error}`,
  };
}

module.exports = { composeDigest, queueAndSendDigest, todayStr, datePlus, digestHtml, digestText, renderDigestEmail, LOGO_URL, SUPPORT_EMAIL, poweredByLine };
