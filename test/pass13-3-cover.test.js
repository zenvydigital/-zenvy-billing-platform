'use strict';

/**
 * Pass 13.3 verification test — square-logo cover (Issue 3).
 *
 * The live 13.2 re-test showed the square logo hugely enlarged with
 * the Z cut off on the dashboard, even though style.css already said
 * object-fit: contain — consistent with the stale pre-13.2 CSS served
 * from the service-worker cache (the old rule was `cover`). The SW
 * fix (pass13-3-sw.test.js) removes that cause; this test PROVES the
 * actual banner renders whole with the EXACT stored cover:
 *
 *   - Static: .cover-banner img and .cover-preview both declare
 *     object-fit: contain + object-position: center; no other cover
 *     rendering path exists (no background-image / background-size
 *     cover path anywhere in public/ that touches coverDataUrl).
 *   - vm render: the real cover upload API stores public/logo.png
 *     (the square navy Z monogram, 1023x967) as cover_data; the
 *     dashboard render (real execution in the vm harness) emits a
 *     <div class="cover-banner"><img src="<exact data URL>"> and
 *     the Settings render emits the same URL in .cover-preview.
 *   - Playwright (when available — it is in this repo's test env):
 *     boots the real server against pg-mem, uploads logo.png as the
 *     cover, and screenshots the dashboard AND the Settings cover
 *     preview in light (Zenvy Navy) + dark + Purple, asserting the
 *     computed object-fit is 'contain' and the image's natural size
 *     is 1023x967. The screenshots are eyeballed by the worker.
 *
 * Screenshots land in pass13-3-shots/ next to this test's repo root.
 *
 * Run with: node test/pass13-3-cover.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-3-cover';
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
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const brandingJs = fs.readFileSync(path.join(root, 'public', 'screens', 'branding.js'), 'utf8');
const logoPath = path.join(root, 'public', 'logo.png');
const logoDataUrl = `data:image/png;base64,${fs.readFileSync(logoPath).toString('base64')}`;
const SHOT_DIR = path.join(root, 'pass13-3-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

/* --- minimal stub-DOM element (same shape as pass13-2 harness) ------- */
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
  /* --- static: the contain rule is really there, and only there ------ */
  const bannerRule = /\.cover-banner img\s*\{[^}]*\}/.exec(css);
  check('.cover-banner img rule exists', !!bannerRule);
  check('.cover-banner img uses object-fit: contain (never cover)',
    bannerRule && /object-fit:\s*contain/.test(bannerRule[0]));
  check('.cover-banner img is centred (object-position: center)',
    bannerRule && /object-position:\s*center/.test(bannerRule[0]));
  const previewRule = /\.cover-preview\s*\{[^}]*\}/.exec(css);
  check('.cover-preview rule exists', !!previewRule);
  check('.cover-preview uses object-fit: contain + centred',
    previewRule && /object-fit:\s*contain/.test(previewRule[0]) && /object-position:\s*center/.test(previewRule[0]));
  // No OTHER cover rendering path: nothing in the frontend renders the
  // cover as a background image, and no cover selector uses cover-fit.
  const publicFiles = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|css|html)$/.test(e.name)) publicFiles.push(p);
    }
  })(path.join(root, 'public'));
  const coverBg = publicFiles.filter((f) => {
    const src = fs.readFileSync(f, 'utf8');
    return /coverDataUrl/.test(src) && /background-image|background-size:\s*cover/.test(src);
  });
  check('no coverDataUrl is ever rendered as a background image', coverBg.length === 0);
  const coverFitCover = (css.match(/\.cover-[a-z-]+\s*\{[^}]*object-fit:\s*cover[^}]*\}/g) || []);
  check('no .cover-* selector uses object-fit: cover', coverFitCover.length === 0);
  check('dashboard banner markup renders coverDataUrl in an <img>, not a background',
    /<div class="cover-banner"><img src=/.test(appJs) || /cover-banner"><img src=/.test(appJs));
  check('Settings preview markup renders coverDataUrl in an <img class="cover-preview">',
    brandingJs.includes('<img class="cover-preview"'));

  /* --- boot the real server against pg-mem ---------------------------- */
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
    // --- users + clinic (same flow as the pass13-2 harness) -----------
    let r = await realFetch(base + '/api/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' }),
    });
    check('cover: bootstrap owner created', r.status === 201);
    r = await realFetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@zenvydigitals.online', password: 'password123' }),
    });
    const ownerCookie = r.headers.get('set-cookie').split(';')[0];
    r = await realFetch(base + '/api/clinics', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ name: 'Square Cover Clinic', city: 'Fort Lauderdale', state: 'FL' }),
    });
    check('cover: clinic created', r.status === 201);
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
    check('cover: clinic owner login works', r.status === 200);
    const clinicCookie = r.headers.get('set-cookie').split(';')[0];
    const clinicUser = (await q("SELECT * FROM users WHERE email = 'clinic-owner@example.com'"))[0];
    const clinic = (await q('SELECT * FROM clinics WHERE id = $1', [clinicId]))[0];
    await loadClinicSampleData((t, p) => memPool.query(t, p), clinicId);

    // --- upload the EXACT live cover: public/logo.png (1023x967) ------
    r = await realFetch(base + `/api/clinics/${clinicId}/branding/cover`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
      body: JSON.stringify({ coverDataUrl: logoDataUrl }),
    });
    check('cover: logo.png uploads as the cover via the real API', r.status === 200);
    r = await realFetch(base + `/api/clinics/${clinicId}/branding`, { headers: { Cookie: clinicCookie } });
    const branding = (await r.json()).branding;
    check('cover: GET /branding reports hasCover', branding.hasCover === true);
    check('cover: stored coverDataUrl is exactly the logo.png data URL',
      branding.coverDataUrl === logoDataUrl);
    check('cover: stored cover is the square logo (1023x967 PNG, not a wide photo)',
      branding.coverDataUrl.startsWith('data:image/png;base64,iVBOR'));

    // --- vm render: dashboard + settings with the real branding -------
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
    let currentCookie = clinicCookie;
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
    ];
    const combined = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n;\n')
      + '\n;globalThis.__test = { state, TABS, TAB_RENDER };';
    vm.runInContext(combined, sandbox, { filename: 'pass13-3-vm-bundle.js' });
    // app.js auto-boots on load and its loadBranding() resets
    // state.branding to null mid-flight — wait for boot to settle
    // BEFORE pinning the branding under test, or the render races
    // and falls back to the no-cover banner.
    await new Promise((res) => setTimeout(res, 1500));
    const T = sandbox.__test;
    const clinicUserObj = { id: clinicUser.id, name: clinicUser.name, email: clinicUser.email, role: 'owner', clinic_id: clinicId };
    const clinicObj = { id: clinic.id, name: clinic.name, city: clinic.city, state: clinic.state, baa_signed: true, subscription_status: 'active', is_demo: false };
    T.state.user = clinicUserObj; T.state.clinicId = clinicId; T.state.clinics = [clinicObj];
    T.state.branding = branding;

    const dashHtml = await T.TAB_RENDER.dashboard();
    check('vm: dashboard renders with the square cover (no crash)',
      typeof dashHtml === 'string' && dashHtml.length > 50 && !dashHtml.includes('Could not load this page'));
    check('vm: dashboard banner img carries the EXACT stored logo.png data URL',
      dashHtml.includes(`<div class="cover-banner"><img src="${logoDataUrl}"`));
    check('vm: dashboard banner is the real (non-fallback) banner',
      dashHtml.includes('class="cover-banner"') && !dashHtml.includes('cover-banner fallback'));
    check('vm: banner overlay shows name + location + real BAA pill',
      dashHtml.includes('Square Cover Clinic • Fort Lauderdale, FL') && dashHtml.includes('BAA signed'));

    const settingsHtml = await T.TAB_RENDER.settings();
    check('vm: settings renders (no crash)',
      typeof settingsHtml === 'string' && settingsHtml.length > 50 && !settingsHtml.includes('Could not load this page'));
    check('vm: Settings cover preview img carries the EXACT stored logo.png data URL',
      settingsHtml.includes(`<img class="cover-preview" src="${logoDataUrl}"`));

    /* --- Playwright: real browser, real render, three themes --------- */
    let playwright = null;
    for (const p of [
      path.join(process.env.HOME, 'workspace', 'zenvy-platform-test-shots', 'node_modules', 'playwright'),
      'playwright',
    ]) {
      try { playwright = require(p); break; } catch { /* try next */ }
    }
    if (!playwright) {
      console.log('  [skip] Playwright not available in this environment — screenshots skipped (vm checks above still ran)');
    } else {
      const { chromium } = playwright;
      const browser = await chromium.launch({ headless: true });
      const cookieValue = clinicCookie.split('=')[1];
      const setTheme = async (preset) => {
        const rr = await realFetch(base + `/api/clinics/${clinicId}/branding`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
          body: JSON.stringify({ name: clinic.name, themePreset: preset }),
        });
        if (rr.status !== 200) throw new Error(`theme PATCH ${preset} failed: ${JSON.stringify(await rr.json())}`);
      };
      const coverFacts = async (page) => page.evaluate(() => {
        const img = document.querySelector('.cover-banner img');
        if (!img) return { hasImg: false };
        const cs = getComputedStyle(img);
        const r = img.getBoundingClientRect();
        const br = document.querySelector('.cover-banner').getBoundingClientRect();
        return {
          hasImg: true, objectFit: cs.objectFit, objectPosition: cs.objectPosition,
          naturalW: img.naturalWidth, naturalH: img.naturalHeight,
          dispW: Math.round(r.width), dispH: Math.round(r.height),
          bannerW: Math.round(br.width), bannerH: Math.round(br.height),
        };
      });
      const shot = async (theme, label) => {
        await setTheme(theme);
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        await ctx.addCookies([{ name: 'zenvy_session', value: cookieValue, domain: '127.0.0.1', path: '/' }]);
        const page = await ctx.newPage();
        page.on('pageerror', (e) => console.log(`[13.3] PAGE ERROR ${label}:`, e.message));
        await page.goto(base + '/', { waitUntil: 'networkidle' });
        await page.waitForSelector('.dash-head', { timeout: 15000 });
        await page.evaluate(() => { const t = document.getElementById('toast'); if (t) t.style.display = 'none'; });
        await new Promise((res) => setTimeout(res, 500));
        const facts = await coverFacts(page);
        check(`browser (${label}): banner img computed object-fit is contain`,
          facts.hasImg && facts.objectFit === 'contain');
        check(`browser (${label}): banner img is the square logo, 1023x967 natural`,
          facts.naturalW === 1023 && facts.naturalH === 967);
        check(`browser (${label}): banner img fills the banner content box (letterboxed, not cropped)`,
          facts.dispH === facts.bannerH - 2 && facts.dispW === facts.bannerW - 2);
        await page.screenshot({ path: path.join(SHOT_DIR, `pass13-3-cover-dashboard-${label}.png`), fullPage: true });
        console.log(`  [shot] pass13-3-cover-dashboard-${label}.png  ${JSON.stringify(facts)}`);
        // Settings → Appearance cover preview.
        await page.click('[data-tab="settings"]');
        await page.waitForFunction(() => document.body.innerText.includes('Appearance'), undefined, { timeout: 10000 });
        const prev = await page.evaluate(() => {
          const h = [...document.querySelectorAll('h2')].find((e) => e.textContent.includes('Appearance'));
          if (!h) return { found: false };
          h.scrollIntoView({ block: 'start' });
          window.scrollBy(0, -80);
          const img = document.querySelector('.cover-preview');
          if (!img) return { found: true, hasImg: false };
          const cs = getComputedStyle(img);
          return { found: true, hasImg: true, objectFit: cs.objectFit, naturalW: img.naturalWidth, naturalH: img.naturalHeight };
        });
        check(`browser (${label}): Settings cover preview img computed object-fit is contain`,
          prev.hasImg && prev.objectFit === 'contain');
        check(`browser (${label}): Settings preview is the square logo, 1023x967 natural`,
          prev.naturalW === 1023 && prev.naturalH === 967);
        await new Promise((res) => setTimeout(res, 400));
        await page.screenshot({ path: path.join(SHOT_DIR, `pass13-3-cover-settings-${label}.png`) });
        console.log(`  [shot] pass13-3-cover-settings-${label}.png  ${JSON.stringify(prev)}`);
        await ctx.close();
      };
      await shot('zenvy', 'light');
      await shot('dark', 'dark');
      await shot('purple', 'purple');
      await browser.close();
    }
  } finally {
    server.close();
  }

  console.log(`\nPASS13-3-COVER: ${passed} checks passed`);
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
