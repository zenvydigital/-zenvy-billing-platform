'use strict';

/**
 * One-Click AI Appeal PDF (Pass 20).
 *
 * POST /api/clinics/:clinicId/claims/:claimId/appeal-pdf generates a
 * 1-page PDF appeal letter for a DENIED claim. The letter is the
 * template-based draft from src/appeals.js (payer greeting + denial
 * code argument + claim facts) — the same letter the biller edits in
 * the Denials tab. When GEMINI_API_KEY is set, Gemini drafts a short
 * supporting paragraph from the same facts and it is appended under
 * "Supporting statement"; when Gemini is unavailable (or the key is
 * unset) the template letter stands on its own — the PDF NEVER fails
 * because the AI is down.
 *
 * HIPAA-safe by construction: the letter carries patient INITIALS
 * only — never a full name, never a date of birth, never a member
 * ID. The payer, claim ID, date of service, CPT and denial code are
 * the only claim facts in the letter.
 *
 * The letter is also saved as an appeal_draft (template
 * 'appeal-pdf', status 'draft') so the audit trail is kept and the
 * biller can edit/file it from the Denials tab afterwards. A claim
 * with no denials row yet gets one created first (the draft table
 * requires a denial_id) — with no invented denial code; the reason
 * says plainly to see the payer remittance.
 */

const { ApiError, isoDate, toMoney } = require('./util');
const { audit } = require('./audit');
const { buildAppealDraft } = require('./appeals');
const { buildPdf } = require('./pdf');
const { geminiChat } = require('./agent');

/** The latest denial for a claim (open/appealing first, newest first). */
async function loadDenialForClaim(q, clinicId, claimId) {
  const { rows } = await q(
    `SELECT d.*, c.date_of_service, c.cpt_code, c.units, c.billed_amount, c.authorization_id,
            p.initials AS patient_initials, p.payer AS patient_payer
       FROM denials d
       JOIN claims c ON c.id = d.claim_id
       JOIN patients p ON p.id = d.patient_id
      WHERE d.clinic_id = $1 AND d.claim_id = $2
      ORDER BY (d.status = 'open') DESC, d.created_at DESC
      LIMIT 1`,
    [clinicId, claimId]
  );
  return rows[0] || null;
}

/** Ask Gemini for a short supporting paragraph (facts only, initials only). */
async function draftSupportingParagraph(facts) {
  try {
    const text = await geminiChat({
      message: 'Write a short supporting paragraph (3-4 sentences, plain professional English) for an appeal letter for this denied ABA therapy claim. Use ONLY these facts — never invent a date, amount, authorization number or medical detail. Do not promise any outcome.',
      facts,
      lang: 'en',
    });
    if (typeof text === 'string' && text.trim().length > 20) return text.trim();
    return null;
  } catch (err) {
    return null; // AI down — the template letter stands on its own.
  }
}

/**
 * Generate the appeal PDF for a denied claim. Throws 404 (no claim),
 * 400 (claim is not denied). Returns { pdf, draft, denial, filename }.
 */
