'use strict';

/**
 * Pass 14.4 verification test — avatar-only top-bar account button.
 *
 * USER SYMPTOM (screenshot, 4 Dec 2026 ~02:00 PKT): the top-bar
 * account area showed avatar + "Test Owner" + "zenvydigitalofficial@gmail.com
 * · clinic". Rza: only the profile picture should be visible there —
 * no name, no email, no role — with the picture staying at the side
 * (top-right end of the header). It must still open the same account
 * menu on click.
 *
 * FIX (this pass):
 *   - renderWhoBox() renders ONLY the avatar (photo when set, initial
 *     letter otherwise) and sets aria-label "Account: <name>".
 *   - #whoBox stays a <button> (same click wiring, toggleUserMenu).
 *   - .who is a compact round 40px avatar button (hover + focus ring);
 *     the .who-text rules are gone.
 *   - The opened account menu gains a header row (#userMenuHead,
 *     filled by renderUserMenuHead() on every open) with avatar +
 *     name + email — the account is still visible on one click.
 *   - Menu items stay exactly "Edit profile / Settings / Sign out";
 *     positioning is untouched (top bar: downwards, right-aligned).
 *   - The sidebar chip (renderUserChip) is UNCHANGED: name + role,
 *     no email.
 *
 * WHAT THIS TEST PROVES:
 *   - Static: no who-text anywhere in the served frontend; whoBox is
 *     a button; the menu head element + items are in index.html;
 *     the .who button is round and the menu-header styles exist.
 *   - VM harness (real executing frontend): whoBox innerHTML is the
 *     avatar only (photo and initial variants) — no name, no email,
 *     no role — with aria-label "Account: Test Owner"; clicking the
 *     whoBox opens the menu whose header shows name + email; a second
 *     click closes it; the sidebar chip still shows name + role and
 *     no email; the chip still opens the same menu.
 *   - Playwright (real Chromium, logged in as the clinic user):
 *     the visible top bar shows only the avatar; clicking it opens
 *     the menu with the name + email header; the sidebar chip shows
 *     name + role. Screenshots land in pass14-4-shots/.
 *
 * This test MUST FAIL on the pre-fix code (the vm whoBox checks see
 * the name/email/role in innerHTML) and PASS on the fixed code.
 *
 * Run with: node test/pass14-4-whobox.test.js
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
const SHOT_DIR = path.join(root, 'pass14-4-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
// Served frontend code only (public/app.js.orig is a stale backup that
// is never loaded; it still holds the old render and must not count).
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
const appCode = stripComments(appJs);

async function main() {
  /* --- static: avatar-only top bar ----------------------------------- */
  const whoBoxFn = appJs.match(/function renderWhoBox\(\) \{([\s\S]*?)\n\}/);
  check('static: renderWhoBox exists', !!whoBoxFn);
  check('static: renderWhoBox renders no who-text span',
    whoBoxFn && !whoBoxFn[1].includes('who-text'));
  check('static: renderWhoBox sets an "Account: <name>" aria-label',
    whoBoxFn && /setAttribute\('aria-label', `Account: \$\{state\.user\.name\}`\)/.test(whoBoxFn[1]));
  check('static: no who-text string anywhere in the served frontend',
    !appCode.includes('who-text') && !css.includes('.who-text') && !indexHtml.includes('who-text'));
  check('static: whoBox is still a <button> opening the menu',
    indexHtml.includes('<button id="whoBox"') && appJs.includes("$('#whoBox').addEventListener('click'"));
  check('static: menu head element is the first child of #userMenu',
    /<div id="userMenu"[^>]*>\s*(?:<!--[\s\S]*?-->)?\s*<div id="userMenuHead" class="user-menu-head"><\/div>/.test(indexHtml));
  check('static: menu items are exactly Edit profile / Settings / Sign out',
    indexHtml.includes('data-action="goto-profile">Edit profile<') &&
    indexHtml.includes('data-action="goto-settings">Settings<') &&
    indexHtml.includes('data-action="user-sign-out">Sign out<'));
  check('static: toggleUserMenu renders the menu header on every open',
    /function toggleUserMenu[\s\S]*?renderUserMenuHead\(\);\s*menu\.classList\.remove\('hidden'\)/.test(appJs));
  check('static: menu header renders avatar + name + email',
    /function renderUserMenuHead\(\) \{[\s\S]*?menu-head-name[\s\S]*?menu-head-email/.test(appJs) &&
    appJs.includes('esc(state.user.email)') && appJs.includes('menu-head-name'));
  check('static: .who is a compact round avatar button (40px, 50%)',
    /\.who \{[^}]*width: 40px; height: 40px;[^}]*border-radius: 50%/.test(css));
  check('static: .who has a visible keyboard focus ring',
    css.includes('.who:focus-visible {') && css.includes('outline: 2px solid var(--primary)'));
  check('static: menu header styles exist',
    css.includes('.user-menu-head {') && css.includes('.menu-head-name {') && css.includes('.menu-head-email {'));

  /* --- boot: pg-mem + real server ------------------------------------ */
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
    r = await realFetch(base + '/api/clinics', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie }, body: JSON.stringify({ name: 'WhoBox Clinic', city: 'Fort Lauderdale', state: 'FL' }) });
    check('boot: clinic created', r.status === 201);
    const clinicId = (await r.json()).clinic.id;
    await memPool.query("UPDATE clinics SET subscription_status = 'active', baa_signed = TRUE WHERE id = $1", [clinicId]);
    const hash = await bcrypt.hash('password123', 10);
    // Mirror the user's screenshot: name "Test Owner", the Zenvy
    // Gmail, role "clinic" (valid since migration 006).
    await memPool.query("INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Test Owner', 'zenvydigitalofficial@gmail.com', $2, 'clinic', TRUE)", [clinicId, hash]);
    r = await realFetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'zenvydigitalofficial@gmail.com', password: 'password123' }) });
    check('boot: clinic user login works', r.status === 200);
    const clinicCookie = r.headers.get('set-cookie').split(';')[0];
    const clinicUser = (await q("SELECT * FROM users WHERE email = 'zenvydigitalofficial@gmail.com'"))[0];
    const clinic = (await q('SELECT * FROM clinics WHERE id = $1', [clinicId]))[0];
    const logoDataUrl = `data:image/png;base64,${fs.readFileSync(path.join(root, 'public', 'logo.png')).toString('base64')}`;

    /* --- vm harness: real executing frontend -------------------------- */
    // Minimal fake DOM — copied from test/pass14-2-remove.test.js, with
    // real setAttribute/getAttribute (the aria-label checks need them)
    // and getBoundingClientRect (toggleUserMenu positions the menu
    // from the trigger's rect).
    let DOC_LISTENERS = null;
    function matchesSel(el, sel) {
      if (!el || typeof sel !== 'string') return false;
      // Selector list: any part may match (real closest() semantics).
      if (sel.includes(',')) return sel.split(',').some((part) => matchesSel(el, part.trim()));
      if (sel.startsWith('#')) return el.id === sel.slice(1);
      if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
      return el.tagName && el.tagName.toLowerCase() === sel.toLowerCase();
    }
    class FakeEl {
      constructor(tag = 'div') {
        this.tagName = String(tag).toUpperCase();
        this.children = [];
        this.parent = null;
        this._listeners = {};
        this._classes = new Set();
        this._attrs = {};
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
          } else if (actM) {
            const b = new FakeEl('button');
            b.dataset.action = actM[1];
            b.textContent = label;
            this.appendChild(b);
          }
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
      setAttribute(k, v) { this._attrs[k] = String(v); }
      getAttribute(k) { return this._attrs[k] ?? null; }
      getBoundingClientRect() {
        // 40px button, top-right of a 1280px viewport (24px topbar pad).
        return { top: 12, bottom: 52, left: 1216, right: 1256, width: 40, height: 40, x: 1216, y: 12 };
      }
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
    const sandbox = {
      console, setTimeout, clearTimeout, setInterval, clearInterval,
      fetch: fetchStub,
      document: documentStub,
      location: { search: '', pathname: '/', href: base + '/' },
      history: { replaceState() {}, pushState() {} },
      addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
      navigator: {},
      innerWidth: 1280, innerHeight: 900,
      localStorage: { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
      FileReader: class { readAsDataURL() {} readAsText() {} },
      Image: class { constructor() { this.onload = null; } set src(v) { if (this.onload) this.onload(); } },
      FormData: class { constructor(f) { this._f = f; } *entries() { yield* (this._f._formData || []); } },
      confirm: () => { throw new Error('window.confirm() must never be called here'); },
      alert: () => {},
      performance: { now: () => Date.now() },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const files = ['public/app.js', 'public/agent.js', 'public/screens/branding.js'];
    const combined = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n;\n')
      + '\n;globalThis.__test = { state, renderWhoBox, renderUserChip, renderUserMenuHead, toggleUserMenu, closeUserMenu };';
    vm.runInContext(combined, sandbox, { filename: 'pass14-4-vm-bundle.js' });
    check('vm: frontend sources load without throwing', true);
    const T = sandbox.__test;
    currentCookie = clinicCookie;
    const clinicUserObj = { id: clinicUser.id, name: clinicUser.name, email: clinicUser.email, role: 'clinic', clinic_id: clinicId, hasAvatar: false, avatarDataUrl: null };
    const clinicObj = { id: clinic.id, name: clinic.name, city: clinic.city, state: clinic.state, baa_signed: true, subscription_status: 'active', is_demo: false };
    T.state.user = clinicUserObj; T.state.clinicId = clinicId; T.state.clinics = [clinicObj];
    const whoBox = elFor('whoBox');
    const menu = elFor('userMenu');
    const menuHead = elFor('userMenuHead');
    const chip = elFor('sideUserChip');
    menu.classList.add('hidden');

    /* --- (a) whoBox: avatar only, no name/email/role ------------------ */
    T.renderWhoBox();
    check('vm whoBox: renders the initial-letter avatar when no photo',
      whoBox.innerHTML.includes('<span class="who-avatar"') && whoBox.innerHTML.includes('>T<'));
    check('vm whoBox: shows NO name text',
      !whoBox.innerHTML.includes('Test Owner'));
    check('vm whoBox: shows NO email text',
      !whoBox.innerHTML.includes('zenvydigitalofficial@gmail.com'));
    check('vm whoBox: shows NO role text',
      !whoBox.innerHTML.includes('clinic'));
    check('vm whoBox: aria-label names the account for screen readers',
      whoBox.getAttribute('aria-label') === 'Account: Test Owner');
    // Photo variant: the same avatar-only rule with an uploaded photo.
    T.state.user.avatarDataUrl = logoDataUrl;
    T.renderWhoBox();
    check('vm whoBox: renders the uploaded photo when avatarDataUrl is set',
      whoBox.innerHTML.includes('<img class="who-avatar photo"') && whoBox.innerHTML.includes('data:image/png'));
    check('vm whoBox: photo variant still shows no name/email/role',
      !whoBox.innerHTML.includes('Test Owner') &&
      !whoBox.innerHTML.includes('zenvydigitalofficial@gmail.com') &&
      !whoBox.innerHTML.includes('clinic'));
    T.state.user.avatarDataUrl = null;
    T.renderWhoBox();

    /* --- (b) clicking the whoBox still opens the menu ------------------ */
    await whoBox.dispatch('click', { target: whoBox });
    check('vm menu: clicking the whoBox opens the account menu',
      !menu.classList.contains('hidden'));
    check('vm menu: whoBox reports aria-expanded=true while open',
      whoBox.getAttribute('aria-expanded') === 'true');
    check('vm menu: opens downwards, right-aligned with the whoBox',
      menu.style.top === '60px' && menu.style.right === '24px');

    /* --- (c) the opened menu header shows name + email ---------------- */
    check('vm menu head: shows the avatar',
      menuHead.innerHTML.includes('who-avatar'));
    check('vm menu head: shows the name',
      menuHead.innerHTML.includes('Test Owner'));
    check('vm menu head: shows the email',
      menuHead.innerHTML.includes('zenvydigitalofficial@gmail.com'));
    // Header is rendered fresh on every open (not stale).
    T.state.user.name = 'Renamed Owner';
    T.closeUserMenu();
    await whoBox.dispatch('click', { target: whoBox });
    check('vm menu head: header is rendered fresh on every open (not stale)',
      menuHead.innerHTML.includes('Renamed Owner') && !menuHead.innerHTML.includes('Test Owner'));
    // Second click closes the menu again.
    await whoBox.dispatch('click', { target: whoBox });
    check('vm menu: a second click on the whoBox closes the menu',
      menu.classList.contains('hidden'));
    T.state.user.name = 'Test Owner';
    T.renderWhoBox();

    /* --- (d) the sidebar chip is unchanged: name + role, no email ----- */
    T.renderUserChip();
    check('vm chip: still shows the name',
      chip.innerHTML.includes('Test Owner'));
    check('vm chip: still shows the role',
      chip.innerHTML.includes('clinic'));
    check('vm chip: still shows NO email',
      !chip.innerHTML.includes('zenvydigitalofficial@gmail.com'));
    await chip.dispatch('click', { target: chip });
    check('vm chip: clicking the chip still opens the same menu',
      !menu.classList.contains('hidden') &&
      menuHead.innerHTML.includes('Test Owner') &&
      menuHead.innerHTML.includes('zenvydigitalofficial@gmail.com'));
    T.closeUserMenu();

    /* --- Playwright: real Chromium, logged in -------------------------- */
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
        await ctx.addCookies([{ name: 'zenvy_session', value: clinicCookie.split('=')[1], domain: '127.0.0.1', path: '/' }]);
        const page = await ctx.newPage();
        page.on('pageerror', (e) => console.log('[14.4] PAGE ERROR:', e.message));
        await page.goto(base + '/', { waitUntil: 'networkidle' });
        await page.waitForSelector('.dash-head', { timeout: 15000 });
        await new Promise((res) => setTimeout(res, 500));

        const who = await page.evaluate(() => {
          const b = document.getElementById('whoBox');
          if (!b) return null;
          return {
            text: b.innerText,
            label: b.getAttribute('aria-label'),
            avatar: !!b.querySelector('.who-avatar'),
            rect: (() => { const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) }; })(),
          };
        });
        check('browser: whoBox exists with an avatar and an Account aria-label',
          !!who && who.avatar && who.label === 'Account: Test Owner');
        check('browser: whoBox shows NO name, NO email, NO role text',
          !!who && !who.text.includes('Test Owner') &&
          !who.text.includes('zenvydigitalofficial@gmail.com') &&
          !who.text.includes('clinic'));
        check('browser: whoBox is a compact round button at the top-right',
          !!who && who.rect.w <= 44 && who.rect.h <= 44 && who.rect.right > 1200);
        await page.locator('header.topbar').screenshot({ path: path.join(SHOT_DIR, 'pass14-4-topbar-avatar-only.png') });
        console.log('  [shot] pass14-4-topbar-avatar-only.png');

        await page.click('#whoBox');
        await page.waitForFunction(() => {
          const m = document.getElementById('userMenu');
          return m && !m.classList.contains('hidden');
        }, undefined, { timeout: 10000 });
        const menuState = await page.evaluate(() => {
          const m = document.getElementById('userMenu');
          const head = document.getElementById('userMenuHead');
          const items = [...m.querySelectorAll('button[role="menuitem"]')].map((b) => b.textContent.trim());
          return {
            headText: head ? head.innerText : '',
            items,
            visible: !m.classList.contains('hidden'),
          };
        });
        check('browser: clicking the whoBox opens the menu',
          menuState.visible === true);
        check('browser: opened menu header shows the name + email',
          menuState.headText.includes('Test Owner') &&
          menuState.headText.includes('zenvydigitalofficial@gmail.com'));
        check('browser: menu items are exactly Edit profile / Settings / Sign out',
          JSON.stringify(menuState.items) === JSON.stringify(['Edit profile', 'Settings', 'Sign out']));
        await page.locator('#userMenu').screenshot({ path: path.join(SHOT_DIR, 'pass14-4-menu-open.png') });
        console.log('  [shot] pass14-4-menu-open.png');

        await page.keyboard.press('Escape');
        await new Promise((res) => setTimeout(res, 200));
        check('browser: Escape closes the menu',
          await page.evaluate(() => document.getElementById('userMenu').classList.contains('hidden')));

        const chipState = await page.evaluate(() => {
          const c = document.getElementById('sideUserChip');
          return c ? c.innerText : '';
        });
        check('browser: sidebar chip still shows name + role, no email',
          chipState.includes('Test Owner') && chipState.includes('clinic') &&
          !chipState.includes('zenvydigitalofficial@gmail.com'));
        await ctx.close();
      } finally {
        await browser.close();
      }
    }

    console.log(`\nPASS14-4: ${passed} checks passed`);
  } finally {
    server.close();
  }
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
