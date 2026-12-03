'use strict';

/**
 * Pass 14.1 verification test — the three live re-test failures fixed.
 *
 * Real execution, not string matching: the app boots against pg-mem
 * with real sample data, the frontend sources run in a vm sandbox
 * with a small fake DOM (real executing renders and event handlers),
 * and the fetch stub talks to the REAL server.
 *
 * Covers:
 *   1. THEME SAVE FAILURE (the headline live failure): the live DB
 *      still has migration 021's CHECK (theme_preset IN ('zenvy',
 *      'purple', 'teal', 'dark', 'custom')) until Rza runs migration
 *      024 — saving 'light' hits that CHECK (Postgres 23514). The
 *      server now answers 400 with a plain message (not the generic
 *      500), and the Dark->Light switch works again once the 024
 *      constraint is in place. Proven by swapping the constraint in
 *      the test DB: 021 constraint -> PATCH 'light' is 400 with the
 *      clear message (and 'dark' still saves, exactly as live);
 *      024 constraint -> PATCH 'light' is 200.
 *   2. THEME-FAILURE RECOVERY (the stuck "Saving…" button): on a
 *      failed PATCH the Day/Night buttons come back enabled with
 *      their labels restored AT ONCE — proven with the branding
 *      re-sync deliberately hung (GET /branding never answers):
 *      the buttons are already usable while the re-sync is still
 *      pending. The error toast shows and the optimistic paint
 *      rolls back to the confirmed mode.
 *   3. DARK-MODE COVER + LOGO: the dashboard fallback band (no
 *      cover photo) shows the Zenvy mark — white logo-light.png in
 *      Night, navy logo.png in Day — centred above the title
 *      strip, never under it; the BAA pill stays in the overlay
 *      strip; the Settings fallback preview uses the same variant;
 *      the sidebar brand uses the same variant. The black gradient
 *      fade is gone from the cover overlay in BOTH modes (the
 *      .cover-overlay rule carries no linear-gradient).
 *   4. ACCENT PICKER GONE: Settings -> Clinic branding has no
 *      Accent colour picker, no "Clear accent colour" action, no
 *      colour input at all; Google blue #1a73e8 is the fixed
 *      accent (the preview border/name and --clinic-accent use it).
 *   5. ACTIVITY WORDING: a theme change logs as "Theme changed to
 *      Dark" / "Theme changed to Light" in Recent Activity (GET
 *      /recent-activity and the dashboard activity list) and in
 *      the Audit Log detail — never "Branding #<id> updated".
 *   6. SIGN-IN STAYS LIGHT: showLogin() forces dataset.theme to
 *      'light', so the navy logo on the sign-in page is correct.
 *
 * Run with: node test/pass14-1-fixes.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass14-1-fixes';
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
/* Minimal fake DOM — copied from test/pass14-race.test.js: listeners */
/* + bubbling dispatch, classList, dataset, querySelector(All) for   */
/* simple + compound selectors, closest, style.set/removeProperty.   */
/* innerHTML replaces children (like the real DOM) and rebuilds the  */
/* interactive children the real handlers need: tab buttons, preset  */
/* buttons, branding forms.                                          */
/* ------------------------------------------------------------------ */

