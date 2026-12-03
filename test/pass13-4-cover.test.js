'use strict';

/**
 * Pass 13.4 verification test — square-logo cover (Issue 1, Worker A).
 *
 * ROOT CAUSE (found by this pass — NOT the service worker, NOT a stale
 * build, NOT a wrong object-fit):
 *
 *   The live banner and the 13.3 local screenshots show the SAME thing:
 *   the whole logo IS rendered with object-fit: contain, but the logo
 *   artwork itself bleeds to the very edges of the PNG
 *   (public/logo.png, 1023x967: non-transparent bbox is (0, 0, 1023,
 *   967); navy Z pixels span y 10–965, gold arrow y 2–748). With
 *   `contain` + `width/height: 100%` the image is scaled to the FULL
 *   banner height (180px), so the artwork sits flush against the top
 *   and bottom edges of the banner — the Z's top bar and arrow tip
 *   touch the top edge, the bottom bar touches the bottom edge, and
 *   the overlay gradient hides the rest. It LOOKS cropped even though
 *   no pixel is clipped by CSS. The 13.3 test could not catch this:
 *   it asserted the img ELEMENT box (getBoundingClientRect), which is
 *   always the full banner box regardless of object-fit, and its
 *   screenshots were eyeballed without zooming in. The navy-on-navy
 *   contrast makes it worse — only the gold arrow and the cross read
 *   clearly, so the eye sees "only the middle slice of the Z".
 *
 * FIX (this pass):
 *   - .cover-banner img and .cover-preview get a vertical inset
 *     (padding: 14px 0 / 10px 0; border-box is global, so the padding
 *     shrinks the content box the image is contained in). The painted
 *     logo now clears the banner edges by ~15px / ~11px, so ANY
 *     edge-bleed square logo renders whole with breathing room.
 *   - src/app.js also serves style.css with Cache-Control: no-cache
 *     (it was the one app-code file missing from that list) — second
 *     line of defence so a fixed stylesheet is never served stale.
 *
 * WHAT THIS TEST PROVES (and 13.3 did not):
 *   - Static: both cover rules declare contain AND a vertical inset
 *     of >= 10px; no .cover-* selector uses object-fit: cover; no
 *     coverDataUrl is rendered as a background image.
 *   - Playwright, FRESH context, light + dark: the REAL upload
 *     endpoint stores logo.png as cover_data; the dashboard banner
 *     and the Settings preview render it, computed object-fit is
 *     'contain', and — the check 13.3 missed — the PAINTED image
 *     rect (derived from natural size + object-fit + content box,
 *     not the element box) clears the banner's top and bottom edges
 *     by >= 10px and is horizontally centred. Screenshots land in
 *     pass13-4-shots/ for eyeballing.
 *   - Playwright, STALE v1 service-worker context: a reconstructed
 *     v1 worker (CACHE_NAME 'zenvy-shell-v1', cache-first shell) is
 *     pre-installed with the OLD stylesheet cached; the test proves
 *     the stale CSS is really in effect (padding 0), then lets the
 *     real v2 worker update in, and proves the v1 cache is deleted
 *     and the FIXED stylesheet + geometry serve afterwards.
 *
 * This test MUST FAIL on the pre-fix code (clearance ~1px, no inset
 * in the rules) and PASS on the fixed code.
 *
 * Run with: node test/pass13-4-cover.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-3-cover';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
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
const srcAppJs = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
const brandingJs = fs.readFileSync(path.join(root, 'public', 'screens', 'branding.js'), 'utf8');
const logoPath = path.join(root, 'public', 'logo.png');
const logoDataUrl = `data:image/png;base64,${fs.readFileSync(logoPath).toString('base64')}`;
const SHOT_DIR = path.join(root, 'pass13-4-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const MIN_CLEARANCE_PX = 10;

/** Vertical inset declared by a rule, in px (0 when none). */
function verticalInset(ruleText) {
  const m = /padding:\s*([\d.]+)px\s+0/.exec(ruleText || '');
  return m ? parseFloat(m[1]) : 0;
}

/** Reconstructed pre-13.3 service worker: v1 name, cache-first shell. */
const V1_SW = `'use strict';
const CACHE_NAME = 'zenvy-shell-v1';
const SHELL = ['/', '/index.html', '/app.js', '/style.css', '/logo.png', '/logo-light.png'];
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) { event.respondWith(fetch(event.request)); return; }
  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE_NAME).then((c) => c.put(event.request, copy)); }
      return res;
    }))
  );
});
`;

