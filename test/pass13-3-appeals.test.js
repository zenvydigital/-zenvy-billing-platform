'use strict';

/**
 * Pass 13.3 verification test — CO-97 appeal draft persistence (Worker D, issue 4).
 *
 * The 2 Dec bug: GET /appeal-drafts showed "No appeal drafts yet" while
 * the agent task list showed a stale Done ("Appeal the oldest open
 * denial", 3 of 3 steps, referencing draft #1). Root cause: the demo
 * remove deleted appeal_drafts + denials + claims but left agent_tasks
 * behind, so the task survived its draft.
 *
 * Runs the REAL app over HTTP against pg-mem (no live DB, no network).
 * Covers:
 *   A. end-to-end fresh path: platform demo load -> the denial selector
 *      offers the open CO-97 denial (A.B.) -> the REAL task runner runs
 *      "appeal this denial" -> task reaches Done AND GET /appeal-drafts
 *      lists the draft with the right denial (CO-97, A.B.).
 *   B. orphan guards (the JOIN decision): deleting the denied claim or
 *      its patient while the draft exists is refused with 409, so an
 *      orphan draft cannot occur and GET /appeal-drafts keeps its
 *      INNER JOINs (evidence in src/routes/appeals.js).
 *   C. platform demo remove deletes the demo clinic's agent tasks too
 *      (tied AND untied — the clinic row itself is deleted) and never
 *      touches another clinic's tasks.
 *   D. clinic-scoped demo remove deletes only the tasks tied to the
 *      deleted demo data (appeal task gone, unrelated weekly-report
 *      task survives) and the draft is gone with it.
 *   E. legacy stale-Done flag: a Done appeal task whose draft was
 *      deleted out from under it (the exact 2 Dec state, simulated by
 *      deleting the draft row directly) is flagged draftMissing with
 *      the plain note on BOTH the detail and the list read — never a
 *      clean Done implying a draft exists — and re-running the task
 *      creates a fresh draft that is NOT flagged.
 *   F. frontend (vm, real execution): the Appeals tab renders
 *      "No appeal drafts yet" without crashing on a clinic with no
 *      drafts, renders the draft row when one exists, and the agent
 *      task item shows the draft-removed note for a flagged task.
 *
 * Run with: node test/pass13-3-appeals.test.js
 */

