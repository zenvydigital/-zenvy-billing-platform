'use strict';

/**
 * Pass 13.4 verification test — theme save STILL races navigation.
 *
 * The 13.3 gate (toast after the PATCH, buttons disabled, shared
 * in-flight save awaited by applyBranding/renderTab) holds Dark for a
 * plain slow-PATCH + immediate navigation — but the live re-test
 * (3 Dec 03:40–03:46 PKT) still lost the save once and kept it once
 * with identical steps. The root cause this pass closes:
 *
 *   A stale applyBranding() repaint. applyBranding() had NO
 *   generation guard: a branding read whose GET was SENT before the
 *   Dark PATCH landed returns the pre-save theme (Light) — and if
 *   that response arrives AFTER the save's own paint, it repaints
 *   Light over the confirmed Dark. The server holds Dark, the toast
 *   says "Theme updated.", the page shows Light: the save is lost
 *   from the user's point of view. Reproduced deterministically here
 *   ("stale applyBranding repaints Light") — it FAILS on the 13.3
 *   code and PASSES on the fix. (Pass 14: the two modes are Light
 *   (Google Day) and Dark (Google Night); the old Purple preset is
 *   gone, so every "Purple" in this test is now "Light".)
 *
 * The fix (Pass 13.4):
 *   - applyBranding() takes a generation number; a superseded read
 *     discards its result instead of painting stale branding.
 *   - The preset handler holds the pending theme in state.branding
 *     from click time, so renders mid-save read the picked theme.
 *   - The preset handler applies the PATCH response's branding
 *     directly (no re-GET — a re-GET is a second chance to read a
 *     stale theme, and seconds slower on live) and toasts only once
 *     the confirmed theme is actually on screen. (The old custom-
 *     theme form is gone in Pass 14 — its section is replaced here
 *     by a check that exactly two preset buttons exist and no custom
 *     form does.)
 *   - The preset PATCH takes the clinic name from the branding form
 *     on the page first (state.branding can be stale; sending a stale
 *     name would re-save the old name over a rename).
 *   - A failed save rolls state + paint back to the last confirmed
 *     branding synchronously, then re-syncs from the server.
 *
 * Also verified: the slow-PATCH + immediate-navigation race repeated
 * 5 times (real tab clicks, never a direct renderTab() call), the
 * toast never appearing before the save confirms, and the server
 * merge rule (a branding PATCH with no theme fields keeps the theme).
 *
 * Harness: the app boots against pg-mem with real sample data, and
 * the frontend sources run in a vm sandbox with a small fake DOM
 * (real executing renders and event handlers, not string matching).
 * The fetch stub talks to the real server. Delay model, faithful to
 * the live race: PATCH /branding is slow to APPLY server-side
 * (delay BEFORE the request is sent); GET /branding reaches the
 * server at once but its RESPONSE is slow (delay AFTER) — so a GET
 * sent before the PATCH lands still returns the pre-save theme even
 * if it resolves after the save.
 *
 * Run with: node test/pass13-4-theme.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-4-theme';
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Minimal fake DOM — listeners + bubbling dispatch, classList,       */
/* dataset, querySelector(All) for simple + compound selectors,      */
/* closest, style.set/removeProperty. innerHTML replaces children    */
/* (like the real DOM) and rebuilds the interactive children the     */
/* real handlers need: tab buttons, preset buttons, branding forms.  */
/* ------------------------------------------------------------------ */

let DOC_LISTENERS = null; // document-level listeners, registered by app.js inside the vm

