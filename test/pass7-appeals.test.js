'use strict';

/**
 * Pass 7 verification test — appeal templates for all major payers.
 *
 * Plain Node asserts against src/appeals.js. No DB, no network, no
 * live data. Covers:
 *
 *   - every payer x denial-code combination (6 payers x 8 codes = 48)
 *     picks the composed template and the draft contains the claim
 *     facts (claim id, patient initials, date of service, CPT, billed
 *     amount, auth number when present);
 *   - the fallback chain: payer+code -> payer-generic -> generic;
 *   - the two hand-written Pass 4 templates ('aetna-co97' and
 *     'generic') are unchanged;
 *   - payer-name aliases (UnitedHealthcare, Blue Cross Blue Shield)
 *     resolve to the canonical payer key;
 *   - each code's argument states the code's correct meaning, and
 *     drafts use only ctx facts plus [bracketed] placeholders.
 *
 * The appeals route (src/routes/appeals.js) already calls
 * buildAppealDraft, so new templates flow through it automatically —
 * route-level behaviour is covered by test:pass4 / test:pass5.
 *
 * Run with: node test/pass7-appeals.test.js
 */

const assert = require('node:assert/strict');
const { buildAppealDraft, templateKeyFor, TEMPLATES, PAYERS, CODE_ARGS } = require('../src/appeals');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const PAYERS_LIST = [
  { name: 'BCBS', key: 'bcbs', greeting: 'Dear Blue Cross Blue Shield Appeals Department,' },
  { name: 'UHC', key: 'uhc', greeting: 'Dear UnitedHealthcare Appeals Department,' },
  { name: 'Aetna', key: 'aetna', greeting: 'Dear Aetna Appeals Department,' },
  { name: 'Cigna', key: 'cigna', greeting: 'Dear Cigna Appeals Department,' },
  { name: 'Humana', key: 'humana', greeting: 'Dear Humana Appeals Department,' },
  { name: 'Medicaid', key: 'medicaid', greeting: 'Dear Medicaid Appeals Department,' },
];

const CODES = [
  { code: 'CO-97', key: 'co97', meaning: 'included in the payment for another service' },
  { code: 'CO-16', key: 'co16', meaning: 'lacks information' },
  { code: 'CO-22', key: 'co22', meaning: 'covered by another payer' },
  { code: 'CO-29', key: 'co29', meaning: 'time limit for filing' },
  { code: 'CO-50', key: 'co50', meaning: 'non-covered service' },
  { code: 'PR-1', key: 'pr1', meaning: 'deductible amount' },
  { code: 'CO-109', key: 'co109', meaning: 'not covered by this payer/contract' },
  { code: 'CO-197', key: 'co197', meaning: 'precertification/authorization absent' },
];

function baseCtx(overrides) {
  return {
    clinicName: 'Bright Steps ABA',
    clinicCity: 'Austin',
    clinicState: 'TX',
    clinicEmail: 'billing@brightsteps.example',
    today: '2026-12-02',
    claimId: 42,
    patientInitials: 'L.M.',
    dateOfService: '2026-11-20',
    cptCode: '97153',
    units: 4,
    billedAmount: '160.00',
    payer: 'Aetna',
    denialCode: 'CO-97',
    denialReason: 'The benefit for this service is included in the payment for another service already adjudicated.',
    authNumber: 'AUTH-123',
    ...overrides,
  };
}

function assertClaimFacts(name, draft, ctx) {
  check(`${name}: draft contains claim #${ctx.claimId}`, draft.includes(`Claim #${ctx.claimId}`));
  check(`${name}: draft contains patient initials ${ctx.patientInitials}`, draft.includes(ctx.patientInitials));
  check(`${name}: draft contains date of service ${ctx.dateOfService}`, draft.includes(ctx.dateOfService));
  check(`${name}: draft contains CPT ${ctx.cptCode}`, draft.includes(ctx.cptCode));
  check(`${name}: draft contains billed amount $${ctx.billedAmount}`, draft.includes(`$${ctx.billedAmount}`));
  if (ctx.authNumber) {
    check(`${name}: draft contains auth number ${ctx.authNumber}`, draft.includes(ctx.authNumber));
  }
}

