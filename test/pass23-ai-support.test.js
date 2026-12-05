'use strict';

/**
 * Pass 23 — AI Support Assistant (STRICT read-only / zero-task).
 *
 * The platform already had a "Zenvy Agent" (Pass 11) with a Gemini
 * chat. Pass 23 LOCKS that agent down — it does not build a second
 * agent:
 *
 *   (1) ZERO-TASK: the chat backend (src/support-chat.js,
 *       src/support-knowledge.js, src/routes/support-public.js, and
 *       the chat handler in src/routes/agent.js) never imports or
 *       calls any mutation function — no Stedi submit, no wallet
 *       charge/refund, no test-pass extension, no patient write, no
 *       account change. A grep test below FAILS if any of those names
 *       appear in the chat backend.
 *   (2) CLOSED KNOWLEDGE BASE: answers come only from active
 *       ai_knowledge rows (plus the clinic's own read-only data).
 *       Outside the knowledge base the assistant answers with the
 *       EXACT fallback phrase — tested word for word.
 *   (3) PHI GUARDRAILS: a permanent warning in both chat surfaces
 *       and the Website 1 widget; the backend blocks SSN patterns
 *       before the LLM and stores only a redaction; the system
 *       prompt forbids PHI, legal advice and reimbursement promises.
 *   (4) HUMAN ESCALATION: "Talk to Human Support" creates a
 *       priority ticket (status 'open', priority 'high') with the
 *       chat summary attached.
 *   (5) SUPER ADMIN PANEL: knowledge CRUD, the widget_enabled kill
 *       switch, past conversations + most-asked questions — platform
 *       owner only (clinic users get 403).
 *   (6) NON-INTRUSIVE: the widget never auto-opens, no proactive
 *       popups; Super Admin is notified only for escalations.
 *   (7) WEBSITE 1: the same widget calls a public read-only
 *       endpoint that never touches clinic data (no auth, rate
 *       limited, CORS allowlist).
 *
 * Covers:
 *   - migration 035 (ai_knowledge, ai_chat_logs, ai_support_tickets,
 *     ai_settings + the 16 seeded entries);
 *   - the zero-task grep (chat backend + chat-handler slice);
 *   - the exact fallback phrase (clinic chat + public chat);
 *   - SSN blocking (dashed, bare 9-digit, named) + log/audit redaction;
 *   - widget_enabled off (503s + status + FAB hidden in the vm);
 *   - knowledge CRUD (owner only) + ticket creation + chat logging
 *     + most-asked aggregation;
 *   - the public endpoint (no auth, rate limit, honeypot, CORS,
 *     never returns clinic data);
 *   - vm renders (AI Support tab, Agent chat card with the PHI
 *     warning + escalate button) + the Website 1 widget snippet.
 *
 * Run with: node test/pass23-ai-support.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass22-only';
process.env.NODE_ENV = 'test';
process.env.RESEND_API_KEY = 're_test_fake_key'; // stubbed below: Resend is captured, never sent
process.env.CREDENTIALS_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');
// No GEMINI_API_KEY here on purpose: with no key the KB path answers
// with the matched entry's text verbatim — deterministic, and the
// test must never touch the network.

const assert = require('node:assert/strict');
const { newDb } = require('pg-mem');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const {
  FALLBACK_PHRASE,
  PHI_WARNING,
  containsSsn,
  containsPhi,
  phiRefusal,
  redactForLog,
  kbSystemPrompt,
} = require('../src/support-chat');
const { searchKnowledge } = require('../src/support-knowledge');

async function main() {
  // ------------------------------------------------- pure units: fallback + PHI
  check('fallback: the exact phrase (em-dash + wording) is the contract',
    FALLBACK_PHRASE === 'I don’t have the exact answer to that—let me connect you with our live support specialist.');
  check('phi: a dashed SSN is blocked',
    containsSsn('My SSN is 123-45-6789') === true && containsPhi('My SSN is 123-45-6789') === true);
  check('phi: a bare 9-digit run is blocked',
    containsSsn('number 123456789 here') === true);
  check('phi: a spaced SSN is blocked',
    containsSsn('123 45 6789') === true);
  check('phi: naming a Social Security number without digits is blocked',
    containsPhi('what is my social security number') === true);
  check('phi: an ordinary question is NOT blocked (no false positive on a 10-digit NPI or a date)',
    containsSsn('How do I submit a claim for NPI 1234567890?') === false
    && containsSsn('What happened on 11/15/2026?') === false
    && containsPhi('How much does Zenvy cost per month?') === false);
  check('phi: the refusal never repeats the number and tells the user to rephrase without patient details',
    phiRefusal('en').includes('don’t share Social Security numbers')
    && !phiRefusal('en').includes('123-45-6789')
    && phiRefusal('ur').length > 20);
  check('phi: redactForLog replaces SSN shapes before storage',
    redactForLog('call 123-45-6789 about 123456789') === 'call [redacted] about [redacted]'
    && redactForLog('nothing here') === 'nothing here');
  check('phi: the permanent warning names patient names, SSNs and DOBs',
    PHI_WARNING === 'Never share patient names, Social Security numbers, or dates of birth here.');

  // The KB system prompt: closed, no legal advice, no reimbursement
  // promises, no PHI, and the exact fallback as the only out-of-KB answer.
  const prompt = kbSystemPrompt('en', [{ title: 'Pricing', content: 'Core is $500/month.' }]);
  check('kb prompt: answers ONLY from the entries, never invents, and gives the exact fallback when they do not cover the question',
    /Answer ONLY from the knowledge entries below/.test(prompt)
    && /Never invent anything/.test(prompt)
    && prompt.includes(FALLBACK_PHRASE));
  check('kb prompt: forbids repeating/asking for PHI, legal advice and reimbursement promises',
    /Never repeat, ask for, or use patient names, Social Security numbers, dates of birth/.test(prompt)
    && /Never give legal advice/.test(prompt)
    && /Never promise or guarantee insurance reimbursement or payment/.test(prompt));

  // KB retrieval: a pricing question matches the pricing entry; the
  // weather matches nothing (deterministic token scoring).
  const kbRows = [
    { id: 1, title: 'How much does Zenvy cost?', content: 'Core Clinic is $500 per month and includes 1,000 electronic claims.', category: 'pricing', is_active: true },
    { id: 2, title: 'Appeal a denial', content: 'Open the claim in the Claims tab and press Download appeal PDF.', category: 'howto', is_active: true },
    { id: 3, title: 'Old entry', content: 'Core Clinic is $500 per month.', category: 'pricing', is_active: false },
  ];
  check('kb search: a pricing question matches the pricing entry (title hits count)',
    searchKnowledge('How much does Zenvy cost per month?', kbRows, 3).length === 1
    && searchKnowledge('How much does Zenvy cost per month?', kbRows, 3)[0].id === 1);
  check('kb search: an off-topic question matches nothing',
    searchKnowledge('What is the weather today?', kbRows, 3).length === 0);
  check('kb search: inactive entries are never returned',
    searchKnowledge('old entry', kbRows, 3).length === 0);

  // ------------------------------------------------- zero-task grep
  // The chat backend must never import or call a mutation function.
  // If a future change wires the chat into a write path, this test
  // fails loudly — that is the point.
  const MUTATION_NAMES = [
    'submitRawX12', 'topUpWallet', 'chargeOverageForSubmit', 'refundOverage',
    'grantTestPass', 'activatePaid', 'createAppealDraft', 'runScrub',
    'chargeSavedCard', 'runAction', 'submitClaim', 'createBatchVerifications',
  ];
  const MUTATION_MODULES = [
    '../agent', '../wallet', '../stedi', '../test-pass', '../appeals',
    '../scrub', '../paddle', '../email-codes', '../routes/stedi',
  ];
  const chatBackendFiles = [
    'src/support-chat.js', 'src/support-knowledge.js',
    'src/routes/support-public.js', 'src/routes/ai-admin.js',
  ];
  for (const f of chatBackendFiles) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    for (const name of MUTATION_NAMES) {
      check(`zero-task: ${f} never mentions ${name}`,
        !src.includes(name));
    }
    for (const mod of MUTATION_MODULES) {
      check(`zero-task: ${f} never imports ${mod}`,
        !src.includes(`require('${mod}')`) && !src.includes(`require("${mod}")`));
    }
  }
  // The chat handler inside src/routes/agent.js is the one place the
  // chat touches the orchestrator — and only through the READ-ONLY
  // grounded answer. Slice it out and prove no mutation call lives
  // in it (the /actions and /tasks handlers below it are explicit
  // owner-initiated actions, NOT part of the chat).
  const agentRouteSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'agent.js'), 'utf8');
  const chatStart = agentRouteSrc.indexOf("router.post('/chat'");
  const chatEnd = agentRouteSrc.indexOf('/** Human escalation');
  assert.ok(chatStart >= 0 && chatEnd > chatStart, 'chat handler slice found');
  const chatSlice = agentRouteSrc.slice(chatStart, chatEnd);
  for (const name of MUTATION_NAMES) {
    check(`zero-task: the agent chat handler never calls ${name}`,
      !chatSlice.includes(name));
  }
  check('zero-task: the chat handler logs to ai_chat_logs and checks the kill switch',
    /logSupportChatTurn/.test(chatSlice) && /getWidgetEnabled/.test(chatSlice));
  check('zero-task: the chat backend only requires the DB, the knowledge base and node:crypto',
    (() => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'support-chat.js'), 'utf8');
      const requires = [...src.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
      return requires.length > 0 && requires.every((r) => ['./db', './support-knowledge', 'node:crypto'].includes(r));
    })());

  // ------------------------------------------------- DB + app setup
  const db = newDb({ autoCreateForeignKeyIndices: true });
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

  const q = (text, params) => memPool.query(text, params);

  // --- migration 035 ------------------------------------------------------
  const tables035 = (await q(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
  )).rows.map((r) => r.table_name);
  for (const t of ['ai_knowledge', 'ai_chat_logs', 'ai_support_tickets', 'ai_settings']) {
    check(`migration 035: the ${t} table exists`, tables035.includes(t));
  }
  const kbCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'ai_knowledge'`
  )).rows.map((r) => r.column_name);
  check('migration 035: ai_knowledge carries id, title, content, category, is_active, updated_by, created_at, updated_at',
    ['id', 'title', 'content', 'category', 'is_active', 'updated_by', 'created_at', 'updated_at'].every((c) => kbCols.includes(c)));
  const logCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'ai_chat_logs'`
  )).rows.map((r) => r.column_name);
  check('migration 035: ai_chat_logs carries id, clinic_id, user_id, session_id, messages, started_at, ended_at, escalated',
    ['id', 'clinic_id', 'user_id', 'session_id', 'messages', 'started_at', 'ended_at', 'escalated'].every((c) => logCols.includes(c)));
  const ticketCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'ai_support_tickets'`
  )).rows.map((r) => r.column_name);
  check('migration 035: ai_support_tickets carries id, clinic_id, user_id, chat_log_id, summary, status, priority, created_at, resolved_at',
    ['id', 'clinic_id', 'user_id', 'chat_log_id', 'summary', 'status', 'priority', 'created_at', 'resolved_at'].every((c) => ticketCols.includes(c)));
  const mig035 = fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '035_ai_support.sql'), 'utf8');
  check('migration 035: the category CHECK is howto/cpt/stedi/pricing/policy and the status CHECK is open/in_progress/resolved',
    /CHECK \(category IN \('howto', 'cpt', 'stedi', 'pricing', 'policy'\)\)/.test(mig035)
    && /CHECK \(status IN \('open', 'in_progress', 'resolved'\)\)/.test(mig035));
  check('migration 035: the priority CHECK is low/normal/high and escalated defaults to false',
    /CHECK \(priority IN \('low', 'normal', 'high'\)\)/.test(mig035)
    && /escalated BOOLEAN NOT NULL DEFAULT FALSE/.test(mig035));
  const seedCount = (await q('SELECT count(*)::int AS n FROM ai_knowledge WHERE is_active = TRUE')).rows[0].n;
  check('migration 035: the knowledge base is seeded with 16 verified entries',
    seedCount === 16);
  const seedTitles = (await q('SELECT title FROM ai_knowledge ORDER BY id ASC')).rows.map((r) => r.title);
  check('migration 035: the seed covers pricing, test pass, Magic NPI, Go-Live, Stedi and all 8 CPT codes',
    seedTitles.some((t) => /How much does Zenvy cost/.test(t))
    && seedTitles.some((t) => /test pass/i.test(t))
    && seedTitles.some((t) => /Magic NPI/.test(t))
    && seedTitles.some((t) => /go live/i.test(t))
    && seedTitles.some((t) => /Stedi/.test(t))
    && seedTitles.some((t) => /97151/.test(t)));
  check('migration 035: the seed never publishes the internal Stedi wholesale cost',
    !(await q(`SELECT count(*)::int AS n FROM ai_knowledge WHERE content LIKE '%$0.30%'`)).rows[0].n);
  const widgetSeed = (await q(`SELECT value FROM ai_settings WHERE key = 'widget_enabled'`)).rows[0];
  check('migration 035: the kill switch seeds widget_enabled = true (the widget is on by default)',
    widgetSeed && widgetSeed.value === 'true');
  const allMig = fs.readFileSync(path.join(__dirname, '..', 'db', 'all-migrations.sql'), 'utf8');
  check('migration 035: db/all-migrations.sql registers 035 and carries its content',
    /'035_ai_support\.sql'/.test(allMig) && /ai_support_tickets/.test(allMig));

  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = global.fetch;

  async function req(method, p, body, useCookie, headers) {
    const h = { 'Content-Type': 'application/json', ...(headers || {}) };
    if (useCookie) h.Cookie = useCookie;
    const r = await realFetch(base + p, { method, headers: h, body: body !== undefined && body !== null ? JSON.stringify(body) : undefined });
    const setCookie = r.headers.get('set-cookie');
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, headers: r.headers, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  // The public endpoints share a 5/hour per-IP limiter — a fresh IP
  // per public call (same pattern as pass18/pass21/pass22).
  const ip = (n) => ({ 'X-Forwarded-For': `10.0.0.${n}` });
  const asMsgs = (v) => {
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') { try { return JSON.parse(v); } catch { return []; } }
    return [];
  };

  // --- setup: owner + a paid clinic -----------------------------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('setup: bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;
  r = await req('POST', '/api/clinics', { name: 'Sunrise ABA Therapy', address_line1: '123 Test Ave', city: 'Dallas', state: 'TX', zip: '75201', phone: '2145550100' }, ownerCookie);
  check('setup: clinic created', r.status === 201);
  const clinicId = r.json.clinic.id;
  await q(`UPDATE clinics SET subscription_status = 'active', access_status = 'paid' WHERE id = $1`, [clinicId]);

  // A clinic user on their own clinic (for the 403s + the clinic chat).
  r = await req('POST', '/api/public/start-signup', {
    clinicName: 'Lakeside ABA', name: 'Lena Ortiz', email: 'lena@lakesideaba.com', password: 'Zenvy!2026-Secure',
  }, null, ip(70));
  check('setup: clinic signup created', r.status === 201 && r.json.clinic && r.json.clinic.id);
  const clinicUserClinicId = r.json.clinic.id;
  await q(`UPDATE users SET email_verified = TRUE WHERE email = 'lena@lakesideaba.com'`);
  await q(`UPDATE clinics SET subscription_status = 'active', access_status = 'paid' WHERE id = $1`, [clinicUserClinicId]);
  r = await req('POST', '/api/auth/login', { email: 'lena@lakesideaba.com', password: 'Zenvy!2026-Secure' });
  check('setup: clinic user can sign in', r.status === 200 && r.setCookie);
  const clinicCookie = r.setCookie;

  // --- knowledge CRUD (Super Admin only) --------------------------------------
  r = await req('POST', '/api/admin/ai/knowledge', { title: 'How to add a patient', content: 'Open Patients, press Add patient, fill the form.', category: 'howto' }, ownerCookie);
  check('knowledge: the owner can add an entry (201, active, category howto)',
    r.status === 201 && r.json.entry && r.json.entry.title === 'How to add a patient' && r.json.entry.is_active === true);
  const kbEntryId = r.json.entry.id;
  r = await req('POST', '/api/admin/ai/knowledge', { title: 'Bad entry', content: 'x', category: 'nope' }, ownerCookie);
  check('knowledge: an unknown category is 400', r.status === 400);
  r = await req('POST', '/api/admin/ai/knowledge', { title: '', content: 'x', category: 'howto' }, ownerCookie);
  check('knowledge: an empty title is 400', r.status === 400);
  r = await req('PATCH', `/api/admin/ai/knowledge/${kbEntryId}`, { content: 'Open Patients, press Add patient, fill the form, save.' }, ownerCookie);
  check('knowledge: the owner can edit an entry',
    r.status === 200 && r.json.entry.content.includes('save.'));
  r = await req('PATCH', `/api/admin/ai/knowledge/${kbEntryId}`, { is_active: false }, ownerCookie);
  check('knowledge: the owner can turn an entry off (the assistant stops using it)',
    r.status === 200 && r.json.entry.is_active === false);
  r = await req('GET', '/api/admin/ai/knowledge', undefined, ownerCookie);
  check('knowledge: the list shows the seeded entries + the new one',
    r.status === 200 && Array.isArray(r.json.knowledge) && r.json.knowledge.length === 17);
  r = await req('GET', '/api/admin/ai/knowledge?category=pricing', undefined, ownerCookie);
  check('knowledge: the category filter works',
    r.status === 200 && r.json.knowledge.length >= 1 && r.json.knowledge.every((e) => e.category === 'pricing'));
  r = await req('DELETE', `/api/admin/ai/knowledge/${kbEntryId}`, undefined, ownerCookie);
  check('knowledge: the owner can delete an entry', r.status === 200 && r.json.deleted && r.json.deleted.id === kbEntryId);
  r = await req('GET', '/api/admin/ai/knowledge', undefined, ownerCookie);
  check('knowledge: the deleted entry is gone (16 seeded entries left)',
    r.json.knowledge.length === 16);
  r = await req('POST', '/api/admin/ai/knowledge', { title: 'Clinic entry', content: 'x', category: 'howto' }, clinicCookie);
  check('knowledge: a clinic user CANNOT add an entry (403)',
    r.status === 403);
  r = await req('GET', '/api/admin/ai/knowledge', undefined, clinicCookie);
  check('knowledge: a clinic user CANNOT list the knowledge base (403)',
    r.status === 403);
  r = await req('PATCH', '/api/admin/ai/knowledge/1', { content: 'hijack' }, clinicCookie);
  check('knowledge: a clinic user CANNOT edit an entry (403)',
    r.status === 403);
  r = await req('GET', '/api/admin/ai/knowledge', undefined, undefined);
  check('knowledge: no session is 401', r.status === 401);

  // --- kill switch -------------------------------------------------------------
  r = await req('GET', '/api/admin/ai/settings', undefined, ownerCookie);
  check('settings: the widget is on by default', r.status === 200 && r.json.widgetEnabled === true);
  r = await req('GET', '/api/admin/ai/settings', undefined, clinicCookie);
  check('settings: a clinic user cannot read the settings (403)', r.status === 403);
  r = await req('POST', '/api/admin/ai/settings', { widgetEnabled: false }, ownerCookie);
  check('settings: the owner can turn the widget OFF with one switch',
    r.status === 200 && r.json.widgetEnabled === false);
  r = await req('GET', `/api/clinics/${clinicId}/agent/support-status`, undefined, ownerCookie);
  check('settings: the in-app status endpoint reports the widget off',
    r.status === 200 && r.json.widgetEnabled === false);
  r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'How much does Zenvy cost per month?' }, ownerCookie);
  check('settings: with the widget off, the in-app chat is 503 (not a silent failure)',
    r.status === 503);
  r = await req('POST', '/api/public/support/chat', { message: 'How much does Zenvy cost per month?' }, null, ip(71));
  check('settings: with the widget off, the Website 1 chat is 503 too',
    r.status === 503);
  r = await req('GET', '/api/public/support/status', undefined, null, ip(72));
  check('settings: the public status endpoint reports the widget off (the website hides the FAB)',
    r.status === 200 && r.json.widgetEnabled === false);
  r = await req('POST', '/api/admin/ai/settings', { widgetEnabled: true }, ownerCookie);
  check('settings: the owner can turn the widget back ON', r.status === 200 && r.json.widgetEnabled === true);
  r = await req('POST', '/api/admin/ai/settings', { widgetEnabled: 'yes' }, ownerCookie);
  check('settings: a non-boolean value is 400', r.status === 400);

  // --- clinic chat: KB answer, fallback, clinic data ---------------------------
  const sessionA = 'pass23-session-a';
  r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'How much does Zenvy cost per month?', sessionId: sessionA }, ownerCookie);
  check('chat (KB): a pricing question is answered from the knowledge base — $500 Core, 1,000 claims',
    r.status === 200 && r.json.mode === 'grounded' && /Core Clinic is \$500\/month/.test(r.json.answer)
    && /1,000 electronic claims/.test(r.json.answer));
  check('chat (KB): with no Gemini key the answer carries the honest not-connected note',
    /AI chat is not connected yet/.test(r.json.note || ''));
  check('chat (KB): the server echoes the session id back',
    r.json.sessionId === sessionA);
  r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'What will our revenue be next year?', sessionId: 'pass23-session-fallback' }, ownerCookie);
  check('chat (fallback): an off-topic question gets the EXACT fallback phrase — word for word',
    r.status === 200 && r.json.answer === FALLBACK_PHRASE && r.json.mode === 'grounded');
  r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'How many denials do we have?', sessionId: 'pass23-session-denials' }, ownerCookie);
  check('chat (clinic data): a denials question still answers from the clinic real data (the Pass 11 contract is kept)',
    r.status === 200 && /no open denials/i.test(r.json.answer));
  r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'Zenvy ki qeemat kitni hai?', sessionId: 'pass23-session-urdu' }, ownerCookie);
  check('chat (KB, Urdu): an Urdu pricing question still finds the pricing entry',
    r.status === 200 && /Core Clinic is \$500\/month/.test(r.json.answer));
  r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: '   ' }, ownerCookie);
  check('chat: an empty message is 400', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicUserClinicId}/agent/chat`, { message: 'How much does Zenvy cost per month?', sessionId: 'pass23-session-clinic-user' }, clinicCookie);
  check('chat: a clinic user can chat on their own clinic',
    r.status === 200 && /Core Clinic is \$500\/month/.test(r.json.answer));
  r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'How much does Zenvy cost per month?' }, clinicCookie);
  check('chat: a clinic user is refused another clinic (403)', r.status === 403);

  // --- PHI blocking --------------------------------------------------------------
  const sessionPhi = 'pass23-session-phi';
  r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'My patient SSN is 123-45-6789, can you check the claim?', sessionId: sessionPhi }, ownerCookie);
  check('phi: a dashed SSN is refused with the short message (never sent to the LLM, phiBlocked true)',
    r.status === 200 && r.json.phiBlocked === true && r.json.answer === phiRefusal('en'));
  r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'The number is 123456789, what does it mean?', sessionId: sessionPhi }, ownerCookie);
  check('phi: a bare 9-digit run is refused too', r.status === 200 && r.json.phiBlocked === true);
  const phiLog = (await q('SELECT * FROM ai_chat_logs WHERE clinic_id = $1 AND session_id = $2', [clinicId, sessionPhi])).rows[0];
  check('phi: the chat log stores the redaction, never the raw SSN',
    phiLog && asMsgs(phiLog.messages).every((m) => !/123-45-6789/.test(m.text) && !/123456789/.test(m.text))
    && asMsgs(phiLog.messages).some((m) => /\[message removed — possible personal information\]/.test(m.text)));
  const phiAudit = (await q(`SELECT detail FROM audit_log WHERE action = 'chat' AND clinic_id = $1`, [clinicId])).rows;
  check('phi: no audit row carries the SSN either',
    phiAudit.every((row) => !/123-45-6789|123456789/.test(JSON.stringify(row.detail || {}))));

  // --- chat logging ----------------------------------------------------------------
  const logA = (await q('SELECT * FROM ai_chat_logs WHERE clinic_id = $1 AND session_id = $2', [clinicId, sessionA])).rows[0];
  check('logging: the clinic chat is stored under its session id (user + agent turns)',
    logA && asMsgs(logA.messages).length === 2
    && asMsgs(logA.messages)[0].role === 'user'
    && asMsgs(logA.messages)[0].text === 'How much does Zenvy cost per month?'
    && asMsgs(logA.messages)[1].role === 'agent'
    && asMsgs(logA.messages)[1].mode === 'grounded');
  check('logging: a second turn appends to the same log row (one row per session)',
    (await (async () => {
      await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'How do I appeal a denial?', sessionId: sessionA }, ownerCookie);
      return (await q('SELECT count(*)::int AS n FROM ai_chat_logs WHERE clinic_id = $1 AND session_id = $2', [clinicId, sessionA])).rows[0].n;
    })()) === 1
    && asMsgs((await q('SELECT messages FROM ai_chat_logs WHERE clinic_id = $1 AND session_id = $2', [clinicId, sessionA])).rows[0].messages).length === 4);
  const chatAudit = (await q(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'chat' AND clinic_id = $1`, [clinicId])).rows[0].n;
  check('logging: every chat turn writes an audit row', chatAudit >= 5);

  // --- human escalation ---------------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/agent/escalate`, { sessionId: sessionA }, ownerCookie);
  check('escalate: a ticket is created from the chat session',
    r.status === 200 && r.json.ticketId);
  const ticketId = r.json.ticketId;
  const ticket = (await q('SELECT * FROM ai_support_tickets WHERE id = $1', [ticketId])).rows[0];
  check('escalate: the ticket is open + priority high, linked to the chat log, with the summary attached',
    ticket && ticket.status === 'open' && ticket.priority === 'high'
    && ticket.chat_log_id === logA.id
    && /First question: How much does Zenvy cost per month\?/.test(ticket.summary || ''));
  const escalatedLog = (await q('SELECT escalated FROM ai_chat_logs WHERE id = $1', [logA.id])).rows[0];
  check('escalate: the chat log is marked escalated', escalatedLog && escalatedLog.escalated === true);
  r = await req('POST', `/api/clinics/${clinicId}/agent/escalate`, {}, ownerCookie);
  check('escalate: no session id is 400', r.status === 400);
  r = await req('GET', '/api/admin/ai/tickets', undefined, ownerCookie);
  check('tickets: the admin list shows the new ticket (high priority, open)',
    r.status === 200 && r.json.tickets.some((t) => t.id === ticketId && t.priority === 'high' && t.status === 'open'));
  r = await req('GET', '/api/admin/ai/tickets', undefined, clinicCookie);
  check('tickets: a clinic user cannot list tickets (403)', r.status === 403);
  r = await req('PATCH', `/api/admin/ai/tickets/${ticketId}`, { status: 'in_progress' }, ownerCookie);
  check('tickets: the owner can move a ticket to in_progress',
    r.status === 200 && r.json.ticket.status === 'in_progress');
  r = await req('PATCH', `/api/admin/ai/tickets/${ticketId}`, { status: 'resolved' }, ownerCookie);
  check('tickets: the owner can resolve a ticket (resolved_at set)',
    r.status === 200 && r.json.ticket.status === 'resolved' && r.json.ticket.resolved_at);
  r = await req('PATCH', `/api/admin/ai/tickets/${ticketId}`, { status: 'bogus' }, ownerCookie);
  check('tickets: a bogus status is 400', r.status === 400);

  // --- most-asked questions -------------------------------------------------------------
  await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'How much does Zenvy cost per month?', sessionId: 'pass23-session-most-1' }, ownerCookie);
  await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'How much does Zenvy cost per month?', sessionId: 'pass23-session-most-2' }, ownerCookie);
  r = await req('GET', '/api/admin/ai/most-asked', undefined, ownerCookie);
  check('most-asked: the pricing question is the top question (asked in 4 sessions: the KB test, the clinic-user chat + these 2)',
    r.status === 200 && Array.isArray(r.json.mostAsked) && r.json.mostAsked.length >= 1
    && r.json.mostAsked[0].question === 'how much does zenvy cost per month?'
    && r.json.mostAsked[0].count === 4);
  check('most-asked: a clinic user cannot read it (403)',
    (await req('GET', '/api/admin/ai/most-asked', undefined, clinicCookie)).status === 403);
  r = await req('GET', '/api/admin/ai/chat-logs', undefined, ownerCookie);
  check('chat-logs: the admin list shows the stored conversations (newest first)',
    r.status === 200 && Array.isArray(r.json.logs) && r.json.logs.length >= 3
    && r.json.logs[0].session_id);
  r = await req('GET', `/api/admin/ai/chat-logs/${logA.id}`, undefined, ownerCookie);
  check('chat-logs: one conversation returns its messages',
    r.status === 200 && asMsgs(r.json.log.messages).length >= 4);
  r = await req('GET', '/api/admin/ai/chat-logs', undefined, clinicCookie);
  check('chat-logs: a clinic user cannot read them (403)', r.status === 403);

  // --- public Website 1 endpoint -----------------------------------------------------------
  r = await req('POST', '/api/public/support/chat', { message: 'How do I appeal a denial?', sessionId: 'pass23-web-1' }, null, ip(80));
  check('public: no auth needed — a how-to question is answered from the knowledge base',
    r.status === 200 && /Download appeal PDF/.test(r.json.answer) && r.json.mode === 'grounded');
  check('public: the answer never carries clinic data (no patient initials, no clinic dollar amounts)',
    !/L\.M\.|Sunrise|550\.00/.test(r.json.answer));
  r = await req('POST', '/api/public/support/chat', { message: 'How many denials do we have?', sessionId: 'pass23-web-2' }, null, ip(81));
  check('public: a clinic-data question gets the exact fallback phrase (the public endpoint has no clinic context)',
    r.status === 200 && r.json.answer === FALLBACK_PHRASE);
  r = await req('POST', '/api/public/support/chat', { message: 'My patient SSN is 123-45-6789', sessionId: 'pass23-web-3' }, null, ip(82));
  const webPhiLog = (await q(`SELECT messages FROM ai_chat_logs WHERE clinic_id IS NULL AND session_id = 'pass23-web-3'`)).rows[0];
  check('public: an SSN is refused the same way (phiBlocked, no raw number stored)',
    r.status === 200 && r.json.phiBlocked === true
    && webPhiLog && asMsgs(webPhiLog.messages).every((m) => !/123-45-6789/.test(m.text)));
  r = await req('POST', '/api/public/support/chat', { message: 'How much does Zenvy cost?', website: 'http://spam.example' }, null, ip(83));
  check('public: a filled honeypot is 400 (and never names the honeypot)',
    r.status === 400 && !/honeypot/i.test(r.json.error || ''));
  r = await req('POST', '/api/public/support/chat', { message: '' }, null, ip(84));
  check('public: an empty message is 400', r.status === 400);
  // Rate limit: 5/hour per IP — the 6th call from one IP is 429.
  let rateStatuses = [];
  for (let i = 0; i < 6; i++) {
    const rr = await req('POST', '/api/public/support/chat', { message: 'How much does Zenvy cost per month?', sessionId: `pass23-web-rate-${i}` }, null, ip(99));
    rateStatuses.push(rr.status);
  }
  check('public: 5 chats per hour per IP pass, the 6th is rate-limited (429)',
    rateStatuses.slice(0, 5).every((s) => s === 200) && rateStatuses[5] === 429);
  // CORS: the website origin is allowed, any other origin is not.
  r = await req('OPTIONS', '/api/public/support/chat', null, null, { Origin: 'https://zenvydigitals.online' });
  check('public: a preflight from the website origin answers 204 with the CORS allowlist',
    r.status === 204 && r.headers.get('access-control-allow-origin') === 'https://zenvydigitals.online');
  r = await req('POST', '/api/public/support/chat', { message: 'How much does Zenvy cost per month?', sessionId: 'pass23-web-cors' }, null, { Origin: 'https://zenvydigitals.online', 'X-Forwarded-For': '10.0.0.85' });
  check('public: a real call from the website origin carries the CORS header',
    r.status === 200 && r.headers.get('access-control-allow-origin') === 'https://zenvydigitals.online');
  r = await req('POST', '/api/public/support/chat', { message: 'How much does Zenvy cost per month?', sessionId: 'pass23-web-evil' }, null, { Origin: 'https://evil.example', 'X-Forwarded-For': '10.0.0.86' });
  check('public: another origin gets NO CORS header (the browser refuses the cross-origin call)',
    r.status === 200 && !r.headers.get('access-control-allow-origin'));
  // Public escalation: a website visitor's chat becomes a ticket too.
  await req('POST', '/api/public/support/chat', { message: 'How do I appeal a denial?', sessionId: 'pass23-web-esc' }, null, ip(87));
  r = await req('POST', '/api/public/support/escalate', { sessionId: 'pass23-web-esc', name: 'Dana', email: 'dana@clinic.com' }, null, ip(88));
  check('public escalate: a website visitor can raise a priority ticket from their chat',
    r.status === 200 && r.json.ticketId);
  const webTicket = (await q('SELECT * FROM ai_support_tickets WHERE id = $1', [r.json.ticketId])).rows[0];
  check('public escalate: the ticket is open + high, clinic-free, with the visitor contact + the chat summary',
    webTicket && webTicket.status === 'open' && webTicket.priority === 'high'
    && webTicket.clinic_id === null && webTicket.contact_name === 'Dana'
    && webTicket.contact_email === 'dana@clinic.com'
    && /First question: How do I appeal a denial\?/.test(webTicket.summary || ''));
  r = await req('POST', '/api/public/support/escalate', {}, null, ip(89));
  check('public escalate: no session id is 400', r.status === 400);

  // --- vm renders ------------------------------------------------------------------------
  // The Pass 21/22 vm harness — the frontend bundle loads in a vm and
  // the AI Support tab + the Agent chat card are rendered there. No
  // network, no DOM.
  const root = path.join(__dirname, '..');
  const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const agentJs = fs.readFileSync(path.join(root, 'public', 'agent.js'), 'utf8');
  const els = {};
  class FakeEl {
    constructor(tag) { this.tagName = tag; this.children = []; this._innerHTML = ''; this._attrs = {}; this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } }; this.classList = { add() {}, remove() {}, contains() { return false; }, toggle() { return false; } }; }
    set innerHTML(v) { this._innerHTML = String(v); }
    get innerHTML() { return this._innerHTML; }
    appendChild(c) { this.children.push(c); return c; }
    addEventListener() {} removeEventListener() {} setAttribute(k, v) { this._attrs[k] = String(v); }
    getAttribute(k) { return this._attrs[k] ?? null; }
    querySelector() { return null; } querySelectorAll() { return []; } closest() { return null; }
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 }; }
    focus() {} click() {} scrollIntoView() {}
  }
  const elFor = (id) => { if (!els[id]) { const e = new FakeEl('div'); e.id = id; els[id] = e; } return els[id]; };
  const documentStub = {
    getElementById: (id) => elFor(id),
    querySelector: (sel) => (/^#[A-Za-z][\w-]*$/.test(sel) ? elFor(sel.slice(1)) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (tag) => new FakeEl(tag),
    documentElement: { dataset: {}, style: { _props: {}, setProperty(k, v) { this._props[k] = v; }, removeProperty(k) { delete this._props[k]; }, getPropertyValue(k) { return this._props[k] || ''; } } },
    body: new FakeEl('body'),
  };
  const fetchStub = async (url) => {
    const u = String(url);
    if (u.includes('/api/auth/me') || u.includes('/api/auth/status')) {
      return { ok: false, status: 401, json: async () => ({}), headers: { get: () => null } };
    }
    const json = async () => {
      if (u.includes('/api/admin/ai/knowledge')) return {
        knowledge: [
          { id: 1, title: 'How much does Zenvy cost?', content: 'Core Clinic is $500 per month.', category: 'pricing', is_active: true, updated_at: '2026-12-05T00:00:00.000Z' },
          { id: 2, title: 'Appeal a denial', content: 'Open the claim and press Download appeal PDF.', category: 'howto', is_active: false, updated_at: '2026-12-05T00:00:00.000Z' },
        ],
      };
      if (u.includes('/api/admin/ai/settings')) return { widgetEnabled: true };
      if (u.includes('/api/admin/ai/most-asked')) return { mostAsked: [{ question: 'how much does zenvy cost per month?', count: 3 }] };
      if (u.includes('/api/admin/ai/tickets')) return { tickets: [{ id: 7, summary: 'First question: How much does Zenvy cost per month?', status: 'open', priority: 'high', created_at: '2026-12-05T00:00:00.000Z' }], total: 1 };
      if (u.includes('/api/admin/ai/chat-logs')) return { logs: [{ id: 9, clinic_id: 1, session_id: 'pass23-session-a', messages: [{ role: 'user', text: 'How much does Zenvy cost per month?', at: '2026-12-05T00:00:00.000Z', source: 'clinic' }], started_at: '2026-12-05T00:00:00.000Z', escalated: true }], total: 1 };
      if (u.includes('/api/clinics/1/agent/support-status')) return { widgetEnabled: false };
      if (u.includes('/api/clinics/1/agent/panel')) return { watch: [], counts: {}, tasks: [], widgetEnabled: false };
      if (u.includes('/api/clinics/1/agent/tasks')) return { tasks: [] };
      return { ok: true };
    };
    return { ok: true, status: 200, json, headers: { get: () => null } };
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fetchStub,
    URLSearchParams,
    document: documentStub,
    location: { search: '', pathname: '/', href: 'http://127.0.0.1/', hash: '' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    navigator: {},
    innerWidth: 1280, innerHeight: 900,
    localStorage: { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    FileReader: class { readAsDataURL() {} readAsText() {} },
    Image: class { constructor() { this.onload = null; } set src(v) { if (this.onload) this.onload(); } },
    FormData: class { constructor(f) { this._f = f; } *entries() { yield* (this._f._formData || []); } },
    confirm: () => true,
    alert: () => {},
    performance: { now: () => Date.now() },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
    Blob: class {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const combined = appJs + '\n' + agentJs + '\n;globalThis.__test = { renderAiSupport, renderAgent, agentCheckSupportStatus, state, esc };';
  vm.runInContext(combined, sandbox, { filename: 'pass23-vm-bundle.js' });
  check('vm: frontend app.js + agent.js load without throwing', true);
  const T = sandbox.__test;
  T.state.user = { id: 1, name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', role: 'owner', clinic_id: null };
  T.state.clinicId = 1;
  T.state.clinics = [{ id: 1, name: 'Sunrise ABA Therapy', city: 'Dallas', state: 'TX' }];
  T.state.branding = {};
  T.state.cache = {};

  const aiHtml = await T.renderAiSupport();
  check('vm: the AI Support tab renders the kill switch (ON), the knowledge form and the seeded entries',
    /AI Knowledge &amp; Chat Logs/.test(aiHtml) && /Support widget:.*ON/.test(aiHtml)
    && /data-action="ai-widget-toggle"/.test(aiHtml) && /id="aiKbTitle"/.test(aiHtml)
    && /id="aiKbContent"/.test(aiHtml) && /How much does Zenvy cost\?/.test(aiHtml)
    && /data-action="ai-kb-edit"/.test(aiHtml) && /data-action="ai-kb-delete"/.test(aiHtml));
  check('vm: the AI Support tab renders most-asked questions, tickets and past conversations',
    /Most-asked questions/.test(aiHtml) && /how much does zenvy cost per month\?/.test(aiHtml)
    && /Support tickets/.test(aiHtml) && /First question: How much does Zenvy cost/.test(aiHtml)
    && /data-action="ai-ticket-status"/.test(aiHtml) && /Past AI conversations/.test(aiHtml)
    && /data-action="ai-log-view"/.test(aiHtml));
  check('vm: the AI Support tab states the exact fallback phrase and the never-auto-opens rule',
    /I don't have the exact answer to that—let me connect you with our live support specialist/.test(aiHtml)
    && /never auto-opens/.test(aiHtml));

  const agentHtml = await T.renderAgent();
  check('vm: the Agent chat card carries the permanent PHI warning (never paste patient names, SSNs or DOBs)',
    /Never share patient names, Social Security numbers, or dates of birth here/.test(agentHtml));
  check('vm: the Agent chat card carries the Talk to Human Support button',
    /id="agentEscalateBtn"/.test(agentHtml) && /Talk to Human Support/.test(agentHtml));
  // The panel payload says the widget is OFF, so renderAgent hides the FAB itself.
  check('vm: with the widget off, the panel render hides the floating button',
    elFor('agentFab').style.display === 'none');
  // The sign-in path (initAgentFloat) checks the status endpoint directly.
  elFor('agentFab').style.display = '';
  await T.agentCheckSupportStatus();
  check('vm: the direct status check hides the floating button too',
    elFor('agentFab').style.display === 'none');
  await new Promise((resolve) => setTimeout(resolve, 100));

  // --- static checks: the floating panel + the Website 1 widget ------------------
  const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  check('frontend: the floating panel carries the PHI warning + the escalate button + the off note',
    /Never share patient names, Social Security numbers, or dates of birth here/.test(indexHtml)
    && /id="agentFloatEscalateBtn"/.test(indexHtml) && /Talk to Human Support/.test(indexHtml)
    && /id="agentFloatOffNote"/.test(indexHtml));
  const siteDir = path.join(__dirname, '..', '..', 'zenvy-website-deploy');
  const siteHtml = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8');
  check('website: the widget is present (button + panel + the public support endpoint)',
    /id="zswFab"/.test(siteHtml) && /id="zswPanel"/.test(siteHtml)
    && siteHtml.includes('https://app.zenvydigitals.online/api/public/support'));
  check('website: the widget carries the PHI warning + the Talk to Human Support button',
    /Never share patient names, Social Security numbers, or dates of birth here/.test(siteHtml)
    && /id="zswEscalate"/.test(siteHtml) && /Talk to Human Support/.test(siteHtml));
  check('website: the widget never auto-opens (hidden by default, opens only on the button click)',
    /id="zswFab"[^>]*hidden/.test(siteHtml) && /id="zswPanel" hidden/.test(siteHtml)
    && /The widget never opens itself/.test(siteHtml));
  check('website: the widget adds no "free trial" wording',
    !/free trial/i.test(siteHtml));
  const twinHtml = fs.readFileSync(path.join(siteDir, 'zenvy-digitals-website.html'), 'utf8');
  check('website: the twin file is in sync with index.html', twinHtml === siteHtml);

  server.close();
  console.log(`\nPASS: ${passed} checks passed.`);
  process.exit(0);
}

main().catch((err) => { console.error('\nFAIL:', err); process.exit(1); });