function matchesSel(el, sel) {
  if (!el || typeof sel !== 'string') return false;
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  const compound = sel.match(/^([a-z]+)\[data-([a-z-]+)="([^"]*)"\]$/);
  if (compound) {
    const key = compound[2].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    return el.tagName && el.tagName.toLowerCase() === compound[1]
      && el.dataset && el.dataset[key] === compound[3];
  }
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
    this.elements = null;
    this._formData = null;
  }
  get innerHTML() { return this._html; }
  set innerHTML(v) {
    this._html = String(v);
    // Faithful DOM: replacing innerHTML destroys child nodes.
    this.children = [];
    const html = this._html;
    const btnRe = /<button([^>]*)>/g;
    let m;
    while ((m = btnRe.exec(html)) !== null) {
      const attrs = m[1];
      const tabM = attrs.match(/data-tab="([^"]*)"/);
      const actM = attrs.match(/data-action="([^"]*)"/);
      if (tabM && this.id === 'tabs') {
        const b = new FakeEl('button');
        b.dataset.tab = tabM[1];
        this.appendChild(b);
      } else if (actM && actM[1] === 'brand-theme-preset') {
        const preM = attrs.match(/data-preset="([^"]*)"/);
        const b = new FakeEl('button');
        b.dataset.action = 'brand-theme-preset';
        b.dataset.preset = preM ? preM[1] : '';
        const rest = html.slice(m.index + m[0].length);
        const nameM = rest.match(/<span class="pname">([^<]*)<\/span>/);
        const nm = new FakeEl('span');
        nm.classList.add('pname');
        nm.textContent = nameM ? nameM[1] : '';
        b.appendChild(nm);
        this.appendChild(b);
      }
    }
    // Branding form (its name input is the fresh name the preset
    // handler reads) and custom-theme form (submitted in tests).
    const formRe = /<form([^>]*)>/g;
    while ((m = formRe.exec(html)) !== null) {
      const attrs = m[1];
      const formM = attrs.match(/data-form="([^"]*)"/);
      if (!formM) continue;
      const f = new FakeEl('form');
      f.dataset.form = formM[1];
      if (formM[1] === 'branding') {
        const rest = html.slice(m.index + m[0].length);
        const nameM = rest.match(/<input[^>]*name="name"[^>]*value="([^"]*)"/);
        f.elements = { name: { value: nameM ? nameM[1] : '' } };
      }
      this.appendChild(f);
    }
  }
  addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
  removeEventListener() {}
  dispatch(type, event = {}) {
    const ev = { target: event.target || this, currentTarget: this, preventDefault() {}, ...event };
    // Bubble: target -> ancestors -> document listeners, in order.
    let el = this;
    const chain = [];
    while (el) { chain.push(el); el = el.parent; }
    let out;
    for (const node of chain) {
      ev.currentTarget = node;
      // First non-undefined return wins (the handler on the nearest
      // ancestor, e.g. the branding click handler on #tabContent) —
      // later document-level listeners must not overwrite it with
      // their own immediately-resolving promise.
      for (const fn of node._listeners[type] || []) { const r = fn(ev); if (r !== undefined && out === undefined) out = r; }
    }
    if (DOC_LISTENERS) {
      for (const fn of DOC_LISTENERS[type] || []) { const r = fn(ev); if (r !== undefined && out === undefined) out = r; }
    }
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
    const docListeners = {};
    DOC_LISTENERS = docListeners;
    const documentStub = {
      getElementById: (id) => elFor(id),
      querySelector: (sel) => {
        if (sel === '#view') return null; // does NOT exist in the real app DOM
        if (/^#[A-Za-z][\w-]*$/.test(sel)) return elFor(sel.slice(1));
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: (type, fn) => { (docListeners[type] = docListeners[type] || []).push(fn); },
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
    let currentCookie = '';
    // Delay model (see header): PATCH pre-send, GET /branding post-response.
    const delays = { patch: 500, branding: 0, dashboard: 0 };
    const brandingDelayQueue = []; // per-call GET /branding post-delays (shifted)
    let patchShouldFail = false;
    const fetchStub = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      let preDelay = 0;
      let postDelay = 0;
      if (method === 'PATCH' && u.includes('/branding')) {
        preDelay = delays.patch;
        if (patchShouldFail) {
          if (preDelay) await sleep(preDelay);
          return { ok: false, status: 500, json: async () => ({ ok: false, error: 'Theme save failed (test)' }) };
        }
      } else if (method === 'GET' && u.endsWith('/branding')) {
        postDelay = brandingDelayQueue.length ? brandingDelayQueue.shift() : delays.branding;
      } else if (method === 'GET' && u.includes('/dashboard')) {
        preDelay = delays.dashboard;
      }
      if (preDelay) await sleep(preDelay);
      const res = await realFetch(base + u, {
        method,
        headers: { 'Content-Type': 'application/json', ...(currentCookie ? { Cookie: currentCookie } : {}) },
        body: opts.body,
      });
      const data = await res.json().catch(() => ({}));
      if (postDelay) await sleep(postDelay);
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
      FormData: class { constructor(f) { this._f = f; } *entries() { yield* (this._f._formData || []); } },
      confirm: () => true, alert: () => {},
      performance: { now: () => Date.now() },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const files = ['public/app.js', 'public/agent.js', 'public/screens/branding.js'];
    const combined = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n;\n')
      + '\n;globalThis.__test = { state, renderTab, applyBranding, awaitThemeSave, trackThemeSave, wireBranding };';
    vm.runInContext(combined, sandbox, { filename: 'pass13-4-vm-bundle.js' });
    check('vm: frontend sources load without throwing', true);
    currentCookie = clinicCookie;
    const T = sandbox.__test;
    const clinicUserObj = { id: clinicUser.id, name: clinicUser.name, email: clinicUser.email, role: 'owner', clinic_id: clinicId };
    const clinicObj = { id: clinic.id, name: clinic.name, city: clinic.city, state: clinic.state, baa_signed: true, subscription_status: 'active', is_demo: false };
    const docEl = sandbox.document.documentElement;
    const toastEl = elFor('toast');
    const tabContent = elFor('tabContent');
    const tabsEl = elFor('tabs');

    const getServerBranding = async () => {
      const res = await realFetch(`${base}/api/clinics/${clinicId}/branding`, { headers: { Cookie: clinicCookie } });
      return (await res.json()).branding;
    };
    const setServerTheme = async (preset) => {
      const res = await realFetch(`${base}/api/clinics/${clinicId}/branding`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
        body: JSON.stringify({ name: 'Render Clinic', themePreset: preset }),
      });
      assert.equal(res.status, 200, `reset server theme to ${preset}`);
    };
    const tabButton = (name) => tabsEl.querySelectorAll('[data-tab]').find((b) => b.dataset.tab === name) || null;
    const presetButton = (name) => tabContent.querySelectorAll('[data-action="brand-theme-preset"]').find((b) => b.dataset.preset === name) || null;
    const presetLabel = (name) => {
      const b = presetButton(name);
      if (!b) return 'MISSING';
      const nm = b.querySelector('.pname');
      return nm ? nm.textContent : '?';
    };
    const clickTab = (name) => {
      const btn = tabButton(name);
      assert.ok(btn, `tab button ${name} exists`);
      btn.dispatch('click', { target: btn });
    };
    const waitForPreset = async () => {
      for (let i = 0; i < 80 && !presetButton('dark'); i++) await sleep(50);
      assert.ok(presetButton('dark'), 'dark preset button appears after Settings renders');
    };
    const goToSettings = async () => {
      clickTab('settings');
      // Let the new renderTab start (skeleton replaces the previous
      // tab's HTML) before polling for the fresh preset buttons —
      // otherwise the poll can exit at once on the stale buttons
      // still mounted from the previous render.
      await sleep(10);
      await waitForPreset();
      await sleep(10); // let the wireBranding setTimeout(0) run
    };
    const resetLocalTheme = (preset) => {
      T.state.branding = { name: 'Render Clinic', themePreset: preset };
      docEl.dataset.theme = preset;
      toastEl.textContent = '';
      toastEl.className = '';
    };

    /* --- boot state (as showApp would leave it) ---------------------- */
    T.state.user = clinicUserObj; T.state.clinicId = clinicId; T.state.clinics = [clinicObj];
    T.state.tab = 'dashboard';
    await T.applyBranding();
    check('boot: state.branding starts on light', T.state.branding && T.state.branding.themePreset === 'light');
    check('boot: server starts on light', (await getServerBranding()).themePreset === 'light');
    await T.renderTab();
    await sleep(10);
    check('boot: dashboard tab button exists after first render', !!tabButton('dashboard'));

    /* --- 1. stale applyBranding must NOT repaint Light (the 13.4 bug) */
    // A branding read whose GET was SENT before the Dark PATCH landed
    // returns Light — but its response arrives AFTER the save's paint.
    // On 13.3 code the page ends on Light (save "lost"); on fixed
    // code the superseded read is discarded and Dark holds.
    delays.patch = 100; delays.branding = 0; delays.dashboard = 0; patchShouldFail = false;
    await setServerTheme('light');
    resetLocalTheme('light');
    await goToSettings();
    brandingDelayQueue.push(800); // the pre-click GET /branding is slow to answer
    const staleP = T.applyBranding(); // sent BEFORE the click; server still Light
    const darkBtn1 = presetButton('dark');
    const clickP1 = darkBtn1.dispatch('click', { target: darkBtn1 });
    // Immediate navigation, exactly as in the live test.
    await sleep(10);
    clickTab('dashboard');
    await clickP1.catch(() => {});
    await staleP.catch(() => {});
    await sleep(1200); // quiescence — the stale response has long arrived
    check('stale read: page still shows Dark after the stale Light response arrives',
      docEl.dataset.theme === 'dark');
    check('stale read: state.branding still holds the confirmed Dark',
      T.state.branding && T.state.branding.themePreset === 'dark');
    check('stale read: server stored Dark', (await getServerBranding()).themePreset === 'dark');
    check('stale read: success toast shown', toastEl.textContent === 'Theme updated.');

    /* --- 2. slow PATCH + immediate navigation, REPEATED 5 times ------- */
    delays.patch = 500; delays.branding = 500; delays.dashboard = 500; patchShouldFail = false;
    for (let round = 1; round <= 5; round++) {
      await setServerTheme('light');
      resetLocalTheme('light');
      await goToSettings();
      check(`round ${round}: settings shows Light active before the click`,
        presetLabel('light').includes('✓') && !presetLabel('dark').includes('✓'));
      const darkBtn = presetButton('dark');
      const clickP = darkBtn.dispatch('click', { target: darkBtn });
      check(`round ${round}: optimistic paint applies Dark at once`, docEl.dataset.theme === 'dark');
      check(`round ${round}: pending theme is held in state.branding mid-save`,
        T.state.branding && T.state.branding.themePreset === 'dark');
      check(`round ${round}: preset buttons are disabled while the save is in flight`, darkBtn.disabled === true);
      check(`round ${round}: NO success toast before the save resolves`, toastEl.textContent !== 'Theme updated.');
      await sleep(10); // navigate immediately, as in the live test
      check(`round ${round}: still no success toast at navigation time`, toastEl.textContent !== 'Theme updated.');
      clickTab('dashboard');
      await clickP.catch(() => {});
      // Quiescence: the PATCH (500ms) + both slow GETs + trailing renders.
      await sleep(2500);
      check(`round ${round}: navigating mid-save keeps Dark on screen`, docEl.dataset.theme === 'dark');
      check(`round ${round}: state.branding holds the confirmed Dark`,
        T.state.branding && T.state.branding.themePreset === 'dark');
      check(`round ${round}: server stored Dark`, (await getServerBranding()).themePreset === 'dark');
      check(`round ${round}: success toast appears only after the save`, toastEl.textContent === 'Theme updated.');
      // Back to Settings for real: the preset card must show Dark active.
      await goToSettings();
      check(`round ${round}: settings re-render shows Dark active`,
        presetLabel('dark').includes('✓') && !presetLabel('light').includes('✓'));
    }

    /* --- 3. toast only after the confirmed theme is ON SCREEN -------- */
    // Fast PATCH (50ms) but a slow branding re-read (500ms): on 13.3
    // code the toast fires after the PATCH while state.branding is
    // still Light awaiting the re-GET. On fixed code the PATCH
    // response is applied first, so state is Dark at toast time.
    delays.patch = 50; delays.branding = 500; delays.dashboard = 0; patchShouldFail = false;
    await setServerTheme('light');
    resetLocalTheme('light');
    await goToSettings();
    const darkBtn3 = presetButton('dark');
    darkBtn3.dispatch('click', { target: darkBtn3 });
    let toastSeenDarkState = null;
    let toastSeenDarkPaint = null;
    for (let i = 0; i < 200 && toastEl.textContent !== 'Theme updated.'; i++) await sleep(5);
    check('toast timing: success toast does appear', toastEl.textContent === 'Theme updated.');
    toastSeenDarkState = T.state.branding && T.state.branding.themePreset === 'dark';
    toastSeenDarkPaint = docEl.dataset.theme === 'dark';
    check('toast timing: state.branding is already Dark when the toast appears', toastSeenDarkState === true);
    check('toast timing: the Dark paint is already on screen when the toast appears', toastSeenDarkPaint === true);
    await sleep(1200);
    check('toast timing: server stored Dark', (await getServerBranding()).themePreset === 'dark');

    /* --- 4. Pass 14: the custom theme is GONE — exactly two buttons, no form --- */
    // DELETED (Pass 14): the old section 4 submitted the manual-colours
    // form and asserted a 'custom' preset + 'Custom theme saved.'
    // toast. The form no longer exists — the Custom preset was removed
    // with the old presets — so that test is genuinely obsolete. What
    // replaces it: the Settings render must show EXACTLY the two
    // Day/Night preset buttons and no custom form at all, and a
    // legacy 'custom' PATCH must be rejected by the server.
    delays.patch = 50; delays.branding = 500; delays.dashboard = 0; patchShouldFail = false;
    await setServerTheme('light');
    resetLocalTheme('light');
    await goToSettings();
    const presetBtns = tabContent.querySelectorAll('[data-action="brand-theme-preset"]');
    check('two-mode picker: exactly two preset buttons render in Settings',
      presetBtns.length === 2);
    check('two-mode picker: the buttons are Light and Dark, nothing else',
      presetBtns.map((b) => b.dataset.preset).sort().join(',') === 'dark,light');
    check('two-mode picker: no manual-colours custom form exists',
      tabContent.querySelector('[data-form="theme-custom"]') === null);
    r = await realFetch(base + `/api/clinics/${clinicId}/branding`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
      body: JSON.stringify({ name: 'Render Clinic', themePreset: 'custom' }),
    });
    check("two-mode picker: server rejects a legacy 'custom' PATCH (400)",
      r.status === 400 && (await getServerBranding()).themePreset === 'light');

    /* --- 5. failure: optimistic Dark rolls back, never a success toast */
    delays.patch = 0; delays.branding = 0; delays.dashboard = 0; patchShouldFail = true;
    await setServerTheme('light');
    resetLocalTheme('light');
    await goToSettings();
    const darkBtn5 = presetButton('dark');
    await darkBtn5.dispatch('click', { target: darkBtn5 });
    check('failure: optimistic Dark rolls back to Light on screen', docEl.dataset.theme === 'light');
    check('failure: state.branding rolls back to Light',
      T.state.branding && T.state.branding.themePreset === 'light');
    check('failure: error toast shows, never a success toast',
      toastEl.className === 'err' && /Theme save failed/.test(toastEl.textContent) && toastEl.textContent !== 'Theme updated.');
    check('failure: server still on light', (await getServerBranding()).themePreset === 'light');
    patchShouldFail = false;

    /* --- 6. server merge: a branding PATCH with no theme keeps it ---- */
    await setServerTheme('dark');
    r = await realFetch(base + `/api/clinics/${clinicId}/branding`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
      body: JSON.stringify({ name: 'Render Clinic' }),
    });
    check('server merge: name-only PATCH keeps the Dark theme',
      r.status === 200 && (await getServerBranding()).themePreset === 'dark');

    console.log(`\nPASS13-4-THEME: ${passed} checks passed`);
  } finally {
    server.close();
  }
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