function main() {
  console.log('[pass7] appeal templates for all major payers');

  // --- 0. Registry sanity ----------------------------------------------
  check('six canonical payers registered', Object.keys(PAYERS).length === 6);
  check('eight denial-code argument blocks registered', Object.keys(CODE_ARGS).length === 8);
  check(
    'template registry holds payer+code, payer-generic and generic keys',
    Object.keys(TEMPLATES).length === 6 * 8 + 6 + 1 // 48 composed + 6 payer-generic + generic (aetna-co97 is inside the 48)
  );

  // --- 1. Every payer x code combination --------------------------------
  for (const payer of PAYERS_LIST) {
    for (const c of CODES) {
      const ctx = baseCtx({ payer: payer.name, denialCode: c.code, denialReason: '' });
      const expectedKey = payer.key === 'aetna' && c.key === 'co97' ? 'aetna-co97' : `${payer.key}-${c.key}`;
      check(
        `templateKeyFor(${payer.name}, ${c.code}) === ${expectedKey}`,
        templateKeyFor(payer.name, c.code) === expectedKey
      );
      const { template, label, draftText } = buildAppealDraft(ctx);
      check(`${payer.name} ${c.code}: buildAppealDraft picks ${expectedKey}`, template === expectedKey);
      check(`${payer.name} ${c.code}: label names payer and code`, label.includes(payer.name === 'BCBS' ? 'BCBS' : payer.name) && label.includes(c.code));
      check(`${payer.name} ${c.code}: draft uses payer greeting`, draftText.includes(payer.greeting));
      check(`${payer.name} ${c.code}: draft states the code meaning`, draftText.includes(c.meaning));
      check(`${payer.name} ${c.code}: draft names the denial code`, draftText.includes(c.code));
      assertClaimFacts(`${payer.name} ${c.code}`, draftText, ctx);
    }
  }

  // --- 2. Medicaid note ---------------------------------------------------
  {
    const { draftText } = buildAppealDraft(baseCtx({ payer: 'Medicaid', denialCode: 'CO-50', denialReason: '' }));
    check(
      'Medicaid draft says appeal route/deadline vary by state and plan',
      draftText.includes('vary by state and by managed care plan')
      && draftText.includes('[state Medicaid agency / managed care plan named on the denial notice]')
    );
  }

  // --- 3. Code-specific arguments use only ctx facts + placeholders ------
  {
    const co29 = buildAppealDraft(baseCtx({ payer: 'UHC', denialCode: 'CO-29', denialReason: '' })).draftText;
    check(
      'CO-29 draft does not invent a filing date (bracketed placeholder)',
      co29.includes('[date the claim was first submitted]')
      && co29.includes('[clearinghouse acceptance report / 837 acknowledgment reference]')
    );
    const co22 = buildAppealDraft(baseCtx({ payer: 'Cigna', denialCode: 'CO-22', denialReason: '' })).draftText;
    check(
      'CO-22 draft leaves the other payer as a bracketed placeholder',
      co22.includes('[Name the other payer here, if any:')
      && co22.includes('coordination-of-benefits')
    );
    const pr1 = buildAppealDraft(baseCtx({ payer: 'Humana', denialCode: 'PR-1', denialReason: '' })).draftText;
    check(
      'PR-1 draft asks the payer to confirm the deductible, not assume it',
      pr1.includes('please confirm that the deductible was applied correctly')
      && pr1.includes('[deductible amount applied, per the remittance advice]')
      && pr1.includes('We will bill the family only for amounts you confirm are their responsibility')
    );
    const co197 = buildAppealDraft(baseCtx({ payer: 'BCBS', denialCode: 'CO-197', denialReason: '' })).draftText;
    check('CO-197 draft cites the authorization from ctx', co197.includes('authorization AUTH-123 was issued'));
    const co109 = buildAppealDraft(baseCtx({ payer: 'BCBS', denialCode: 'CO-109', denialReason: '' })).draftText;
    check(
      'CO-109 draft asks for the correct payer if coverage was elsewhere',
      co109.includes('please tell us the correct payer so we can redirect the claim')
    );
  }

  // --- 4. Missing auth number -> placeholder, never a bare claim ---------
  {
    const ctx = baseCtx({ payer: 'UHC', denialCode: 'CO-97', denialReason: '', authNumber: undefined });
    const { template, draftText } = buildAppealDraft(ctx);
    check('no-auth UHC CO-97 still picks uhc-co97', template === 'uhc-co97');
    check('no-auth draft shows [authorization number] placeholder', draftText.includes('[authorization number]'));
    check('no-auth draft has no Authorization: header line', !draftText.includes('Authorization:'));
    assertClaimFacts('no-auth UHC CO-97', draftText, { ...ctx, authNumber: undefined });
  }

  // --- 5. Fallback chain: payer+code -> payer-generic -> generic ---------
  check(
    'known payer + unknown code falls back to payer-generic',
    templateKeyFor('UHC', 'CO-45') === 'uhc'
    && templateKeyFor('BCBS', 'CO-999') === 'bcbs'
    && templateKeyFor('Medicaid', 'XX-1') === 'medicaid'
  );
  check(
    'unknown payer + known code falls back to generic',
    templateKeyFor('Tricare', 'CO-97') === 'generic'
    && templateKeyFor('Some New Payer', 'CO-16') === 'generic'
  );
  check(
    'unknown payer + unknown code falls back to generic',
    templateKeyFor('Tricare', 'CO-45') === 'generic'
    && templateKeyFor('', '') === 'generic'
    && templateKeyFor(null, null) === 'generic'
  );
  {
    const { template, draftText } = buildAppealDraft(baseCtx({ payer: 'UHC', denialCode: 'CO-45', denialReason: 'Some other reason.' }));
    check('payer-generic draft uses the payer greeting', template === 'uhc' && draftText.includes('Dear UnitedHealthcare Appeals Department,'));
    check('payer-generic draft still carries the claim facts', draftText.includes('Claim #42') && draftText.includes('L.M.'));
    check('payer-generic draft names the unknown code', draftText.includes('CO-45'));
    const generic = buildAppealDraft(baseCtx({ payer: 'Tricare', denialCode: 'CO-45', denialReason: '' }));
    check('generic fallback uses the plain greeting', generic.template === 'generic' && generic.draftText.includes('Dear Appeals Department,'));
  }

  // --- 6. Payer-name aliases ----------------------------------------------
  check('UnitedHealthcare resolves to uhc-co97', templateKeyFor('UnitedHealthcare', 'CO-97') === 'uhc-co97');
  check('United Healthcare (spaced) resolves to uhc-co16', templateKeyFor('United Healthcare', 'CO-16') === 'uhc-co16');
  check('Blue Cross Blue Shield resolves to bcbs-co97', templateKeyFor('Blue Cross Blue Shield', 'CO-97') === 'bcbs-co97');
  check('BCBS of Texas resolves to bcbs-co29', templateKeyFor('BCBS of Texas', 'CO-29') === 'bcbs-co29');
  check('lowercase / mixed-case payer and code still match', templateKeyFor('aetna', 'co-97') === 'aetna-co97' && templateKeyFor('AETNA', 'CO-97') === 'aetna-co97');
  check('Texas Medicaid resolves to medicaid-co50', templateKeyFor('Texas Medicaid', 'CO-50') === 'medicaid-co50');

  // --- 7. Pass 4 templates unchanged --------------------------------------
  {
    const aetna = buildAppealDraft(baseCtx({ payer: 'Aetna', denialCode: 'CO-97' }));
    check("aetna-co97 template key unchanged", aetna.template === 'aetna-co97');
    check(
      "aetna-co97 label unchanged",
      aetna.label === 'Aetna — CO-97 (bundled / included in another payment)'
    );
    check(
      'aetna-co97 draft text unchanged (distinctive Pass 4 wording)',
      aetna.draftText.includes('It was delivered in its own timed session under authorization AUTH-123')
      && aetna.draftText.includes('Please reprocess this claim as a separate payable service and release the 160.00 billed amount.')
    );
    const generic = buildAppealDraft(baseCtx({ payer: 'Tricare', denialCode: 'CO-97', denialReason: '' }));
    check(
      "generic label unchanged",
      generic.label === 'Generic appeal letter (any payer / denial code)'
    );
    check(
      'generic draft text unchanged (distinctive Pass 4 wording)',
      generic.draftText.includes('We believe the denial was issued in error')
      && generic.draftText.includes('Dear Appeals Department,')
    );
  }

  // --- 8. No invented policy or legal-sufficiency claims ------------------
  {
    const all = [];
    for (const payer of PAYERS_LIST) {
      for (const c of CODES) {
        all.push(buildAppealDraft(baseCtx({ payer: payer.name, denialCode: c.code, denialReason: '' })).draftText);
      }
    }
    check(
      'no composed draft claims to be legally sufficient or guaranteed',
      all.every((d) => !/legally sufficient|guaranteed payment|guarantee/i.test(d))
    );
    check(
      'every composed draft ends with the biller sign-off placeholders',
      all.every((d) => d.includes('[Your name], Bright Steps ABA') && d.includes('[Phone] | [Email]'))
    );
    check(
      'every composed draft carries the starting-point header facts',
      all.every((d) => d.includes('Re: Appeal of denied claim — Claim #42'))
    );
  }

  console.log(`\n[pass7] ${passed} checks passed`);
}

main();
