'use strict';

/**
 * Pass 14.2 verification test — the broken Remove buttons (live 14.1
 * partial re-test, browser task 0ba8d282, 3 Dec 2026 ~08:23 PKT).
 *
 * LIVE SYMPTOM: "Remove cover photo" clicked THREE times and "Remove
 * logo" TWICE — no visible change, no toast, no confirmation, and a
 * reload showed the navy logo.png cover still in place. That blocked
 * verifying the white-logo dark cover (the test clinic's uploaded navy
 * logo could not be removed).
 *
 * ROOT CAUSE (proved with a real executing browser — see the repro
 * below, not guessed): the remove handlers gated the DELETE behind a
 * native window.confirm(). In the live re-test browser (Playwright,
 * no dialog handler registered) the confirm() modal opens and the
 * click NEVER completes — locator.click timed out after 8s with the
 * dialog still open, no DELETE was ever sent, no toast appeared, and
 * the upload stayed stored. The server endpoints, the click wiring
 * and the UI refresh are all fine: with the dialog accepted, the
 * same clicks delete at once (hasCover false, toast "Cover photo
 * removed."). The bug is the native dialog, not the endpoint, not
 * the wiring, not the refresh — and the old vm harness could never
 * catch it, because it stubs confirm: () => true.
 *
 * FIX (this pass): the three remove buttons use the app's own
 * two-step arm (armButton, Pass 13.2 B2 — first click arms the
 * button with a "Click again to…" label, second click within 6s
 * performs the delete) and never call window.confirm():
 *   - brand-remove-cover + brand-remove-logo (public/screens/branding.js)
 *   - profile-remove-photo (public/app.js — owner avatar; removing it
 *     never touches the clinic logo)
 * The cover handler also toasts AFTER the re-render now, like the
 * logo handler, so the toast survives it.
 *
 * WHAT THIS TEST PROVES:
 *   - Static: no remove handler calls confirm(); all three use
 *     armButton; armButton is defined in app.js (loaded before the
 *     branding screen, same global scope).
 *   - HTTP (real server, pg-mem): DELETE /branding/cover, /logo and
 *     /me/avatar delete the stored upload (hasCover/hasLogo/hasAvatar
 *     false), a re-GET still shows it gone (reload persistence),
 *     re-DELETE is idempotent, a viewer cannot delete (403), and the
 *     deletes are audited.
 *   - VM harness (real executing frontend, fetch stub to the real
 *     server): confirm() THROWS if called at all — the remove flows
 *     never touch a native dialog. First click arms only (no DELETE,
 *     label changes, upload still stored); second click deletes
 *     (DELETE sent, toast, server cleared, re-render shows the
 *     fallback). The arm expires after 6s (label restored, next
 *     click arms again instead of deleting).
 *   - Playwright (real Chromium, NO dialog handler — the exact live
 *     conditions): any dialog opening FAILS the test. Two clicks
 *     remove the cover and the logo in dark mode; a reload still
 *     shows them gone with the white-logo fallback band; the owner
 *     photo removes the same way. Screenshots land in
 *     pass14-2-shots/ for eyeballing.
 *
 * This test MUST FAIL on the pre-fix code (the vm confirm-throw
 * fires, and the Playwright clicks time out on the modal) and PASS
 * on the fixed code.
 *
 * Run with: node test/pass14-2-remove.test.js
 */

