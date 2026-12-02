'use strict';

/**
 * Pass 13.4 verification test — "Draft appeal letter" button + legacy
 * stale-Done flag (Worker D, issues 5 + 6).
 *
 * Issue 5 (live, 3 Dec 03:40–03:46 PKT, test clinic id 10): the
 * "Draft appeal letter" button on the Agent tab showed the red toast
 * "No open denial to appeal right now." even though the page listed
 * an open "Denial CO-97 on claim #24 (A.B.)". Root cause: the button
 * handler never asked the server — it scraped the DOM for the brief's
 * "Do it" button (`#tabContent [data-agent-item-action="appeal-letter"]`),
 * which only exists after "Get daily brief" has run AND the brief's
 * top actions include an appeal. On a fresh Agent tab the lookup
 * always missed. The plain-words task route worked because it queries
 * the DB directly (status 'open', earliest appeal deadline first).
 * Fix: the button now resolves the oldest open denial from the server
 * watch list (GET /agent/watch — built from gatherClinicFacts, the
 * SAME denials query as the task route) and drafts from that denial.
 *
 * Issue 6 (live, same test): the old agent task still read "Appeal
 * draft #1 is ready for denial CO-97 on claim #16 (A.B.)" — claim
 * #16 does not exist and Appeals has no draft #1 — with NO
 * draftMissing note. Root cause: the 13.3 guard only read
 * result.data.draftId, but the pre-13.3 task stored its draft
 * reference only in the result TEXT (no structured draftId), so the
 * guard sailed past it. Fix: withDraftCheck also parses a "draft #N"
 * reference out of the stored result text (summary, then did[]) and
 * flags it the same way. Tasks with no draft reference at all are
 * untouched.
 *
 * Runs the REAL app over HTTP against pg-mem (no live DB, no network).
 * Covers:
 *   A. button lookup end to end: demo load seeds the exact live shape
 *      (one open CO-97 denial, status 'open') -> GET /agent/watch
 *      returns it as the first appeal-letter item -> the REAL button
 *      click handler in the vm (NO brief run, so no "Do it" button in
 *      the DOM — the exact live failure condition) creates a draft
 *      for that denial and shows "Draft #N prepared" with no failure
 *      toast; on a clinic with no open denials the same click still
 *      shows the honest "No open denial..." toast and creates nothing.
 *   B. legacy stale-Done flag: a Done appeal task whose result text
 *      references "draft #1" (no structured draftId) is NOT flagged
 *      while draft #1 exists, IS flagged with the exact plain note
 *      on BOTH detail and list reads once draft #1 is deleted; a
 *      task referencing an absent draft in its did[] only, and one
 *      referencing an absent "draft #99991" in its summary, are
 *      flagged too; the text parser itself is unit-checked.
 *   C. no-reference tasks untouched: a Done appeal task whose result
 *      never mentions a draft, and a Done weekly-report task, are
 *      never flagged.
 *   D. static checks: the DOM-scrape lookup is gone from
 *      public/agent.js; the watch lookup + the text parser are in
 *      the source.
 *
 * Run with: node test/pass13-4-appeals.test.js
 */

