'use strict';

/**
 * Payer rules + filing limits (Pass 12, catalog #43 and #64).
 *
 *   GET    /api/clinics/:clinicId/payer-rules
 *   POST   /api/clinics/:clinicId/payer-rules
 *   PATCH  /api/clinics/:clinicId/payer-rules/:id
 *   DELETE /api/clinics/:clinicId/payer-rules/:id
 *   GET    /api/clinics/:clinicId/filing-limits
 *   POST   /api/clinics/:clinicId/filing-limits
 *   PATCH  /api/clinics/:clinicId/filing-limits/:id
 *   DELETE /api/clinics/:clinicId/filing-limits/:id
 *
 * Clinic-scoped (403 on any other clinic) behind the subscription gate,
 * exactly like the billing routes. Reads are open to every clinic role;
 * writes are clinic-owner only (biller and viewer get 403). Every write
 * is audited.
 *
 * NO invented payer rules: the clinic configures its own values here.
 * Zenvy ships zero payer-specific defaults — an empty rule list simply
 * means no extra scrub checks and the 365-day default filing limit.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow, asJson, isValidCptAny } = require('../util');
const { requireAuth, loadClinic, requireActiveSubscription, requireClinicOwner } = require('../middleware');
const { audit } = require('../audit');
const { RULE_TYPES, configError } = require('../payer-rules');
const { getClientIp } = require('../security');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

function cleanRule(row) {
  return { ...cleanRow(row), config: asJson(row.config, {}) };
}

function cleanLimit(row) {
  return cleanRow(row);
}

function parsePayer(value) {
  const payer = typeof value === 'string' ? value.trim() : '';
  if (!payer) throw new ApiError(400, 'Payer is required (e.g. "Aetna").');
  if (payer.length > 100) throw new ApiError(400, 'Payer name must be 100 characters or fewer.');
  return payer;
}

/** Empty / missing CPT means "applies to every CPT". Otherwise ABA-only. */
function parseCptCode(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const cpt = String(value).trim();
  if (!isValidCptAny(cpt)) throw new ApiError(400, `CPT ${cpt} is not a valid ABA code (97151–97158, or a 2027 code: 97148, 97149, 97159, 97160, 97173, 97180).`);
  return cpt;
}

function parseConfig(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'Config must be an object (e.g. {"modifier": "59"}).');
  }
  return value;
}

function isDuplicateRuleError(err) {
  return err && err.code === '23505';
}

/** One rule per (clinic, payer, CPT-or-all, rule type) — checked here as
 * well as by the DB unique constraint, because Postgres treats two NULL
 * CPTs as distinct and would otherwise allow a duplicate "all CPTs" rule. */
async function ruleExists(clinicId, payer, cptCode, ruleType, excludeId) {
  const params = [clinicId, payer, ruleType, cptCode];
  let sql = `SELECT id FROM payer_rules
    WHERE clinic_id = $1 AND LOWER(payer) = LOWER($2) AND rule_type = $3
      AND (cpt_code = $4 OR (cpt_code IS NULL AND $4 IS NULL))`;
  if (excludeId !== undefined) {
    params.push(excludeId);
    sql += ` AND id <> $${params.length}`;
  }
  const { rows } = await query(sql, params);
  return rows.length > 0;
}

async function limitExists(clinicId, payer, excludeId) {
  const params = [clinicId, payer];
  let sql = 'SELECT id FROM payer_filing_limits WHERE clinic_id = $1 AND LOWER(payer) = LOWER($2)';
  if (excludeId !== undefined) {
    params.push(excludeId);
    sql += ` AND id <> $${params.length}`;
  }
  const { rows } = await query(sql, params);
  return rows.length > 0;
}

// ------------------------------------------------------------ payer rules

