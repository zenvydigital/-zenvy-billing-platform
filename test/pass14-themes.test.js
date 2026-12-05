'use strict';

/**
 * Pass 14 verification test — Google Day / Night themes, executed.
 *
 * Real execution, not string matching: the app boots against pg-mem
 * with real sample data, the frontend sources run in a vm sandbox
 * with a stub DOM, and the fetch stub talks to the REAL server.
 *
 * Covers:
 *   - the theme system is exactly two modes: THEME_PRESETS is
 *     [light, dark] (Day / Night); resolveTheme falls back to 'light'
 *     for every legacy id ('zenvy' / 'purple' / 'teal' / 'custom' /
 *     'neon' / missing / {}).
 *   - the branding PATCH rejects 'purple' / 'zenvy' / 'custom' /
 *     'neon' (400) and accepts 'light' / 'dark' (200), and GET shows
 *     the saved mode with the matching resolved theme.
 *   - ALL 35 tabs render without errors in light AND in dark (every
 *     render function actually executed against real data shapes, in
 *     both modes; the paint stays on the picked mode after each
 *     render — no render silently flips the theme).
 *   - the Day/Night picker in Settings (executed render output):
 *     exactly two preset buttons (light + dark), no preset cards or
 *     custom pickers for any legacy id, no manual custom form, the
 *     active mode's card carries the ✓ mark and the other does not.
 *   - the logo variant follows the mode: navy logo.png in Day, white
 *     logo-light.png in Night (sidebar brand + fallback cover band).
 *
 * Run with: node test/pass14-themes.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass14-themes';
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
const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');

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

async function main() {
  // --- unit: the two-mode system --------------------------------------
  const { THEME_PRESETS, resolveTheme } = require('../src/themes');
  check('THEME_PRESETS is exactly [light/Day, dark/Night]',
    THEME_PRESETS.length === 2
    && THEME_PRESETS.map((p) => p.id).join(',') === 'light,dark'
    && THEME_PRESETS.map((p) => p.name).join(',') === 'Day,Night');
  for (const legacy of ['zenvy', 'purple', 'teal', 'custom', 'neon']) {
    check(`resolveTheme falls back to 'light' for legacy id '${legacy}'`,
      resolveTheme({ preset: legacy }).preset === 'light');
  }
  check("resolveTheme falls back to 'light' for missing input",
    resolveTheme(null).preset === 'light' && resolveTheme({}).preset === 'light'
    && resolveTheme().preset === 'light');
  check('resolveTheme(light) and resolveTheme(dark) keep their ids',
    resolveTheme({ preset: 'light' }).preset === 'light'
    && resolveTheme({ preset: 'dark' }).preset === 'dark');

  // --- boot: pg-mem + real server --------------------------------------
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
    const ownerUser = (await q("SELECT * FROM users WHERE email = 'owner@zenvydigitals.online'"))[0];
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
    const seeded = (await q('SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1', [clinicId]))[0].n;
    check('boot: sample data loaded (claims present)', seeded > 0);

    // --- HTTP: PATCH rejects legacy ids, accepts the two modes ---------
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
    for (const dead of ['purple', 'zenvy', 'custom', 'neon']) {
      const res = await patchTheme(dead);
      check(`PATCH rejects legacy preset '${dead}' (400)`,
        res.status === 400 && /light.*dark|dark.*light/.test(res.json.error || ''));
    }
    check('rejected legacy PATCHes left the stored theme on light',
      (await getBranding()).themePreset === 'light');
    for (const mode of ['dark', 'light']) {
      const res = await patchTheme(mode);
      check(`PATCH accepts mode '${mode}' (200)`,
        res.status === 200 && res.json.branding.themePreset === mode
        && res.json.branding.theme.preset === mode);
      check(`GET shows the saved '${mode}' mode with its resolved theme`,
        (await getBranding()).themePreset === mode);
    }

    // --- sandbox (vm render harness, as in pass13-2) -------------------
    const els = {};
    const elFor = (id) => { if (!els[id]) els[id] = makeEl(); return els[id]; };
    const documentStub = {
      getElementById: (id) => elFor(id),
      querySelector: (sel) => {
        if (sel === '#toast') return elFor('toast');
        if (sel === '#tabContent') return elFor('tabContent');
        if (sel === '#tabs') return elFor('tabs');
        if (sel === '#whoBox') return elFor('whoBox');
        if (sel === '.side-brand') return elFor('sideBrand');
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
      documentElement: {
        dataset: {},
        style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
      },
      body: makeEl(),
    };
    let currentCookie = '';
    const fetchStub = async (url, opts = {}) => {
      const res = await realFetch(base + String(url), {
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
    const files = [
      'public/app.js', 'public/agent.js',
      'public/screens/credentialing.js', 'public/screens/analytics.js',
      'public/screens/era-auto.js', 'public/screens/batch-eligibility.js',
      'public/screens/copay.js', 'public/screens/locations.js',
      'public/screens/branding.js', 'public/screens/self-service-integrations.js',
      'public/screens/aging.js', 'public/screens/timesheet.js',
    ];
    const combined = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n;\n')
      + '\n;globalThis.__test = { state, TABS, TAB_RENDER, visibleTabs, renderTab, applyTheme, renderSideBrand };';
    vm.runInContext(combined, sandbox, { filename: 'pass14-vm-bundle.js' });
    check('vm: frontend sources load without throwing', true);
    const T = sandbox.__test;
    const docEl = sandbox.document.documentElement;
    const clinicUserObj = { id: clinicUser.id, name: clinicUser.name, email: clinicUser.email, role: 'owner', clinic_id: clinicId };
    const ownerUserObj = { id: ownerUser.id, name: ownerUser.name, email: ownerUser.email, role: 'owner', clinic_id: null };
    const clinicObj = { id: clinic.id, name: clinic.name, city: clinic.city, state: clinic.state, baa_signed: true, subscription_status: 'active', is_demo: false };
    const tabsBlock = appJs.match(/const TABS = \[([\s\S]*?)\];/);
    const tabKeys = [...tabsBlock[1].matchAll(/\['([a-z0-9-]+)',/g)].map((m) => m[1]);
    check('TABS list has 35 entries (34 + Pass 23 AI Support)', tabKeys.length === 35);

    // --- every tab renders in BOTH modes -------------------------------
    for (const mode of ['light', 'dark']) {
      await patchTheme(mode);
      const branding = await getBranding();
      T.state.branding = branding;
      T.applyTheme(branding);
      check(`mode ${mode}: applyTheme paints dataset.theme = '${mode}'`, docEl.dataset.theme === mode);
      currentCookie = clinicCookie;
      T.state.user = clinicUserObj; T.state.clinicId = clinicId; T.state.clinics = [clinicObj];
      for (const key of tabKeys) {
        if (key === 'costs' || key === 'test-passes' || key === 'ai-support') continue; // platform-only; rendered below with the owner session
        T.state.tab = key; T.state.cache = {};
        let html;
        try {
          html = await T.TAB_RENDER[key]();
        } catch (e) {
          assert.fail(`tab "${key}" render threw in ${mode} mode: ${e && e.message}`);
        }
        check(`mode ${mode}: tab "${key}" renders without crashing`,
          typeof html === 'string' && html.length > 50 && !html.includes('Could not load this page'));
        check(`mode ${mode}: tab "${key}" does not flip the paint off '${mode}'`, docEl.dataset.theme === mode);
      }
      currentCookie = ownerCookie;
      T.state.user = ownerUserObj; T.state.clinicId = null; T.state.clinics = [];
      for (const key of ['costs', 'automation', 'test-passes', 'ai-support']) {
        T.state.tab = key; T.state.cache = {};
        let html;
        try {
          html = await T.TAB_RENDER[key]();
        } catch (e) {
          assert.fail(`tab "${key}" render threw in ${mode} mode (platform session): ${e && e.message}`);
        }
        check(`mode ${mode}: tab "${key}" renders without crashing (platform session)`,
          typeof html === 'string' && html.length > 50 && !html.includes('Could not load this page'));
      }

      // --- the Day/Night picker (executed render output) ---------------
      currentCookie = clinicCookie;
      T.state.user = clinicUserObj; T.state.clinicId = clinicId; T.state.clinics = [clinicObj];
      T.state.tab = 'settings'; T.state.cache = {};
      const settingsHtml = await T.TAB_RENDER.settings();
      check(`mode ${mode}: settings renders`, typeof settingsHtml === 'string' && settingsHtml.length > 50);
      const presetBtns = [...settingsHtml.matchAll(/data-action="brand-theme-preset"[^>]*data-preset="([a-z]+)"/g)]
        .map((m) => m[1]);
      // (attribute order in the markup is data-action then data-preset)
      const presetBtnsAlt = presetBtns.length === 0
        ? [...settingsHtml.matchAll(/data-preset="([a-z]+)"[^>]*data-action="brand-theme-preset"/g)].map((m) => m[1])
        : presetBtns;
      check(`mode ${mode}: picker shows exactly two preset buttons`,
        presetBtnsAlt.length === 2);
      check(`mode ${mode}: picker buttons are light + dark, nothing else`,
        presetBtnsAlt.slice().sort().join(',') === 'dark,light');
      for (const dead of ['purple', 'zenvy', 'teal', 'custom']) {
        check(`mode ${mode}: no '${dead}' preset card or picker in the rendered Settings`,
          !settingsHtml.includes(`data-preset="${dead}"`));
      }
      check(`mode ${mode}: no manual custom form in the rendered Settings`,
        !settingsHtml.includes('theme-custom') && !settingsHtml.includes('data-form="theme-custom"')
        && !settingsHtml.includes('name="themeSidebar"') && !settingsHtml.includes('name="themeMode"'));
      check(`mode ${mode}: picker copy names the Day / Night choice`,
        settingsHtml.includes('Day (light) or Night (dark)'));
      const activeName = mode === 'light' ? 'Light' : 'Dark';
      const idleName = mode === 'light' ? 'Dark' : 'Light';
      check(`mode ${mode}: the active card (${activeName}) carries the ✓ mark`,
        new RegExp(`<span class="pname">${activeName} ✓</span>`).test(settingsHtml));
      check(`mode ${mode}: the idle card (${idleName}) carries no ✓ mark`,
        new RegExp(`<span class="pname">${idleName} ✓</span>`).test(settingsHtml) === false);

      // --- the logo variant follows the mode (executed) ----------------
      // renderSideBrand() picks the logo from dataset.theme: navy
      // logo.png in Day, white logo-light.png in Night. Execute it
      // against the stub DOM and read what it actually wrote.
      T.renderSideBrand(branding);
      const sideHtml = elFor('sideBrand').innerHTML;
      const wantLogo = mode === 'dark' ? 'src="/logo-light.png"' : 'src="/logo.png"';
      const otherLogo = mode === 'dark' ? 'src="/logo.png"' : 'src="/logo-light.png"';
      check(`mode ${mode}: sidebar brand renders ${wantLogo}`,
        sideHtml.includes(wantLogo) && !sideHtml.includes(otherLogo));
      // The fallback cover band in Settings uses the same variant.
      const fallbackLogo = mode === 'dark' ? '/logo-light.png' : '/logo.png';
      check(`mode ${mode}: Settings fallback cover band uses ${fallbackLogo}`,
        settingsHtml.includes(`src="${fallbackLogo}"`));
    }

    check('logo-light.png exists on disk', fs.existsSync(path.join(root, 'public', 'logo-light.png')));
    check('logo.png exists on disk', fs.existsSync(path.join(root, 'public', 'logo.png')));
  } finally {
    server.close();
  }
  console.log(`\n[pass14] themes: ${passed} checks passed`);
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
