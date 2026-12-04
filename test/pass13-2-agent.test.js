'use strict';

/**
 * Pass 13.2 verification test — Zenvy Agent upgrade (item 13) +
 * floating agent + voice + call-prep (follow-up 5).
 *
 * Covers (real Express app over HTTP against pg-mem, plus direct
 * unit checks of src/agent.js):
 *   - RICH grounded answers: a denial answer carries a table (claim /
 *     payer / code / amount / deadline) with the clinic's real rows
 *     and suggested follow-up chips; an AR answer lists the oldest
 *     items oldest-first.
 *   - MULTI-INTENT (B8e): "What is my total open AR and how many
 *     open denials?" answers BOTH parts — the old code answered only
 *     the denial half. Single-intent answers are unchanged.
 *   - GROUNDING correctness: units math (1 unit = 15 minutes,
 *     hours x 4 = units, 40 units = 10 hours), CO-97 meaning reused
 *     from the appeal templates, timely-filing bands (ok >30,
 *     due-soon 15-30, urgent 8-14, expiring 0-7, expired) with the
 *     clinic's most urgent claim, AR oldest-first ordering.
 *   - PREPARE A CALL (honest scope): the 7th action + chat intent
 *     build a payer phone script from real data — payer, claim,
 *     denial code + amount, what to ask for, exactly what to say.
 *     The script NEVER contains an invented phone number (no number
 *     is stored in the app; the script says to use the card/portal).
 *     The action is read-only (viewers may run it) and its approval
 *     note says nothing was dialled. No "Call now" / dial UI exists.
 *   - TASK-RUN intent: "Prepare a call about the oldest denial"
 *     parses to kind prepare-call, runs its steps, and completes
 *     with the script in the result.
 *   - LATENCY: grounded chat answers within 5s locally (parallel
 *     facts); task polling interval is 1s (frontend string check in
 *     pass13-2-frontend.test.js).
 *   - VOICE: mic + read-aloud are feature-detected (controls appear
 *     only where the browser supports them) and read-aloud speaks
 *     the answer (wiring check: agentSpeak guards on the toggle +
 *     speechSynthesis).
 *
 * Run with: node test/pass13-2-agent.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-2-agent';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;
delete process.env.GEMINI_API_KEY;

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const agentJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'agent.js'), 'utf8');
const agentSrc = require('../src/agent');
const PHONE_RE = /\b\d{3}[-. ]\d{3}[-. ]\d{4}\b|\(\d{3}\)\s*\d{3}[-. ]\d{4}/;

async function main() {
  /* --- direct unit checks (no HTTP) ---------------------------------- */
  check('CO-97 meaning is reused from the appeal templates',
    agentSrc.codeMeaning('CO-97') === 'the benefit for this service is included in the payment for another service already adjudicated');
  check('DENIAL_MEANINGS covers all 8 template codes', Object.keys(agentSrc.DENIAL_MEANINGS).length === 8);
  check('prepare-call is a known action, and it is NOT a write action',
    agentSrc.ACTION_NAMES.includes('prepare-call') && !agentSrc.WRITE_ACTIONS.has('prepare-call'));

  const facts = {
    openDenials: 2, deniedBalance: 550,
    denials: [
      { claimId: 1, patientInitials: 'L.M.', payer: 'UHC', denialCode: 'CO-97', balance: 400, appealDeadline: '2026-12-12', dateOfService: '2026-11-01', cptCode: '97153', billed: 400 },
      { claimId: 2, patientInitials: 'A.B.', payer: 'Aetna', denialCode: 'CO-16', balance: 150, appealDeadline: '2026-12-20', dateOfService: '2026-11-05', cptCode: '97155', billed: 150 },
    ],
    openAr: 550, openArClaims: 2,
    arBuckets: { '0-30': { count: 0, balance: 0 }, '31-60': { count: 0, balance: 0 }, '61-90': { count: 1, balance: 150 }, '90+': { count: 1, balance: 400 } },
    ar90Plus: 400, ar90PlusCount: 1,
    unpaid: [
      { claimId: 1, patientInitials: 'L.M.', payer: 'UHC', balance: 400, ageDays: 95 },
      { claimId: 2, patientInitials: 'A.B.', payer: 'Aetna', balance: 150, ageDays: 70 },
    ],
    expiringAuths: [{ authNumber: 'AUTH-1', patientInitials: 'L.M.', daysLeft: 5, unitsRemaining: 10, endDate: '2026-12-08', totalUnits: 40, unitsUsed: 30 }],
    auths: [{ authNumber: 'AUTH-1', patientInitials: 'L.M.', daysLeft: 5, unitsRemaining: 10, endDate: '2026-12-08', totalUnits: 40, unitsUsed: 30 }],
    totalAuths: 1, recoveredThisMonth: 240, paidClaimsThisMonth: 1, paidClaims: 3,
    draftBalance: 480, draftClaims: 2, totalClaims: 6, activePatients: 3,
    timelyFiling: {
      items: [{ claim_id: 1, patient_initials: 'L.M.', deadline: '2026-12-12', days_left: 9, band: 'urgent', limit_days: 365, limit_source: 'default-365' }],
      counts: { ok: 3, 'due-soon': 0, urgent: 1, expiring: 0, expired: 0, filed: 2 }, attention: 1,
    },
    hasData: true,
  };

  // Multi-intent (B8e)
  const both = agentSrc.groundedAnswerRich('What is my total open AR and how many open denials?', facts, 'en');
  check('B8e: two-part question answers BOTH parts (AR total + denial count)',
    /550\.00/.test(both.answer) && /2 open denial/.test(both.answer));
  check('B8e: two-part answer carries both tables', both.tables.length === 2
    && both.tables[0].headers.includes('Code') && both.tables[1].headers.includes('Balance'));
  check('B8e: two-part answer suggests follow-up chips', both.followUps.length > 0 && both.followUps.includes('Draft the appeal for the oldest denial'));
  // Single-intent answers unchanged
  const denialOnly = agentSrc.groundedAnswer('How many denials do we have?', facts, 'en');
  check('single-intent denial answer is unchanged', denialOnly.startsWith('You have 2 open denials, $550.00 in total:'));
  check('unanswerable question still refuses with no numbers',
    /can.t answer that from your clinic/i.test(agentSrc.groundedAnswer('What will our revenue be next year?', facts, 'en'))
    && !/\$\d/.test(agentSrc.groundedAnswer('What will our revenue be next year?', facts, 'en')));
  // Units math
  const units = agentSrc.groundedAnswer('How many units are left on the authorization?', facts, 'en');
  check('units math: 1 unit = 15 minutes, hours x 4 = units', units.includes('1 unit = 15 minutes') && units.includes('hours × 4 = units'));
  check('units math: 40 total units = 10 hours, 10 left = 2.5 hours', units.includes('40 total units — that is 10 hours') && units.includes('10 left (2.5 hours'));
  // CO-97 meaning
  const code = agentSrc.groundedAnswer('What does CO-97 mean?', facts, 'en');
  check('CO-97 meaning comes from the appeal templates', code.includes('the benefit for this service is included in the payment for another service already adjudicated'));
  check('CO-97 answer lists the clinic’s open CO-97 denial', code.includes('Claim #1 (L.M.) — $400.00'));
  // Timely filing
  const tf = agentSrc.groundedAnswer('Which claims are close to the timely filing deadline?', facts, 'en');
  check('timely filing explains the bands', tf.includes('due soon (15–30 days)') && tf.includes('urgent (8–14 days)') && tf.includes('365-day default'));
  check('timely filing names the most urgent claim with its deadline', tf.includes('claim #1 (L.M.) — deadline 2026-12-12, 9 days left'));
  const tfRich = agentSrc.groundedAnswerRich('Which claims are close to the timely filing deadline?', facts, 'en');
  check('timely filing carries a table with the band', tfRich.tables.length === 1 && tfRich.tables[0].headers.includes('Band') && tfRich.tables[0].rows[0][4] === 'urgent');
  // AR oldest-first
  const ar = agentSrc.groundedAnswerRich('What is our open AR?', facts, 'en');
  check('AR answer names the oldest claim first', ar.answer.includes('The oldest is claim #1 — $400.00, 95 days old'));
  check('AR table lists the oldest items first', ar.tables.length === 1 && ar.tables[0].rows[0][0] === '#1' && ar.tables[0].rows[0][2] === '95');
  // Call script — real data only, never a phone number
  const script = agentSrc.buildCallScript(facts, 'en');
  check('call script targets the most urgent denial first', script.available && script.kind === 'denial' && script.claimId === 1 && script.denialCode === 'CO-97');
  check('call script carries the real payer, claim, amount and deadline',
    script.title.includes('UHC') && script.title.includes('#1') && script.title.includes('$400.00') && script.script.includes('2026-12-12'));
  check('call script says the payer number must come from the card/portal (none stored)',
    script.phoneNote.includes('no payer phone number stored') && script.phoneNote.includes('insurance card'));
  check('call script contains NO phone number anywhere', !PHONE_RE.test(script.title + script.phoneNote + script.script));
  const emptyScript = agentSrc.buildCallScript({ denials: [], unpaid: [], expiringAuths: [] }, 'en');
  check('call script says plainly when there is nothing to call about', !emptyScript.available && /nothing to call about/i.test(emptyScript.text));

  /* --- HTTP: chat + actions + task-run -------------------------------- */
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
  require('../src/db').setPool(memPool);
  await require('../src/migrate').migrate();
  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = global.fetch;
  let cookie = '';
  async function req(method, p, body, useCookie) {
    const headers = { 'Content-Type': 'application/json' };
    const c = useCookie !== undefined ? useCookie : cookie;
    if (c) headers.Cookie = c;
    const r = await realFetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;
  try {
    let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
    check('http: bootstrap owner created', r.status === 201);
    r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
    check('http: owner login works', r.status === 200 && !!cookie);
    const ownerCookie = cookie;
    r = await req('POST', '/api/clinics', { name: 'Agent Clinic', city: 'Columbus', state: 'OH' }, ownerCookie);
    check('http: clinic created', r.status === 201);
    const clinicId = r.json.clinic.id;
    await memPool.query("UPDATE clinics SET subscription_status = 'active', baa_signed = TRUE WHERE id = $1", [clinicId]);
    const hash = await bcrypt.hash('password123', 10);
    await memPool.query(
      "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic Owner', 'clinic-owner@example.com', $2, 'owner', TRUE)",
      [clinicId, hash]
    );
    await memPool.query(
      "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic Viewer', 'clinic-viewer@example.com', $2, 'viewer', TRUE)",
      [clinicId, hash]
    );
    r = await req('POST', '/api/auth/login', { email: 'clinic-owner@example.com', password: 'password123' });
    check('http: clinic owner login works', r.status === 200 && !!r.setCookie);
    const clinicCookie = r.setCookie;
    r = await req('POST', '/api/auth/login', { email: 'clinic-viewer@example.com', password: 'password123' });
    check('http: clinic viewer login works', r.status === 200 && !!r.setCookie);
    const viewerCookie = r.setCookie;
    r = await req('POST', `/api/clinics/${clinicId}/demo/load`, {}, clinicCookie);
    check('http: demo data loaded', r.status === 201);
    const denials = await req('GET', `/api/clinics/${clinicId}/denials`, undefined, clinicCookie);
    const co97 = (denials.json.denials || []).find((d) => d.denial_code === 'CO-97' && d.status === 'open');
    check('http: sample data has an open CO-97 denial', !!co97);

    // Chat: rich multi-intent answer over HTTP
    const t0 = Date.now();
    r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'What is my total open AR and how many open denials?' }, clinicCookie);
    const ms = Date.now() - t0;
    check('http: chat answers both parts over the wire', r.status === 200 && r.json.mode === 'grounded'
      && /open denial/.test(r.json.answer) && /Open AR is \$/.test(r.json.answer));
    check('http: chat carries tables + follow-ups', Array.isArray(r.json.tables) && r.json.tables.length === 2
      && Array.isArray(r.json.followUps) && r.json.followUps.length > 0);
    check('http: chat denial table has the real claim row', r.json.tables[0].rows.some((row) => row[0] === `#${co97.claim_id}` && row[3] === 'CO-97'));
    check(`http: grounded chat answers within 5s locally (${ms}ms)`, ms < 5000);
    console.log(`[test] grounded chat latency: ${ms}ms`);
    r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'What does CO-97 mean?' }, clinicCookie);
    check('http: CO-97 question answers the meaning + the real denial', r.status === 200
      && r.json.answer.includes('included in the payment for another service already adjudicated')
      && r.json.answer.includes(`#${co97.claim_id}`));
    r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'Prepare a call about the oldest denial' }, clinicCookie);
    check('http: call-prep chat answer has the script and no phone number', r.status === 200
      && /Phone number: this clinic has no payer phone number stored/.test(r.json.answer)
      && !PHONE_RE.test(r.json.answer));

    // prepare-call action (read-only: viewers may run it)
    r = await req('POST', `/api/clinics/${clinicId}/agent/actions`, { action: 'prepare-call', params: {} }, clinicCookie);
    check('http: prepare-call action returns a script from real data', r.status === 200
      && r.json.result && r.json.result.script && r.json.result.script.available
      && r.json.result.script.denialCode === 'CO-97');
    check('http: prepare-call script has no invented phone number',
      !PHONE_RE.test(JSON.stringify(r.json.result.script)));
    check('http: prepare-call approval note says nothing was dialled',
      /Nothing was dialled/.test(r.json.approvalNote || ''));
    r = await req('POST', `/api/clinics/${clinicId}/agent/actions`, { action: 'prepare-call', params: {} }, viewerCookie);
    check('http: viewer CAN run the read-only prepare-call action', r.status === 200);
    r = await req('POST', `/api/clinics/${clinicId}/agent/actions`, { action: 'send-to-payer', params: {} }, clinicCookie);
    check('http: unknown action is still 400', r.status === 400);

    // Task-run: plain-words call prep
    r = await req('POST', `/api/clinics/${clinicId}/agent/tasks`, { message: 'Prepare a call about the oldest denial' }, clinicCookie);
    check('http: call-prep task starts (202)', r.status === 202 && r.json.task && r.json.task.id);
    const taskId = r.json.task.id;
    check('http: call-prep task parses to kind prepare-call', r.json.task.kind === 'prepare-call' || (r.json.task.title || '').includes('call'));
    let task = null;
    for (let i = 0; i < 30; i++) {
      await new Promise((res) => setTimeout(res, 500));
      const tr = await req('GET', `/api/clinics/${clinicId}/agent/tasks/${taskId}`, undefined, clinicCookie);
      task = tr.json.task;
      if (task && (task.status === 'done' || task.status === 'failed')) break;
    }
    check('http: call-prep task completes', task && task.status === 'done');
    check('http: call-prep task result carries the script (no phone number)',
      task && task.result && task.result.data && task.result.data.script
      && task.result.data.script.available && !PHONE_RE.test(JSON.stringify(task.result.data.script)));
    check('http: call-prep task steps all ran', task && task.stepsTotal >= 3 && task.stepsDone === task.stepsTotal);
  } finally {
    server.close();
  }

  /* --- static: voice + no-call UI ------------------------------------- */
  check('voice: mic is wired through the feature-detect helper', agentJs.includes('agentWireMic') && agentJs.includes('agentMicSupported()'));
  check('voice: read-aloud is wired through the feature-detect helper', agentJs.includes('agentWireReadAloud') && agentJs.includes('agentSpeechSupported()'));
  check('voice: read-aloud speaks the agent answer', agentJs.includes('agentSpeak(r.answer)'));
  check('voice: task completion is announced when read-aloud is on', agentJs.includes('agentSpeak(`Your task'));
  check('voice: mic button only appears when supported (hidden otherwise)', agentJs.includes("if (!btn || !input || !agentMicSupported()) return;"));
  check('voice: read-aloud toggle only appears when supported', agentJs.includes("if (!btn || !agentSpeechSupported()) return;"));
  check('no-call: no "Call now" wording in the agent UI (only in comments stating the ban)',
    agentJs.split('\n').every((l) => !l.includes('Call now') || l.trim().startsWith('*') || l.trim().startsWith('//')));
  check('no-call: no dial/calling state in the agent UI (only the comment stating the ban)',
    agentJs.split('\n').every((l) => !/calling…|dialing|Dialing/.test(l) || l.trim().startsWith('*') || l.trim().startsWith('//')));
  check('no-call: prepare-call result says the agent cannot phone anyone', agentJs.includes('it cannot phone anyone'));

  console.log(`\nPASS13-2-AGENT: ${passed} checks passed`);
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