router.get('/payer-rules', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT * FROM payer_rules WHERE clinic_id = $1
        ORDER BY payer ASC, cpt_code ASC NULLS LAST, rule_type ASC`,
      [req.clinic.id]
    );
    res.json({ ok: true, payerRules: rows.map(cleanRule), ruleTypes: RULE_TYPES });
  } catch (err) {
    next(err);
  }
});

router.post('/payer-rules', requireClinicOwner, async (req, res, next) => {
  try {
    const payer = parsePayer(req.body.payer);
    const ruleType = req.body.rule_type;
    if (typeof ruleType !== 'string' || !RULE_TYPES.includes(ruleType)) {
      throw new ApiError(400, `Rule type must be one of: ${RULE_TYPES.join(', ')}.`);
    }
    const cptCode = parseCptCode(req.body.cpt_code);
    const config = parseConfig(req.body.config);
    const cfgErr = configError(ruleType, config);
    if (cfgErr) throw new ApiError(400, cfgErr);
    if (await ruleExists(req.clinic.id, payer, cptCode, ruleType)) {
      throw new ApiError(400, `A ${ruleType} rule already exists for ${payer}${cptCode ? ` / CPT ${cptCode}` : ' (all CPTs)'}. Edit that rule instead.`);
    }
    let ins;
    try {
      ins = await query(
        `INSERT INTO payer_rules (clinic_id, payer, cpt_code, rule_type, config, is_active)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [req.clinic.id, payer, cptCode, ruleType, JSON.stringify(config), req.body.is_active !== false]
      );
    } catch (err) {
      if (isDuplicateRuleError(err)) throw new ApiError(400, 'That payer rule already exists — edit the existing rule instead.');
      throw err;
    }
    const rule = ins.rows[0];
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity: 'payer_rule', entityId: rule.id, action: 'create', detail: { payer, cpt_code: cptCode, rule_type: ruleType } });
    res.status(201).json({ ok: true, payerRule: cleanRule(rule) });
  } catch (err) {
    next(err);
  }
});

router.patch('/payer-rules/:id', requireClinicOwner, async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM payer_rules WHERE id = $1 AND clinic_id = $2', [req.params.id, req.clinic.id]);
    if (rows.length === 0) throw new ApiError(404, 'Payer rule not found.');
    const existing = rows[0];
    // Merge body over the stored row, then validate the merged result.
    const payer = req.body.payer !== undefined ? parsePayer(req.body.payer) : existing.payer;
    const ruleType = req.body.rule_type !== undefined ? req.body.rule_type : existing.rule_type;
    if (typeof ruleType !== 'string' || !RULE_TYPES.includes(ruleType)) {
      throw new ApiError(400, `Rule type must be one of: ${RULE_TYPES.join(', ')}.`);
    }
    const cptCode = req.body.cpt_code !== undefined ? parseCptCode(req.body.cpt_code) : existing.cpt_code;
    const config = req.body.config !== undefined ? parseConfig(req.body.config) : asJson(existing.config, {});
    const cfgErr = configError(ruleType, config);
    if (cfgErr) throw new ApiError(400, cfgErr);
    let isActive = existing.is_active;
    if (req.body.is_active !== undefined) {
      if (typeof req.body.is_active !== 'boolean') throw new ApiError(400, 'is_active must be true or false.');
      isActive = req.body.is_active;
    }
    if (await ruleExists(req.clinic.id, payer, cptCode, ruleType, existing.id)) {
      throw new ApiError(400, `A ${ruleType} rule already exists for ${payer}${cptCode ? ` / CPT ${cptCode}` : ' (all CPTs)'}.`);
    }
    let updated;
    try {
      updated = await query(
        `UPDATE payer_rules SET payer = $1, cpt_code = $2, rule_type = $3, config = $4, is_active = $5
          WHERE id = $6 RETURNING *`,
        [payer, cptCode, ruleType, JSON.stringify(config), isActive, existing.id]
      );
    } catch (err) {
      if (isDuplicateRuleError(err)) throw new ApiError(400, 'That payer rule already exists — edit the existing rule instead.');
      throw err;
    }
    const rule = updated.rows[0];
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity: 'payer_rule', entityId: rule.id, action: 'update', detail: { payer, cpt_code: cptCode, rule_type: ruleType, changed: Object.keys(req.body) } });
    res.json({ ok: true, payerRule: cleanRule(rule) });
  } catch (err) {
    next(err);
  }
});