let DOC_LISTENERS = null;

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
    let el = this;
    const chain = [];
    while (el) { chain.push(el); el = el.parent; }
    let out;
    for (const node of chain) {
      ev.currentTarget = node;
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

    const patchTheme = async (preset) => {
      const res = await realFetch(`${base}/api/clinics/${clinicId}/branding`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
        body: JSON.stringify({ name: 'Render Clinic', themePreset: preset }),
      });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    };
    const getBranding = async () => {
      const res = await realFetch(`${base}/api/clinics/${clinicId}/branding`, { headers: { Cookie: clinicCookie } });
      return (await res.json()).branding;
    };
    const getActivity = async () => {
      const res = await realFetch(`${base}/api/clinics/${clinicId}/recent-activity`, { headers: { Cookie: clinicCookie } });
      return (await res.json()).activity;
    };

    /* --- 5. ACTIVITY WORDING (HTTP) ---------------------------------- */
    // Dark first, then Light: each save must log its own sentence.
    let res = await patchTheme('dark');
    check('activity: PATCH dark succeeds', res.status === 200);
    let rows = await q(
      "SELECT detail FROM audit_log WHERE clinic_id = $1 AND entity = 'branding' AND action = 'update' ORDER BY id DESC LIMIT 1",
      [clinicId]
    );
    check('activity: audit detail records themePreset dark',
      rows.length === 1 && rows[0].detail && rows[0].detail.themePreset === 'dark');
    let activity = await getActivity();
    check('activity: Recent Activity reads "Theme changed to Dark"',
      Array.isArray(activity) && activity.length > 0 && activity[0].text === 'Theme changed to Dark');
    r = await realFetch(`${base}/api/clinics/${clinicId}/dashboard`, { headers: { Cookie: clinicCookie } });
    check('activity: dashboard loads', r.status === 200);
    const dash = await r.json();
    check('activity: dashboard Recent Activity reads "Theme changed to Dark"',
      Array.isArray(dash.activity) && dash.activity.length > 0 && dash.activity[0].text === 'Theme changed to Dark');
    res = await patchTheme('light');
    check('activity: PATCH light succeeds', res.status === 200);
    activity = await getActivity();
    check('activity: Recent Activity reads "Theme changed to Light"',
      Array.isArray(activity) && activity.length > 0 && activity[0].text === 'Theme changed to Light');
    check('activity: no "Branding #<id> updated" text remains for theme saves',
      !activity.some((a) => /Branding #\d+ updated/.test(a.text || '')));

    /* --- 1. THE 23514 ROOT CAUSE (HTTP) ------------------------------- */
    // Swap the constraint back to migration 021's set (what live
    // Supabase still has until Rza runs 024), then save 'light'.
    // The stored row must be 'dark' first (as live is): pg-mem
    // validates existing rows when the constraint is added.
    await memPool.query('UPDATE clinics SET theme_preset = $2 WHERE id = $1', [clinicId, 'dark']);
    await memPool.query('ALTER TABLE clinics DROP CONSTRAINT IF EXISTS clinics_theme_preset_check');
    await memPool.query("ALTER TABLE clinics ADD CONSTRAINT clinics_theme_preset_check CHECK (theme_preset IN ('zenvy', 'purple', 'teal', 'dark', 'custom'))");
    res = await patchTheme('light');
    check('23514: with the 021 constraint, PATCH light fails (not 200)', res.status !== 200);
    check('23514: the failure is a plain 400 about the database update',
      res.status === 400 && /database.*update/i.test(res.json.error || ''));
    check('23514: the message is NOT the generic 500',
      !/Something went wrong/.test(res.json.error || ''));
    res = await patchTheme('dark');
    check('23514: with the 021 constraint, PATCH dark still works (dark is in the old set)',
      res.status === 200 && res.json.branding.themePreset === 'dark');
    check('23514: server still on dark after the failed light save',
      (await getBranding()).themePreset === 'dark');
    // Restore the 024 constraint: the Light switch works again.
    await memPool.query('ALTER TABLE clinics DROP CONSTRAINT IF EXISTS clinics_theme_preset_check');
    await memPool.query("ALTER TABLE clinics ADD CONSTRAINT clinics_theme_preset_check CHECK (theme_preset IN ('light', 'dark'))");
    res = await patchTheme('light');
    check('23514: with the 024 constraint, PATCH light works again (200)',
      res.status === 200 && res.json.branding.themePreset === 'light');

    /* --- sandbox (vm render harness, as in pass14-race) ---------------- */
    const els = {};
    const elFor = (id) => { if (!els[id]) { const e = new FakeEl('div'); e.id = id; els[id] = e; } return els[id]; };
    const docListeners = {};
    DOC_LISTENERS = docListeners;
    const documentStub = {
      getElementById: (id) => elFor(id),
      querySelector: (sel) => {
        if (sel === '#view') return null; // does NOT exist in the real app DOM
        if (sel === '.side-brand') return elFor('sideBrand');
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
    let patchShouldFail = false;
    let hangBrandingGet = false;
    let brandingHangResolve = null;
    const fetchStub = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      if (method === 'PATCH' && u.includes('/branding')) {
        if (patchShouldFail) {
          return { ok: false, status: 500, json: async () => ({ ok: false, error: 'Something went wrong on the server — please try again.' }) };
        }
      } else if (method === 'GET' && u.endsWith('/branding') && hangBrandingGet) {
        return new Promise((resolve) => { brandingHangResolve = resolve; });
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
      FormData: class { constructor(f) { this._f = f; } *entries() { yield* (this._f._formData || []); } },
      confirm: () => true, alert: () => {},
      performance: { now: () => Date.now() },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const files = ['public/app.js', 'public/agent.js', 'public/screens/branding.js'];
    const combined = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n;\n')
      + '\n;globalThis.__test = { state, TABS, TAB_RENDER, renderTab, applyBranding, applyTheme, renderSideBrand, wireBranding, saveThemePreset, restoreThemeButtons, showLogin, auditDetailText };';
    vm.runInContext(combined, sandbox, { filename: 'pass14-1-vm-bundle.js' });
    check('vm: frontend sources load without throwing', true);
    const T = sandbox.__test;
    currentCookie = clinicCookie;
    const clinicUserObj = { id: clinicUser.id, name: clinicUser.name, email: clinicUser.email, role: 'owner', clinic_id: clinicId };
    const clinicObj = { id: clinic.id, name: clinic.name, city: clinic.city, state: clinic.state, baa_signed: true, subscription_status: 'active', is_demo: false };
    const docEl = sandbox.document.documentElement;
    const toastEl = elFor('toast');
    const tabContent = elFor('tabContent');
    const tabsEl = elFor('tabs');
    const sideBrandEl = elFor('sideBrand');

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
    check('vm boot: state.branding loads', !!T.state.branding);
    await T.renderTab();
    await sleep(10);

    /* --- 3. DARK-MODE COVER + LOGO (executed renders, both modes) ---- */
    const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
    const overlayRule = (css.match(/\.cover-overlay\s*\{[^}]*\}/) || [''])[0];
    check('cover: .cover-overlay carries no linear-gradient (gradient removed)',
      overlayRule.length > 0 && !overlayRule.includes('linear-gradient'));
    check('cover: fallback logo rule exists in the stylesheet',
      css.includes('.cover-banner.fallback img.cover-logo'));
    for (const mode of ['light', 'dark']) {
      await setServerTheme(mode);
      const branding = await getServerBranding();
      T.state.branding = branding;
      T.applyTheme(branding);
      check(`cover ${mode}: applyTheme paints dataset.theme = '${mode}'`, docEl.dataset.theme === mode);
      T.state.tab = 'dashboard'; T.state.cache = {};
      const dashHtml = await T.TAB_RENDER.dashboard();
      const wantLogo = mode === 'dark' ? '/logo-light.png' : '/logo.png';
      const otherLogo = mode === 'dark' ? '/logo.png' : '/logo-light.png';
      check(`cover ${mode}: fallback band shows the Zenvy mark (${wantLogo})`,
        dashHtml.includes(`<img class="cover-logo" src="${wantLogo}"`));
      check(`cover ${mode}: fallback band does NOT show the other variant`,
        !dashHtml.includes(`<img class="cover-logo" src="${otherLogo}"`));
      check(`cover ${mode}: logo sits above the title strip, not inside the overlay`,
        dashHtml.indexOf('cover-logo') !== -1
        && dashHtml.indexOf('cover-logo') < dashHtml.indexOf('cover-overlay'));
      check(`cover ${mode}: BAA pill stays in the overlay strip`,
        dashHtml.includes('cover-baa') && dashHtml.indexOf('cover-baa') > dashHtml.indexOf('cover-overlay'));
      check(`cover ${mode}: no uploaded cover photo is shown (fresh clinic, fallback band)`,
        !dashHtml.includes('Clinic cover photo'));
      // Settings: fallback preview uses the same variant.
      T.state.tab = 'settings'; T.state.cache = {};
      const settingsHtml = await T.TAB_RENDER.settings();
      check(`cover ${mode}: Settings fallback preview uses ${wantLogo}`,
        settingsHtml.includes(`src="${wantLogo}"`));
      // Sidebar brand: same variant.
      T.renderSideBrand(branding);
      check(`cover ${mode}: sidebar brand renders ${wantLogo}`,
        sideBrandEl.innerHTML.includes(`src="${wantLogo}"`)
        && !sideBrandEl.innerHTML.includes(`src="${otherLogo}"`));
    }

    /* --- 4. ACCENT PICKER GONE (executed Settings render) ------------ */
    {
      const settingsHtml = await T.TAB_RENDER.settings();
      check('accent: no Accent colour picker in Settings',
        !settingsHtml.includes('name="accentColor"') && !settingsHtml.includes('type="color"'));
      check('accent: no "Clear accent colour" action in Settings',
        !settingsHtml.includes('brand-clear-accent') && !settingsHtml.includes('Clear accent colour'));
      check('accent: no accent-colour label anywhere in Settings',
        !settingsHtml.includes('Accent colour'));
      check('accent: branding form still saves name + tagline',
        settingsHtml.includes('name="name"') && settingsHtml.includes('name="tagline"'));
      check('accent: preview uses the fixed Google blue #1a73e8',
        settingsHtml.includes('#1a73e8'));
      check('accent: --clinic-accent is the fixed Google blue after applyBranding',
        docEl.style.getPropertyValue('--clinic-accent') === '#1a73e8');
    }

    /* --- 5b. ACTIVITY WORDING (frontend detail text) ----------------- */
    check('activity: auditDetailText reads "Theme changed to Dark"',
      T.auditDetailText({ entity: 'branding', action: 'update', detail: { themePreset: 'dark', changed: ['name', 'themePreset'] } }) === 'Theme changed to Dark');
    check('activity: auditDetailText reads "Theme changed to Light"',
      T.auditDetailText({ entity: 'branding', action: 'update', detail: { themePreset: 'light', changed: ['name', 'themePreset'] } }) === 'Theme changed to Light');

    /* --- 6. SIGN-IN STAYS LIGHT --------------------------------------- */
    T.showLogin();
    check('signin: showLogin forces dataset.theme to light',
      docEl.dataset.theme === 'light');
    check('signin: auth view carries no logo image (navy logo only on the light boot splash)',
      !elFor('authView').innerHTML.includes('/logo'));

    /* --- 2. THEME-FAILURE RECOVERY (real click, hanging re-sync) ----- */
    await setServerTheme('dark');
    resetLocalTheme('dark');
    await goToSettings();
    check('recovery: settings shows Dark active before the click',
      presetLabel('dark').includes('✓') && !presetLabel('light').includes('✓'));
    const cachedBranding = await getServerBranding();
    patchShouldFail = true;
    hangBrandingGet = true;
    const lightBtn = presetButton('light');
    const failP = lightBtn.dispatch('click', { target: lightBtn });
    await sleep(300);
    check('recovery: the re-sync really is still pending (GET /branding hung)',
      brandingHangResolve !== null);
    check('recovery: buttons are ALREADY enabled while the re-sync hangs',
      lightBtn.disabled === false && presetButton('dark').disabled === false);
    check('recovery: labels are restored at once (Dark ✓, Light plain)',
      presetLabel('dark') === 'Dark ✓' && presetLabel('light') === 'Light');
    check('recovery: no button still says "Saving…"',
      presetLabel('dark') !== 'Saving…' && presetLabel('light') !== 'Saving…');
    check('recovery: error toast shows (not a success toast)',
      toastEl.className === 'err' && /Something went wrong/.test(toastEl.textContent)
      && toastEl.textContent !== 'Theme updated.');
    check('recovery: optimistic Light rolls back to Dark on screen',
      docEl.dataset.theme === 'dark');
    // (state.branding is null while the re-sync is in flight — by
    // design applyBranding() clears it before the GET — so the
    // state assertion waits until the re-sync lands below.)
    // Release the hung re-sync and let the flow finish cleanly.
    hangBrandingGet = false;
    patchShouldFail = false;
    if (brandingHangResolve) {
      const resolveHang = brandingHangResolve;
      brandingHangResolve = null;
      resolveHang({ ok: true, status: 200, json: async () => ({ ok: true, branding: cachedBranding }) });
    }
    await failP;
    await sleep(500);
    check('recovery: state.branding holds Dark once the re-sync lands',
      T.state.branding && T.state.branding.themePreset === 'dark');
    check('recovery: server still on dark after the failed save',
      (await getServerBranding()).themePreset === 'dark');
    check('recovery: re-rendered Settings still shows Dark active',
      presetLabel('dark').includes('✓') && !presetLabel('light').includes('✓'));

    /* --- success path still works ------------------------------------- */
    await setServerTheme('light');
    resetLocalTheme('light');
    await goToSettings();
    const darkBtn = presetButton('dark');
    await darkBtn.dispatch('click', { target: darkBtn });
    await sleep(500);
    check('success: Dark saves with a success toast',
      toastEl.textContent === 'Theme updated.');
    check('success: server stored Dark', (await getServerBranding()).themePreset === 'dark');
    check('success: Dark is on screen', docEl.dataset.theme === 'dark');
    check('success: re-rendered Settings shows Dark active',
      presetLabel('dark').includes('✓') && !presetLabel('light').includes('✓'));

    console.log(`\nPASS14-1: ${passed} checks passed`);
  } finally {
    server.close();
  }
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