process.env.JWT_SECRET = 'test-secret-please-change';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SHOT_DIR = path.join(root, 'pass14-2-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const brandingJs = fs.readFileSync(path.join(root, 'public', 'screens', 'branding.js'), 'utf8');
const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
// Static confirm() checks must read CODE, not comments — the fix's own
// comments name confirm() as the thing that was removed.
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
const brandingCode = stripComments(brandingJs);
const appCode = stripComments(appJs);
const logoDataUrl = `data:image/png;base64,${fs.readFileSync(path.join(root, 'public', 'logo.png')).toString('base64')}`;

async function main() {
  /* --- static: no native dialog on any remove path ------------------ */
  check('remove: brand-remove-logo handler does not call confirm()',
    !/brand-remove-logo[\s\S]{0,400}confirm\(/.test(brandingCode));
  check('remove: brand-remove-cover handler does not call confirm()',
    !/brand-remove-cover[\s\S]{0,400}confirm\(/.test(brandingCode));
  check('remove: brand-remove-logo uses the two-step arm',
    /action === 'brand-remove-logo'[\s\S]{0,400}armButton\(btn, 'Click again to remove logo'\)/.test(brandingCode));
  check('remove: brand-remove-cover uses the two-step arm',
    /action === 'brand-remove-cover'[\s\S]{0,400}armButton\(btn, 'Click again to remove cover photo'\)/.test(brandingCode));
  check('remove: cover toasts AFTER the re-render (toast survives it)',
    /brand-remove-cover[\s\S]*?await applyBranding\(\);\s*await renderTab\(\);\s*toast\('Cover photo removed\.'\)/.test(brandingCode));
  check('remove: profile-remove-photo handler does not call confirm()',
    !/profile-remove-photo[\s\S]{0,400}confirm\(/.test(appCode));
  check('remove: profile-remove-photo uses the two-step arm',
    /action === 'profile-remove-photo'[\s\S]{0,400}armButton\(btn, 'Click again to remove photo'\)/.test(appCode));
  check('remove: armButton is defined in app.js (loaded before branding.js)',
    /function armButton\(btn, armLabel\)/.test(appJs));
  check('remove: branding.js calls armButton (same global scope as app.js)',
    brandingJs.includes('armButton(btn,'));

  /* --- boot: pg-mem + real server ----------------------------------- */
  const db = newDb();
  db.public.registerFunction({ name: 'char_length', args: ['text'], returns: 'int', implementation: (s) => (s === null || s === undefined ? null : [...s].length) });
  db.public.registerFunction({ name: 'length', args: ['text'], returns: 'int', implementation: (s) => (s === null || s === undefined ? null : [...s].length) });
  const { Pool } = db.adapters.createPg();
  const memPool = new Pool();
  require('../src/db').setPool(memPool);
  await require('../src/migrate').migrate();
  // The migrated constraint is migration 021's set (Rza runs 024 on
  // live separately); swap to the 024 set so Light/Dark both save here.
  await memPool.query('ALTER TABLE clinics DROP CONSTRAINT IF EXISTS clinics_theme_preset_check');
  await memPool.query("ALTER TABLE clinics ADD CONSTRAINT clinics_theme_preset_check CHECK (theme_preset IN ('light', 'dark'))");
  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = global.fetch;
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;

  try {
    let r = await realFetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' }) });
    check('boot: owner created', r.status === 201);
    r = await realFetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@zenvydigitals.online', password: 'password123' }) });
    const ownerCookie = r.headers.get('set-cookie').split(';')[0];
    r = await realFetch(base + '/api/clinics', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie }, body: JSON.stringify({ name: 'Remove Clinic', city: 'Fort Lauderdale', state: 'FL' }) });
    check('boot: clinic created', r.status === 201);
    const clinicId = (await r.json()).clinic.id;
    await memPool.query("UPDATE clinics SET subscription_status = 'active', baa_signed = TRUE WHERE id = $1", [clinicId]);
    const hash = await bcrypt.hash('password123', 10);
    await memPool.query("INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic Owner', 'clinic-owner@example.com', $2, 'owner', TRUE)", [clinicId, hash]);
    await memPool.query("INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic Viewer', 'clinic-viewer@example.com', $2, 'viewer', TRUE)", [clinicId, hash]);
    r = await realFetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'clinic-owner@example.com', password: 'password123' }) });
    check('boot: clinic owner login works', r.status === 200);
    const clinicCookie = r.headers.get('set-cookie').split(';')[0];
    r = await realFetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'clinic-viewer@example.com', password: 'password123' }) });
    const viewerCookie = r.headers.get('set-cookie').split(';')[0];
    const clinicUser = (await q("SELECT * FROM users WHERE email = 'clinic-owner@example.com'"))[0];
    const clinic = (await q('SELECT * FROM clinics WHERE id = $1', [clinicId]))[0];

    const getBranding = async () => (await (await realFetch(`${base}/api/clinics/${clinicId}/branding`, { headers: { Cookie: clinicCookie } })).json()).branding;
    const getMe = async () => (await (await realFetch(`${base}/api/auth/me`, { headers: { Cookie: clinicCookie } })).json()).user;
    const uploadAll = async () => {
      r = await realFetch(base + `/api/clinics/${clinicId}/branding/cover`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie }, body: JSON.stringify({ coverDataUrl: logoDataUrl }) });
      assert.equal(r.status, 200, 'cover upload works');
      r = await realFetch(base + `/api/clinics/${clinicId}/branding/logo`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie }, body: JSON.stringify({ logoDataUrl }) });
      assert.equal(r.status, 200, 'logo upload works');
      r = await realFetch(base + '/api/auth/me/avatar', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie }, body: JSON.stringify({ dataUrl: logoDataUrl }) });
      assert.equal(r.status, 200, 'avatar upload works');
    };

    /* --- HTTP: DELETE really deletes (and stays deleted) ------------- */
    await uploadAll();
    let b = await getBranding();
    check('http: cover + logo stored before delete', b.hasCover === true && b.hasLogo === true);
    check('http: avatar stored before delete', (await getMe()).hasAvatar === true);
    r = await realFetch(base + `/api/clinics/${clinicId}/branding/cover`, { method: 'DELETE', headers: { Cookie: viewerCookie } });
    check('http: viewer cannot delete the cover (403)', r.status === 403);
    r = await realFetch(base + `/api/clinics/${clinicId}/branding/cover`, { method: 'DELETE', headers: { Cookie: clinicCookie } });
    check('http: DELETE cover answers ok + deleted', r.status === 200 && (await r.json()).deleted === true);
    b = await getBranding();
    check('http: cover is gone on a fresh GET (reload persistence)', b.hasCover === false && b.coverDataUrl === null);
    r = await realFetch(base + `/api/clinics/${clinicId}/branding/cover`, { method: 'DELETE', headers: { Cookie: clinicCookie } });
    check('http: re-DELETE cover is idempotent (200, still gone)', r.status === 200 && (await getBranding()).hasCover === false);
    r = await realFetch(base + `/api/clinics/${clinicId}/branding/logo`, { method: 'DELETE', headers: { Cookie: viewerCookie } });
    check('http: viewer cannot delete the logo (403)', r.status === 403);
    r = await realFetch(base + `/api/clinics/${clinicId}/branding/logo`, { method: 'DELETE', headers: { Cookie: clinicCookie } });
    check('http: DELETE logo answers ok + deleted', r.status === 200 && (await r.json()).deleted === true);
    b = await getBranding();
    check('http: logo is gone on a fresh GET', b.hasLogo === false && b.logoDataUrl === null);
    r = await realFetch(base + '/api/auth/me/avatar', { method: 'DELETE', headers: { Cookie: clinicCookie } });
    check('http: DELETE avatar answers ok', r.status === 200 && (await r.json()).hasAvatar === false);
    check('http: avatar is gone on a fresh GET /me', (await getMe()).hasAvatar === false);
    const audits = await q("SELECT action FROM audit_log WHERE clinic_id = $1 AND entity IN ('branding', 'user') AND action IN ('cover-delete', 'logo-delete', 'avatar-delete')", [clinicId]);
    check('http: all three deletes are audited',
      ['cover-delete', 'logo-delete', 'avatar-delete'].every((a) => audits.some((row) => row.action === a)));

    /* --- vm harness: real executing frontend, no native dialog ------- */
    // Minimal fake DOM — copied from test/pass14-1-fixes.test.js, with
    // the innerHTML parser extended so the three Remove buttons are
    // real clickable children (the 14-1 parser only built tab +
    // preset buttons).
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
        const btnRe = /<button([^>]*)>([\s\S]*?)<\/button>/g;
        let m;
        while ((m = btnRe.exec(html)) !== null) {
          const attrs = m[1];
          const label = m[2].replace(/<[^>]*>/g, '').trim();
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
          } else if (actM && ['brand-remove-cover', 'brand-remove-logo', 'profile-remove-photo'].includes(actM[1])) {
            const b = new FakeEl('button');
            b.dataset.action = actM[1];
            b.textContent = label;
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
    const fetchCalls = [];
    const fetchStub = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      fetchCalls.push(`${method} ${u}`);
      const res = await realFetch(base + u, {
        method,
        headers: { 'Content-Type': 'application/json', ...(currentCookie ? { Cookie: currentCookie } : {}) },
        body: opts.body,
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, json: async () => data };
    };
    // THE regression guard for the live failure: the old code called
    // window.confirm() on every remove click, and the live browser
    // never completed that modal. Any confirm() call now is a failure.
    let confirmCalls = 0;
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
      confirm: () => { confirmCalls += 1; throw new Error('window.confirm() must never be called by a remove flow (Pass 14.2)'); },
      alert: () => {},
      performance: { now: () => Date.now() },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const files = ['public/app.js', 'public/agent.js', 'public/screens/branding.js'];
    const combined = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n;\n')
      + '\n;globalThis.__test = { state, TABS, TAB_RENDER, renderTab, applyBranding, applyTheme, renderSideBrand, wireBranding, showLogin };';
    vm.runInContext(combined, sandbox, { filename: 'pass14-2-vm-bundle.js' });
    check('vm: frontend sources load without throwing', true);
    const T = sandbox.__test;
    currentCookie = clinicCookie;
    const clinicUserObj = { id: clinicUser.id, name: clinicUser.name, email: clinicUser.email, role: 'owner', clinic_id: clinicId, hasAvatar: true, avatarDataUrl: logoDataUrl };
    const clinicObj = { id: clinic.id, name: clinic.name, city: clinic.city, state: clinic.state, baa_signed: true, subscription_status: 'active', is_demo: false };
    const docEl = sandbox.document.documentElement;
    const toastEl = elFor('toast');
    const tabContent = elFor('tabContent');
    const tabsEl = elFor('tabs');
    const waitFor = async (label, fn, timeoutMs = 5000) => {
      const started = Date.now();
      for (;;) {
        if (await fn()) return;
        if (Date.now() - started > timeoutMs) assert.fail(`timeout waiting for: ${label}`);
        await sleep(50);
      }
    };
    const tabButton = (name) => tabsEl.querySelectorAll('[data-tab]').find((b) => b.dataset.tab === name) || null;
    const actionButton = (action) => tabContent.querySelectorAll(`[data-action="${action}"]`)[0] || null;
    const goToSettings = async () => {
      const btn = tabButton('settings');
      assert.ok(btn, 'settings tab button exists');
      await btn.dispatch('click', { target: btn });
      await sleep(50); // let the wireBranding setTimeout(0) run
      await waitFor('Settings renders with the Appearance card',
        () => tabContent.innerHTML.includes('Appearance'));
    };

    /* --- boot state (as showApp would leave it) ---------------------- */
    T.state.user = clinicUserObj; T.state.clinicId = clinicId; T.state.clinics = [clinicObj];
    T.state.tab = 'dashboard';
    await T.applyBranding();
    await T.renderTab();
    await sleep(10);

    /* --- COVER: two clicks, no dialog -------------------------------- */
    await uploadAll(); // fresh uploads for the vm flows
    T.state.user.hasAvatar = true; T.state.user.avatarDataUrl = logoDataUrl;
    await goToSettings();
    let coverBtn = actionButton('brand-remove-cover');
    check('vm cover: Remove cover photo button renders', !!coverBtn);
    fetchCalls.length = 0;
    await coverBtn.dispatch('click', { target: coverBtn });
    await sleep(100);
    check('vm cover: first click sends NO request (arms only)',
      !fetchCalls.some((c) => c.startsWith('DELETE')));
    check('vm cover: first click re-labels the button (visible arm)',
      coverBtn.textContent === 'Click again to remove cover photo');
    check('vm cover: upload still stored after the arming click',
      (await getBranding()).hasCover === true);
    check('vm cover: no native dialog was opened', confirmCalls === 0);
    await coverBtn.dispatch('click', { target: coverBtn });
    await waitFor('cover toast', () => toastEl.textContent === 'Cover photo removed.');
    check('vm cover: DELETE /branding/cover was sent on the second click',
      fetchCalls.some((c) => c === `DELETE /api/clinics/${clinicId}/branding/cover`));
    check('vm cover: server stored cover is gone', (await getBranding()).hasCover === false);
    check('vm cover: re-rendered Settings shows the fallback, not the button',
      !actionButton('brand-remove-cover') && tabContent.innerHTML.includes('/logo.png'));
    check('vm cover: no native dialog was opened at all', confirmCalls === 0);

    /* --- LOGO: two clicks, no dialog --------------------------------- */
    let logoBtn = actionButton('brand-remove-logo');
    check('vm logo: Remove logo button renders', !!logoBtn);
    fetchCalls.length = 0;
    await logoBtn.dispatch('click', { target: logoBtn });
    await sleep(100);
    check('vm logo: first click sends NO request (arms only)',
      !fetchCalls.some((c) => c.startsWith('DELETE')));
    check('vm logo: first click re-labels the button',
      logoBtn.textContent === 'Click again to remove logo');
    check('vm logo: upload still stored after the arming click',
      (await getBranding()).hasLogo === true);
    await logoBtn.dispatch('click', { target: logoBtn });
    await waitFor('logo toast', () => toastEl.textContent === 'Logo removed.');
    check('vm logo: DELETE /branding/logo was sent on the second click',
      fetchCalls.some((c) => c === `DELETE /api/clinics/${clinicId}/branding/logo`));
    check('vm logo: server stored logo is gone', (await getBranding()).hasLogo === false);
    check('vm logo: re-rendered Settings shows no logo button',
      !actionButton('brand-remove-logo'));
    check('vm logo: no native dialog was opened at all', confirmCalls === 0);

    /* --- AVATAR: two clicks, no dialog, logo untouched --------------- */
    // Re-upload the logo first, so "untouched" is a real check (the
    // logo was deleted in the section above).
    r = await realFetch(base + `/api/clinics/${clinicId}/branding/logo`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie }, body: JSON.stringify({ logoDataUrl }) });
    assert.equal(r.status, 200, 'logo re-upload works');
    check('vm avatar: logo is stored again before the photo removal',
      (await getBranding()).hasLogo === true);
    let photoBtn = actionButton('profile-remove-photo');
    check('vm avatar: Remove photo button renders', !!photoBtn);
    fetchCalls.length = 0;
    await photoBtn.dispatch('click', { target: photoBtn });
    await sleep(100);
    check('vm avatar: first click sends NO request (arms only)',
      !fetchCalls.some((c) => c.startsWith('DELETE')));
    check('vm avatar: first click re-labels the button',
      photoBtn.textContent === 'Click again to remove photo');
    check('vm avatar: photo still stored after the arming click',
      (await getMe()).hasAvatar === true);
    await photoBtn.dispatch('click', { target: photoBtn });
    await waitFor('avatar toast', () => toastEl.textContent === 'Profile photo removed.');
    check('vm avatar: DELETE /me/avatar was sent on the second click',
      fetchCalls.some((c) => c === 'DELETE /api/auth/me/avatar'));
    check('vm avatar: server avatar is gone', (await getMe()).hasAvatar === false);
    check('vm avatar: re-rendered Settings shows no photo button',
      !actionButton('profile-remove-photo'));
    check('vm avatar: sidebar chip clears to the initial at once (not on reload)',
      elFor('sideUserChip').innerHTML.includes('>C<') && !elFor('sideUserChip').innerHTML.includes('data:image'));
    check('vm avatar: removing the photo never touched the clinic logo',
      (await getBranding()).hasLogo === true);
    check('vm avatar: no native dialog was opened at all', confirmCalls === 0);

    /* --- ARM EXPIRY: a stale arm does not delete --------------------- */
    await uploadAll();
    T.state.user.hasAvatar = true; T.state.user.avatarDataUrl = logoDataUrl;
    await goToSettings();
    coverBtn = actionButton('brand-remove-cover');
    check('vm expiry: Remove cover photo button renders again', !!coverBtn);
    fetchCalls.length = 0;
    await coverBtn.dispatch('click', { target: coverBtn });
    await sleep(100);
    check('vm expiry: first click arms (label changes)',
      coverBtn.textContent === 'Click again to remove cover photo');
    await sleep(6500); // past the 6s arm window
    check('vm expiry: label restores after the 6s window',
      coverBtn.textContent === 'Remove cover photo');
    await coverBtn.dispatch('click', { target: coverBtn });
    await sleep(100);
    check('vm expiry: click after expiry only re-arms (no DELETE, still stored)',
      !fetchCalls.some((c) => c.startsWith('DELETE')) && (await getBranding()).hasCover === true);
    await coverBtn.dispatch('click', { target: coverBtn });
    await waitFor('cover toast after re-arm', () => toastEl.textContent === 'Cover photo removed.');
    check('vm expiry: second click inside the fresh window deletes',
      (await getBranding()).hasCover === false);
    check('vm expiry: no native dialog was opened at all', confirmCalls === 0);

    /* --- Playwright: real Chromium, NO dialog handler ---------------- */
    // The exact live conditions: the browser task that found the bug
    // registered no dialog handler, so a native confirm() hung every
    // click. Here any dialog opening at all FAILS the test.
    let playwright = null;
    for (const p of [
      path.join(process.env.HOME, 'workspace', 'zenvy-platform-test-shots', 'node_modules', 'playwright'),
      'playwright',
    ]) {
      try { playwright = require(p); break; } catch { /* try next */ }
    }
    if (!playwright) {
      console.log('  [skip] Playwright not available — browser checks skipped (vm + http checks above still ran)');
    } else {
      const { chromium } = playwright;
      const browser = await chromium.launch({ headless: true });
      try {
        // Fresh uploads for the browser flows (the vm flows deleted them).
        await uploadAll();
        const setTheme = async (preset) => {
          const rr = await realFetch(base + `/api/clinics/${clinicId}/branding`, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
            body: JSON.stringify({ name: 'Remove Clinic', themePreset: preset }),
          });
          if (rr.status !== 200) throw new Error(`theme PATCH ${preset} failed: ${JSON.stringify(await rr.json())}`);
        };
        await setTheme('dark');
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        await ctx.addCookies([{ name: 'zenvy_session', value: clinicCookie.split('=')[1], domain: '127.0.0.1', path: '/' }]);
        const page = await ctx.newPage();
        page.on('pageerror', (e) => console.log('[14.2] PAGE ERROR:', e.message));
        let dialogOpened = null;
        page.on('dialog', (d) => { dialogOpened = `${d.type()}: ${d.message()}`; });
        await page.goto(base + '/', { waitUntil: 'networkidle' });
        await page.waitForSelector('.dash-head', { timeout: 15000 });
        await page.click('[data-tab="settings"]');
        await page.waitForFunction(() => document.body.innerText.includes('Appearance'), undefined, { timeout: 10000 });
        await new Promise((res) => setTimeout(res, 800));
        check('browser: no native dialog opened just by opening Settings', dialogOpened === null);

        // BEFORE: dark Settings with the uploaded cover + logo.
        await page.evaluate(() => {
          const h = [...document.querySelectorAll('h2')].find((e) => e.textContent.includes('Appearance'));
          if (h) { h.scrollIntoView({ block: 'start' }); window.scrollBy(0, -80); }
        });
        await new Promise((res) => setTimeout(res, 400));
        await page.screenshot({ path: path.join(SHOT_DIR, 'pass14-2-settings-dark-before.png'), fullPage: false });
        console.log('  [shot] pass14-2-settings-dark-before.png');

        // COVER: two clicks, no dialog handler registered.
        const coverBtn = page.locator('button[data-action="brand-remove-cover"]');
        check('browser: Remove cover photo button is present', (await coverBtn.count()) === 1);
        await coverBtn.first().click({ timeout: 10000 });
        await new Promise((res) => setTimeout(res, 300));
        check('browser cover: first click only arms (label changes, no dialog, still stored)',
          (await coverBtn.first().textContent()) === 'Click again to remove cover photo'
          && dialogOpened === null && (await getBranding()).hasCover === true);
        await coverBtn.first().click({ timeout: 10000 });
        await page.waitForFunction(() => {
          const t = document.getElementById('toast');
          return t && t.textContent === 'Cover photo removed.';
        }, undefined, { timeout: 10000 });
        check('browser cover: second click deletes (toast, server cleared, no dialog)',
          (await getBranding()).hasCover === false && dialogOpened === null);
        await page.waitForFunction(() => !document.querySelector('button[data-action="brand-remove-cover"]'), undefined, { timeout: 10000 });
        check('browser cover: re-rendered Settings shows the fallback, not the button',
          (await page.locator('button[data-action="brand-remove-cover"]').count()) === 0);
        await page.evaluate(() => {
          const h = [...document.querySelectorAll('h2')].find((e) => e.textContent.includes('Appearance'));
          if (h) { h.scrollIntoView({ block: 'start' }); window.scrollBy(0, -80); }
        });
        await new Promise((res) => setTimeout(res, 400));
        await page.screenshot({ path: path.join(SHOT_DIR, 'pass14-2-settings-dark-cover-removed.png'), fullPage: false });
        console.log('  [shot] pass14-2-settings-dark-cover-removed.png');

        // LOGO: two clicks, same conditions.
        const logoBtn = page.locator('button[data-action="brand-remove-logo"]');
        check('browser: Remove logo button is present', (await logoBtn.count()) === 1);
        await logoBtn.first().click({ timeout: 10000 });
        await new Promise((res) => setTimeout(res, 300));
        check('browser logo: first click only arms (label changes, no dialog, still stored)',
          (await logoBtn.first().textContent()) === 'Click again to remove logo'
          && dialogOpened === null && (await getBranding()).hasLogo === true);
        await logoBtn.first().click({ timeout: 10000 });
        await page.waitForFunction(() => {
          const t = document.getElementById('toast');
          return t && t.textContent === 'Logo removed.';
        }, undefined, { timeout: 10000 });
        check('browser logo: second click deletes (toast, server cleared, no dialog)',
          (await getBranding()).hasLogo === false && dialogOpened === null);

        // RELOAD: both uploads still gone, dark fallback band in Settings.
        await page.reload({ waitUntil: 'networkidle' });
        await page.waitForSelector('.dash-head', { timeout: 15000 });
        await page.click('[data-tab="settings"]');
        await page.waitForFunction(() => document.body.innerText.includes('Appearance'), undefined, { timeout: 10000 });
        await new Promise((res) => setTimeout(res, 800));
        const afterReload = await getBranding();
        check('browser reload: cover + logo still gone after a full reload',
          afterReload.hasCover === false && afterReload.hasLogo === false);
        check('browser reload: dark fallback preview shows the white logo',
          await page.evaluate(() => {
            const img = document.querySelector('.cover-preview');
            return !!img && img.getAttribute('src') === '/logo-light.png';
          }));
        check('browser reload: no remove buttons after reload',
          (await page.locator('button[data-action="brand-remove-cover"]').count()) === 0
          && (await page.locator('button[data-action="brand-remove-logo"]').count()) === 0);

        // AVATAR: two clicks in the same session, no dialog.
        const photoBtn = page.locator('button[data-action="profile-remove-photo"]');
        check('browser: Remove photo button is present', (await photoBtn.count()) === 1);
        await photoBtn.first().click({ timeout: 10000 });
        await new Promise((res) => setTimeout(res, 300));
        check('browser avatar: first click only arms (label changes, no dialog, still stored)',
          (await photoBtn.first().textContent()) === 'Click again to remove photo'
          && dialogOpened === null && (await getMe()).hasAvatar === true);
        await photoBtn.first().click({ timeout: 10000 });
        await page.waitForFunction(() => {
          const t = document.getElementById('toast');
          return t && t.textContent === 'Profile photo removed.';
        }, undefined, { timeout: 10000 });
        check('browser avatar: second click deletes (toast, server cleared, no dialog)',
          (await getMe()).hasAvatar === false && dialogOpened === null);
        check('browser avatar: sidebar chip clears to the initial at once (not on reload)',
          await page.evaluate(() => {
            const chip = document.getElementById('sideUserChip');
            if (!chip) return false;
            const img = chip.querySelector('img.who-avatar');
            const span = chip.querySelector('span.who-avatar');
            return !img && !!span && span.textContent.trim() === 'C';
          }));
        await page.evaluate(() => {
          const h = [...document.querySelectorAll('h2')].find((e) => e.textContent.includes('Your profile'));
          if (h) { h.scrollIntoView({ block: 'start' }); window.scrollBy(0, -80); }
        });
        await new Promise((res) => setTimeout(res, 400));
        await page.screenshot({ path: path.join(SHOT_DIR, 'pass14-2-settings-dark-avatar-removed.png'), fullPage: false });
        console.log('  [shot] pass14-2-settings-dark-avatar-removed.png');

        // LIGHT mode: fallback preview shows the navy logo, still no uploads.
        await setTheme('light');
        await page.reload({ waitUntil: 'networkidle' });
        await page.waitForSelector('.dash-head', { timeout: 15000 });
        await page.click('[data-tab="settings"]');
        await page.waitForFunction(() => document.body.innerText.includes('Appearance'), undefined, { timeout: 10000 });
        await new Promise((res) => setTimeout(res, 800));
        check('browser light: fallback preview shows the navy logo',
          await page.evaluate(() => {
            const img = document.querySelector('.cover-preview');
            return !!img && img.getAttribute('src') === '/logo.png';
          }));
        await page.evaluate(() => {
          const h = [...document.querySelectorAll('h2')].find((e) => e.textContent.includes('Appearance'));
          if (h) { h.scrollIntoView({ block: 'start' }); window.scrollBy(0, -80); }
        });
        await new Promise((res) => setTimeout(res, 400));
        await page.screenshot({ path: path.join(SHOT_DIR, 'pass14-2-settings-light-cover-removed.png'), fullPage: false });
        console.log('  [shot] pass14-2-settings-light-cover-removed.png');

        check('browser: NO native dialog opened at any point in the session', dialogOpened === null);
        await ctx.close();
      } finally {
        await browser.close();
      }
    }

    console.log(`\nPASS14-2: ${passed} checks passed`);
  } finally {
    server.close();
  }
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
