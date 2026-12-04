'use strict';

/**
 * Pass 12 verification test — payer-specific scrubbing rules (#43) +
 * filing-limit CRUD (#64, limits side only).
 *
 * Runs the real Express routes over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real data. The test mounts only
 * the routers it needs (auth, clinics, billing, payer-rules,
 * timely-filing) in its own app instance — it does not rely on
 * src/app.js mounting.
 *
 * Covers:
 *   - payer-rules CRUD: create / list / patch / delete; duplicate rule
 *     (same payer + CPT + type) is 400; bad rule_type is 400; bad
 *     config per type is 400 (modifier-required without a modifier,
 *     units-max without maxUnits, cpt-allowed without codes, note
 *     without text); PATCH replaces config; invalid CPT is 400.
 *   - filing-limits CRUD: create / list / patch / delete; duplicate
 *     payer is 400; limit_days 0 / non-integer is 400.
 *   - writes are clinic-owner only: biller and viewer get 403.
 *   - clinic scoping: another clinic's owner gets 403 on every
 *     payer-rules / filing-limits route; unauthenticated gets 401.
 *   - scrub integration (via the real billing scrub route):
 *       modifier-required .. clinic-configured rule fails the scrub
 *                          with code 'payer-rule-modifier-required'
 *                          naming the payer and the modifier; the
 *                          claim stays a draft.
 *       units-max ......... claim over the limit fails with
 *                          'payer-rule-units-max'.
 *       cpt-allowed ....... claim CPT outside the list fails with
 *                          'payer-rule-cpt-allowed'.
 *       auth-required ..... claim with no authorization fails with
 *                          'payer-rule-auth-required' (alongside the
 *                          base 'auth-missing' error).
 *       note .............. warning only: scrub still passes, the
 *                          draft becomes 'ready', and the warning
 *                          carries code 'payer-rule-note'.
 *       CPT-scoped rule ... a rule for CPT 97155 does not fire on a
 *                          97153 claim; a rule with no CPT fires on
 *                          every CPT.
 *       inactive rule ..... is_active FALSE never fires.
 *   - audit rows are written for payer_rule and payer_filing_limit
 *     creates.
 *
 * Run with: node test/pass12-payer-rules.test.js
 */

process.env.JWT_SECRET = 'test-jwt-secret-for-pass12-payer-rules';
process.env.NODE_ENV = 'test';
delete process.env.GEMINI_API_KEY;

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const express = require('express');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