async function main() {
  /* --- static: contain + a real vertical inset on both cover rules -- */
  const bannerRule = /\.cover-banner img\s*\{[^}]*\}/.exec(css);
  check('.cover-banner img rule exists', !!bannerRule);
  check('.cover-banner img uses object-fit: contain (never cover)',
    bannerRule && /object-fit:\s*contain/.test(bannerRule[0]));
  check('.cover-banner img is centred (object-position: center)',
    bannerRule && /object-position:\s*center/.test(bannerRule[0]));
  check(`.cover-banner img has a vertical inset >= ${MIN_CLEARANCE_PX}px so edge-bleed artwork cannot touch the banner edges`,
    bannerRule && verticalInset(bannerRule[0]) >= MIN_CLEARANCE_PX);
  const previewRule = /\.cover-preview\s*\{[^}]*\}/.exec(css);
  check('.cover-preview rule exists', !!previewRule);
  check('.cover-preview uses object-fit: contain + centred',
    previewRule && /object-fit:\s*contain/.test(previewRule[0]) && /object-position:\s*center/.test(previewRule[0]));
  check(`.cover-preview has a vertical inset >= ${MIN_CLEARANCE_PX}px`,
    previewRule && verticalInset(previewRule[0]) >= MIN_CLEARANCE_PX);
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
    /<div class="cover-banner"><img src=/.test(appJs));
  check('Settings preview markup renders coverDataUrl in an <img class="cover-preview">',
    brandingJs.includes('<img class="cover-preview"'));
  check('src/app.js serves style.css with Cache-Control: no-cache (fixed CSS is never served stale)',
    /base === 'style\.css'/.test(srcAppJs));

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

    // --- upload the EXACT live cover: public/logo.png (1023x967) ------
    r = await realFetch(base + `/api/clinics/${clinicId}/branding/cover`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
      body: JSON.stringify({ coverDataUrl: logoDataUrl }),
    });
    check('cover: logo.png uploads as the cover via the real API', r.status === 200);
    r = await realFetch(base + `/api/clinics/${clinicId}/branding`, { headers: { Cookie: clinicCookie } });
    const branding = (await r.json()).branding;
    check('cover: stored coverDataUrl is exactly the logo.png data URL',
      branding.hasCover === true && branding.coverDataUrl === logoDataUrl);

    /* --- Playwright --------------------------------------------------- */
    let playwright = null;
    for (const p of [
      path.join(process.env.HOME, 'workspace', 'zenvy-platform-test-shots', 'node_modules', 'playwright'),
      'playwright',
    ]) {
      try { playwright = require(p); break; } catch { /* try next */ }
    }
    if (!playwright) {
      console.log('  [skip] Playwright not available — browser checks skipped (static checks above still ran)');
    } else {
      const { chromium } = playwright;
      const browser = await chromium.launch({ headless: true });
      const cookieValue = clinicCookie.split('=')[1];
      const setTheme = async (preset) => {
        const rr = await realFetch(base + `/api/clinics/${clinicId}/branding`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
          body: JSON.stringify({ name: 'Square Cover Clinic', themePreset: preset }),
        });
        if (rr.status !== 200) throw new Error(`theme PATCH ${preset} failed: ${JSON.stringify(await rr.json())}`);
      };
      // Painted-image geometry: the check 13.3 missed. The img ELEMENT
      // box is always the full banner box whatever object-fit says, so
      // derive the PAINTED rect from natural size + computed object-fit
      // + the content box (element box minus padding), and measure its
      // clearance from the banner's edges. A square edge-bleed logo
      // rendered at full banner height clears by ~1px (old code) — the
      // exact "cropped Z" look — and by the inset once fixed.
      const paintedFacts = (imgSel, boxSel) => page.evaluate(([imgSel_, boxSel_]) => {
        const img = document.querySelector(imgSel_);
        const box = document.querySelector(boxSel_);
        if (!img || !box) return { hasImg: !!img, hasBox: !!box };
        const cs = getComputedStyle(img);
        const r = img.getBoundingClientRect();
        const br = box.getBoundingClientRect();
        const padT = parseFloat(cs.paddingTop) || 0;
        const padB = parseFloat(cs.paddingBottom) || 0;
        const padL = parseFloat(cs.paddingLeft) || 0;
        const padR = parseFloat(cs.paddingRight) || 0;
        const contentW = r.width - padL - padR;
        const contentH = r.height - padT - padB;
        const natW = img.naturalWidth;
        const natH = img.naturalHeight;
        let paintedW;
        let paintedH;
        if (cs.objectFit === 'contain') {
          const s = Math.min(contentW / natW, contentH / natH);
          paintedW = natW * s; paintedH = natH * s;
        } else if (cs.objectFit === 'cover') {
          const s = Math.max(contentW / natW, contentH / natH);
          paintedW = natW * s; paintedH = natH * s;
        } else {
          paintedW = contentW; paintedH = contentH;
        }
        const paintedTop = r.top + padT + (contentH - paintedH) / 2;
        const paintedBottom = paintedTop + paintedH;
        const paintedLeft = r.left + padL + (contentW - paintedW) / 2;
        return {
          hasImg: true, hasBox: true,
          objectFit: cs.objectFit, naturalW: natW, naturalH: natH,
          padT, padB,
          paintedW: Math.round(paintedW), paintedH: Math.round(paintedH),
          clearTop: Math.round(paintedTop - br.top),
          clearBottom: Math.round(br.bottom - paintedBottom),
          centerOffset: Math.round((paintedLeft + paintedW / 2) - (br.left + br.width / 2)),
        };
      }, [imgSel, boxSel]);

      let page; // paintedFacts closes over the current page
      const shotFresh = async (theme, label) => {
        await setTheme(theme);
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        await ctx.addCookies([{ name: 'zenvy_session', value: cookieValue, domain: '127.0.0.1', path: '/' }]);
        page = await ctx.newPage();
        page.on('pageerror', (e) => console.log(`[13.4] PAGE ERROR ${label}:`, e.message));
        await page.goto(base + '/', { waitUntil: 'networkidle' });
        await page.waitForSelector('.dash-head', { timeout: 15000 });
        await page.evaluate(() => { const t = document.getElementById('toast'); if (t) t.style.display = 'none'; });
        await new Promise((res) => setTimeout(res, 500));
        const facts = await paintedFacts('.cover-banner img', '.cover-banner');
        check(`browser fresh (${label}): banner img computed object-fit is contain`,
          facts.hasImg && facts.objectFit === 'contain');
        check(`browser fresh (${label}): banner img is the square logo, 1023x967 natural`,
          facts.naturalW === 1023 && facts.naturalH === 967);
        check(`browser fresh (${label}): PAINTED logo clears the banner top by >= ${MIN_CLEARANCE_PX}px (got ${facts.clearTop}px)`,
          facts.clearTop >= MIN_CLEARANCE_PX);
        check(`browser fresh (${label}): PAINTED logo clears the banner bottom by >= ${MIN_CLEARANCE_PX}px (got ${facts.clearBottom}px)`,
          facts.clearBottom >= MIN_CLEARANCE_PX);
        check(`browser fresh (${label}): PAINTED logo is horizontally centred (offset ${facts.centerOffset}px)`,
          Math.abs(facts.centerOffset) <= 2);
        await page.locator('.cover-banner').screenshot({ path: path.join(SHOT_DIR, `pass13-4-cover-banner-${label}.png`) });
        console.log(`  [shot] pass13-4-cover-banner-${label}.png  ${JSON.stringify(facts)}`);
        // Settings → Appearance cover preview.
        await page.click('[data-tab="settings"]');
        await page.waitForFunction(() => document.body.innerText.includes('Appearance'), undefined, { timeout: 10000 });
        await page.evaluate(() => {
          const h = [...document.querySelectorAll('h2')].find((e) => e.textContent.includes('Appearance'));
          if (h) { h.scrollIntoView({ block: 'start' }); window.scrollBy(0, -80); }
        });
        await new Promise((res) => setTimeout(res, 400));
        const prev = await paintedFacts('.cover-preview', '.cover-preview');
        check(`browser fresh (${label}): Settings preview img computed object-fit is contain`,
          prev.hasImg && prev.objectFit === 'contain');
        check(`browser fresh (${label}): Settings preview is the square logo, 1023x967 natural`,
          prev.naturalW === 1023 && prev.naturalH === 967);
        check(`browser fresh (${label}): PAINTED preview clears its top by >= ${MIN_CLEARANCE_PX}px (got ${prev.clearTop}px)`,
          prev.clearTop >= MIN_CLEARANCE_PX);
        check(`browser fresh (${label}): PAINTED preview clears its bottom by >= ${MIN_CLEARANCE_PX}px (got ${prev.clearBottom}px)`,
          prev.clearBottom >= MIN_CLEARANCE_PX);
        await page.locator('.cover-preview').screenshot({ path: path.join(SHOT_DIR, `pass13-4-cover-preview-${label}.png`) });
        console.log(`  [shot] pass13-4-cover-preview-${label}.png  ${JSON.stringify(prev)}`);
        await ctx.close();
      };
      await shotFresh('light', 'light');
      await shotFresh('dark', 'dark');

      /* --- stale v1 service worker ---------------------------------- */
      // The OLD stylesheet = the current file with the fix's padding
      // stripped out. Guard loudly if the strip misses (a silent
      // no-op would make the stale profile look fixed).
      const OLD_CSS = css
        .replace(/(\.cover-banner img \{[^}]*?)padding: 14px 0; ?/, '$1')
        .replace(/(\.cover-preview \{[^}]*?)padding: 10px 0; ?/, '$1')
        // Pass 14.1: the fallback-band logo rule carries the same
        // 14px inset — strip it too, or OLD_CSS still contains the
        // string and the seed check below can never see "OLD".
        .replace(/(\.cover-banner\.fallback img\.cover-logo \{[^}]*?)padding: 14px 0; ?/, '$1');
      const bannerOld = /\.cover-banner img\s*\{[^}]*\}/.exec(OLD_CSS);
      const previewOld = /\.cover-preview\s*\{[^}]*\}/.exec(OLD_CSS);
      const logoOld = /\.cover-banner\.fallback img\.cover-logo\s*\{[^}]*\}/.exec(OLD_CSS);
      check('stale seed: OLD_CSS really lacks the fix (strip hit all three rules)',
        OLD_CSS !== css && bannerOld && !/padding:\s*14px 0/.test(bannerOld[0])
        && previewOld && !/padding:\s*10px 0/.test(previewOld[0])
        && logoOld && !/padding:\s*14px 0/.test(logoOld[0]));
      await setTheme('light');
      const staleCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await staleCtx.addCookies([{ name: 'zenvy_session', value: cookieValue, domain: '127.0.0.1', path: '/' }]);
      // While seeding, /sw.js answers with the reconstructed v1 worker.
      // (Only the worker script is routed: worker-initiated fetches
      // bypass route interception, so the v1 precache's own /style.css
      // fetch gets the FIXED file — the OLD stylesheet is written
      // into the v1 cache directly through the Cache API below, which
      // is exactly what a real stale v1 profile holds.)
      await staleCtx.route('**/sw.js', (route) => route.fulfill({
        status: 200, contentType: 'application/javascript', body: V1_SW,
      }));
      // Seed on /terms.html, a static page that never loads pwa.js.
      // Seeding on the app itself does NOT work: pwa.js calls
      // reg.update() on every load, and the browser's worker update
      // fetch bypasses route interception, so v2 replaces v1 within
      // ~1s of the seed load (proved with a debug run: both caches
      // present at +1s, v1 gone by +2s). On terms.html no update is
      // ever triggered, so the v1 cache survives to be asserted on.
      page = await staleCtx.newPage();
      page.on('pageerror', (e) => console.log('[13.4] PAGE ERROR stale-seed:', e.message));
      await page.goto(base + '/terms.html', { waitUntil: 'networkidle' });
      await page.evaluate(() => navigator.serviceWorker.register('/sw.js'));
      await page.waitForFunction(async () => {
        const keys = await caches.keys();
        return keys.includes('zenvy-shell-v1') && !!navigator.serviceWorker.controller;
      }, undefined, { timeout: 15000 });
      const seedKeys = await page.evaluate(() => caches.keys());
      check('browser stale: v1 worker installed with a zenvy-shell-v1 cache',
        seedKeys.includes('zenvy-shell-v1'));
      // Wait for the v1 install's precache to FINISH before overwriting
      // its /style.css entry: the worker can activate (and claim this
      // page) while addAll is still fetching, so a put issued too early
      // is silently overwritten by addAll's own put of the live file.
      // All six SHELL entries present = addAll done = no more writers.
      const V1_SHELL = ['/', '/index.html', '/app.js', '/style.css', '/logo.png', '/logo-light.png'];
      await page.waitForFunction(async (shell) => {
        const cache = await caches.open('zenvy-shell-v1');
        const found = await Promise.all(shell.map((u) => cache.match(u)));
        return found.every(Boolean);
      }, V1_SHELL, { timeout: 15000 });
      // Seed the v1 cache with the OLD stylesheet. The v1 install's
      // precache can still be settling when this runs (an early put can
      // be overwritten by addAll's own /style.css put), so put, settle
      // and re-verify in a loop until the entry reads OLD after a
      // settle — never proceed on a single unchecked put.
      let seededCss = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await page.evaluate(async (oldCss) => {
          const cache = await caches.open('zenvy-shell-v1');
          await cache.put('/style.css', new Response(oldCss, { headers: { 'Content-Type': 'text/css' } }));
        }, OLD_CSS);
        await new Promise((res) => setTimeout(res, 500));
        seededCss = await page.evaluate(async () => {
          const cache = await caches.open('zenvy-shell-v1');
          const res = await cache.match('/style.css');
          return res ? res.text() : null;
        });
        if (typeof seededCss === 'string' && !seededCss.includes('padding: 14px 0')) break;
        seededCss = null;
        console.log(`  [stale] seed attempt ${attempt} did not stick — retrying`);
      }
      check('browser stale: the v1 cache really holds the OLD stylesheet',
        typeof seededCss === 'string' && !seededCss.includes('padding: 14px 0'));
      // Lift the interception: from here on, /sw.js comes from the real
      // server. The app's first load is controlled by the
      // still-active v1 worker, so its stylesheet can ONLY come from
      // the v1 cache (cache-first) — deterministically the OLD
      // stylesheet, even though the v2 update starts in the background.
      // The loaded document keeps that stylesheet until a reload, so
      // the stale observation below is stable, not a race.
      await staleCtx.unrouteAll({ behavior: 'wait' });
      // domcontentloaded (NOT networkidle): the stale first load must
      // be observed as loaded, before the v2 update racing in the
      // background can finish and the reload below takes over.
      await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.dash-head', { timeout: 15000 });
      await new Promise((res) => setTimeout(res, 500));
      const stalePad = await page.evaluate(() => {
        const img = document.querySelector('.cover-banner img');
        return img ? getComputedStyle(img).paddingTop : null;
      });
      const staleState = await page.evaluate(async () => ({
        controller: navigator.serviceWorker.controller ? navigator.serviceWorker.controller.scriptURL : null,
        caches: await caches.keys(),
        hasBannerImg: !!document.querySelector('.cover-banner img'),
        dashHead: !!document.querySelector('.dash-head'),
      }));
      console.log(`  [stale] stalePad=${JSON.stringify(stalePad)} state=${JSON.stringify(staleState)}`);
      check('browser stale: v1 worker is really serving the OLD stylesheet (banner img padding-top is 0px)',
        stalePad === '0px');
      const staleFacts = await paintedFacts('.cover-banner img', '.cover-banner');
      check('browser stale: OLD code reproduces the bug — PAINTED logo clears the banner top by < 10px',
        staleFacts.clearTop < MIN_CLEARANCE_PX);
      console.log(`  [stale] pre-update facts ${JSON.stringify(staleFacts)} caches=${JSON.stringify(seedKeys)}`);
      // Let the v2 worker take over (pwa.js update() on the app load),
      // then reload under it and prove the v1 cache is gone and the
      // FIXED stylesheet + geometry serve.
      // domcontentloaded, not networkidle: the dashboard keeps background
      // activity going (polling), so networkidle can time out; the
      // .dash-head wait below is the real readiness signal.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.dash-head', { timeout: 15000 });
      await page.waitForFunction(async () => !(await caches.keys()).includes('zenvy-shell-v1'),
        undefined, { timeout: 15000 });
      await new Promise((res) => setTimeout(res, 500));
      const postKeys = await page.evaluate(() => caches.keys());
      check('browser stale: v2 activation deleted the zenvy-shell-v1 cache',
        !postKeys.includes('zenvy-shell-v1'));
      const servedCss = await page.evaluate(() => fetch('/style.css').then((r) => r.text()));
      check('browser stale: the served /style.css is the FIXED one (contains the banner inset)',
        servedCss.includes('padding: 14px 0'));
      const fixedPad = await page.evaluate(() => {
        const img = document.querySelector('.cover-banner img');
        return img ? getComputedStyle(img).paddingTop : null;
      });
      check('browser stale: after the v2 update the banner img padding-top is 14px',
        fixedPad === '14px');
      const fixedFacts = await paintedFacts('.cover-banner img', '.cover-banner');
      check(`browser stale: after the v2 update the PAINTED logo clears the banner top by >= ${MIN_CLEARANCE_PX}px (got ${fixedFacts.clearTop}px)`,
        fixedFacts.clearTop >= MIN_CLEARANCE_PX);
      check(`browser stale: after the v2 update the PAINTED logo clears the banner bottom by >= ${MIN_CLEARANCE_PX}px (got ${fixedFacts.clearBottom}px)`,
        fixedFacts.clearBottom >= MIN_CLEARANCE_PX);
      console.log(`  [stale] post-update facts ${JSON.stringify(fixedFacts)} caches=${JSON.stringify(postKeys)}`);
      await staleCtx.close();
      await browser.close();
      await browser.close();
    }
  } finally {
    server.close();
  }

  console.log(`\nPASS13-4-COVER: ${passed} checks passed`);
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
