'use strict';

/**
 * Pass 11 verification test — Zenvy Agent (in-app AI agent).
 *
 * Runs the real Express app over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real keys, no real data.
 * Gemini is stubbed by intercepting global fetch: calls to
 * generativelanguage.googleapis.com get a canned answer (and are
 * recorded); everything else (localhost) goes to the real fetch.
 *
 * Covers:
 *   - agent routes are clinic-scoped: a clinic-B user gets 403 on
 *     clinic A's brief/chat/watch/actions, and clinic B's own watch
 *     shows only clinic B's numbers; unauthenticated gets 401.
 *   - brief/watch use only the requesting clinic's rows (real
 *     denial/AR/auth numbers; money at stake never double-counts).
 *   - Q&A never invents numbers: an unanswerable question gets the
 *     exact Pass 23 fallback phrase ("I don't have the exact answer
 *     to that—let me connect you with our live support specialist."),
 *     and an empty clinic gets the same phrase for an off-topic
 *     question (the old "I can't answer that from your clinic" /
 *     "I don't have that" wording was retired by Pass 23 — the
 *     groundedAnswer FUNCTION still returns it, and
 *     pass13-2-agent.test.js still pins it there; only the HTTP chat
 *     path maps a no-match to the fallback phrase).
 *   - chat works with the LLM mocked (mode 'ai', canned answer, the
 *     prompt carries the clinic's real facts) AND with no key set
 *     (mode 'grounded', honest not-connected note).
 *   - Urdu message gets an Urdu answer with real numbers.
 *   - audit rows are written for brief, chat, watch and actions.
 *   - actions (the agent DOES tasks, inside the guardrails):
 *       appeal-letter ..... draft created via the shared path, status
 *                           stays 'draft', denial stays 'open'; nothing
 *                           is sent to a payer; written-off denial 409;
 *                           another clinic's denial 404.
 *       batch-eligibility . pending verifications only, duplicates
 *                           skipped on re-run; another clinic's patient
 *                           404; no live payer check happens.
 *       ar-follow-up ...... oldest AR first, draft follow-up with real
 *                           amounts; no payer call made, no claim
 *                           changed.
 *       scrub-claims ...... flags every error, lists fixes for the
 *                           owner; a passing draft becomes 'ready'
 *                           (the existing scrub behaviour); no billed
 *                           fact is ever changed; another clinic's
 *                           claim 404.
 *       auth-renewals ..... renewal checklist for expiring auths only;
 *                           no authorization row is changed.
 *       weekly-report ..... same numbers as the weekly report route +
 *                           digest preview; NO email is sent and no
 *                           alert_emails row is created.
 *       unknown action -> 400; viewer -> 403 on write actions.
 *   - guardrail aggregate: after every action, no claim was
 *     submitted, no payment recorded, no appeal filed, nothing
 *     deleted.
 *
 * Run with: node test/pass11-agent.test.js
 */

process.env.JWT_SECRET = 'test-jwt-secret-for-pass11-agent';
process.env.NODE_ENV = 'test';
delete process.env.GEMINI_API_KEY;

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { FALLBACK_PHRASE } = require('../src/support-chat');
const { newDb } = require('pg-mem');