async function main() {
  const db = newDb();
  db.public.registerFunction({
    name: 'char_length', args: ['text'], returns: 'int',
    implementation: (s) => (s === null || s === undefined ? null : [...s].length),
  });
  db.public.registerFunction({
    name: 'length', args: ['text'], returns: 'int',
    implementation: (s) => (s === null || s === undefined ? null : [...s].length),
  });
  const { Pool } = db.adapters.createPg();
  const memPool = new Pool();
  const dbMod = require('../src/db');
  dbMod.setPool(memPool);
  const { migrate } = require('../src/migrate');
  await migrate();
  console.log('[test] migrations applied to in-memory DB');

  // --- test app: only the routers this pass needs ----------------------
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.get('/health', async (req, res) => res.json({ ok: true, db: 'up' }));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use('/api/clinics/:clinicId', require('../src/routes/billing'));
  app.use('/api/clinics/:clinicId', require('../src/routes/payer-rules'));
  app.use('/api/clinics/:clinicId', require('../src/routes/timely-filing'));
  app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Unknown API route.' }));
  app.use((err, req, res, next) => {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    if (err && err.code === '23505') return res.status(400).json({ ok: false, error: 'That record already exists — check for a duplicate and try again.' });
    if (err && err.code === '23503') return res.status(409).json({ ok: false, error: 'That record is still linked to other records — remove the links first.' });
    console.error('[error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server — please try again.' });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  let cookie = '';
  async function req(method, path, body, useCookie) {
    const headers = { 'Content-Type': 'application/json' };
    const c = useCookie !== undefined ? useCookie : cookie;
    if (c) headers.Cookie = c;
    const r = await fetch(base + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  const d = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;

  // --- bootstrap ------------------------------------------------------
  let r = await req('GET', '/health');
  check('health answers, db up', r.status === 200 && r.json.ok && r.json.db === 'up');

  r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('owner login works', r.status === 200 && !!cookie);
  const ownerCookie = cookie;

  r = await req('POST', '/api/clinics', { name: 'Payer Rules Clinic A', city: 'Columbus', state: 'OH' }, ownerCookie);
  check('clinic A created', r.status === 201);
  const clinicA = r.json.clinic.id;
  r = await req('POST', '/api/clinics', { name: 'Payer Rules Clinic B', city: 'Austin', state: 'TX' }, ownerCookie);
  check('clinic B created', r.status === 201);
  const clinicB = r.json.clinic.id;
  await memPool.query("UPDATE clinics SET subscription_status = 'active' WHERE id IN ($1, $2)", [clinicA, clinicB]);

  const hash = await bcrypt.hash('password123', 10);
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic B Owner', 'b-owner@example.com', $2, 'owner', TRUE)",
    [clinicB, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic A Biller', 'a-biller@example.com', $2, 'biller', TRUE)",
    [clinicA, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic A Viewer', 'a-viewer@example.com', $2, 'viewer', TRUE)",
    [clinicA, hash]
  );
  r = await req('POST', '/api/auth/login', { email: 'b-owner@example.com', password: 'password123' });
  check('clinic B owner login works', r.status === 200 && !!r.setCookie);
  const bCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'a-biller@example.com', password: 'password123' });
  check('clinic A biller login works', r.status === 200 && !!r.setCookie);
  const billerCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'a-viewer@example.com', password: 'password123' });
  check('clinic A viewer login works', r.status === 200 && !!r.setCookie);
  const viewerCookie = r.setCookie;

  // --- seed clinic A: patient + auth + verification + draft claim -----
  const [patLM] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'L.M.', 'Aetna', 'active') RETURNING *", [clinicA]);
  const [authLM] = await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes, total_units, units_used, start_date, end_date, status)
     VALUES ($1, $2, 'AUTH-LM-1', 'Aetna', '97153,97155', 40, 0, $3, $4, 'active') RETURNING *`,
    [clinicA, patLM.id, d(-30), d(60)]);
  await q(
    "INSERT INTO verifications (clinic_id, patient_id, payer, status) VALUES ($1, $2, 'Aetna', 'eligible')",
    [clinicA, patLM.id]);
  const [claim1] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 4, 400, 'draft') RETURNING *`,
    [clinicA, patLM.id, authLM.id, d(-5)]);

  // --- auth + scoping ---------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/payer-rules`, undefined, '');
  check('payer-rules without a session is 401', r.status === 401);
  r = await req('GET', `/api/clinics/${clinicA}/payer-rules`, undefined, bCookie);
  check('clinic B owner gets 403 on clinic A payer-rules', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicA}/filing-limits`, undefined, bCookie);
  check('clinic B owner gets 403 on clinic A filing-limits', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'note', config: { text: 'x' } }, bCookie);
  check('clinic B owner gets 403 creating a rule in clinic A', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicA}/payer-rules`, undefined, ownerCookie);
  check('owner lists empty payer-rules', r.status === 200 && r.json.ok === true && r.json.payerRules.length === 0);
  check('rule-types list is the five supported types, nothing payer-specific',
    Array.isArray(r.json.ruleTypes) && r.json.ruleTypes.length === 5
    && r.json.ruleTypes.includes('modifier-required') && r.json.ruleTypes.includes('note'));

  // --- payer-rules validation -------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'aetna-special', config: {} }, ownerCookie);
  check('unknown rule_type is 400', r.status === 400 && /Rule type must be/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: '', rule_type: 'note', config: { text: 'x' } }, ownerCookie);
  check('missing payer is 400', r.status === 400 && /Payer is required/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'modifier-required', cpt_code: '97153', config: {} }, ownerCookie);
  check('modifier-required without a modifier is 400', r.status === 400 && /needs a modifier/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'units-max', cpt_code: '97153', config: {} }, ownerCookie);
  check('units-max without maxUnits is 400', r.status === 400 && /needs maxUnits/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'cpt-allowed', config: { cptCodes: [] } }, ownerCookie);
  check('cpt-allowed without codes is 400', r.status === 400 && /at least one CPT/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'note', config: {} }, ownerCookie);
  check('note without text is 400', r.status === 400 && /needs some text/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'note', cpt_code: '99999', config: { text: 'x' } }, ownerCookie);
  check('invalid CPT on a rule is 400', r.status === 400 && /not a valid ABA code/.test(r.json.error || ''));

  // --- payer-rules CRUD ---------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'modifier-required', cpt_code: '97153', config: { modifier: '59' } }, ownerCookie);
  check('create modifier-required rule (201)', r.status === 201 && r.json.payerRule && r.json.payerRule.id);
  const modRuleId = r.json.payerRule.id;
  check('created rule echoes payer, CPT, type and config',
    r.json.payerRule.payer === 'Aetna' && r.json.payerRule.cpt_code === '97153'
    && r.json.payerRule.rule_type === 'modifier-required' && r.json.payerRule.config.modifier === '59');
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'modifier-required', cpt_code: '97153', config: { modifier: '25' } }, ownerCookie);
  check('duplicate rule (same payer + CPT + type) is 400', r.status === 400 && /already exists/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'note', config: { text: 'Aetna wants the auth number on the claim.' } }, ownerCookie);
  check('create note rule with no CPT (applies to all CPTs)', r.status === 201 && r.json.payerRule.cpt_code === null);
  const noteRuleId = r.json.payerRule.id;
  r = await req('GET', `/api/clinics/${clinicA}/payer-rules`, undefined, ownerCookie);
  check('list shows both rules', r.status === 200 && r.json.payerRules.length === 2);
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'note', config: { text: 'x' } }, billerCookie);
  check('biller gets 403 creating a rule (owner only)', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'note', config: { text: 'x' } }, viewerCookie);
  check('viewer gets 403 creating a rule (owner only)', r.status === 403);
  r = await req('PATCH', `/api/clinics/${clinicA}/payer-rules/${modRuleId}`, { config: { modifier: '25' } }, ownerCookie);
  check('PATCH replaces the rule config', r.status === 200 && r.json.payerRule.config.modifier === '25');
  r = await req('PATCH', `/api/clinics/${clinicA}/payer-rules/${modRuleId}`, { config: { modifier: '25' } }, billerCookie);
  check('biller gets 403 patching a rule', r.status === 403);
  r = await req('PATCH', `/api/clinics/${clinicA}/payer-rules/99999`, { config: { modifier: '25' } }, ownerCookie);
  check('PATCH on a missing rule is 404', r.status === 404);
  r = await req('DELETE', `/api/clinics/${clinicA}/payer-rules/${noteRuleId}`, undefined, viewerCookie);
  check('viewer gets 403 deleting a rule', r.status === 403);
  r = await req('DELETE', `/api/clinics/${clinicA}/payer-rules/${noteRuleId}`, undefined, ownerCookie);
  check('owner deletes the note rule', r.status === 200 && r.json.deleted === true);
  r = await req('GET', `/api/clinics/${clinicA}/payer-rules`, undefined, ownerCookie);
  check('list shows one rule after delete', r.json.payerRules.length === 1);

  // --- scrub: modifier-required fails --------------------------------------
  // Rule now: Aetna / 97153 / modifier-required { modifier: '25' }.
  r = await req('POST', `/api/clinics/${clinicA}/claims/${claim1.id}/scrub`, {}, ownerCookie);
  check('scrub fails when the payer-required modifier is missing',
    r.status === 200 && r.json.scrub && r.json.scrub.passed === false);
  const modErr = (r.json.scrub.errors || []).find((e) => e.code === 'payer-rule-modifier-required');
  check('modifier error names the payer and the modifier',
    !!modErr && modErr.severity === 'error' && /Aetna/.test(modErr.message) && /25/.test(modErr.message));
  check('failed scrub leaves the claim a draft',
    (await q("SELECT status, scrub_status FROM claims WHERE id = $1", [claim1.id]))[0].status === 'draft');

  // --- scrub: CPT-scoped rule does not fire on another CPT ------------------
  r = await req('PATCH', `/api/clinics/${clinicA}/payer-rules/${modRuleId}`, { cpt_code: '97155' }, ownerCookie);
  check('rule moved to CPT 97155', r.status === 200 && r.json.payerRule.cpt_code === '97155');
  r = await req('POST', `/api/clinics/${clinicA}/claims/${claim1.id}/scrub`, {}, ownerCookie);
  check('97155-only rule does not fire on a 97153 claim (scrub passes)',
    r.status === 200 && r.json.scrub.passed === true
    && !(r.json.scrub.errors || []).some((e) => e.code === 'payer-rule-modifier-required'));
  check('passing scrub moves the draft to ready',
    (await q("SELECT status FROM claims WHERE id = $1", [claim1.id]))[0].status === 'ready');
  // Back to draft for the next checks, rule back to 97153 but inactive.
  await memPool.query("UPDATE claims SET status = 'draft' WHERE id = $1", [claim1.id]);
  await req('PATCH', `/api/clinics/${clinicA}/payer-rules/${modRuleId}`, { cpt_code: '97153', is_active: false }, ownerCookie);
  r = await req('POST', `/api/clinics/${clinicA}/claims/${claim1.id}/scrub`, {}, ownerCookie);
  check('inactive rule never fires (scrub passes)', r.status === 200 && r.json.scrub.passed === true);
  await memPool.query("UPDATE claims SET status = 'draft' WHERE id = $1", [claim1.id]);

  // --- scrub: units-max + cpt-allowed ----------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'units-max', cpt_code: '97153', config: { maxUnits: 2 } }, ownerCookie);
  check('create units-max rule (max 2)', r.status === 201);
  const unitsRuleId = r.json.payerRule.id;
  r = await req('POST', `/api/clinics/${clinicA}/claims/${claim1.id}/scrub`, {}, ownerCookie);
  const unitsErr = (r.json.scrub.errors || []).find((e) => e.code === 'payer-rule-units-max');
  check('4 units over a max-2 rule fails the scrub',
    r.json.scrub.passed === false && !!unitsErr && /at most 2/.test(unitsErr.message) && /4/.test(unitsErr.message));
  await req('DELETE', `/api/clinics/${clinicA}/payer-rules/${unitsRuleId}`, undefined, ownerCookie);
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'cpt-allowed', config: { cptCodes: ['97155'] } }, ownerCookie);
  check('create cpt-allowed rule (97155 only)', r.status === 201);
  const cptRuleId = r.json.payerRule.id;
  r = await req('POST', `/api/clinics/${clinicA}/claims/${claim1.id}/scrub`, {}, ownerCookie);
  const cptErr = (r.json.scrub.errors || []).find((e) => e.code === 'payer-rule-cpt-allowed');
  check('97153 claim fails a 97155-only cpt-allowed rule',
    r.json.scrub.passed === false && !!cptErr && /does not allow CPT 97153/.test(cptErr.message));
  await req('DELETE', `/api/clinics/${clinicA}/payer-rules/${cptRuleId}`, undefined, ownerCookie);

  // --- scrub: auth-required ---------------------------------------------------
  const [claimNoAuth] = await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, status)
     VALUES ($1, $2, $3, '97153', 2, 200, 'draft') RETURNING *`,
    [clinicA, patLM.id, d(-4)]);
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'auth-required', config: {} }, ownerCookie);
  check('create auth-required rule', r.status === 201);
  const authRuleId = r.json.payerRule.id;
  r = await req('POST', `/api/clinics/${clinicA}/claims/${claimNoAuth.id}/scrub`, {}, ownerCookie);
  const authErr = (r.json.scrub.errors || []).find((e) => e.code === 'payer-rule-auth-required');
  check('claim with no authorization fails the auth-required rule',
    r.json.scrub.passed === false && !!authErr && /requires an authorization/.test(authErr.message));
  check('base auth-missing error still present alongside the payer rule',
    (r.json.scrub.errors || []).some((e) => e.code === 'auth-missing'));
  await req('DELETE', `/api/clinics/${clinicA}/payer-rules/${authRuleId}`, undefined, ownerCookie);
  await req('DELETE', `/api/clinics/${clinicA}/payer-rules/${modRuleId}`, undefined, ownerCookie);

  // --- scrub: note only warns ---------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/payer-rules`, { payer: 'Aetna', rule_type: 'note', config: { text: 'Aetna wants the auth number on the claim.' } }, ownerCookie);
  check('create note rule again', r.status === 201);
  const note2Id = r.json.payerRule.id;
  await memPool.query("UPDATE claims SET status = 'draft' WHERE id = $1", [claim1.id]);
  r = await req('POST', `/api/clinics/${clinicA}/claims/${claim1.id}/scrub`, {}, ownerCookie);
  const noteWarn = (r.json.scrub.errors || []).find((e) => e.code === 'payer-rule-note');
  check('note rule produces a warning, never a failure (scrub passes)',
    r.status === 200 && r.json.scrub.passed === true && !!noteWarn && noteWarn.severity === 'warning'
    && /Aetna wants the auth number/.test(noteWarn.message));
  check('note-only scrub still moves the draft to ready',
    (await q("SELECT status FROM claims WHERE id = $1", [claim1.id]))[0].status === 'ready');
  await req('DELETE', `/api/clinics/${clinicA}/payer-rules/${note2Id}`, undefined, ownerCookie);

  // --- filing-limits CRUD ---------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/filing-limits`, undefined, ownerCookie);
  check('owner lists empty filing-limits (default 365 disclosed)',
    r.status === 200 && r.json.filingLimits.length === 0 && r.json.defaultLimitDays === 365);
  r = await req('POST', `/api/clinics/${clinicA}/filing-limits`, { payer: 'Aetna', limit_days: 0 }, ownerCookie);
  check('limit_days 0 is 400', r.status === 400 && /whole number of days/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/filing-limits`, { payer: 'Aetna', limit_days: 90.5 }, ownerCookie);
  check('non-integer limit_days is 400', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicA}/filing-limits`, { payer: 'Aetna', limit_days: 90 }, ownerCookie);
  check('create filing limit Aetna 90 days', r.status === 201 && r.json.filingLimit.limit_days === 90);
  const limitId = r.json.filingLimit.id;
  r = await req('POST', `/api/clinics/${clinicA}/filing-limits`, { payer: 'aetna', limit_days: 180 }, ownerCookie);
  check('duplicate filing limit (case-insensitive payer) is 400', r.status === 400 && /already exists/.test(r.json.error || ''));
  r = await req('PATCH', `/api/clinics/${clinicA}/filing-limits/${limitId}`, { limit_days: 180 }, ownerCookie);
  check('PATCH filing limit to 180 days', r.status === 200 && r.json.filingLimit.limit_days === 180);
  r = await req('PATCH', `/api/clinics/${clinicA}/filing-limits/${limitId}`, { limit_days: 180 }, billerCookie);
  check('biller gets 403 patching a filing limit', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicA}/filing-limits`, undefined, ownerCookie);
  check('list shows the one limit', r.json.filingLimits.length === 1 && r.json.filingLimits[0].payer === 'Aetna');
  r = await req('DELETE', `/api/clinics/${clinicA}/filing-limits/${limitId}`, undefined, ownerCookie);
  check('owner deletes the filing limit', r.status === 200 && r.json.deleted === true);
  r = await req('GET', `/api/clinics/${clinicA}/filing-limits`, undefined, ownerCookie);
  check('filing-limits empty after delete', r.json.filingLimits.length === 0);

  // --- audit rows ------------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/audit?limit=500`, undefined, ownerCookie);
  check('audit has payer_rule create rows',
    r.status === 200 && r.json.audit.some((a) => a.entity === 'payer_rule' && a.action === 'create'));
  check('audit has payer_filing_limit create rows',
    r.json.audit.some((a) => a.entity === 'payer_filing_limit' && a.action === 'create'));

  server.close();
  console.log(`\n[pass12] payer-rules: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
