'use strict';

const { ApiError, toMoney, isoDate, cleanRow } = require('./util');
const { audit } = require('./audit');

/**
 * Auto-appeal draft generator (Pass 4, extended in Pass 7).
 *
 * Payer-specific templates, with a generic fallback for any payer /
 * denial code. Every known fact (clinic, patient initials, claim,
 * authorization, denial) is filled in; only things the platform does
 * not know (provider NPI, contact name) are left as [bracketed]
 * placeholders for the biller to fill before filing.
 *
 * A generated draft is a starting point, not a legal letter — the
 * biller edits it, marks it ready, and only then marks it filed.
 * Marking filed moves the denial to 'appealing'. Deleting a draft
 * never deletes the denial.
 *
 * Composition (Pass 7) — instead of one hand-written letter per
 * payer x denial code, a draft is composed from three parts:
 *
 *   1. a payer block (PAYERS) — the appeals-department greeting for
 *      BCBS, UHC, Aetna, Cigna, Humana and Medicaid, plus any
 *      payer note (Medicaid: appeal route and deadline vary by state
 *      and plan, so the biller follows the denial notice);
 *   2. a denial-code argument block (CODE_ARGS) — one argument per
 *      code (CO-97, CO-16, CO-22, CO-29, CO-50, PR-1, CO-109,
 *      CO-197), written only from the facts in ctx, with [bracketed]
 *      placeholders for anything the platform does not know (for
 *      example the first-submission date for a CO-29 timely-filing
 *      appeal, or the other payer for a CO-22 coordination-of-
 *      benefits appeal);
 *   3. the shared header (claim facts) and closing.
 *
 * Fallback chain: payer+code -> payer-generic -> generic. A known
 * payer with an unknown code gets that payer's general appeal; an
 * unknown payer (or an unknown payer + unknown code) gets 'generic'.
 * The two hand-written Pass 4 templates ('aetna-co97' and 'generic')
 * are kept exactly as they were.
 *
 * Denial-code meanings used (standard CARC/RARC meanings; nothing
 * payer-specific is claimed — no payer policy is invented anywhere):
 *   CO-97  bundled / included in another payment
 *   CO-16  claim/service lacks information
 *   CO-22  care may be covered by another payer (coordination of benefits)
 *   CO-29  timely filing limit expired
 *   CO-50  non-covered service
 *   PR-1   patient responsibility — deductible amount
 *   CO-109 claim not covered by this payer/contract
 *   CO-197 precertification/authorization absent
 */

const PAYERS = {
  bcbs: {
    label: 'BCBS',
    display: 'Blue Cross Blue Shield',
    greeting: 'Dear Blue Cross Blue Shield Appeals Department,',
    note: '',
  },
  uhc: {
    label: 'UHC',
    display: 'UnitedHealthcare',
    greeting: 'Dear UnitedHealthcare Appeals Department,',
    note: '',
  },
  aetna: {
    label: 'Aetna',
    display: 'Aetna',
    greeting: 'Dear Aetna Appeals Department,',
    note: '',
  },
  cigna: {
    label: 'Cigna',
    display: 'Cigna',
    greeting: 'Dear Cigna Appeals Department,',
    note: '',
  },
  humana: {
    label: 'Humana',
    display: 'Humana',
    greeting: 'Dear Humana Appeals Department,',
    note: '',
  },
  medicaid: {
    label: 'Medicaid',
    display: 'Medicaid',
    greeting: 'Dear Medicaid Appeals Department,',
    note: 'Medicaid appeal rights, the appeal address and the filing deadline vary by state and by managed care plan. Please follow the appeal instructions and deadline stated on the denial notice, and file this appeal with the [state Medicaid agency / managed care plan named on the denial notice].',
  },
};

/** Map common payer spellings to the canonical payer key. */
function payerKey(payer) {
  const raw = String(payer || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!raw) return '';
  if (raw.includes('bluecross') || raw.includes('blueshield') || raw.includes('bcbs')) return 'bcbs';
  if (raw.includes('united') || raw === 'uhc') return 'uhc';
  if (raw.includes('aetna')) return 'aetna';
  if (raw.includes('cigna')) return 'cigna';
  if (raw.includes('humana')) return 'humana';
  if (raw.includes('medicaid')) return 'medicaid';
  return raw;
}