process.env.JWT_SECRET = 'test-jwt-secret-for-pass13-4-appeals';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;
delete process.env.GEMINI_API_KEY;

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const root = path.join(__dirname, '..');
const DRAFT_MISSING_NOTE = 'The draft this task made was removed with the sample data — run the task again.';
const NO_DENIAL_TOAST = 'No open denial to appeal right now.';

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
  require('../src/db').setPool(memPool);
  await require('../src/migrate').migrate();
  console.log('[test] migrations applied to in-memory DB');

  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = global.fetch;
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;

  let cookie = '';
  async function req(method, p, body, useCookie) {
    const headers = { 'Content-Type': 'application/json' };
    const c = useCookie !== undefined ? useCookie : cookie;
    if (c) headers.Cookie = c;
    const r = await realFetch(base + p, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }

  /** Insert a Done appeal-letter task in the LEGACY shape: the draft
   *  reference lives only in the result text, no result.data.draftId. */
  async function insertLegacyTask(clinicId, userId, result) {
    const { rows } = await memPool.query(
      `INSERT INTO agent_tasks (clinic_id, user_id, kind, title, input, status, result)
       VALUES ($1, $2, 'appeal-letter', 'Appeal the oldest open denial', '{}', 'done', $3) RETURNING id`,
      [clinicId, userId, JSON.stringify(result)]
    );
    const id = rows[0].id;
    for (const name of ['Find the denial', 'Draft the appeal letter', 'Prepare the completion report']) {
      await memPool.query(
        "INSERT INTO agent_task_steps (task_id, name, status) VALUES ($1, $2, 'done')",
        [id, name]
      );
    }
    return id;
  }
  async function getTaskDetail(clinicId, taskId, useCookie) {
    const r = await req('GET', `/api/clinics/${clinicId}/agent/tasks/${taskId}`, undefined, useCookie);
    assert.equal(r.status, 200, `expected 200 reading task ${taskId}, got ${r.status}: ${JSON.stringify(r.json)}`);
    return r.json.task;
  }
  async function getTaskList(clinicId, useCookie) {
    const r = await req('GET', `/api/clinics/${clinicId}/agent/tasks`, undefined, useCookie);
    assert.equal(r.status, 200, `expected 200 listing tasks, got ${r.status}`);
    return r.json.tasks || [];
  }

  try {
    // --- bootstrap ------------------------------------------------------
    let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
    check('bootstrap owner created', r.status === 201);
    r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
    check('owner login works', r.status === 200 && !!cookie);
    const ownerCookie = cookie;
    const ownerUser = (await q("SELECT * FROM users WHERE email = 'owner@zenvydigitals.online'"))[0];

    // --- clinic B: empty clinic (negative control for the button) -------
    r = await req('POST', '/api/clinics', { name: 'Appeals Clinic B', city: 'Columbus', state: 'OH' }, ownerCookie);
    check('clinic B created', r.status === 201);
    const clinicB = r.json.clinic.id;
    await memPool.query("UPDATE clinics SET subscription_status = 'active' WHERE id = $1", [clinicB]);
    const clinicBObj = (await q('SELECT * FROM clinics WHERE id = $1', [clinicB]))[0];

    // --- vm harness (frontend, real execution) ---------------------------
    const T = await makeVm(base, realFetch, memPool);
    const ownerUserObj = { id: ownerUser.id, name: ownerUser.name, email: ownerUser.email, role: 'owner', clinic_id: null };

    // --- A. demo load seeds the exact live shape -------------------------
    r = await req('POST', '/api/demo/load', {}, ownerCookie);
    check('A: platform demo load works (201)', r.status === 201 && r.json.demo && r.json.demo.clinicId);
    const demoClinic = r.json.demo.clinicId;
    const demoObj = (await q('SELECT * FROM clinics WHERE id = $1', [demoClinic]))[0];

    r = await req('GET', `/api/clinics/${demoClinic}/denials`, undefined, ownerCookie);
    check('A: demo clinic has exactly one open denial', r.status === 200 && (r.json.denials || []).filter((d) => d.status === 'open').length === 1);
    const denial = (r.json.denials || []).find((d) => d.status === 'open');
    check("A: the open denial is CO-97 for patient A.B., stored status 'open' (the live shape)",
      denial && denial.denial_code === 'CO-97' && denial.patient_initials === 'A.B.' && denial.status === 'open');
    const demoClaimId = denial.claim_id;

    // The lookup the button now uses: the server watch list.
    r = await req('GET', `/api/clinics/${demoClinic}/agent/watch`, undefined, ownerCookie);
    check('A: GET /agent/watch works (200)', r.status === 200 && Array.isArray(r.json.watch));
    const watchAppeal = (r.json.watch || []).find((x) => x.action === 'appeal-letter');
    check('A: the watch list offers the open CO-97 denial first (same denial id + claim as the task route would find)',
      !!watchAppeal && watchAppeal.denialId === denial.id && watchAppeal.claimId === demoClaimId);
    // (The vm-helper check runs after setSession below, once the
    // clinic is selected.)

    // --- A2. the REAL button click, with NO brief run --------------------
    // The exact live failure condition: the Agent tab is fresh, "Get
    // daily brief" was never clicked, so no [data-agent-item-action]
    // "Do it" button exists anywhere in the DOM. The old handler
    // toasted "No open denial..." here; the fixed handler must draft.
    T.setSession(ownerCookie, ownerUserObj, demoClinic, demoObj);
    let html = await T.renderTab('agent');
    check('A: Agent tab renders without crashing', typeof html === 'string' && html.includes('Draft appeal letter') && !html.includes('Could not load this page'));
    await new Promise((res) => setTimeout(res, 150)); // let wireAgentPanel's setTimeout(0) fire
    check('A: no brief "Do it" button exists in the DOM (brief never run)',
      T.briefAppealButton() === null);
    check('A: vm helper resolves the oldest open denial id from the live watch',
      (await T.agentOldestOpenDenialId()) === denial.id);
    await T.clickAction('appeal-letter');
    const outHtml = T.el('agentActionOut').innerHTML || '';
    check('A: clicking "Draft appeal letter" shows a prepared draft (not the failure toast)',
      outHtml.includes('Draft #') && outHtml.includes('prepared'));
    check('A: the failure toast was NOT shown by the click',
      !(T.el('toast').textContent || '').includes(NO_DENIAL_TOAST));
    r = await req('GET', `/api/clinics/${demoClinic}/appeal-drafts`, undefined, ownerCookie);
    check('A: the button click created a real draft for the CO-97 denial',
      r.status === 200 && (r.json.drafts || []).some((d) => d.denial_id === denial.id));
    const buttonDraft = (r.json.drafts || []).find((d) => d.denial_id === denial.id);
    check('A: the button-created draft is draft #1 (first draft in this clinic) and carries CO-97 / A.B.',
      buttonDraft && buttonDraft.id === 1 && buttonDraft.denial_code === 'CO-97' && buttonDraft.patient_initials === 'A.B.');
    check('A: the action output names the button-created draft',
      outHtml.includes(`Draft #${buttonDraft.id}`));

    // --- A3. negative control: no open denials -> honest toast -----------
    T.setSession(ownerCookie, ownerUserObj, clinicB, clinicBObj);
    html = await T.renderTab('agent');
    check('A: Agent tab renders on the empty clinic B', typeof html === 'string' && html.includes('Draft appeal letter'));
    await new Promise((res) => setTimeout(res, 150));
    await T.clickAction('appeal-letter');
    check('A: on a clinic with no open denials the button still shows the honest "No open denial..." toast',
      (T.el('toast').textContent || '') === NO_DENIAL_TOAST);
    r = await req('GET', `/api/clinics/${clinicB}/appeal-drafts`, undefined, ownerCookie);
    check('A: the failed click created no draft on clinic B',
      r.status === 200 && Array.isArray(r.json.drafts) && r.json.drafts.length === 0);

    // --- B. legacy stale-Done flag ----------------------------------------
    // The exact live stale row, in the legacy shape: the draft
    // reference lives ONLY in the result text (no result.data at
    // all), mirroring "Appeal draft #1 is ready for denial CO-97 on
    // claim #16 (A.B.)".
    T.setSession(ownerCookie, ownerUserObj, demoClinic, demoObj);
    const legacySummary = 'Appeal draft #1 is ready for denial CO-97 on claim #16 (A.B.) — $160.00 at stake. The denial is still open and nothing was sent to the payer.';
    const legacyTaskId = await insertLegacyTask(demoClinic, ownerUser.id, {
      summary: legacySummary,
      checked: ['Denial CO-97 on claim #16 (A.B.), date of service 2026-11-19'],
      did: ['Drafted appeal letter #1 using the standard template'],
      needsOwnerDecision: ['Review the draft in Appeals, mark it ready, then file it with the payer.'],
    });
    let t = await getTaskDetail(demoClinic, legacyTaskId, ownerCookie);
    check('B: legacy task (text-only draft #1 reference) is NOT flagged while draft #1 exists',
      t.status === 'done' && t.draftMissing !== true);
    check('B: legacy task result really has no structured draftId (the 13.3 gap)',
      !(t.result && t.result.data && t.result.data.draftId));

    // Simulate the wipe: draft #1 is deleted out from under the task.
    await memPool.query('DELETE FROM appeal_drafts WHERE id = $1', [1]);
    check('B: simulated wipe deleted draft #1',
      (await q('SELECT count(*)::int AS n FROM appeal_drafts WHERE id = $1', [1]))[0].n === 0);
    t = await getTaskDetail(demoClinic, legacyTaskId, ownerCookie);
    check('B: task DETAIL still says Done but flags draftMissing with the exact plain note once draft #1 is gone',
      t.status === 'done' && t.draftMissing === true && t.draftMissingNote === DRAFT_MISSING_NOTE);
    let list = await getTaskList(demoClinic, ownerCookie);
    const flaggedInList = list.find((x) => x.id === legacyTaskId);
    check('B: the task LIST flags it too',
      !!flaggedInList && flaggedInList.draftMissing === true && flaggedInList.draftMissingNote === DRAFT_MISSING_NOTE);

    // Absent draft referenced in the summary only.
    const absentSummaryId = await insertLegacyTask(demoClinic, ownerUser.id, {
      summary: 'Appeal draft #99991 is ready for denial CO-97 on claim #16 (A.B.) — $160.00 at stake. The denial is still open and nothing was sent to the payer.',
      checked: [], did: [], needsOwnerDecision: [],
    });
    t = await getTaskDetail(demoClinic, absentSummaryId, ownerCookie);
    check('B: a legacy task referencing absent draft #99991 in its summary is flagged with the exact note',
      t.draftMissing === true && t.draftMissingNote === DRAFT_MISSING_NOTE);

    // Absent draft referenced in did[] only (summary carries no draft ref).
    const absentDidId = await insertLegacyTask(demoClinic, ownerUser.id, {
      summary: 'Appeal letter prepared for denial CO-97 on claim #16 (A.B.).',
      checked: [], did: ['Drafted appeal letter #99992 using the standard template'], needsOwnerDecision: [],
    });
    t = await getTaskDetail(demoClinic, absentDidId, ownerCookie);
    check('B: a legacy task referencing absent draft #99992 in did[] only is flagged with the exact note',
      t.draftMissing === true && t.draftMissingNote === DRAFT_MISSING_NOTE);

    // --- C. no-reference tasks untouched ----------------------------------
    const noRefId = await insertLegacyTask(demoClinic, ownerUser.id, {
      summary: 'Checked the open denials — nothing needed a draft.',
      checked: ['1 open denial reviewed'], did: [], needsOwnerDecision: [],
    });
    t = await getTaskDetail(demoClinic, noRefId, ownerCookie);
    check('C: a Done appeal task with NO draft reference at all is untouched (not flagged)',
      t.status === 'done' && t.draftMissing !== true && !t.draftMissingNote);
    // A Done task of another kind is untouched too.
    const weeklyRes = await req('POST', `/api/clinics/${demoClinic}/agent/tasks`, { message: 'prepare my weekly report' }, ownerCookie);
    assert.equal(weeklyRes.status, 202, `expected 202 starting weekly report, got ${weeklyRes.status}`);
    const weeklyId = weeklyRes.json.task.id;
    const start = Date.now();
    let weeklyDone = null;
    while (Date.now() - start < 15000) {
      const got = await getTaskDetail(demoClinic, weeklyId, ownerCookie);
      if (got.status === 'done' || got.status === 'failed') { weeklyDone = got; break; }
      await new Promise((res) => setTimeout(res, 100));
    }
    check('C: weekly-report task completes Done', !!weeklyDone && weeklyDone.status === 'done');
    list = await getTaskList(demoClinic, ownerCookie);
    check('C: the weekly-report task in the same list is NOT flagged',
      list.filter((x) => x.id === weeklyId).every((x) => x.draftMissing !== true));
    check('C: the no-reference appeal task in the same list is NOT flagged either',
      list.filter((x) => x.id === noRefId).every((x) => x.draftMissing !== true));

    // --- unit checks: the text parser itself ------------------------------
    const { draftIdsFromResultText } = require('../src/agent-tasks');
    check('unit: parser reads "draft #N" from the summary',
      JSON.stringify(draftIdsFromResultText({ summary: legacySummary })) === JSON.stringify([1]));
    check('unit: parser reads "appeal letter #N" from did[] when the summary has no reference',
      JSON.stringify(draftIdsFromResultText({ summary: 'No draft here.', did: ['Drafted appeal letter #42 using the standard template'] })) === JSON.stringify([42]));
    check('unit: parser reads a plain-string result',
      JSON.stringify(draftIdsFromResultText('Appeal draft #7 is ready.')) === JSON.stringify([7]));
    check('unit: parser returns [] when nothing references a draft',
      JSON.stringify(draftIdsFromResultText({ summary: 'Checked the open denials — nothing needed a draft.', did: [] })) === JSON.stringify([]));
    check('unit: parser returns [] for a null result',
      JSON.stringify(draftIdsFromResultText(null)) === JSON.stringify([]));

    // --- D. static checks: the fixes are in the source --------------------
    const agentJs = fs.readFileSync(path.join(root, 'public', 'agent.js'), 'utf8');
    check('src: the button no longer scrapes the brief "Do it" button from the DOM',
      !agentJs.includes('document.querySelector(\'#tabContent [data-agent-item-action="appeal-letter"]\')'));
    check('src: the button resolves the oldest open denial from the server watch list',
      agentJs.includes('agentOldestOpenDenialId') && agentJs.includes('/agent/watch'));
    check('src: agentOldestOpenDenialId picks the appeal-letter watch item by denialId',
      agentJs.includes("x.action === 'appeal-letter'") && agentJs.includes('Number.isInteger(x.denialId)'));
    const agentTasksSrc = fs.readFileSync(path.join(root, 'src', 'agent-tasks.js'), 'utf8');
    check('src: withDraftCheck falls back to the result-text draft reference (13.4)',
      agentTasksSrc.includes('draftIdsFromResultText') && agentTasksSrc.includes('Pass 13.4, issue 6'));
    check('src: DRAFT_MISSING_NOTE is the exact plain note',
      require('../src/agent-tasks').DRAFT_MISSING_NOTE === DRAFT_MISSING_NOTE);
  } finally {
    server.close();
  }
  console.log(`\n[pass13-4] appeals: ${passed} checks passed`);
}

