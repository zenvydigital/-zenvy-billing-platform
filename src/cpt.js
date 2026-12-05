'use strict';

/**
 * ABA CPT Modifier Engine (Pass 20).
 *
 * The single source of truth for ABA codes is the `cpt_codes` /
 * `cpt_modifiers` tables (db/migrations/031_aba_features.sql). This
 * module mirrors them as static data so the engine (and the
 * reference endpoint) never dies when the tables are empty — e.g.
 * before migration 031 has run on a database. The static data and
 * the seeded rows are the same values; if they ever drift, the DB
 * wins (loadCptCodes / loadModifiers read the tables first).
 *
 * Rules (standard ABA rendering rules — the same rules the
 * Timesheet Converter already enforces in src/timesheet.js
 * roleFitsCpt, extended here to all 8 codes):
 *   - 97151 / 97152 (assessment): BCBA or BCaBA.
 *   - 97153 / 97154 (direct / group treatment by protocol):
 *     RBT, BCBA or BCaBA — but an RBT (or BCaBA) rendering them
 *     needs BCBA supervision recorded on the session, meeting the
 *     5% BCBA supervision standard.
 *   - 97155 (protocol modification): BCBA ONLY. An RBT may not bill
 *     it — this is stricter than the converter's older looser rule
 *     (which also allowed a BCaBA); the scrubber enforces BCBA-only
 *     at claim time and says so in plain language, so a BCaBA
 *     97155 session fails the scrub instead of slipping through.
 *   - 97156 (family guidance): RBT, BCBA or BCaBA.
 *   - 97157 (multiple-family guidance): BCBA or BCaBA.
 *   - 97158 (group treatment with protocol modification): BCBA ONLY.
 *
 * Modifiers (standard meanings; nothing invented):
 *   HN — bachelor's degree level (RBT / BCaBA)
 *   HO — master's degree level (BCBA)
 *   U7 — Medicaid (Medicaid payers)
 * Telehealth 95 and doctoral HP are handled by the Timesheet
 * Converter (src/timesheet.js modifierFor), not here.
 */

const CPT_CODES = {
  '97151': {
    code: '97151',
    description: 'Behavior identification assessment, face-to-face with patient and/or guardian(s), each 15 minutes',
    category: 'assessment',
    billable_by: 'BCBA/BCaBA',
    requires_supervision: false,
    supervision_note: null,
    default_modifiers: 'HO',
  },
  '97152': {
    code: '97152',
    description: 'Behavior identification-supporting assessment, each 15 minutes (add-on to 97151)',
    category: 'assessment',
    billable_by: 'BCBA/BCaBA',
    requires_supervision: false,
    supervision_note: null,
    default_modifiers: 'HO',
  },
  '97153': {
    code: '97153',
    description: 'Adaptive behavior treatment by protocol, administered by technician, face-to-face with one patient, each 15 minutes',
    category: 'treatment',
    billable_by: 'RBT/BCBA/BCaBA',
    requires_supervision: true,
    supervision_note: 'Rendered by an RBT under BCBA supervision — record the supervising BCBA on the session; supervision must meet the 5% BCBA supervision standard.',
    default_modifiers: 'HN',
  },
  '97154': {
    code: '97154',
    description: 'Group adaptive behavior treatment by protocol, administered by technician, face-to-face with two or more patients, each 15 minutes',
    category: 'treatment',
    billable_by: 'RBT/BCBA/BCaBA',
    requires_supervision: true,
    supervision_note: 'Rendered by an RBT under BCBA supervision — record the supervising BCBA on the session; supervision must meet the 5% BCBA supervision standard.',
    default_modifiers: 'HN',
  },
  '97155': {
    code: '97155',
    description: 'Adaptive behavior treatment with protocol modification, administered by physician or other qualified health care professional, face-to-face with one patient, each 15 minutes',
    category: 'treatment',
    billable_by: 'BCBA',
    requires_supervision: false,
    supervision_note: null,
    default_modifiers: 'HO',
  },
  '97156': {
    code: '97156',
    description: 'Family adaptive behavior treatment guidance, administered by physician or other qualified health care professional, face-to-face with guardian(s)/caregiver(s), each 15 minutes',
    category: 'family-guidance',
    billable_by: 'RBT/BCBA/BCaBA',
    requires_supervision: false,
    supervision_note: null,
    default_modifiers: 'HO',
  },
  '97157': {
    code: '97157',
    description: 'Multiple-family group adaptive behavior treatment guidance, administered by physician or other qualified health care professional, face-to-face with multiple sets of guardians/caregivers, each 15 minutes',
    category: 'family-guidance',
    billable_by: 'BCBA/BCaBA',
    requires_supervision: false,
    supervision_note: null,
    default_modifiers: 'HO',
  },
  '97158': {
    code: '97158',
    description: 'Group adaptive behavior treatment with protocol modification, administered by physician or other qualified health care professional, face-to-face with multiple patients, each 15 minutes',
    category: 'treatment',
    billable_by: 'BCBA',
    requires_supervision: false,
    supervision_note: null,
    default_modifiers: 'HO',
  },
};

const MODIFIERS = {
  HN: { code: 'HN', description: "Bachelor's degree level — rendering provider holds a bachelor's degree", applies_to: 'RBT, BCaBA' },
  HO: { code: 'HO', description: "Master's degree level — rendering provider holds a master's degree", applies_to: 'BCBA' },
  U7: { code: 'U7', description: 'Medicaid', applies_to: 'Medicaid payers' },
};