async function generateAppealPdf(q, clinic, claimId, actor) {
  const { rows } = await q(
    `SELECT c.*, p.initials AS patient_initials, p.payer AS patient_payer
       FROM claims c JOIN patients p ON p.id = c.patient_id
      WHERE c.id = $1 AND c.clinic_id = $2`,
    [claimId, clinic.id]
  );
  if (rows.length === 0) throw new ApiError(404, 'Claim not found in this clinic.');
  const claim = rows[0];
  if (claim.status !== 'denied') {
    throw new ApiError(400, `Only a denied claim can be appealed — claim #${claim.id} is ${claim.status}.`);
  }

  let denial = await loadDenialForClaim(q, clinic.id, claim.id);
  if (!denial) {
    // No denials row yet (the claim was marked denied without one).
    // Create it with NO invented denial code — the reason says to
    // see the payer remittance.
    const ins = await q(
      `INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status)
       VALUES ($1, $2, $3, NULL, 'Claim denied — see payer remittance for the denial code and reason.', 'open')
       RETURNING *`,
      [clinic.id, claim.id, claim.patient_id]
    );
    denial = {
      ...ins.rows[0],
      date_of_service: claim.date_of_service,
      cpt_code: claim.cpt_code,
      units: claim.units,
      billed_amount: claim.billed_amount,
      authorization_id: claim.authorization_id,
      patient_initials: claim.patient_initials,
      patient_payer: claim.patient_payer,
    };
  }

  let authNumber = null;
  if (denial.authorization_id) {
    const a = await q('SELECT auth_number FROM authorizations WHERE id = $1', [denial.authorization_id]);
    if (a.rows.length > 0) authNumber = a.rows[0].auth_number;
  }

  const ctx = {
    clinicName: clinic.name,
    clinicCity: clinic.city,
    clinicState: clinic.state,
    clinicEmail: clinic.contact_email,
    today: new Date().toISOString().slice(0, 10),
    claimId: claim.id,
    patientInitials: claim.patient_initials,
    dateOfService: isoDate(claim.date_of_service),
    cptCode: claim.cpt_code,
    units: claim.units || 0,
    billedAmount: toMoney(claim.billed_amount).toFixed(2),
    payer: claim.patient_payer || 'the payer',
    denialCode: denial.denial_code,
    denialReason: denial.reason,
    authNumber,
  };
  const { template, label, draftText } = buildAppealDraft(ctx);

  // Optional AI supporting paragraph (template stands alone when the
  // AI is down — never a failure).
  const aiParagraph = await draftSupportingParagraph({
    claimId: claim.id,
    patientInitials: claim.patient_initials,
    dateOfService: ctx.dateOfService,
    cptCode: claim.cpt_code,
    units: claim.units,
    billedAmount: ctx.billedAmount,
    payer: ctx.payer,
    denialCode: denial.denial_code || 'not stated on the remittance',
    denialReason: denial.reason || 'not stated on the remittance',
    authorization: authNumber || 'not stated',
  });

  const letterhead = [
    clinic.name,
    [clinic.address_line1, clinic.city, clinic.state, clinic.zip].filter(Boolean).join(', '),
    [clinic.phone, clinic.contact_email].filter(Boolean).join('  ·  '),
    '',
    `Date: ${ctx.today}`,
    '',
  ].filter((l) => l !== undefined);

  const lines = [
    ...letterhead,
    ...String(draftText).split('\n'),
  ];
  if (aiParagraph) {
    lines.push('', 'Supporting statement (drafted with AI assistance — review before filing):', '');
    lines.push(...aiParagraph.split('\n'));
  }
  lines.push('', '—', 'This letter was generated by Zenvy Billing from the claim facts on file. Review it before filing; the biller remains responsible for its accuracy.');

  const pdf = buildPdf({ title: `Appeal Letter — Claim #${claim.id}`, lines });

  // Save the letter as a draft (audit trail + editable in Denials).
  const draftIns = await q(
    `INSERT INTO appeal_drafts (denial_id, claim_id, payer, template, draft_text, status)
     VALUES ($1, $2, $3, 'appeal-pdf', $4, 'draft') RETURNING *`,
    [denial.id, claim.id, ctx.payer, lines.join('\n')]
  );
  const draft = draftIns.rows[0];
  await audit(q, {
    actor,
    clinicId: clinic.id,
    entity: 'appeal_draft',
    entityId: draft.id,
    action: 'create',
    detail: { denial_id: denial.id, claim_id: claim.id, template: 'appeal-pdf', template_label: label, via: 'appeal-pdf', ai_paragraph: Boolean(aiParagraph) },
  });

  return {
    pdf,
    draft,
    denial,
    template: 'appeal-pdf',
    templateLabel: label,
    aiParagraph: Boolean(aiParagraph),
    filename: `zenvy-appeal-claim-${claim.id}.pdf`,
  };
}

module.exports = { generateAppealPdf, loadDenialForClaim };