/* ------------------------------------------------------------------ */
/* vm harness (frontend, real execution) — adapted from the Pass 13.3  */
/* appeals test, with one deliberate difference: the document stub    */
/* returns REAL "Draft appeal letter" action buttons for               */
/* `#tabContent [data-agent-action]` (so the click handler can be     */
/* driven) and NOTHING for the brief's "Do it" selector — the exact    */
/* live failure condition (brief never run).                           */
/* ------------------------------------------------------------------ */

function makeEl() {
  const children = [];
  const classes = new Set();
  return {
    children, innerHTML: '', textContent: '', value: '', style: {}, dataset: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, f) => {
        if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); }
        else if (f) classes.add(c); else classes.delete(c);
      },
      contains: (c) => classes.has(c),
    },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { children.push(c); return c; },
    querySelector: () => null, querySelectorAll: () => [],
    setAttribute() {}, getAttribute: () => null, closest: () => null, matches: () => false,
    focus() {}, click() {}, scrollIntoView() {}, after() {}, before() {}, remove() {},
    scrollTop: 0, scrollHeight: 0, clientWidth: 0, scrollWidth: 0,
    disabled: false, checked: false, files: [],
  };
}

/** A fake button that records its click listeners so the test can drive them. */
function makeButton(dataset) {
  const el = makeEl();
  el.dataset = dataset || {};
  el._handlers = {};
  el.addEventListener = (type, fn) => { (el._handlers[type] = el._handlers[type] || []).push(fn); };
  return el;
}

