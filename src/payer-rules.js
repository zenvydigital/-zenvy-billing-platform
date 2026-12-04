'use strict';

/**
 * Payer-specific scrubbing rules (Pass 12, catalog #43).
 *
 * Each payer has its own CPT / modifier rules — but Zenvy ships ZERO
 * payer-specific defaults. Nothing here claims "Aetna requires modifier
 * X" or "BCBS denies 97153 without Y": the clinic configures its own
 * per-payer values in the payer_rules table, and this module only
 * provides the RULE TYPES and enforces what the clinic wrote.
 *
 * Rule types (config shape in brackets):
 *   'modifier-required' — claim must carry this modifier [{ modifier }]
 *   'units-max'         — claim units must not exceed this [{ maxUnits }]
 *   'auth-required'     — claim must have an authorization linked [{}]
 *   'cpt-allowed'       — claim CPT must be one of these [{ cptCodes: [...] }]
 *   'note'              — informational only, NEVER fails a scrub [{ text }]
 *
 * A rule applies when the payer matches (case-insensitive) and the
 * rule's cpt_code is NULL (applies to every CPT) or matches the claim's
 * CPT. Missing config values are skipped, never a crash: a rule with no
 * usable config simply does not fire.
 *
 * Returns { errors, warnings } in the same { code, severity, message }
 * shape as runScrub — 'note' rules produce warnings only.
 */

const { asJson, isValidCptAny } = require('./util');

const RULE_TYPES = ['modifier-required', 'units-max', 'auth-required', 'cpt-allowed', 'note'];

/**
 * Modifiers carried by the claim. Claims have no modifier column yet, so
 * this reads claim.modifiers when present (array or comma-separated
 * string) and treats a claim with no modifiers as carrying none — a
 * modifier-required rule then fails, honestly, until the claim carries
 * the modifier.
 */
function claimModifiers(claim) {
  const raw = claim.modifiers !== undefined ? claim.modifiers : claim.modifier;
  if (Array.isArray(raw)) return raw.map((m) => String(m).trim()).filter(Boolean);
  if (typeof raw === 'string') return raw.split(',').map((m) => m.trim()).filter(Boolean);
  return [];
}

async function runPayerRules(q, clinicId, claim, payer) {
  const errors = [];
  const warnings = [];
  if (!payer || !claim) return { errors, warnings };

  const { rows } = await q(
    `SELECT * FROM payer_rules
      WHERE clinic_id = $1 AND is_active = TRUE AND LOWER(payer) = LOWER($2)
      ORDER BY id`,
    [clinicId, payer]
  );

  for (const rule of rows) {
    // A rule with a CPT only applies to claims with that CPT.
    if (rule.cpt_code && claim.cpt_code && rule.cpt_code !== claim.cpt_code) continue;
    const config = asJson(rule.config, {});
    const cpt = claim.cpt_code || '(missing)';

    switch (rule.rule_type) {
      case 'modifier-required': {
        const modifier = typeof config.modifier === 'string' ? config.modifier.trim() : '';
        if (!modifier) break; // no usable config — skip, never crash
        if (!claimModifiers(claim).includes(modifier)) {
          errors.push({
            code: 'payer-rule-modifier-required',
            severity: 'error',
            message: `Payer ${payer} requires modifier ${modifier} on CPT ${cpt}.`,
          });
        }
        break;
      }
      case 'units-max': {
        const maxUnits = Number(config.maxUnits);
        if (!Number.isFinite(maxUnits) || maxUnits <= 0) break; // no usable config — skip
        if ((claim.units || 0) > maxUnits) {
          errors.push({
            code: 'payer-rule-units-max',
            severity: 'error',
            message: `Payer ${payer} allows at most ${maxUnits} unit(s) of CPT ${cpt} per claim — this claim has ${claim.units}.`,
          });
        }
        break;
      }
      case 'auth-required': {
        if (!claim.authorization_id) {
          errors.push({
            code: 'payer-rule-auth-required',
            severity: 'error',
            message: `Payer ${payer} requires an authorization on every claim.`,
          });
        }
        break;
      }
      case 'cpt-allowed': {
        const allowed = Array.isArray(config.cptCodes)
          ? config.cptCodes.map((c) => String(c).trim()).filter(Boolean)
          : [];
        if (allowed.length === 0) break; // no usable config — skip
        if (!allowed.includes(claim.cpt_code)) {
          errors.push({
            code: 'payer-rule-cpt-allowed',
            severity: 'error',
            message: `Payer ${payer} does not allow CPT ${cpt} — allowed codes: ${allowed.join(', ')}.`,
          });
        }
        break;
      }
      case 'note': {
        // Informational only — a warning, never a scrub failure.
        const text = typeof config.text === 'string' ? config.text.trim() : '';
        if (!text) break; // a note with no text says nothing — skip
        warnings.push({
          code: 'payer-rule-note',
          severity: 'warning',
          message: `Payer ${payer}: ${text}`,
        });
        break;
      }
      default:
        break; // unknown type (cannot happen — CHECK constraint) — skip
    }
  }

  return { errors, warnings };
}

/**
 * Validate a rule's config for its type. Returns a plain-language error
 * string, or null when the config is usable. Used by the CRUD routes so
 * a clinic gets a clear message at save time; runPayerRules above still
 * skips unusable configs defensively at scrub time.
 */
function configError(ruleType, config) {
  const cfg = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  switch (ruleType) {
    case 'modifier-required':
      if (typeof cfg.modifier !== 'string' || !cfg.modifier.trim()) {
        return 'A modifier-required rule needs a modifier (e.g. "59").';
      }
      return null;
    case 'units-max': {
      const maxUnits = Number(cfg.maxUnits);
      if (!Number.isInteger(maxUnits) || maxUnits < 1) {
        return 'A units-max rule needs maxUnits — a whole number of 1 or more.';
      }
      return null;
    }
    case 'auth-required':
      return null;
    case 'cpt-allowed': {
      const codes = Array.isArray(cfg.cptCodes) ? cfg.cptCodes : [];
      if (codes.length === 0) return 'A cpt-allowed rule needs at least one CPT code.';
      for (const c of codes) {
        if (!isValidCptAny(String(c))) return `CPT ${c} is not a valid ABA code (97151–97158, or a 2027 code: 97148, 97149, 97159, 97160, 97173, 97180).`;
      }
      return null;
    }
    case 'note':
      if (typeof cfg.text !== 'string' || !cfg.text.trim()) {
        return 'A note rule needs some text to show the biller.';
      }
      return null;
    default:
      return `Unknown rule type "${ruleType}".`;
  }
}

module.exports = { RULE_TYPES, runPayerRules, configError, claimModifiers };
