'use strict';

/**
 * Pass 13.3 verification test — theme save race (issue 2) + agent
 * status consistency and voice notes (issue 5).
 *
 * Issue 2 — theme save race. The old preset handler toasted "Theme
 * updated." at once and PATCHed /branding in the background; the
 * PATCH takes seconds on live, so a quick navigation re-read the
 * still-old server theme and the new theme visibly reverted. The fix:
 * await the PATCH before the success toast, disable the preset
 * buttons + show "Saving…" while the save is in flight, roll the
 * optimistic theme back + error toast on failure, and a shared
 * in-flight theme-save promise (trackThemeSave / awaitThemeSave in
 * app.js) that applyBranding() and renderTab() await before reading
 * branding.
 *
 * Issue 5 — agent status. /brief used to claim chat-connection status
 * it never checked ("AI chat is not connected right now/yet") while
 * the floating panel said "AI connected" from the last chat answer.
 * The fix: /brief returns mode 'grounded' with a neutral note and no
 * aiConnected claim; the frontend keeps ONE shared status state
 * (agentStatus) updated from every agent response (chat + brief) and
 * ONE paint function (agentPaintStatus) for #agentFloatMode,
 * #agentChatMode and the brief badge; the float header says "AI
 * connected" only when the last chat answer had mode 'ai' AND
 * aiConnected true. Voice: the mic + read-aloud buttons are wired on
 * every Agent tab render, and where the browser lacks the voice APIs
 * a plain note says so in BOTH chat surfaces instead of silently
 * hiding the controls.
 *
 * Harness: the app boots against pg-mem with real sample data, and
 * the frontend sources run in a vm sandbox with a small fake DOM
 * (real executing renders and event handlers, not string matching).
 * The fetch stub talks to the real server, with a controllable delay
 * on PATCH /branding (slow live server) and canned /agent/chat
 * answers for the ai/grounded scenarios.
 *
 * Run with: node test/pass13-3-theme-agent.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-3-theme-agent';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const bcrypt = require('bcryptjs');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const root = path.join(__dirname, '..');

/* ------------------------------------------------------------------ */
/* Minimal fake DOM — just enough for the real handlers to run:       */
/* listeners + dispatch, classList, dataset, querySelector(All) for   */
/* simple selectors, closest, appendChild, style.set/removeProperty.  */
/* ------------------------------------------------------------------ */