/** The 5% BCBA supervision standard (named constant, not a magic number). */
const SUPERVISION_MIN_PERCENT = 5;

const ROLES = ['RBT', 'BCaBA', 'BCBA'];

/** Static lookup — the seeded table rows, by code. */
function getCpt(code) {
  if (!code) return null;
  return CPT_CODES[String(code).trim()] || null;
}

/** All 8 codes, in code order. */
function allCpts() {
  return Object.keys(CPT_CODES).sort().map((c) => CPT_CODES[c]);
}

/** All 3 modifiers, in code order. */
function allModifiers() {
  return Object.keys(MODIFIERS).sort().map((c) => MODIFIERS[c]);
}

/**
 * Whether a role may render (bill) a CPT.
 * Returns { allowed, message } — message is null when allowed, and a
 * plain-language reason when not. An unknown code or role is never
 * allowed (fail closed — the scrubber blocks it instead of guessing).
 */
function validateCptForRole(code, role) {
  const cpt = getCpt(code);
  if (!cpt) {
    return { allowed: false, message: `CPT ${code || '(missing)'} is not a valid ABA code (97151–97158).` };
  }
  if (!role || !ROLES.includes(role)) {
    return { allowed: false, message: `No rendering role is recorded for CPT ${cpt.code} — record whether a BCBA, BCaBA or RBT delivered the session.` };
  }
  const allowedRoles = cpt.billable_by.split('/').map((s) => s.trim());
  if (!allowedRoles.includes(role)) {
    return {
      allowed: false,
      message: `CPT ${cpt.code} may only be billed by ${cpt.billable_by} — an ${role} may not bill it alone.`,
    };
  }
  return { allowed: true, message: null };
}

/**
 * BCBA supervision check for a code that requires it (97153 / 97154).
 * supervisionPercent is the RBT's BCBA supervision percentage for the
 * period (null/undefined = not recorded). Returns
 * { ok, reason, message } — reason is 'ok' | 'missing' | 'below-standard'
 * | 'not-required'. A code that does not require supervision is always ok.
 */
function validateSupervision(code, supervisionPercent) {
  const cpt = getCpt(code);
  if (!cpt) {
    return { ok: false, reason: 'unknown-code', message: `CPT ${code || '(missing)'} is not a valid ABA code (97151–97158).` };
  }
  if (!cpt.requires_supervision) return { ok: true, reason: 'not-required', message: null };
  if (supervisionPercent === null || supervisionPercent === undefined || supervisionPercent === '') {
    return {
      ok: false,
      reason: 'missing',
      message: `CPT ${cpt.code} requires BCBA supervision — no supervision is recorded for this session. Record the supervising BCBA before submitting.`,
    };
  }
  const pct = Number(supervisionPercent);
  if (!Number.isFinite(pct) || pct < 0) {
    return { ok: false, reason: 'missing', message: `CPT ${cpt.code} requires BCBA supervision — the recorded supervision value is not valid.` };
  }
  if (pct < SUPERVISION_MIN_PERCENT) {
    return {
      ok: false,
      reason: 'below-standard',
      message: `CPT ${cpt.code} requires BCBA supervision at the ${SUPERVISION_MIN_PERCENT}% standard — the recorded supervision is ${pct}%, below the standard.`,
    };
  }
  return { ok: true, reason: 'ok', message: null };
}

/**
 * Modifiers for a code + payer type + rendering role.
 * payerType: 'medicaid' | 'commercial' (anything else is treated as
 * commercial). role is optional — without it only the payer modifier
 * (U7 for Medicaid) can be suggested; the degree modifier (HN/HO)
 * needs the renderer's role. Never invents a modifier: an unknown
 * code returns [].
 */
function suggestModifiers(code, payerType, role) {
  const cpt = getCpt(code);
  if (!cpt) return [];
  const mods = [];
  if (role === 'BCBA') mods.push('HO');
  else if (role === 'RBT' || role === 'BCaBA') mods.push('HN');
  if (String(payerType || '').trim().toLowerCase() === 'medicaid') mods.push('U7');
  return [...new Set(mods)];
}

/**
 * Read the reference tables (DB wins over the static mirror).
 * Falls back to the static data when the tables are empty or
 * missing (e.g. migration 031 not yet run) — the endpoint never
 * 500s on a missing table.
 */
async function loadCptCodes(q) {
  try {
    const { rows } = await q('SELECT * FROM cpt_codes ORDER BY code ASC');
    if (rows.length > 0) {
      return rows.map((r) => ({
        code: r.code,
        description: r.description,
        category: r.category,
        billable_by: r.billable_by,
        requires_supervision: Boolean(r.requires_supervision),
        supervision_note: r.supervision_note || null,
        default_modifiers: r.default_modifiers || null,
      }));
    }
  } catch (err) {
    // Missing table (migration not run yet) — static fallback below.
  }
  return allCpts();
}

async function loadModifiers(q) {
  try {
    const { rows } = await q('SELECT * FROM cpt_modifiers ORDER BY code ASC');
    if (rows.length > 0) {
      return rows.map((r) => ({ code: r.code, description: r.description, applies_to: r.applies_to }));
    }
  } catch (err) {
    // Missing table — static fallback below.
  }
  return allModifiers();
}

module.exports = {
  CPT_CODES,
  MODIFIERS,
  ROLES,
  SUPERVISION_MIN_PERCENT,
  getCpt,
  allCpts,
  allModifiers,
  validateCptForRole,
  validateSupervision,
  suggestModifiers,
  loadCptCodes,
  loadModifiers,
};