function codeKey(code) {
  return String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function authRef(ctx) {
  return ctx.authNumber || '[authorization number]';
}

const CODE_ARGS = {
  co97: {
    code: 'CO-97',
    label: 'CO-97 (bundled / included in another payment)',
    meaning: 'the benefit for this service is included in the payment for another service already adjudicated',
    argument(ctx) {
      return `We are appealing the denial of the above claim (denial code CO-97 — "${this.meaning}").

CPT ${ctx.cptCode} on ${ctx.dateOfService} is a distinct, separately billable ABA service. It was delivered in its own timed session under authorization ${authRef(ctx)}, it is not a component of any other service billed that day, and no other claim covers it. The service was medically necessary, it was delivered as documented in the session note, and it falls inside the authorization dates and unit limits.

Please reprocess this claim as a separate payable service and release the $${ctx.billedAmount} billed amount. If you need the session note or the authorization letter, we will send them on request.`;
    },
  },

  co16: {
    code: 'CO-16',
    label: 'CO-16 (missing information)',
    meaning: 'claim/service lacks information or has submission/billing error(s)',
    argument(ctx) {
      return `We are appealing the denial of the above claim (denial code CO-16 — "${this.meaning}").

The claim as submitted contained the member and provider information, date of service, CPT ${ctx.cptCode}, units, billed amount and authorization ${authRef(ctx)} shown above. [State here the specific information the remittance advice says is missing, and attach it — for example the corrected claim form, the session note, or the ordering/referring provider details.]

Please tell us the exact item you need if it is not named on the remittance, and reprocess the claim once it is supplied. We will send [the missing document named on the remittance advice] on request.`;
    },
  },

  co22: {
    code: 'CO-22',
    label: 'CO-22 (care may be covered by another payer)',
    meaning: 'this care may be covered by another payer per coordination of benefits',
    argument(ctx) {
      return `We are appealing the denial of the above claim (denial code CO-22 — "${this.meaning}").

[Name the other payer here, if any: the member's other coverage is with ________.] ${ctx.payer} is the primary payer for this member's ABA benefit [or: the other payer has already adjudicated this service — see the enclosed explanation of benefits]. No other coverage on file with us pays for this service. [Attach the other payer's explanation of benefits if one exists.]

Please reprocess this claim under the coordination-of-benefits rules that apply to this member and release the $${ctx.billedAmount} billed amount.`;
    },
  },

  co29: {
    code: 'CO-29',
    label: 'CO-29 (timely filing)',
    meaning: 'the time limit for filing has expired',
    argument(ctx) {
      return `We are appealing the denial of the above claim (denial code CO-29 — "${this.meaning}").

This claim was first submitted on [date the claim was first submitted], which is within the timely-filing limit for this payer. Proof of timely filing is available: [clearinghouse acceptance report / 837 acknowledgment reference].

Please reprocess the claim and release the $${ctx.billedAmount} billed amount. If your records show a different submission date, please tell us the date you have on file so we can reconcile it.`;
    },
  },

  co50: {
    code: 'CO-50',
    label: 'CO-50 (non-covered service)',
    meaning: 'non-covered service',
    argument(ctx) {
      return `We are appealing the denial of the above claim (denial code CO-50 — "${this.meaning}").

CPT ${ctx.cptCode} is a covered ABA therapy service under the member's benefit, and it was medically necessary: it was delivered under authorization ${authRef(ctx)}, which was issued for this service, and it is documented in the session note and the member's treatment plan.

Please identify the plan provision you relied on for this denial, reprocess the claim as a covered service, and release the $${ctx.billedAmount} billed amount.`;
    },
  },

  pr1: {
    code: 'PR-1',
    label: 'PR-1 (patient responsibility — deductible)',
    meaning: 'patient responsibility — deductible amount',
    argument(ctx) {
      return `We are writing about the above claim (remittance code PR-1 — "${this.meaning}").

The remittance applies part or all of this claim to the member's deductible: [deductible amount applied, per the remittance advice]. Before we bill the family, please confirm that the deductible was applied correctly — the member's deductible amount, how much had already been met before the date of service ${ctx.dateOfService}, and whether any other claim was applied to the deductible ahead of this one.

If the deductible had already been met, please reprocess the claim and release the amount due. We will bill the family only for amounts you confirm are their responsibility.`;
    },
  },

  co109: {
    code: 'CO-109',
    label: 'CO-109 (claim not covered by this payer/contract)',
    meaning: 'claim not covered by this payer/contract',
    argument(ctx) {
      return `We are appealing the denial of the above claim (denial code CO-109 — "${this.meaning}").

The member was verified as eligible with ${ctx.payer} for the date of service ${ctx.dateOfService} [eligibility verification reference / date]. The claim was submitted to the payer shown on the member's eligibility response.

If the member's coverage was with a different payer or contract on that date, please tell us the correct payer so we can redirect the claim. Otherwise, please reprocess this claim and release the $${ctx.billedAmount} billed amount.`;
    },
  },

  co197: {
    code: 'CO-197',
    label: 'CO-197 (precertification/authorization absent)',
    meaning: 'precertification/authorization absent',
    argument(ctx) {
      return `We are appealing the denial of the above claim (denial code CO-197 — "${this.meaning}").

Precertification was obtained for this service: authorization ${authRef(ctx)} was issued for CPT ${ctx.cptCode} for this member. [Attach the authorization letter if it was not already on file with the payer.]

Please reprocess the claim under authorization ${authRef(ctx)} and release the $${ctx.billedAmount} billed amount.`;
    },
  },
};

/** Generic argument, used for a known payer with an unknown denial code. */
function genericArgument(ctx) {
  return `We are appealing the denial of the above claim (denial code ${ctx.denialCode || '[code]'}${ctx.denialReason ? ` — ${ctx.denialReason}` : ''}).

The service billed (CPT ${ctx.cptCode}, ${ctx.units} unit(s), date of service ${ctx.dateOfService}) was medically necessary, was delivered as documented, and was covered by authorization ${authRef(ctx)} at the time of service. We believe the denial was issued in error and ask that you reprocess the claim and release the $${ctx.billedAmount} billed amount.

Please let us know if you need the session note, the authorization letter, or any other supporting document.`;
}

/** Compose a draft from a payer block + a code argument block. */
function composeDraft(ctx, payer, code) {
  const p = PAYERS[payer];
  const arg = code ? CODE_ARGS[code] : null;
  const body = arg ? arg.argument(ctx) : genericArgument(ctx);
  const note = p.note ? `\n${p.note}\n` : '';
  return `${headerBlock(ctx)}${p.greeting}\n\n${body}${note}\nThank you for your review.\n\nSincerely,\n[Your name], ${ctx.clinicName}\n[Phone] | [Email]`;
}

/** Template key, e.g. 'aetna-co97' — falls back to payer-generic, then 'generic'. */
function templateKeyFor(payer, denialCode) {
  const p = payerKey(payer);
  const c = codeKey(denialCode);
  const exact = `${p}-${c}`;
  if (TEMPLATES[exact]) return exact;
  if (p && TEMPLATES[p]) return p;
  return 'generic';
}

function headerBlock(ctx) {
  return [
    `${ctx.clinicName}`,
    ctx.clinicCity ? `${ctx.clinicCity}, ${ctx.clinicState || ''}`.trim() : '',
    ctx.clinicEmail ? `Contact: ${ctx.clinicEmail}` : '',
    '',
    `Date: ${ctx.today}`,
    '',
    `Re: Appeal of denied claim — Claim #${ctx.claimId}`,
    `Patient: ${ctx.patientInitials} | Date of service: ${ctx.dateOfService} | CPT: ${ctx.cptCode} (${ctx.units} unit(s)) | Billed: $${ctx.billedAmount}`,
    `Payer: ${ctx.payer} | Denial code: ${ctx.denialCode}${ctx.denialReason ? ` — ${ctx.denialReason}` : ''}`,
    ctx.authNumber ? `Authorization: ${ctx.authNumber}` : '',
    '',
  ].filter((l) => l !== undefined).join('\n');
}

const TEMPLATES = {
  'aetna-co97': {
    label: 'Aetna — CO-97 (bundled / included in another payment)',
    build(ctx) {
      return `${headerBlock(ctx)}Dear Aetna Appeals Department,

We are appealing the denial of the above claim (denial code CO-97 — "the benefit for this service is included in the payment for another service already adjudicated").

CPT ${ctx.cptCode} on ${ctx.dateOfService} is a distinct, separately billable ABA service. It was delivered in its own timed session under authorization ${ctx.authNumber || '[authorization number]'}, it is not a component of any other service billed that day, and no other claim covers it. The service was medically necessary, it was delivered as documented in the session note, and it falls inside the authorization dates and unit limits.

Please reprocess this claim as a separate payable service and release the ${ctx.billedAmount} billed amount. If you need the session note or the authorization letter, we will send them on request.

Thank you for your review.

Sincerely,
[Your name], ${ctx.clinicName}
[Phone] | [Email]`;
    },
  },

  generic: {
    label: 'Generic appeal letter (any payer / denial code)',
    build(ctx) {
      return `${headerBlock(ctx)}Dear Appeals Department,

We are appealing the denial of the above claim (denial code ${ctx.denialCode || '[code]'}${ctx.denialReason ? ` — ${ctx.denialReason}` : ''}).

The service billed (CPT ${ctx.cptCode}, ${ctx.units} unit(s), date of service ${ctx.dateOfService}) was medically necessary, was delivered as documented, and was covered by authorization ${ctx.authNumber || '[authorization number]'} at the time of service. We believe the denial was issued in error and ask that you reprocess the claim and release the $${ctx.billedAmount} billed amount.

Please let us know if you need the session note, the authorization letter, or any other supporting document.

Thank you for your review.

Sincerely,
[Your name], ${ctx.clinicName}
[Phone] | [Email]`;
    },
  },
};

// Composed templates: every payer x code combination (except the
// hand-written 'aetna-co97', kept above), plus one payer-generic
// template per payer for unknown codes. New templates flow through
// automatically — src/routes/appeals.js already calls buildAppealDraft.
for (const payer of Object.keys(PAYERS)) {
  for (const code of Object.keys(CODE_ARGS)) {
    const key = `${payer}-${code}`;
    if (TEMPLATES[key]) continue;
    TEMPLATES[key] = {
      label: `${PAYERS[payer].label} — ${CODE_ARGS[code].label}`,
      build(ctx) { return composeDraft(ctx, payer, code); },
    };
  }
  TEMPLATES[payer] = {
    label: `${PAYERS[payer].label} — appeal (general)`,
    build(ctx) { return composeDraft(ctx, payer, null); },
  };
}

/** Build a draft for a denial. ctx carries every known fact. Returns { template, draftText }. */
function buildAppealDraft(ctx) {
  const template = templateKeyFor(ctx.payer, ctx.denialCode);
  const tpl = TEMPLATES[template];
  return { template, label: tpl.label, draftText: tpl.build(ctx) };
}

/**
 * Create an appeal draft for a denial — THE shared code path used by
 * both POST /denials/:id/appeal-draft (src/routes/appeals.js) and the
 * Zenvy Agent action 'appeal-letter' (src/routes/agent.js).
 *
 * Guards (never bypassed): the denial must belong to this clinic
 * (404 otherwise); a written-off denial cannot be appealed (409).
 * The draft is created with status 'draft' ONLY — it is a starting
 * point, never a filed letter. The owner reviews it in Appeals,
 * marks it ready and files it; filing moves the denial to
 * 'appealing'. The agent never files.
 */
async function loadDenialWithClaim(q, clinicId, denialId) {
  const { rows } = await q(
    `SELECT d.*, c.date_of_service, c.cpt_code, c.units, c.billed_amount, c.authorization_id,
            c.payer_claim_number, p.initials AS patient_initials, p.payer AS patient_payer,
            a.auth_number
       FROM denials d
       JOIN claims c ON c.id = d.claim_id
       JOIN patients p ON p.id = d.patient_id
       LEFT JOIN authorizations a ON a.id = c.authorization_id
      WHERE d.id = $1 AND d.clinic_id = $2`,
    [denialId, clinicId]
  );
  return rows[0] || null;
}

async function createAppealDraftForDenial(q, clinic, denialId, actor) {
  const denial = await loadDenialWithClaim(q, clinic.id, denialId);
  if (!denial) throw new ApiError(404, 'Denial not found in this clinic.');
  if (denial.status === 'written-off') {
    throw new ApiError(409, 'This denial was written off — it cannot be appealed.');
  }
  const ctx = {
    clinicName: clinic.name,
    clinicCity: clinic.city,
    clinicState: clinic.state,
    clinicEmail: clinic.contact_email,
    today: new Date().toISOString().slice(0, 10),
    claimId: denial.claim_id,
    patientInitials: denial.patient_initials,
    dateOfService: isoDate(denial.date_of_service),
    cptCode: denial.cpt_code,
    units: denial.units || 0,
    billedAmount: toMoney(denial.billed_amount).toFixed(2),
    payer: denial.patient_payer || 'the payer',
    denialCode: denial.denial_code,
    denialReason: denial.reason,
    authNumber: denial.auth_number,
  };
  const { template, label, draftText } = buildAppealDraft(ctx);
  const ins = await q(
    `INSERT INTO appeal_drafts (denial_id, claim_id, payer, template, draft_text, status)
     VALUES ($1, $2, $3, $4, $5, 'draft') RETURNING *`,
    [denial.id, denial.claim_id, ctx.payer, template, draftText]
  );
  await audit(q, {
    actor, clinicId: clinic.id, entity: 'appeal_draft', entityId: ins.rows[0].id,
    action: 'create', detail: { denial_id: denial.id, claim_id: denial.claim_id, template, template_label: label },
  });
  return { draft: cleanRow(ins.rows[0], [], []), template, templateLabel: label };
}

module.exports = { buildAppealDraft, templateKeyFor, TEMPLATES, PAYERS, CODE_ARGS, createAppealDraftForDenial };