function matchesSel(el, sel) {
  if (!el || typeof sel !== 'string') return false;
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  const attrEq = sel.match(/^\[data-([a-z-]+)="([^"]*)"\]$/);
  if (attrEq) {
    const key = attrEq[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    return el.dataset && el.dataset[key] === attrEq[2];
  }
  const attrHas = sel.match(/^\[data-([a-z-]+)\]$/);
  if (attrHas) {
    const key = attrHas[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    return el.dataset && el.dataset[key] !== undefined;
  }
  return el.tagName && el.tagName.toLowerCase() === sel.toLowerCase();
}

class FakeEl {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parent = null;
    this._listeners = {};
    this._classes = new Set();
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      toggle: (c, f) => {
        if (f === undefined) { if (this._classes.has(c)) this._classes.delete(c); else this._classes.add(c); }
        else if (f) this._classes.add(c); else this._classes.delete(c);
      },
      contains: (c) => this._classes.has(c),
    };
    this.style = {
      _props: {},
      setProperty: (k, v) => { this.style._props[k] = v; },
      removeProperty: (k) => { delete this.style._props[k]; },
      getPropertyValue: (k) => this.style._props[k] || '',
    };
    this.dataset = {};
    this._html = '';
    this.textContent = '';
    this.className = '';
    this.value = '';
    this.disabled = false;
    this.checked = false;
    this.files = [];
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.id = '';
  }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); }
  addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
  removeEventListener() {}
  dispatch(type, event = {}) {
    const ev = { target: event.target || this, currentTarget: this, preventDefault() {}, ...event };
    let out;
    for (const fn of this._listeners[type] || []) { const r = fn(ev); if (r !== undefined) out = r; }
    return out;
  }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const out = [];
    const walk = (el) => {
      for (const ch of el.children) {
        if (matchesSel(ch, sel)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  closest(sel) {
    let el = this;
    while (el) { if (matchesSel(el, sel)) return el; el = el.parent; }
    return null;
  }
  setAttribute() {}
  getAttribute() { return null; }
  focus() {}
  click() { return this.dispatch('click'); }
  scrollIntoView() {}
  after() {}
  before() {}
  remove() {}
}

async function main() {
  /* --- boot: pg-mem + real server ----------------------------------- */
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
  const { loadClinicSampleData } = require('../src/sample-data');
  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = global.fetch;
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;

  try {
    let r = await realFetch(base + '/api/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' }),
    });
    check('boot: owner created', r.status === 201);
    r = await realFetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@zenvydigitals.online', password: 'password123' }),
    });
    check('boot: owner login works', r.status === 200);
    const ownerCookie = r.headers.get('set-cookie').split(';')[0];
    r = await realFetch(base + '/api/clinics', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ name: 'Render Clinic', city: 'Columbus', state: 'OH' }),
    });
    check('boot: clinic created', r.status === 201);
    const clinicId = (await r.json()).clinic.id;
    await memPool.query("UPDATE clinics SET subscription_status = 'active', baa_signed = TRUE WHERE id = $1", [clinicId]);
    const hash = await bcrypt.hash('password123', 10);
    await memPool.query(
      "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic Owner', 'clinic-owner@example.com', $2, 'owner', TRUE)",
      [clinicId, hash]
    );
    r = await realFetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'clinic-owner@example.com', password: 'password123' }),
    });
    check('boot: clinic owner login works', r.status === 200);
    const clinicCookie = r.headers.get('set-cookie').split(';')[0];
    const clinicUser = (await q("SELECT * FROM users WHERE email = 'clinic-owner@example.com'"))[0];
    const clinic = (await q('SELECT * FROM clinics WHERE id = $1', [clinicId]))[0];
    await loadClinicSampleData((t, p) => memPool.query(t, p), clinicId);

    /* --- sandbox ----------------------------------------------------- */
    const els = {};
    const elFor = (id) => { if (!els[id]) { const e = new FakeEl('div'); e.id = id; els[id] = e; } return els[id]; };
    // Voice buttons start hidden in the real markup (index.html /
    // renderAgent) — the fake DOM mirrors that.
    for (const id of ['agentChatMic', 'agentFloatMic', 'agentChatReadAloud', 'agentFloatReadAloud']) {
      elFor(id).classList.add('hidden');
    }
    elFor('agentChatVoiceNote').classList.add('hidden');
    elFor('agentFloatVoiceNote').classList.add('hidden');
    const documentStub = {
      getElementById: (id) => elFor(id),
      querySelector: (sel) => {
        if (sel === '#view') return null; // does NOT exist in the real app DOM
        // Simple #id selectors (whoBox, authView, appView, tabs, toast,
        // tabContent, clinicPicker, ...) exist in the real DOM (index.html
        // or rendered tab HTML); hand back a dedicated element each.
        if (/^#[A-Za-z][\w-]*$/.test(sel)) return elFor(sel.slice(1));
        // Everything else (notably '.side-brand' and 'meta[...]') does
        // NOT exist in the stub DOM — return null like a real query.
        return null;
      },
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: (tag) => new FakeEl(tag),
      documentElement: {
        dataset: {},
        style: {
          _props: {},
          setProperty(k, v) { this._props[k] = v; },
          removeProperty(k) { delete this._props[k]; },
          getPropertyValue(k) { return this._props[k] || ''; },
        },
      },
      body: new FakeEl('body'),
    };
    // boot() runs at bundle load with NO cookie (like a signed-out
    // first paint) and lands on showLogin; the clinic cookie is set
    // only after the bundle loads, so boot never races the test.
    let currentCookie = '';
    let patchDelayMs = 0;
    let patchShouldFail = false;
    let chatScenario = null; // { mode, aiConnected, answer, note }
    const fetchStub = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      if (method === 'POST' && u.includes('/agent/chat') && chatScenario) {
        return {
          ok: true, status: 200,
          json: async () => ({
            ok: true, answer: chatScenario.answer, lang: 'en',
            mode: chatScenario.mode, aiConnected: chatScenario.aiConnected,
            note: chatScenario.note || null, tables: [], followUps: [],
          }),
        };
      }
      if (method === 'GET' && u.includes('/agent/tasks')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, tasks: [] }) };
      }
      if (method === 'PATCH' && u.includes('/branding')) {
        // Slow live server: the PATCH takes ~500ms to resolve.
        if (patchDelayMs) await new Promise((res) => setTimeout(res, patchDelayMs));
        if (patchShouldFail) {
          return { ok: false, status: 500, json: async () => ({ ok: false, error: 'Theme save failed (test)' }) };
        }
      }
      const res = await realFetch(base + u, {
        method,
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
    const files = ['public/app.js', 'public/agent.js', 'public/screens/branding.js'];
    const combined = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n;\n')
      + '\n;globalThis.__test = { state, renderTab, applyBranding, awaitThemeSave, trackThemeSave, '
      + 'wireBranding, agentAddChat, agentSendChat, agentSetStatus, agentPaintStatus, '
      + 'get agentStatus() { return agentStatus; }, get agentChatLog() { return agentChatLog; }, '
      + 'initAgentFloat, wireAgentPanel, agentMicSupported, agentSpeechSupported, '
      + 'agentWireMic, agentWireReadAloud, agentPaintVoiceNotes };';
    vm.runInContext(combined, sandbox, { filename: 'pass13-3-vm-bundle.js' });
    check('vm: frontend sources load without throwing', true);
    currentCookie = clinicCookie;
    const T = sandbox.__test;
    const clinicUserObj = { id: clinicUser.id, name: clinicUser.name, email: clinicUser.email, role: 'owner', clinic_id: clinicId };
    const clinicObj = { id: clinic.id, name: clinic.name, city: clinic.city, state: clinic.state, baa_signed: true, subscription_status: 'active', is_demo: false };
    const docEl = sandbox.document.documentElement;
    const toastEl = elFor('toast');

    const getServerBranding = async () => {
      const res = await realFetch(`${base}/api/clinics/${clinicId}/branding`, { headers: { Cookie: clinicCookie } });
      return (await res.json()).branding;
    };

    /* --- issue 2: theme save race ------------------------------------- */
    // Pass 14: the two modes are Light (Day) and Dark (Night).
    T.state.user = clinicUserObj; T.state.clinicId = clinicId; T.state.clinics = [clinicObj];
    T.state.branding = { name: 'Render Clinic', themePreset: 'light' };
    docEl.dataset.theme = 'light';
    check('theme: server starts on light', (await getServerBranding()).themePreset === 'light');

    function makePresetRoot() {
      const rootEl = new FakeEl('div');
      for (const [id, label] of [['light', 'Light'], ['dark', 'Dark']]) {
        const btn = new FakeEl('button');
        btn.dataset.action = 'brand-theme-preset';
        btn.dataset.preset = id;
        const name = new FakeEl('span');
        name.classList.add('pname');
        name.textContent = label;
        btn.appendChild(name);
        rootEl.appendChild(btn);
      }
      return rootEl;
    }
    const presetBtn = (rootEl, preset) => rootEl.querySelectorAll('[data-action="brand-theme-preset"]').find((b) => b.dataset.preset === preset);

    // Slow PATCH (500ms, like the live server) + navigate immediately.
    patchDelayMs = 500;
    patchShouldFail = false;
    const rootEl = makePresetRoot();
    T.wireBranding(rootEl);
    const darkBtn = presetBtn(rootEl, 'dark');
    const lightBtn = presetBtn(rootEl, 'light');
    const darkName = darkBtn.querySelector('.pname');
    // Dispatch on the ROOT (the listener lives there; a real DOM
    // bubbles the click from the button up to it).
    const clickP = rootEl.dispatch('click', { target: darkBtn });
    // Synchronously after the click (the PATCH is still in flight):
    check('theme race: optimistic paint applies Dark at once', docEl.dataset.theme === 'dark');
    check('theme race: preset buttons are disabled while the save is in flight',
      darkBtn.disabled === true && lightBtn.disabled === true);
    check('theme race: clicked preset shows a Saving… state', darkName.textContent === 'Saving…');
    check('theme race: NO success toast before the save resolves', toastEl.textContent !== 'Theme updated.');
    // Navigate to Dashboard immediately, and refresh branding mid-save
    // (the exact read that used to revert the theme to Light).
    T.state.tab = 'dashboard';
    const navP = T.renderTab();
    const brandP = T.applyBranding();
    await Promise.all([clickP, navP, brandP]);
    check('theme race: navigating mid-save does NOT revert the theme (still Dark)', docEl.dataset.theme === 'dark');
    check('theme race: server saved Dark', (await getServerBranding()).themePreset === 'dark');
    check('theme race: success toast appears only AFTER the save resolves', toastEl.textContent === 'Theme updated.');

    // Failure case: the PATCH rejects — theme rolls back, error toast, never a success toast.
    await realFetch(`${base}/api/clinics/${clinicId}/branding`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
      body: JSON.stringify({ name: 'Render Clinic', themePreset: 'light' }),
    });
    check('theme failure: server reset to light', (await getServerBranding()).themePreset === 'light');
    patchDelayMs = 0;
    patchShouldFail = true;
    T.state.tab = 'settings';
    T.state.branding = { name: 'Render Clinic', themePreset: 'light' };
    docEl.dataset.theme = 'light';
    toastEl.textContent = '';
    const rootEl2 = makePresetRoot();
    T.wireBranding(rootEl2);
    const darkBtn2 = presetBtn(rootEl2, 'dark');
    await rootEl2.dispatch('click', { target: darkBtn2 });
    check('theme failure: optimistic Dark rolls back to the server-saved Light', docEl.dataset.theme === 'light');
    check('theme failure: error toast shows, never a success toast',
      toastEl.className === 'err' && /Theme save failed/.test(toastEl.textContent) && toastEl.textContent !== 'Theme updated.');
    check('theme failure: server still on light', (await getServerBranding()).themePreset === 'light');
    patchShouldFail = false;

    /* --- issue 5: /brief no longer claims chat status (server) -------- */
    r = await realFetch(base + `/api/clinics/${clinicId}/agent/brief`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie }, body: JSON.stringify({}),
    });
    const briefJson = await r.json();
    check('brief: returns 200 with mode grounded', r.status === 200 && briefJson.mode === 'grounded');
    check('brief: neutral note only, no "not connected" claim',
      briefJson.note === 'This brief is built from your clinic’s real data.'
      && !/not connected/i.test(briefJson.note || ''));
    check('brief: makes NO aiConnected claim', !('aiConnected' in briefJson));

    /* --- issue 5: one shared agent status (client) -------------------- */
    T.wireAgentPanel();
    const floatMode = elFor('agentFloatMode');
    const chatMode = elFor('agentChatMode');
    const briefOut = elFor('agentBriefOut');

    // Grounded chat answer: float + sidebar agree, no "not connected" wording.
    chatScenario = { mode: 'grounded', aiConnected: false, answer: 'You have 2 open denials.', note: null };
    await T.agentSendChat('How many denials do we have?');
    check('agent status: grounded chat → float header says Data-grounded', floatMode.textContent === 'Data-grounded');
    check('agent status: grounded chat → sidebar footer matches the float',
      chatMode.textContent === 'Answered from your clinic’s data.');
    check('agent status: grounded wording never claims "not connected"',
      !/not connected/i.test(chatMode.textContent) && !/not connected/i.test(floatMode.textContent));
    check('agent status: shared state is grounded after a grounded answer',
      T.agentStatus.mode === 'grounded' && T.agentStatus.aiConnected === false);

    // Real AI chat answer: both say AI, together.
    chatScenario = { mode: 'ai', aiConnected: true, answer: 'AI answer from Gemini.', note: null };
    await T.agentSendChat('How many denials do we have?');
    check('agent status: ai chat → float header says AI connected', floatMode.textContent === 'AI connected');
    check('agent status: ai chat → sidebar footer matches the float',
      chatMode.textContent === 'Answered by AI, grounded in your clinic’s data.');
    check('agent status: shared state is ai + connected after an ai answer',
      T.agentStatus.mode === 'ai' && T.agentStatus.aiConnected === true);

    // mode 'ai' WITHOUT aiConnected true must NEVER claim AI connected.
    chatScenario = { mode: 'ai', aiConnected: false, answer: 'Grounded fallback text.', note: null };
    await T.agentSendChat('How many denials do we have?');
    check('agent status: mode ai without aiConnected still shows Data-grounded',
      floatMode.textContent === 'Data-grounded' && chatMode.textContent === 'Answered from your clinic’s data.');

    // Daily brief: plain Data-grounded pill, never a chat-connection claim.
    chatScenario = null;
    const briefBtn = elFor('agentBriefBtn');
    await briefBtn.dispatch('click', { target: briefBtn });
    check('agent status: brief badge is a plain Data-grounded pill',
      briefOut.innerHTML.includes('id="agentBriefBadge"') && briefOut.innerHTML.includes('Data-grounded'));
    check('agent status: brief output never claims "not connected" or "AI connected"',
      !/not connected/i.test(briefOut.innerHTML) && !/AI connected/.test(briefOut.innerHTML));
    check('agent status: brief updates the shared state (source brief, grounded)',
      T.agentStatus.mode === 'grounded' && T.agentStatus.source === 'brief');
    check('agent status: after a brief, float header + sidebar footer agree (Data-grounded)',
      floatMode.textContent === 'Data-grounded' && chatMode.textContent === 'Answered from your clinic’s data.');
    check('agent status: no agentModeBadge helper remains in agent.js',
      !fs.readFileSync(path.join(root, 'public', 'agent.js'), 'utf8').includes('function agentModeBadge'));

    /* --- issue 5: voice ----------------------------------------------- */
    // Absent FIRST: the fake DOM starts from the real markup (buttons
    // hidden), and agentWireMic/agentWireReadAloud only ever un-hide —
    // they never re-hide — so the absent case must be checked before
    // the present case re-wires the same elements.
    delete sandbox.SpeechRecognition;
    delete sandbox.webkitSpeechRecognition;
    delete sandbox.speechSynthesis;
    delete sandbox.SpeechSynthesisUtterance;
    T.wireAgentPanel();
    delete elFor('agentFab').dataset.wired;
    T.initAgentFloat();
    const chatMic = elFor('agentChatMic');
    const floatMic = elFor('agentFloatMic');
    const chatRa = elFor('agentChatReadAloud');
    const floatRa = elFor('agentFloatReadAloud');
    const chatNote = elFor('agentChatVoiceNote');
    const floatNote = elFor('agentFloatVoiceNote');
    check('voice absent: mic buttons stay hidden in BOTH sidebar and float',
      chatMic.classList.contains('hidden') && floatMic.classList.contains('hidden'));
    check('voice absent: read-aloud toggles stay hidden in BOTH sidebar and float',
      chatRa.classList.contains('hidden') && floatRa.classList.contains('hidden'));
    check('voice absent: explanatory note is visible in the sidebar chat',
      !chatNote.classList.contains('hidden')
      && chatNote.textContent.includes("Voice input isn't available in this browser")
      && chatNote.textContent.includes("Read-aloud isn't available in this browser"));
    check('voice absent: explanatory note is visible in the floating panel',
      !floatNote.classList.contains('hidden')
      && floatNote.textContent.includes("Voice input isn't available in this browser")
      && floatNote.textContent.includes("Read-aloud isn't available in this browser"));

    // Present: stub both APIs, re-wire both surfaces.
    sandbox.SpeechRecognition = class {
      constructor() { this.lang = ''; this.interimResults = false; this.continuous = false; }
      start() {} stop() {}
    };
    sandbox.webkitSpeechRecognition = sandbox.SpeechRecognition;
    sandbox.speechSynthesis = { cancel() {}, speak() {}, getVoices: () => [] };
    sandbox.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
    T.wireAgentPanel();
    delete elFor('agentFab').dataset.wired;
    T.initAgentFloat();
    check('voice present: mic buttons are visible in BOTH sidebar and float',
      !chatMic.classList.contains('hidden') && !floatMic.classList.contains('hidden'));
    check('voice present: read-aloud toggles are visible in BOTH sidebar and float',
      !chatRa.classList.contains('hidden') && !floatRa.classList.contains('hidden'));
    check('voice present: no explanatory note shows when the APIs exist',
      chatNote.classList.contains('hidden') && floatNote.classList.contains('hidden'));
    check('voice present: visible mic buttons are wired (have a click handler — never dead)',
      (chatMic._listeners.click || []).length >= 1 && (floatMic._listeners.click || []).length >= 1);
    check('voice present: visible read-aloud toggles are wired (have a click handler — never dead)',
      (chatRa._listeners.click || []).length >= 1 && (floatRa._listeners.click || []).length >= 1);

    console.log(`\nPASS13-3-THEME-AGENT: ${passed} checks passed`);
  } finally {
    server.close();
  }
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
