'use strict';

/**
 * Pass 14.3 verification test — the broken "Forgot password?" link
 * (live 4 Dec 2026 ~01:03 PKT, browser tasks 2f937197 + 436fcd78).
 *
 * LIVE SYMPTOM: on the sign-in page, "Forgot password?" did NOTHING
 * visible — clicked many ways, on the pass12 preview AND on
 * production, the page stayed on the sign-in form and the address
 * only changed to "/#". No reset form, no code email, no way for a
 * clinic user who forgot their password to get back in. The reset
 * could only be reached by running showForgot() in the DevTools
 * console.
 *
 * ROOT CAUSE (proved from code, not guessed): the delegated click
 * handler (public/app.js, "document.addEventListener('click')")
 * finds e.target.closest('[data-action]') and dispatches, but NEVER
 * calls preventDefault(). The goto-forgot branch calls
 * history.replaceState + showForgot() — and then the anchor's
 * default navigation to "#" fires the hashchange listener, which
 * calls showLogin() and wipes the forgot form the handler just
 * rendered. Net effect: URL ends at "/#", login form still showing.
 * The same bug broke the "Send a new code" (resend-code) link; it
 * was masked for "goto-login" because that re-renders the same
 * screen the hashchange would show anyway.
 *
 * FIX (this pass): the delegated handler calls e.preventDefault()
 * for every anchor (<a>) data-action click, before dispatching —
 * so no default "#" navigation ever fires. Buttons are untouched
 * (they have no default navigation to suppress), the cred-/brand-
 * early returns still run exactly as before, and the hashchange
 * listener is unchanged.
 *
 * WHAT THIS TEST PROVES:
 *   - Static: the delegated handler prevents the default on anchor
 *     data-action clicks; goto-forgot still renders showForgot();
 *     the hashchange listener is unchanged; every <a href="#">
 *     data-action link in the app is one of the audited actions.
 *   - VM harness (real executing frontend, with the browser's
 *     default anchor action faithfully simulated — a click that is
 *     NOT preventDefaulted navigates to "#" and fires the
 *     hashchange listener, exactly like a real browser): clicking
 *     "Forgot password?" renders the forgot form and does NOT
 *     re-render the login form, and the hashchange listener never
 *     fires; "Sign in" returns to the login form; submitting the
 *     forgot form reaches the reset (code + new password) form;
 *     "Send a new code" on the verify screen stays on that screen
 *     and sends the resend request.
 *   - Playwright (real Chromium, logged out — the exact live
 *     conditions): clicking "Forgot password?" shows the forgot
 *     form, the URL does not end in "/#", and the full
 *     forgot → reset-form flow works in the browser.
 *
 * This test MUST FAIL on the pre-fix code (the vm hashchange fires
 * and wipes the form; the Playwright forgot form never appears)
 * and PASS on the fixed code.
 *
 * Run with: node test/pass14-3-forgot.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass14-3';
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
const SHOT_DIR = path.join(root, 'pass14-3-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
// Static checks must read CODE, not comments — the fix's own comments
// name preventDefault() as the thing that was added.
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
const appCode = stripComments(appJs);

async function main() {
  /* --- static: the fix is present and the audit is complete --------- */
  const clickHandlerIdx = appCode.indexOf("document.addEventListener('click', async (e) => {");
  const preventIdx = appCode.indexOf("if (btn.tagName === 'A') e.preventDefault();");
  const gotoForgotIdx = appCode.indexOf("action === 'goto-forgot'");
  check('forgot: delegated click handler exists', clickHandlerIdx !== -1);
  check('forgot: handler prevents the default on anchor data-action clicks',
    preventIdx !== -1 && preventIdx > clickHandlerIdx && preventIdx < gotoForgotIdx);
  check('forgot: goto-forgot branch still renders the forgot form',
    /action === 'goto-forgot'[\s\S]{0,200}showForgot\(\)/.test(appCode));
  check('forgot: trailing tab re-render is skipped while logged out (no renderTab throw on state.user null)',
    /state\.cache = \{\};[\s\S]{0,400}if \(state\.user\) renderTab\(\);/.test(appCode));
  check('forgot: hashchange listener is unchanged (login for other hashes)',
    /window\.addEventListener\('hashchange'[\s\S]{0,300}else showLogin\(\);/.test(appCode));
  const anchorActions = [...appCode.matchAll(/<a href="#" data-action="([^"]+)"/g)].map((m) => m[1]);
  check('forgot: auth screens have data-action anchors to audit', anchorActions.length > 0);
  check('forgot: every <a href="#"> data-action is an audited action',
    anchorActions.every((a) => ['goto-forgot', 'goto-login', 'resend-code', 'goto-tab', 'magic-resend-otp'].includes(a)));
  check('forgot: goto-forgot, goto-login and resend-code anchors all exist',
    anchorActions.includes('goto-forgot') && anchorActions.includes('goto-login')
    && anchorActions.includes('resend-code'));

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
    r = await realFetch(base + '/api/clinics', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie }, body: JSON.stringify({ name: 'Forgot Clinic', city: 'Fort Lauderdale', state: 'FL' }) });
    check('boot: clinic created', r.status === 201);
    const clinicId = (await r.json()).clinic.id;
    await memPool.query("UPDATE clinics SET subscription_status = 'active', baa_signed = TRUE WHERE id = $1", [clinicId]);
    const clinicEmail = 'clinic-owner@example.com';
    const hash = await bcrypt.hash('password123', 10);
    await memPool.query("INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic Owner', $2, $3, 'owner', TRUE)", [clinicId, clinicEmail, hash]);

    /* --- vm harness: real executing frontend ------------------------ */
    // Minimal fake DOM — copied from test/pass14-2-remove.test.js,
    // with the innerHTML parser extended so the auth screens' anchor
    // links are real clickable children, and with the browser's
    // default anchor action faithfully simulated: a click that is NOT
    // preventDefaulted navigates to "#" and fires the hashchange
    // listener, exactly like a real browser. (The old harness could
    // never catch this bug — its event objects had a no-op
    // preventDefault and no hashchange listener was ever registered.)
    let DOC_LISTENERS = null;
    const WIN_LISTENERS = {};
    let hashchangeFires = 0;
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
        this.href = '';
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
        let m;
        const anchorRe = /<a([^>]*)>([\s\S]*?)<\/a>/g;
        while ((m = anchorRe.exec(html)) !== null) {
          const attrs = m[1];
          const actM = attrs.match(/data-action="([^"]*)"/);
          if (!actM) continue;
          const a = new FakeEl('a');
          a.dataset.action = actM[1];
          const emailM = attrs.match(/data-email="([^"]*)"/);
          if (emailM) a.dataset.email = emailM[1];
          const hrefM = attrs.match(/href="([^"]*)"/);
          if (hrefM) a.href = hrefM[1];
          a.textContent = m[2].replace(/<[^>]*>/g, '').trim();
          this.appendChild(a);
        }
        const formRe = /<form([^>]*)>/g;
        while ((m = formRe.exec(html)) !== null) {
          const attrs = m[1];
          const formM = attrs.match(/data-form="([^"]*)"/);
          if (!formM) continue;
          const f = new FakeEl('form');
          f.dataset.form = formM[1];
          this.appendChild(f);
        }
      }
      addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
      removeEventListener() {}
      dispatch(type, event = {}) {
        const ev = { target: event.target || this, currentTarget: this, defaultPrevented: false, ...event };
        ev.preventDefault = () => { ev.defaultPrevented = true; };
        let el = this;
        const chain = [];
        while (el) { chain.push(el); el = el.parent; }
        let out;
        for (const node of chain) {
          ev.currentTarget = node;
          for (const fn of node._listeners[type] || []) { const res = fn(ev); if (res !== undefined && out === undefined) out = res; }
        }
        if (DOC_LISTENERS) {
          for (const fn of DOC_LISTENERS[type] || []) { const res = fn(ev); if (res !== undefined && out === undefined) out = res; }
        }
        ev.result = out;
        return ev;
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
    let confirmCalls = 0;
    const locationStub = { search: '', pathname: '/', href: base + '/', hash: '' };
    const sandbox = {
      console, setTimeout, clearTimeout, setInterval, clearInterval,
      fetch: fetchStub,
      document: documentStub,
      location: locationStub,
      history: { replaceState() {}, pushState() {} },
      addEventListener(type, fn) { (WIN_LISTENERS[type] = WIN_LISTENERS[type] || []).push(fn); },
      removeEventListener() {},
      dispatchEvent() { return true; },
      navigator: {},
      localStorage: { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
      FileReader: class { readAsDataURL() {} readAsText() {} },
      Image: class { constructor() { this.onload = null; } set src(v) { if (this.onload) this.onload(); } },
      FormData: class { constructor(f) { this._f = f; } *entries() { yield* (this._f._formData || []); } },
      confirm: () => { confirmCalls += 1; throw new Error('window.confirm() must never be called by an auth flow (Pass 14.3)'); },
      alert: () => {},
      performance: { now: () => Date.now() },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const files = ['public/app.js', 'public/agent.js', 'public/screens/branding.js'];
    const combined = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n;\n')
      + '\n;globalThis.__test = { state, showLogin, showForgot, showVerifyCode, showReset, showSubscribe };';
    vm.runInContext(combined, sandbox, { filename: 'pass14-3-vm-bundle.js' });
    check('vm: frontend sources load without throwing', true);
    const T = sandbox.__test;
    const authView = elFor('authView');
    const toastEl = elFor('toast');
    const waitFor = async (label, fn, timeoutMs = 5000) => {
      const started = Date.now();
      for (;;) {
        if (await fn()) return;
        if (Date.now() - started > timeoutMs) assert.fail(`timeout waiting for: ${label}`);
        await sleep(50);
      }
    };
    // Click helper — then the browser's own default action, exactly
    // as a real browser runs it: if the handler did NOT prevent the
    // default, the anchor navigates to "#" and the hashchange
    // listener fires. On the pre-fix code this is what wiped the
    // forgot form a frame after it rendered.
    const fireHashchange = () => {
      for (const fn of WIN_LISTENERS.hashchange || []) { hashchangeFires += 1; fn(); }
    };
    const clickLink = async (el) => {
      const ev = el.dispatch('click', { target: el });
      if (!ev.defaultPrevented && el.tagName === 'A' && el.href === '#') {
        locationStub.hash = '';
        fireHashchange();
      }
      if (ev.result && typeof ev.result.then === 'function') await ev.result;
      await sleep(10);
    };
    const anchor = (action) => authView.querySelectorAll(`[data-action="${action}"]`)[0] || null;
    const formEl = (kind) => authView.querySelectorAll(`[data-form="${kind}"]`)[0] || null;

    /* --- boot renders the sign-in form (logged out) ----------------- */
    await waitFor('boot renders the sign-in form', () => authView.innerHTML.includes('data-form="login"'));
    check('vm: boot renders the sign-in form (logged out)', true);
    check('vm: no native dialog was opened by the boot', confirmCalls === 0);

    /* --- FORGOT: the click renders the form and keeps it ----------- */
    let forgotLink = anchor('goto-forgot');
    check('vm forgot: "Forgot password?" link renders on the sign-in form', !!forgotLink);
    const firesBefore = hashchangeFires;
    await clickLink(forgotLink);
    check('vm forgot: click renders the forgot form',
      authView.innerHTML.includes('data-form="forgot-password"'));
    check('vm forgot: click does NOT re-render the login form',
      !authView.innerHTML.includes('data-form="login"'));
    check('vm forgot: the hashchange listener never fired for the click',
      hashchangeFires === firesBefore);
    check('vm forgot: no native dialog was opened', confirmCalls === 0);

    /* --- LOGIN: "Sign in" returns to the login form ----------------- */
    const loginLink = anchor('goto-login');
    check('vm login: "Sign in" link renders on the forgot form', !!loginLink);
    await clickLink(loginLink);
    check('vm login: click renders the sign-in form again',
      authView.innerHTML.includes('data-form="login"'));
    check('vm login: click leaves the forgot form behind',
      !authView.innerHTML.includes('data-form="forgot-password"'));
    check('vm login: the hashchange listener never fired for the click',
      hashchangeFires === firesBefore);

    /* --- SUBMIT: forgot form reaches the reset form ----------------- */
    forgotLink = anchor('goto-forgot');
    await clickLink(forgotLink);
    check('vm submit: forgot form renders again for the submit', !!formEl('forgot-password'));
    fetchCalls.length = 0;
    const forgotForm = formEl('forgot-password');
    forgotForm._formData = [['email', clinicEmail]];
    const submitEv = forgotForm.dispatch('submit', { target: forgotForm });
    if (submitEv.result && typeof submitEv.result.then === 'function') await submitEv.result;
    await sleep(10);
    check('vm submit: POST /api/public/forgot-password was sent',
      fetchCalls.some((c) => c === 'POST /api/public/forgot-password'));
    check('vm submit: submit renders the reset (code + new password) form',
      authView.innerHTML.includes('data-form="reset-password"'));
    check('vm submit: submit leaves the forgot form behind',
      !authView.innerHTML.includes('data-form="forgot-password"'));
    check('vm submit: a reset code was issued for the clinic email',
      (await q("SELECT * FROM email_codes WHERE email = $1 AND purpose = 'password_reset'", [clinicEmail])).length === 1);

    /* --- RESEND: "Send a new code" stays on the verify screen ------- */
    T.showVerifyCode(clinicEmail);
    await sleep(10);
    check('vm resend: verify screen renders', !!formEl('verify-code'));
    const resendLink = anchor('resend-code');
    check('vm resend: "Send a new code" link renders', !!resendLink);
    fetchCalls.length = 0;
    const firesBeforeResend = hashchangeFires;
    await clickLink(resendLink);
    check('vm resend: click sends POST /api/public/resend-code',
      fetchCalls.some((c) => c === 'POST /api/public/resend-code'));
    check('vm resend: click stays on the verify screen (no login wipe)',
      authView.innerHTML.includes('data-form="verify-code"')
      && !authView.innerHTML.includes('data-form="login"'));
    check('vm resend: the hashchange listener never fired for the click',
      hashchangeFires === firesBeforeResend);
    check('vm resend: no native dialog was opened', confirmCalls === 0);

    /* --- Playwright: real Chromium, logged out ---------------------- */
    // The exact live conditions: the browser task that found the bug
    // was logged out with no dialog handler. A real click must show
    // the forgot form — pre-fix it flashed open and the login form
    // came straight back.
    let playwright = null;
    for (const p of [
      path.join(process.env.HOME, 'workspace', 'zenvy-platform-test-shots', 'node_modules', 'playwright'),
      'playwright',
    ]) {
      try { playwright = require(p); break; } catch { /* try next */ }
    }
    if (!playwright) {
      console.log('  [skip] Playwright not available — browser checks skipped (vm + static checks above still ran)');
    } else {
      const { chromium } = playwright;
      const browser = await chromium.launch({ headless: true });
      try {
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const page = await ctx.newPage();
        page.on('pageerror', (e) => console.log('[14.3] PAGE ERROR:', e.message));
        await page.goto(base + '/', { waitUntil: 'networkidle' });
        await page.waitForSelector('form[data-form="login"]', { timeout: 15000 });
        check('browser: sign-in form loads while logged out', true);
        await page.click('a[data-action="goto-forgot"]', { timeout: 10000 });
        await page.waitForSelector('form[data-form="forgot-password"]', { timeout: 10000 });
        check('browser forgot: click shows the forgot form',
          (await page.locator('form[data-form="forgot-password"]').count()) === 1);
        check('browser forgot: login form is gone after the click',
          (await page.locator('form[data-form="login"]').count()) === 0);
        check('browser forgot: URL does not end in "/#" after the click',
          !(await page.url()).endsWith('/#'));
        await page.screenshot({ path: path.join(SHOT_DIR, 'pass14-3-forgot-form.png'), fullPage: false });
        console.log('  [shot] pass14-3-forgot-form.png');
        await page.click('a[data-action="goto-login"]', { timeout: 10000 });
        await page.waitForSelector('form[data-form="login"]', { timeout: 10000 });
        check('browser login: "Sign in" returns to the sign-in form',
          (await page.locator('form[data-form="login"]').count()) === 1
          && (await page.locator('form[data-form="forgot-password"]').count()) === 0);
        await page.click('a[data-action="goto-forgot"]', { timeout: 10000 });
        await page.waitForSelector('form[data-form="forgot-password"]', { timeout: 10000 });
        await page.fill('form[data-form="forgot-password"] input[name="email"]', clinicEmail);
        await page.click('form[data-form="forgot-password"] button[type="submit"]', { timeout: 10000 });
        await page.waitForSelector('form[data-form="reset-password"]', { timeout: 10000 });
        check('browser submit: forgot submit shows the reset form in the browser',
          (await page.locator('form[data-form="reset-password"]').count()) === 1);
        await page.screenshot({ path: path.join(SHOT_DIR, 'pass14-3-reset-form.png'), fullPage: false });
        console.log('  [shot] pass14-3-reset-form.png');
        await ctx.close();
      } finally {
        await browser.close();
      }
    }

    console.log(`\nPASS14-3: ${passed} checks passed`);
  } finally {
    server.close();
  }
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