process.env.JWT_SECRET = 'test-jwt-secret-for-pass13-3-appeals';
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

  /** Poll GET /tasks/:id until the task is done/failed (or timeout). */
  async function waitForTask(clinicId, id, useCookie, timeoutMs = 15000) {
    const start = Date.now();
    let last = null;
    while (Date.now() - start < timeoutMs) {
      const r = await req('GET', `/api/clinics/${clinicId}/agent/tasks/${id}`, undefined, useCookie);
      last = r.json && r.json.task;
      if (r.status === 200 && last && (last.status === 'done' || last.status === 'failed')) return last;
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error(`task ${id} did not finish in ${timeoutMs}ms (last: ${JSON.stringify(last)})`);
  }
  async function startTask(clinicId, message, useCookie) {
    const r = await req('POST', `/api/clinics/${clinicId}/agent/tasks`, { message }, useCookie);
    assert.equal(r.status, 202, `expected 202 starting "${message}", got ${r.status}: ${JSON.stringify(r.json)}`);
    return r.json.task;
  }

  try {
    // --- bootstrap ------------------------------------------------------
    let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
    check('bootstrap owner created', r.status === 201);
    r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
    check('owner login works', r.status === 200 && !!cookie);
    const ownerCookie = cookie;
    const ownerUser = (await q("SELECT * FROM users WHERE email = 'owner@zenvydigitals.online'"))[0];

    // --- clinic B: a second, ordinary clinic (scoping proof) ------------
    r = await req('POST', '/api/clinics', { name: 'Appeals Clinic B', city: 'Columbus', state: 'OH' }, ownerCookie);
    check('clinic B created', r.status === 201);
    const clinicB = r.json.clinic.id;
    await memPool.query("UPDATE clinics SET subscription_status = 'active' WHERE id = $1", [clinicB]);
    const clinicBObj = (await q('SELECT * FROM clinics WHERE id = $1', [clinicB]))[0];

    // --- vm harness (frontend, real execution) ---------------------------
    const T = await makeVm(base, realFetch, memPool);
    const ownerUserObj = { id: ownerUser.id, name: ownerUser.name, email: ownerUser.email, role: 'owner', clinic_id: null };
    T.setSession(ownerCookie, ownerUserObj, clinicB, clinicBObj);
    let html = await T.renderTab('appeals');
    check('F: Appeals tab renders "No appeal drafts yet" on an empty clinic, without crashing',
      typeof html === 'string' && html.includes('No appeal drafts yet') && !html.includes('Could not load this page'));

    // --- A. platform demo load + real appeal task ------------------------
    r = await req('POST', '/api/demo/load', {}, ownerCookie);
    check('A: platform demo load works (201)', r.status === 201 && r.json.demo && r.json.demo.clinicId);
    const demoClinic = r.json.demo.clinicId;
    const demoObj = (await q('SELECT * FROM clinics WHERE id = $1', [demoClinic]))[0];

    r = await req('GET', `/api/clinics/${demoClinic}/denials`, undefined, ownerCookie);
    check('A: demo clinic has exactly one open denial', r.status === 200 && (r.json.denials || []).filter((d) => d.status === 'open').length === 1);
    const denial = (r.json.denials || []).find((d) => d.status === 'open');
    check('A: the open denial is CO-97 for patient A.B. (the denial selector offers it — not written-off)',
      denial && denial.denial_code === 'CO-97' && denial.patient_initials === 'A.B.' && denial.status !== 'written-off');
    const demoClaimId = denial.claim_id;
    const demoPatientId = denial.patient_id;

    const appealTask = await startTask(demoClinic, 'appeal this denial', ownerCookie);
    check('A: appeal task starts 202 as queued/running with 3 steps',
      (appealTask.status === 'queued' || appealTask.status === 'running')
      && appealTask.kind === 'appeal-letter' && appealTask.stepsTotal === 3);
    const appealDone = await waitForTask(demoClinic, appealTask.id, ownerCookie);
    check('A: appeal task reaches Done via the REAL task runner (3 of 3 steps)',
      appealDone.status === 'done' && appealDone.stepsDone === 3);
    check('A: appeal task targeted the CO-97 denial',
      appealDone.result && appealDone.result.data && appealDone.result.data.denialId === denial.id);
    const draftId = appealDone.result.data.draftId;
    check('A: appeal task recorded a draft id', Number.isInteger(draftId) && draftId > 0);
    check('A: fresh Done appeal task is NOT flagged draftMissing (its draft exists)',
      appealDone.draftMissing !== true);

    r = await req('GET', `/api/clinics/${demoClinic}/appeal-drafts`, undefined, ownerCookie);
    check('A: GET /appeal-drafts lists the task-created draft',
      r.status === 200 && (r.json.drafts || []).some((d) => d.id === draftId));
    const listed = (r.json.drafts || []).find((d) => d.id === draftId);
    check('A: listed draft carries the right denial — CO-97, A.B., the denied claim',
      listed.denial_code === 'CO-97' && listed.patient_initials === 'A.B.' && listed.claim_id === demoClaimId && listed.status === 'draft');

    T.setSession(ownerCookie, ownerUserObj, demoClinic, demoObj);
    html = await T.renderTab('appeals');
    check('F: Appeals tab renders the draft row when a draft exists (no crash)',
      typeof html === 'string' && html.includes(`#${draftId}`) && html.includes('CO-97') && !html.includes('Could not load this page'));

    // --- B. orphan guards: the 409s that make INNER JOINs safe ---------
    r = await req('DELETE', `/api/clinics/${demoClinic}/claims/${demoClaimId}`, undefined, ownerCookie);
    check('B: deleting the denied claim while its denial/draft exists is refused (409)',
      r.status === 409 && /denial/i.test(r.json.error || ''));
    check('B: the claim is still there after the refused delete',
      (await q('SELECT count(*)::int AS n FROM claims WHERE id = $1', [demoClaimId]))[0].n === 1);
    r = await req('DELETE', `/api/clinics/${demoClinic}/patients/${demoPatientId}`, undefined, ownerCookie);
    check('B: deleting patient A.B. while claims/denials exist is refused (409)',
      r.status === 409 && /claim|denial/i.test(r.json.error || ''));
    check('B: the draft is still listed after the refused deletes',
      (await req('GET', `/api/clinics/${demoClinic}/appeal-drafts`, undefined, ownerCookie)).json.drafts.some((d) => d.id === draftId));

    // --- clinic B: demo data + one tied task + one unrelated task -------
    r = await req('POST', `/api/clinics/${clinicB}/demo/load`, {}, ownerCookie);
    check('clinic B demo load works (201)', r.status === 201);
    const weeklyTask = await startTask(clinicB, 'prepare my weekly report', ownerCookie);
    const weeklyDone = await waitForTask(clinicB, weeklyTask.id, ownerCookie);
    check('clinic B weekly-report task completes (unrelated task — no demo references)',
      weeklyDone.status === 'done' && weeklyDone.kind === 'weekly-report');
    const bAppealTask = await startTask(clinicB, 'appeal this denial', ownerCookie);
    const bAppealDone = await waitForTask(clinicB, bAppealTask.id, ownerCookie);
    check('clinic B appeal task completes with its own draft',
      bAppealDone.status === 'done' && bAppealDone.result.data && Number.isInteger(bAppealDone.result.data.draftId));
    const bDraftId = bAppealDone.result.data.draftId;
    check('clinic B draft is a different draft from the demo clinic one', bDraftId !== draftId);

    // --- C. platform demo remove: demo clinic tasks go, B untouched -----
    r = await req('POST', '/api/demo/remove', {}, ownerCookie);
    check('C: platform demo remove works (200, 1 clinic)', r.status === 200 && r.json.removed === 1);
    check('C: demo clinic row is gone', (await q('SELECT count(*)::int AS n FROM clinics WHERE id = $1', [demoClinic]))[0].n === 0);
    check('C: demo appeal draft is gone with the demo data',
      (await q('SELECT count(*)::int AS n FROM appeal_drafts WHERE id = $1', [draftId]))[0].n === 0);
    check('C: demo clinic agent task is gone (no stale Done left behind)',
      (await q('SELECT count(*)::int AS n FROM agent_tasks WHERE clinic_id = $1', [demoClinic]))[0].n === 0);
    check('C: demo clinic task steps are gone too',
      (await q('SELECT count(*)::int AS n FROM agent_task_steps WHERE task_id = $1', [appealTask.id]))[0].n === 0);
    r = await req('GET', `/api/clinics/${demoClinic}/appeal-drafts`, undefined, ownerCookie);
    check('C: the removed demo clinic is gone entirely (404)', r.status === 404);
    r = await req('GET', `/api/clinics/${clinicB}/agent/tasks`, undefined, ownerCookie);
    check('C: platform remove never touches another clinic — clinic B keeps BOTH its tasks',
      r.status === 200 && (r.json.tasks || []).some((t) => t.id === weeklyTask.id)
      && (r.json.tasks || []).some((t) => t.id === bAppealTask.id));

    // --- D. clinic-scoped demo remove: tied task goes, unrelated stays --
    r = await req('POST', `/api/clinics/${clinicB}/demo/remove`, {}, ownerCookie);
    check('D: clinic demo remove works (200) and reports the tied task removed',
      r.status === 200 && r.json.removed && r.json.removed.tasks === 1);
    check('D: clinic B draft is gone with the demo data',
      (await q('SELECT count(*)::int AS n FROM appeal_drafts WHERE id = $1', [bDraftId]))[0].n === 0);
    r = await req('GET', `/api/clinics/${clinicB}/appeal-drafts`, undefined, ownerCookie);
    check('D: GET /appeal-drafts is empty after the remove (no orphan rows)',
      r.status === 200 && Array.isArray(r.json.drafts) && r.json.drafts.length === 0);
    check('D: tied appeal task is gone from the DB',
      (await q('SELECT count(*)::int AS n FROM agent_tasks WHERE id = $1', [bAppealTask.id]))[0].n === 0);
    check('D: tied appeal task steps are gone too',
      (await q('SELECT count(*)::int AS n FROM agent_task_steps WHERE task_id = $1', [bAppealTask.id]))[0].n === 0);
    r = await req('GET', `/api/clinics/${clinicB}/agent/tasks`, undefined, ownerCookie);
    check('D: unrelated weekly-report task SURVIVES the clinic demo remove',
      r.status === 200 && (r.json.tasks || []).some((t) => t.id === weeklyTask.id)
      && !(r.json.tasks || []).some((t) => t.id === bAppealTask.id));

    // --- E. legacy stale-Done flag (the exact 2 Dec state) --------------
    r = await req('POST', `/api/clinics/${clinicB}/demo/load`, {}, ownerCookie);
    check('E: clinic B demo reloads for the flag check (201)', r.status === 201);
    const staleTask = await startTask(clinicB, 'appeal this denial', ownerCookie);
    const staleDone = await waitForTask(clinicB, staleTask.id, ownerCookie);
    check('E: fresh appeal task completes with a draft',
      staleDone.status === 'done' && staleDone.result.data && Number.isInteger(staleDone.result.data.draftId));
    const staleDraftId = staleDone.result.data.draftId;
    // Simulate the old wipe: the draft row is deleted directly while
    // the task survives — exactly what the 2 Dec demo remove did.
    await memPool.query('DELETE FROM appeal_drafts WHERE id = $1', [staleDraftId]);
    check('E: simulated wipe deleted the draft row',
      (await q('SELECT count(*)::int AS n FROM appeal_drafts WHERE id = $1', [staleDraftId]))[0].n === 0);
    r = await req('GET', `/api/clinics/${clinicB}/agent/tasks/${staleTask.id}`, undefined, ownerCookie);
    check('E: task detail still says Done (the work did happen) but flags draftMissing with the plain note',
      r.status === 200 && r.json.task.status === 'done' && r.json.task.draftMissing === true
      && r.json.task.draftMissingNote === DRAFT_MISSING_NOTE);
    r = await req('GET', `/api/clinics/${clinicB}/agent/tasks`, undefined, ownerCookie);
    const flaggedInList = (r.json.tasks || []).find((t) => t.id === staleTask.id);
    check('E: the task LIST flags it too (never a clean Done implying a draft exists)',
      !!flaggedInList && flaggedInList.draftMissing === true && flaggedInList.draftMissingNote === DRAFT_MISSING_NOTE);
    check('E: the unrelated weekly task in the same list is NOT flagged',
      (r.json.tasks || []).filter((t) => t.id === weeklyTask.id).every((t) => t.draftMissing !== true));
    // Re-running the task is the recovery the note promises.
    const rerun = await startTask(clinicB, 'appeal this denial', ownerCookie);
    const rerunDone = await waitForTask(clinicB, rerun.id, ownerCookie);
    check('E: re-running the task creates a FRESH draft (no reuse of the deleted one)',
      rerunDone.status === 'done' && rerunDone.result.data.draftId !== staleDraftId);
    check('E: the re-run task is NOT flagged (its draft exists)',
      rerunDone.draftMissing !== true);
    r = await req('GET', `/api/clinics/${clinicB}/appeal-drafts`, undefined, ownerCookie);
    check('E: GET /appeal-drafts lists the re-run draft',
      r.status === 200 && (r.json.drafts || []).some((d) => d.id === rerunDone.result.data.draftId));

    // --- F. frontend: flagged task item shows the note -------------------
    const flaggedHtml = T.agentTaskItemHtml({
      id: staleTask.id, title: 'Appeal the oldest open denial', status: 'done',
      stepsTotal: 3, stepsDone: 3,
      steps: [
        { id: 1, name: 'Find the denial', status: 'done' },
        { id: 2, name: 'Draft the appeal letter', status: 'done' },
        { id: 3, name: 'Prepare the completion report', status: 'done' },
      ],
      result: { summary: 'Appeal draft #1 is ready for denial CO-97 on claim #4 (A.B.) — $160.00 at stake. The denial is still open and nothing was sent to the payer.' },
      draftMissing: true, draftMissingNote: DRAFT_MISSING_NOTE,
    }, true);
    check('F: agent task item renders the draft-removed note for a flagged task',
      typeof flaggedHtml === 'string' && flaggedHtml.includes('Draft removed:') && flaggedHtml.includes(DRAFT_MISSING_NOTE));
    check('F: agent task item still shows the Done pill and the completion report alongside the note',
      flaggedHtml.includes('Done') && flaggedHtml.includes('Appeal draft #1 is ready'));

    // --- G. clinic delete: the same stale-task gap, whole-clinic path ---
    // Clinic B still holds agent tasks (weekly, stale, re-run). Deleting
    // the clinic must take its tasks + steps with it — agent_tasks.clinic_id
    // is ON DELETE RESTRICT, so without the purge the delete would fail.
    r = await req('DELETE', `/api/clinics/${clinicB}`, undefined, ownerCookie);
    check('G: deleting a clinic that holds agent tasks succeeds (200)',
      r.status === 200 && r.json.deleted === true);
    check('G: the clinic row is gone',
      (await q('SELECT count(*)::int AS n FROM clinics WHERE id = $1', [clinicB]))[0].n === 0);
    check('G: the clinic agent tasks are gone with it (no orphaned Done tasks)',
      (await q('SELECT count(*)::int AS n FROM agent_tasks WHERE clinic_id = $1', [clinicB]))[0].n === 0);
    check('G: the task steps are gone too (cascade from the task delete)',
      (await q('SELECT count(*)::int AS n FROM agent_task_steps WHERE task_id IN ($1, $2, $3)', [weeklyTask.id, staleTask.id, rerun.id]))[0].n === 0);

    // --- static checks: the fixes are in the source ----------------------
    const appealsSrc = fs.readFileSync(path.join(root, 'src', 'routes', 'appeals.js'), 'utf8');
    check('src: GET /appeal-drafts keeps INNER JOINs (no LEFT JOIN — orphans cannot occur, see comment)',
      appealsSrc.includes('JOIN denials d ON d.id = ad.denial_id')
      && appealsSrc.includes('JOIN claims c ON c.id = ad.claim_id')
      && !/LEFT JOIN denials/.test(appealsSrc) && !/LEFT JOIN claims/.test(appealsSrc)
      && appealsSrc.includes('Pass 13.3, issue 4'));
    const demoSrc = fs.readFileSync(path.join(root, 'src', 'routes', 'demo.js'), 'utf8');
    check('src: demo remove cleans up agent tasks tied to the deleted demo data',
      demoSrc.includes('deleteTasksForDemoData') && (demoSrc.match(/deleteTasksForDemoData\(q, cid, deleted\)/g) || []).length === 2);
    const agentTasksSrc = require('../src/agent-tasks');
    check('src: DRAFT_MISSING_NOTE is the exact plain note',
      agentTasksSrc.DRAFT_MISSING_NOTE === DRAFT_MISSING_NOTE);
    const agentJs = fs.readFileSync(path.join(root, 'public', 'agent.js'), 'utf8');
    check('src: agent panel renders draftMissingNote in the task completion area',
      agentJs.includes('t.draftMissing') && agentJs.includes('t.draftMissingNote'));
    const clinicsSrc = fs.readFileSync(path.join(root, 'src', 'routes', 'clinics.js'), 'utf8');
    check('src: clinic delete purges agent tasks first (ON DELETE RESTRICT on agent_tasks.clinic_id)',
      clinicsSrc.includes('DELETE FROM agent_tasks WHERE clinic_id = $1'));
  } finally {
    server.close();
  }
  console.log(`\n[pass13-3] appeals: ${passed} checks passed`);
}

/* ------------------------------------------------------------------ */
/* vm harness (frontend, real execution) — trimmed from the Pass 13.2  */
/* frontend test: app.js + agent.js run in a vm sandbox with a stub    */
/* DOM, and the fetch stub talks to the REAL server.                   */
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

async function makeVm(base, realFetch) {
  const els = {};
  const elFor = (id) => { if (!els[id]) els[id] = makeEl(); return els[id]; };
  for (const id of ['agentChatMic', 'agentFloatMic', 'agentChatReadAloud', 'agentFloatReadAloud']) elFor(id).classList.add('hidden');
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
      return null;
    },
    querySelectorAll: () => [],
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
    + '\n;globalThis.__test = { state, TAB_RENDER, agentTaskItemHtml, '
    + 'get agentExpandedTasks() { return agentExpandedTasks; } };';
  vm.runInContext(combined, sandbox, { filename: 'pass13-3-vm-bundle.js' });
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
    agentTaskItemHtml(task, expand) {
      if (expand) T.agentExpandedTasks.add(task.id);
      return T.agentTaskItemHtml(task);
    },
  };
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