const realFetch = global.fetch;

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

  // --- stub fetch: Gemini mocked + recorded, localhost real -----------
  const geminiCalls = [];
  let geminiMode = 'ok'; // 'ok' | 'fail' | 'fail-first' | 'hang-first'
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://generativelanguage.googleapis.com/')) {
      const parsed = opts && opts.body ? JSON.parse(opts.body) : undefined;
      geminiCalls.push({ url: u, body: parsed });
      const isInteractions = u.includes('/v1beta/interactions');
      const model = isInteractions
        ? (parsed && parsed.model)
        : ((u.match(/models\/([^:]+):generateContent/) || [])[1]);
      if (geminiMode === 'fail') {
        return { ok: false, status: 500, json: async () => ({ error: { message: 'mock Gemini failure' } }) };
      }
      if (geminiMode === 'fail-first' && model === 'gemini-4-hydrogen') {
        return { ok: false, status: 404, json: async () => ({ error: { message: 'mock model not found' } }) };
      }
      if (geminiMode === 'hang-first' && model === 'gemini-4-hydrogen') {
        // Never answers unless the per-model timeout aborts it.
        return new Promise((resolve, reject) => {
          const sig = opts && opts.signal;
          if (!sig) return; // no signal: hangs forever (production always passes one)
          if (sig.aborted) {
            reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
            return;
          }
          sig.addEventListener('abort', () => {
            reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      if (isInteractions) {
        return {
          ok: true, status: 200,
          json: async () => ({
            status: 'completed',
            steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Mocked Gemini answer: your clinic has 2 open denials.' }] }],
          }),
        };
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: 'Mocked Gemini answer: your clinic has 2 open denials.' }] } }],
        }),
      };
    }
    return realFetch(url, opts);
  };

  const app = require('../src/index');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  let cookie = '';
  async function req(method, path, body, useCookie) {
    const headers = { 'Content-Type': 'application/json' };
    const c = useCookie !== undefined ? useCookie : cookie;
    if (c) headers.Cookie = c;
    const r = await realFetch(base + path, {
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

  r = await req('POST', '/api/clinics', { name: 'Agent Clinic A', city: 'Columbus', state: 'OH' }, ownerCookie);
  check('clinic A created', r.status === 201);
  const clinicA = r.json.clinic.id;
  r = await req('POST', '/api/clinics', { name: 'Agent Clinic B', city: 'Austin', state: 'TX' }, ownerCookie);
  check('clinic B created', r.status === 201);
  const clinicB = r.json.clinic.id;
  r = await req('POST', '/api/clinics', { name: 'Agent Clinic C (empty)', city: 'Dallas', state: 'TX' }, ownerCookie);
  check('clinic C created (empty, for no-data tests)', r.status === 201);
  const clinicC = r.json.clinic.id;

  // Pass 11 merge: agent routes require an active subscription (same gate
  // as the billing screens) — activate the test clinics, and keep one
  // 'none' clinic + one legacy trial clinic for the gate checks below.
  await memPool.query("UPDATE clinics SET subscription_status = 'active' WHERE id IN ($1, $2, $3)", [clinicA, clinicB, clinicC]);
  r = await req('POST', '/api/clinics', { name: 'Agent Clinic D (unsubscribed)', city: 'Miami', state: 'FL' }, ownerCookie);
  check('clinic D created (status none)', r.status === 201);
  const clinicD = r.json.clinic.id;
  r = await req('POST', '/api/clinics', { name: 'Agent Clinic E (legacy trial)', city: 'Phoenix', state: 'AZ' }, ownerCookie);
  check('clinic E created (legacy trial)', r.status === 201);
  const clinicE = r.json.clinic.id;
  await memPool.query("UPDATE clinics SET subscription_status = 'trial', trial_ends_at = $2 WHERE id = $1", [clinicE, d(5)]);

  // --- clinic-scoped users (role 'owner' + clinic_id, and a viewer) --
  const hash = await bcrypt.hash('password123', 10);
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic B Owner', 'b-owner@example.com', $2, 'owner', TRUE)",
    [clinicB, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic A Viewer', 'a-viewer@example.com', $2, 'viewer', TRUE)",
    [clinicA, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic D Owner', 'd-owner@example.com', $2, 'owner', TRUE)",
    [clinicD, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic E Owner', 'e-owner@example.com', $2, 'owner', TRUE)",
    [clinicE, hash]
  );
  r = await req('POST', '/api/auth/login', { email: 'b-owner@example.com', password: 'password123' });
  check('clinic B owner login works', r.status === 200 && !!r.setCookie);
  const bCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'a-viewer@example.com', password: 'password123' });
  check('clinic A viewer login works', r.status === 200 && !!r.setCookie);
  const viewerCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'd-owner@example.com', password: 'password123' });
  check('clinic D owner login works', r.status === 200 && !!r.setCookie);
  const dCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'e-owner@example.com', password: 'password123' });
  check('clinic E owner login works', r.status === 200 && !!r.setCookie);
  const eCookie = r.setCookie;

  // --- seed clinic A --------------------------------------------------
  const [patLM] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'L.M.', 'Aetna', 'active') RETURNING *", [clinicA]);
  const [patAB] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'A.B.', 'BCBS', 'active') RETURNING *", [clinicA]);
  const [authLM] = await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes, total_units, units_used, start_date, end_date, status)
     VALUES ($1, $2, 'AUTH-LM-1', 'Aetna', '97153,97155', 40, 30, $3, $4, 'active') RETURNING *`,
    [clinicA, patLM.id, d(-30), d(5)]);
  const [authAB] = await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes, total_units, units_used, start_date, end_date, status)
     VALUES ($1, $2, 'AUTH-AB-1', 'BCBS', '97153', 40, 0, $3, $4, 'active') RETURNING *`,
    [clinicA, patAB.id, d(-30), d(60)]);
  await q(
    "INSERT INTO verifications (clinic_id, patient_id, payer, status) VALUES ($1, $2, 'Aetna', 'eligible')",
    [clinicA, patLM.id]);
  await q(
    "INSERT INTO verifications (clinic_id, patient_id, payer, status) VALUES ($1, $2, 'BCBS', 'eligible')",
    [clinicA, patAB.id]);
  const [claim1] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 4, 400, 0, 'submitted') RETURNING *`,
    [clinicA, patLM.id, authLM.id, d(-100)]);
  const [claim2] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 4, 200, 50, 'partial') RETURNING *`,
    [clinicA, patLM.id, authLM.id, d(-70)]);
  const [claim3] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 4, 300, 300, 'paid') RETURNING *`,
    [clinicA, patAB.id, authAB.id, d(-10)]);
  const [claim4] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 4, 150, 0, 'draft') RETURNING *`,
    [clinicA, patAB.id, authAB.id, d(-5)]);
  const [claim5] = await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, $4, '97153', 2, 0, 0, 'draft') RETURNING *`,
    [clinicA, patLM.id, authLM.id, d(-3)]);
  const [denial1] = await q(
    `INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline)
     VALUES ($1, $2, $3, 'CO-97', 'Included in another payment.', 'open', $4) RETURNING *`,
    [clinicA, claim1.id, patLM.id, d(10)]);
  const [denial2] = await q(
    `INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline)
     VALUES ($1, $2, $3, 'CO-197', 'Authorization absent.', 'open', $4) RETURNING *`,
    [clinicA, claim2.id, patLM.id, d(3)]);
  const [denial3] = await q(
    `INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline)
     VALUES ($1, $2, $3, 'CO-50', 'Non-covered service.', 'written-off', $4) RETURNING *`,
    [clinicA, claim3.id, patAB.id, d(20)]);

  // --- seed clinic B (one denial, one old claim — scoping proof) -----
  const [patB] = await q(
    "INSERT INTO patients (clinic_id, initials, payer, status) VALUES ($1, 'B.B.', 'UHC', 'active') RETURNING *", [clinicB]);
  const [claimB] = await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, '97153', 4, 900, 0, 'submitted') RETURNING *`,
    [clinicB, patB.id, d(-40)]);
  const [denialB] = await q(
    `INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline)
     VALUES ($1, $2, $3, 'CO-16', 'Missing information.', 'open', $4) RETURNING *`,
    [clinicB, claimB.id, patB.id, d(12)]);

  // --- auth + scoping ---------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/agent/watch`, undefined, '');
  check('watch without a session is 401', r.status === 401);
  r = await req('GET', `/api/clinics/${clinicA}/agent/watch`, undefined, bCookie);
  check('clinic B user gets 403 on clinic A watch', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/agent/chat`, { message: 'hello' }, bCookie);
  check('clinic B user gets 403 on clinic A chat', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'weekly-report', params: {} }, bCookie);
  check('clinic B user gets 403 on clinic A actions', r.status === 403);
  // --- subscription gate (Pass 11 merge): agent is a paid feature ------
  r = await req('GET', `/api/clinics/${clinicD}/agent/watch`, undefined, dCookie);
  check('unsubscribed clinic D gets 402 on agent watch', r.status === 402);
  r = await req('POST', `/api/clinics/${clinicD}/agent/chat`, { message: 'hello' }, dCookie);
  check('unsubscribed clinic D gets 402 on agent chat', r.status === 402);
  r = await req('POST', `/api/clinics/${clinicD}/agent/actions`, { action: 'weekly-report', params: {} }, dCookie);
  check('unsubscribed clinic D gets 402 on agent actions', r.status === 402);
  r = await req('GET', `/api/clinics/${clinicE}/agent/watch`, undefined, eCookie);
  check('legacy trial clinic E still reaches the agent (200)', r.status === 200 && r.json.ok === true);
  r = await req('GET', `/api/clinics/${clinicB}/agent/watch`, undefined, bCookie);
  check('clinic B user sees only clinic B watch (1 denial, $900 AR)',
    r.status === 200 && r.json.counts.openDenials === 1 && r.json.counts.openAr === 900
    && r.json.watch.length === 1 && r.json.watch[0].denialId === denialB.id);
  check('clinic B watch has no clinic A items',
    !JSON.stringify(r.json.watch).includes('CO-97') && !JSON.stringify(r.json.watch).includes('400'));

  // --- watch: clinic A, only its own rows -------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/agent/watch`, undefined, ownerCookie);
  check('watch A returns 200', r.status === 200 && r.json.ok === true);
  check('watch A counts: 2 open denials, $550 open AR, 1 expiring auth',
    r.json.counts.openDenials === 2 && r.json.counts.openAr === 550 && r.json.counts.expiringAuths === 1);
  const watchDenials = r.json.watch.filter((w) => w.type === 'denial');
  check('watch A lists both denials, earliest deadline first (CO-197, 3 days)',
    watchDenials.length === 2 && watchDenials[0].denialId === denial2.id && watchDenials[0].severity === 'urgent');
  check('watch A has a 90+ AR item for claim #1 ($400)',
    r.json.watch.some((w) => w.type === 'ar-90' && w.claimId === claim1.id && w.amount === 400));
  check('watch A has a 61-90 AR item for claim #2 ($150)',
    r.json.watch.some((w) => w.type === 'ar-60' && w.claimId === claim2.id && w.amount === 150));
  check('watch A has the expiring auth AUTH-LM-1 (5 days)',
    r.json.watch.some((w) => w.type === 'auth-expiring' && w.title.includes('AUTH-LM-1') && w.daysLeft === 5));
  check('watch A never mentions clinic B data ($900 / CO-16)',
    !JSON.stringify(r.json.watch).includes('900') && !JSON.stringify(r.json.watch).includes('CO-16'));

  // --- daily brief -------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/agent/brief`, {}, ownerCookie);
  check('brief returns 200', r.status === 200 && r.json.ok === true);
  check('brief headline names the real numbers (2 denials, $550)',
    typeof r.json.brief.headline === 'string' && r.json.brief.headline.includes('2') && r.json.brief.headline.includes('550'));
  check('brief money at stake is open AR only — no double-count ($550, not $1100)',
    r.json.brief.moneyAtStake === 550);
  check('brief top actions: appeal first (denial #2), then AR follow-up, then auth renewal',
    Array.isArray(r.json.brief.actions) && r.json.brief.actions.length === 3
    && r.json.brief.actions[0].action === 'appeal-letter' && r.json.brief.actions[0].denialId === denial2.id
    && r.json.brief.actions[1].action === 'ar-follow-up' && r.json.brief.actions[1].claimId === claim1.id
    && r.json.brief.actions[2].action === 'auth-renewals');
  check('brief makes no claim about the chat LLM — neutral note, no aiConnected field',
    r.json.mode === 'grounded' && r.json.aiConnected === undefined
    && r.json.note === 'This brief is built from your clinic’s real data.');
  r = await req('POST', `/api/clinics/${clinicC}/agent/brief`, {}, ownerCookie);
  check('brief for an empty clinic says so plainly, with no invented numbers',
    r.status === 200 && /no data yet/i.test(r.json.brief.headline) && r.json.brief.moneyAtStake === 0);

  // --- Q&A, data-grounded (no Gemini key) --------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/agent/chat`, { message: 'How many denials do we have?' }, ownerCookie);
  check('chat (grounded) answers the denial count with real numbers',
    r.status === 200 && r.json.mode === 'grounded' && r.json.aiConnected === false
    && /2 open denial/.test(r.json.answer) && r.json.answer.includes('550.00'));
  check('chat (grounded) carries the honest not-connected note',
    /AI chat is not connected yet/.test(r.json.note || ''));
  r = await req('POST', `/api/clinics/${clinicA}/agent/chat`, { message: 'What is our open AR?' }, ownerCookie);
  check('chat AR answer quotes the real $550.00 and the oldest claim',
    /550\.00/.test(r.json.answer) && r.json.answer.includes(`#${claim1.id}`));
  r = await req('POST', `/api/clinics/${clinicA}/agent/chat`, { message: 'What will our revenue be next year?' }, ownerCookie);
  // Pass 23: outside the clinic data AND outside the knowledge base,
  // the assistant answers with the exact fallback phrase — never an
  // invented number, never the old "can't answer that" wording.
  check('chat never invents numbers — unanswerable question gets the exact fallback phrase',
    r.status === 200 && r.json.answer === FALLBACK_PHRASE && !/\$\d/.test(r.json.answer));
  r = await req('POST', `/api/clinics/${clinicC}/agent/chat`, { message: 'What is the weather today?' }, ownerCookie);
  // Pass 23: the same rule on an empty clinic — the weather is
  // outside the knowledge base, so the exact fallback phrase.
  check('chat for an empty clinic gives the exact fallback phrase for an off-topic question',
    r.status === 200 && r.json.answer === FALLBACK_PHRASE);
  r = await req('POST', `/api/clinics/${clinicA}/agent/chat`, { message: '   ' }, ownerCookie);
  check('chat with an empty message is 400', r.status === 400);

  // --- Urdu ----------------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/agent/chat`, { message: 'ہماری کتنی ڈینائل ہیں؟' }, ownerCookie);
  check('Urdu message gets a Urdu answer with the real count',
    r.status === 200 && r.json.lang === 'ur' && /ڈینائل/.test(r.json.answer) && r.json.answer.includes('2'));
  r = await req('POST', `/api/clinics/${clinicA}/agent/brief`, { lang: 'ur' }, ownerCookie);
  check('Urdu brief is in Urdu', r.status === 200 && /ڈینائل/.test(r.json.brief.headline));

  // --- chat with the LLM mocked -------------------------------------------
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  const geminiBefore = geminiCalls.length;
  r = await req('POST', `/api/clinics/${clinicA}/agent/chat`, { message: 'How many denials do we have?' }, ownerCookie);
  check('chat with a mocked Gemini key returns mode ai + the canned answer',
    r.status === 200 && r.json.mode === 'ai' && r.json.aiConnected === true
    && r.json.answer === 'Mocked Gemini answer: your clinic has 2 open denials.');
  check('chat response names the model that answered (first in the list: hydrogen)',
    r.json.model === 'gemini-4-hydrogen');
  check('Gemini was actually called once',
    geminiCalls.length === geminiBefore + 1);
  check('Gemini prompt carries the clinic’s real facts (open AR 550, denial CO-97)',
    geminiCalls.length > 0 && JSON.stringify(geminiCalls[geminiCalls.length - 1].body).includes('550')
    && JSON.stringify(geminiCalls[geminiCalls.length - 1].body).includes('CO-97'));
  // Gemini failing → honest grounded fallback, still 200.
  geminiMode = 'fail';
  r = await req('POST', `/api/clinics/${clinicA}/agent/chat`, { message: 'How many denials do we have?' }, ownerCookie);
  check('Gemini failing falls back to grounded mode with a real answer',
    r.status === 200 && r.json.mode === 'grounded' && /2 open denial/.test(r.json.answer));
  // First model 404s on the Interactions API (the failure seen live) →
  // the agent falls through to the next model and still answers with AI.
  geminiMode = 'fail-first';
  const geminiBeforeFirst = geminiCalls.length;
  r = await req('POST', `/api/clinics/${clinicA}/agent/chat`, { message: 'How many denials do we have?' }, ownerCookie);
  check('first model 404 falls through to the next model, still mode ai',
    r.status === 200 && r.json.mode === 'ai' && r.json.aiConnected === true
    && r.json.answer === 'Mocked Gemini answer: your clinic has 2 open denials.'
    && r.json.model === 'gemini-3.8-flash');
  check('model fallback tried the first model then the next one, both via Interactions',
    geminiCalls.length === geminiBeforeFirst + 2
    && geminiCalls[geminiBeforeFirst].url.includes('/v1beta/interactions')
    && geminiCalls[geminiBeforeFirst].body.model === 'gemini-4-hydrogen'
    && geminiCalls[geminiBeforeFirst + 1].url.includes('/v1beta/interactions')
    && geminiCalls[geminiBeforeFirst + 1].body.model === 'gemini-3.8-flash');
  // First model hangs (the live flake: a stalled Hydrogen used to eat the
  // whole shared 20s budget) → the per-model timeout fires and the next
  // model still answers with AI, quickly, and the attempts are logged.
  geminiMode = 'hang-first';
  process.env.GEMINI_TIMEOUT_MS = '200';
  const hangLogs = [];
  const origLog = console.log;
  console.log = (...args) => { hangLogs.push(args.join(' ')); };
  const hangStart = Date.now();
  r = await req('POST', `/api/clinics/${clinicA}/agent/chat`, { message: 'How many denials do we have?' }, ownerCookie);
  const hangMs = Date.now() - hangStart;
  console.log = origLog;
  delete process.env.GEMINI_TIMEOUT_MS;
  check('hanging first model times out per-model and the next model answers with AI',
    r.status === 200 && r.json.mode === 'ai' && r.json.model === 'gemini-3.8-flash'
    && r.json.answer === 'Mocked Gemini answer: your clinic has 2 open denials.');
  check('hanging first model did not eat the whole budget (answered in under 3s)',
    hangMs < 3000);
  check('per-model attempts are logged (hydrogen timeout, 3.8-flash ok)',
    hangLogs.some((l) => /\[gemini\] gemini-4-hydrogen timeout/.test(l))
    && hangLogs.some((l) => /\[gemini\] gemini-3.8-flash ok/.test(l)));
  geminiMode = 'ok';
  delete process.env.GEMINI_API_KEY;

  // --- audit rows -----------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/audit?limit=500`, undefined, ownerCookie);
  check('audit has agent brief rows', r.json.audit.some((a) => a.entity === 'agent' && a.action === 'brief'));
  check('audit has agent chat rows', r.json.audit.some((a) => a.entity === 'agent' && a.action === 'chat'));
  check('audit has agent watch rows', r.json.audit.some((a) => a.entity === 'agent' && a.action === 'watch'));

  // --- actions: unknown + viewer guard --------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'send-to-payer', params: {} }, ownerCookie);
  check('unknown action is 400', r.status === 400 && /Unknown action/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'appeal-letter', params: { denialId: denial1.id } }, viewerCookie);
  check('viewer gets 403 on a write action', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'weekly-report', params: {} }, viewerCookie);
  check('viewer CAN run a read-only prepare action (weekly-report)', r.status === 200);

  // --- action: appeal-letter -------------------------------------------------
  const draftsBefore = (await q('SELECT count(*)::int AS n FROM appeal_drafts'))[0].n;
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'appeal-letter', params: { denialId: denial1.id } }, ownerCookie);
  check('appeal-letter returns 200 with the draft',
    r.status === 200 && r.json.ok === true && r.json.result.draft && r.json.result.draft.id);
  check('appeal-letter draft stays DRAFT (never filed, nothing sent)',
    r.json.result.draft.status === 'draft' && r.json.needsOwnerApproval === true
    && /Nothing was sent to the payer/.test(r.json.approvalNote || ''));
  check('appeal-letter draft text carries the real claim facts',
    r.json.result.draft.draft_text.includes(`Claim #${claim1.id}`)
    && r.json.result.draft.draft_text.includes('400.00')
    && r.json.result.draft.draft_text.includes('L.M.'));
  check('appeal-letter leaves the denial OPEN',
    (await q("SELECT status FROM denials WHERE id = $1", [denial1.id]))[0].status === 'open');
  check('appeal-letter created exactly one draft row',
    (await q('SELECT count(*)::int AS n FROM appeal_drafts'))[0].n === draftsBefore + 1);
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'appeal-letter', params: { denialId: denial3.id } }, ownerCookie);
  check('appeal-letter on a written-off denial is 409', r.status === 409);
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'appeal-letter', params: { denialId: denialB.id } }, ownerCookie);
  check('appeal-letter on another clinic’s denial is 404', r.status === 404);

  // --- action: batch-eligibility ----------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'batch-eligibility', params: { patientIds: [patLM.id, patAB.id] } }, ownerCookie);
  check('batch-eligibility creates 2 pending verifications',
    r.status === 200 && r.json.result.summary.created === 2 && r.json.result.summary.skipped === 0);
  check('batch-eligibility rows are PENDING only (never a live payer check)',
    (await q("SELECT DISTINCT status FROM verifications WHERE clinic_id = $1 AND status = 'pending'", [clinicA])).length === 1
    && (await q("SELECT count(*)::int AS n FROM verifications WHERE clinic_id = $1 AND status = 'pending'", [clinicA]))[0].n === 2);
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'batch-eligibility', params: { patientIds: [patLM.id, patAB.id] } }, ownerCookie);
  check('batch-eligibility re-run skips both (no duplicates)',
    r.status === 200 && r.json.result.summary.created === 0 && r.json.result.summary.skipped === 2);
  check('batch-eligibility created no duplicates in the table',
    (await q("SELECT count(*)::int AS n FROM verifications WHERE clinic_id = $1 AND status = 'pending'", [clinicA]))[0].n === 2);
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'batch-eligibility', params: { patientIds: [patB.id] } }, ownerCookie);
  check('batch-eligibility with another clinic’s patient is 404', r.status === 404);

  // --- action: ar-follow-up ------------------------------------------------------
  const callsBefore = (await q('SELECT count(*)::int AS n FROM payer_calls'))[0].n;
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'ar-follow-up', params: {} }, ownerCookie);
  check('ar-follow-up returns 200', r.status === 200 && r.json.ok === true);
  check('ar-follow-up prioritises the OLDEST claim first (#1, 100 days)',
    r.json.result.oldestFirst === claim1.id && r.json.result.prioritized[0].claimId === claim1.id
    && r.json.result.prioritized[0].bucket === '90+');
  check('ar-follow-up draft names the real claim, amount and age',
    r.json.result.draft.script.includes(`#${claim1.id}`) && r.json.result.draft.script.includes('400.00')
    && r.json.result.draft.script.includes('100 days'));
  check('ar-follow-up made NO payer call and changed NO claim',
    (await q('SELECT count(*)::int AS n FROM payer_calls'))[0].n === callsBefore
    && (await q("SELECT status FROM claims WHERE id = $1", [claim1.id]))[0].status === 'submitted');
  check('ar-follow-up needs owner approval (no payer was contacted)',
    r.json.needsOwnerApproval === true && /No payer was contacted/.test(r.json.approvalNote || ''));

  // --- action: scrub-claims -------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'scrub-claims', params: {} }, ownerCookie);
  check('scrub-claims returns 200', r.status === 200 && r.json.ok === true);
  check('scrub-claims checked the 2 draft/ready claims only',
    r.json.result.checked === 2 && r.json.result.passed === 1 && r.json.result.failed === 1);
  const scrubBad = r.json.result.claims.find((c) => c.claimId === claim5.id);
  check('scrub-claims flags the $0 billed amount error for the owner',
    scrubBad && !scrubBad.passed && scrubBad.errors.some((e) => e.code === 'amount'));
  check('scrub-claims moved the passing draft to READY (existing scrub behaviour)',
    (await q("SELECT status, scrub_status FROM claims WHERE id = $1", [claim4.id]))[0].status === 'ready'
    && (await q("SELECT status, scrub_status FROM claims WHERE id = $1", [claim4.id]))[0].scrub_status === 'passed');
  check('scrub-claims changed NO billed fact (claim #5 still $0, still draft)',
    Number((await q("SELECT billed_amount FROM claims WHERE id = $1", [claim5.id]))[0].billed_amount) === 0
    && (await q("SELECT cpt_code FROM claims WHERE id = $1", [claim5.id]))[0].cpt_code === '97153');
  check('scrub-claims left the failed claim as draft (nothing submitted)',
    (await q("SELECT status FROM claims WHERE id = $1", [claim5.id]))[0].status === 'draft');
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'scrub-claims', params: { claimIds: [claimB.id] } }, ownerCookie);
  check('scrub-claims with another clinic’s claim is 404', r.status === 404);
  check('scrub-claims 404 changed nothing (claim #4 still ready, #5 still draft)',
    (await q("SELECT status FROM claims WHERE id = $1", [claim4.id]))[0].status === 'ready'
    && (await q("SELECT status FROM claims WHERE id = $1", [claim5.id]))[0].status === 'draft');

  // --- action: auth-renewals -------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'auth-renewals', params: {} }, ownerCookie);
  check('auth-renewals returns 200 with 1 expiring auth',
    r.status === 200 && r.json.result.expiring === 1 && r.json.result.checklists.length === 1);
  check('auth-renewals checklist names the real auth, days left and units',
    r.json.result.checklists[0].authNumber === 'AUTH-LM-1' && r.json.result.checklists[0].daysLeft === 5
    && r.json.result.checklists[0].unitsRemaining === 10 && r.json.result.checklists[0].checklist.length === 5);
  check('auth-renewals changed NO authorization row',
    (await q("SELECT status, end_date FROM authorizations WHERE id = $1", [authLM.id]))[0].status === 'active');

  // --- action: weekly-report ---------------------------------------------------------
  const digestsBefore = (await q('SELECT count(*)::int AS n FROM alert_emails'))[0].n;
  r = await req('POST', `/api/clinics/${clinicA}/agent/actions`, { action: 'weekly-report', params: {} }, ownerCookie);
  check('weekly-report returns 200', r.status === 200 && r.json.ok === true);
  check('weekly-report matches the weekly route numbers (5 claims created, $550 open AR)',
    r.json.result.report.week.claimsCreated === 5 && r.json.result.report.totals.totalClaims === 5
    && r.json.result.report.totals.openAr === 550 && r.json.result.report.totals.openDenials === 2);
  check('weekly-report digest preview has the real auth + denial items',
    r.json.result.digestItems.length >= 2
    && r.json.result.digestItems.some((i) => i.type === 'auth-expiry' && i.auth_number === 'AUTH-LM-1')
    && r.json.result.digestItems.some((i) => i.type === 'appeal-deadline' && i.claim_id === claim2.id));
  check('weekly-report sent NO email and created NO digest row',
    (await q('SELECT count(*)::int AS n FROM alert_emails'))[0].n === digestsBefore);
  check('weekly-report needs owner approval to send',
    r.json.needsOwnerApproval === true && /No email was sent/.test(r.json.approvalNote || ''));

  // --- every action audited ------------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/audit?limit=500`, undefined, ownerCookie);
  for (const a of ['appeal-letter', 'batch-eligibility', 'ar-follow-up', 'scrub-claims', 'auth-renewals', 'weekly-report']) {
    check(`audit has an agent_action row for ${a}`,
      r.json.audit.some((x) => x.entity === 'agent_action' && x.action === a));
  }

  // --- guardrail aggregate: nothing irreversible happened --------------------------------
  check('guardrail: no claim was submitted by any action',
    (await q("SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1 AND status = 'submitted'", [clinicA]))[0].n === 1);
  check('guardrail: no payment was recorded (paid totals unchanged)',
    Number((await q("SELECT COALESCE(SUM(paid_amount),0) AS t FROM claims WHERE clinic_id = $1", [clinicA]))[0].t) === 350);
  check('guardrail: no appeal draft was filed',
    (await q("SELECT count(*)::int AS n FROM appeal_drafts WHERE status = 'filed'"))[0].n === 0);
  check('guardrail: nothing was deleted (5 claims, 3 denials, 2 patients in clinic A)',
    (await q("SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1", [clinicA]))[0].n === 5
    && (await q("SELECT count(*)::int AS n FROM denials WHERE clinic_id = $1", [clinicA]))[0].n === 3
    && (await q("SELECT count(*)::int AS n FROM patients WHERE clinic_id = $1", [clinicA]))[0].n === 2);
  check('guardrail: no denial changed status (2 still open, 1 written-off)',
    (await q("SELECT count(*)::int AS n FROM denials WHERE clinic_id = $1 AND status = 'open'", [clinicA]))[0].n === 2);
  check('guardrail: clinic B untouched by clinic A actions (still 1 claim, 1 denial)',
    (await q("SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1", [clinicB]))[0].n === 1
    && (await q("SELECT count(*)::int AS n FROM denials WHERE clinic_id = $1", [clinicB]))[0].n === 1);

  // --- existing appeal route still works (shared path unchanged) -------------------------
  r = await req('POST', `/api/clinics/${clinicA}/denials/${denial2.id}/appeal-draft`, {}, ownerCookie);
  check('existing appeal-draft route still creates a draft via the shared path',
    r.status === 201 && r.json.ok === true && r.json.draft && r.json.draft.status === 'draft');

  server.close();
  global.fetch = realFetch;
  console.log(`\n[pass11] agent: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  global.fetch = realFetch;
  process.exit(1);
});