router.delete('/payer-rules/:id', requireClinicOwner, async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM payer_rules WHERE id = $1 AND clinic_id = $2', [req.params.id, req.clinic.id]);
    if (rows.length === 0) throw new ApiError(404, 'Payer rule not found.');
    const rule = rows[0];
    await query('DELETE FROM payer_rules WHERE id = $1', [rule.id]);
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity: 'payer_rule', entityId: rule.id, action: 'delete', detail: { payer: rule.payer, cpt_code: rule.cpt_code, rule_type: rule.rule_type } });
    res.json({ ok: true, deleted: true });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------- filing limits

router.get('/filing-limits', async (req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT * FROM payer_filing_limits WHERE clinic_id = $1 ORDER BY payer ASC',
      [req.clinic.id]
    );
    res.json({ ok: true, filingLimits: rows.map(cleanLimit), defaultLimitDays: 365 });
  } catch (err) {
    next(err);
  }
});

function parseLimitDays(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new ApiError(400, 'limit_days must be a whole number of days, 1 or more (e.g. 90, 180 or 365).');
  }
  return n;
}

router.post('/filing-limits', requireClinicOwner, async (req, res, next) => {
  try {
    const payer = parsePayer(req.body.payer);
    const limitDays = parseLimitDays(req.body.limit_days);
    if (await limitExists(req.clinic.id, payer)) {
      throw new ApiError(400, `A filing limit already exists for ${payer} — edit that limit instead.`);
    }
    let ins;
    try {
      ins = await query(
        `INSERT INTO payer_filing_limits (clinic_id, payer, limit_days)
         VALUES ($1, $2, $3) RETURNING *`,
        [req.clinic.id, payer, limitDays]
      );
    } catch (err) {
      if (isDuplicateRuleError(err)) throw new ApiError(400, `A filing limit already exists for ${payer} — edit that limit instead.`);
      throw err;
    }
    const limit = ins.rows[0];
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity: 'payer_filing_limit', entityId: limit.id, action: 'create', detail: { payer, limit_days: limitDays } });
    res.status(201).json({ ok: true, filingLimit: cleanLimit(limit) });
  } catch (err) {
    next(err);
  }
});

router.patch('/filing-limits/:id', requireClinicOwner, async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM payer_filing_limits WHERE id = $1 AND clinic_id = $2', [req.params.id, req.clinic.id]);
    if (rows.length === 0) throw new ApiError(404, 'Filing limit not found.');
    const existing = rows[0];
    const payer = req.body.payer !== undefined ? parsePayer(req.body.payer) : existing.payer;
    const limitDays = req.body.limit_days !== undefined ? parseLimitDays(req.body.limit_days) : existing.limit_days;
    if (await limitExists(req.clinic.id, payer, existing.id)) {
      throw new ApiError(400, `A filing limit already exists for ${payer} — edit that limit instead.`);
    }
    let updated;
    try {
      updated = await query(
        'UPDATE payer_filing_limits SET payer = $1, limit_days = $2 WHERE id = $3 RETURNING *',
        [payer, limitDays, existing.id]
      );
    } catch (err) {
      if (isDuplicateRuleError(err)) throw new ApiError(400, `A filing limit already exists for ${payer} — edit that limit instead.`);
      throw err;
    }
    const limit = updated.rows[0];
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity: 'payer_filing_limit', entityId: limit.id, action: 'update', detail: { payer, limit_days: limitDays, changed: Object.keys(req.body) } });
    res.json({ ok: true, filingLimit: cleanLimit(limit) });
  } catch (err) {
    next(err);
  }
});

router.delete('/filing-limits/:id', requireClinicOwner, async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM payer_filing_limits WHERE id = $1 AND clinic_id = $2', [req.params.id, req.clinic.id]);
    if (rows.length === 0) throw new ApiError(404, 'Filing limit not found.');
    const limit = rows[0];
    await query('DELETE FROM payer_filing_limits WHERE id = $1', [limit.id]);
    await audit(query, { ip: getClientIp(req), actor: req.user, clinicId: req.clinic.id, entity: 'payer_filing_limit', entityId: limit.id, action: 'delete', detail: { payer: limit.payer, limit_days: limit.limit_days } });
    res.json({ ok: true, deleted: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