async function makeVm(base, realFetch) {
  const els = {};
  const elFor = (id) => { if (!els[id]) els[id] = makeEl(); return els[id]; };
  for (const id of ['agentChatMic', 'agentFloatMic', 'agentChatReadAloud', 'agentFloatReadAloud']) elFor(id).classList.add('hidden');
  // The seven Agent-tab action buttons, as wireAgentPanel sees them.
  const actionButtons = [
    'appeal-letter', 'batch-eligibility', 'ar-follow-up', 'scrub-claims',
    'auth-renewals', 'weekly-report', 'prepare-call',
  ].map((a) => makeButton({ agentAction: a }));
  const documentStub = {
    getElementById: (id) => elFor(id),
    querySelector: (sel) => {
      if (sel === '#toast') return elFor('toast');
      if (sel === '#tabContent') return elFor('tabContent');
      if (sel === '#tabs') return elFor('tabs');
      if (sel === '#whoBox') return elFor('whoBox');
      if (['#appView', '#authView', '#clinicPicker', '#clinicSelect',
        '#arAuditErr', '#csvDoImport', '#csvPreview', '#ediResult',
        '#eraAutoResult', '#eraPreview', '#feeErr', '#flErr', '#prErr'].includes(sel)) {
        return elFor(sel.slice(1));
      }
      // No brief "Do it" button anywhere: the brief was never run.
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === '#tabContent [data-agent-action]') return actionButtons;
      return [];
    },
    addEventListener() {},
    createElement: () => makeEl(),
    documentElement: { dataset: {}, style: { setProperty() {} } },
    body: makeEl(),
  };
  let currentCookie = '';
  const fetchStub = async (url, opts = {}) => {
    const u = String(url);
    const res = await realFetch(base + u, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...(currentCookie ? { Cookie: currentCookie } : {}) },
      body: opts.body,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json: async () => data };
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fetchStub,
    document: documentStub,
    location: { search: '', pathname: '/', href: base + '/' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    navigator: {},
    localStorage: { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    FileReader: class { readAsDataURL() {} readAsText() {} },
    Image: class { constructor() { this.onload = null; } set src(v) { if (this.onload) this.onload(); } },
    confirm: () => true, alert: () => {},
    performance: { now: () => Date.now() },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const files = ['public/app.js', 'public/agent.js'];
  const combined = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n;\n')
    + '\n;globalThis.__test = { state, TAB_RENDER, agentTaskItemHtml, agentOldestOpenDenialId, '
    + 'get agentExpandedTasks() { return agentExpandedTasks; } };';
  vm.runInContext(combined, sandbox, { filename: 'pass13-4-vm-bundle.js' });
  check('vm: frontend sources load without throwing', true);
  const T = sandbox.__test;
  return {
    setSession(cookieValue, user, clinicId, clinic) {
      currentCookie = cookieValue;
      T.state.user = user;
      T.state.clinicId = clinicId;
      T.state.clinics = [clinic];
      T.state.branding = null;
      T.state.cache = {};
    },
    async renderTab(key) {
      T.state.tab = key;
      T.state.cache = {};
      return T.TAB_RENDER[key]();
    },
    el(id) { return elFor(id); },
    /** The brief's "Do it" button for an appeal — null here, always: the brief was never run. */
    briefAppealButton() { return documentStub.querySelector('#tabContent [data-agent-item-action="appeal-letter"]'); },
    async agentOldestOpenDenialId() { return T.agentOldestOpenDenialId(); },
    /** Drive a real Agent-tab action-button click (the handler wireAgentPanel attached). */
    async clickAction(action) {
      const btn = actionButtons.find((b) => b.dataset.agentAction === action);
      assert.ok(btn, `action button ${action} exists in the stub DOM`);
      const handlers = btn._handlers.click || [];
      assert.ok(handlers.length > 0, `click handler wired for ${action}`);
      for (const h of handlers) await h();
    },
  };
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
