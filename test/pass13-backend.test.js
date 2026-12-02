'use strict';

/**
 * Pass 13 verification test — backend: themes + cover photo + revenue
 * chart + recent activity.
 *
 * Runs the branding + analytics + clinics routers over HTTP against an
 * in-memory Postgres (pg-mem). No live DB, no network, no real data.
 *
 * Covers:
 *   - migration 021 columns (theme_preset/sidebar/accent/mode, cover_data)
 *     + the theme_preset CHECK (invalid preset rejected by the DB);
 *   - src/themes.js resolveTheme: the exact 17-field resolved shape for
 *     every preset, custom derivation by relative luminance (dark sidebar
 *     -> white rgba overlays, light sidebar -> dark rgba overlays),
 *     invalid preset -> purple, missing input -> purple defaults;
 *   - branding GET defaults (themePreset 'purple', resolved purple theme,
 *     hasCover false, themes picker list of 5);
 *   - PATCH each preset -> GET shows it with matching resolved values;
 *     custom values are STORED while a preset is active and restored
 *     when returning to Custom;
 *   - PATCH invalid preset / bad hex / bad mode -> 400, stored value
 *     unchanged;
 *   - cover upload accept (small valid PNG) and reject (wrong type,
 *     bad magic, oversize >1MB); cover delete clears it; audit-logged;
 *   - logo cap raised to 500KB (small PNG accepted, >500KB rejected);
 *   - clinic scoping (clinic B cannot read/change clinic A's branding,
 *     logo or cover, and never sees A's logo/cover data);
 *   - revenue: paid claims in 3 UTC months + one partial, a draft and a
 *     denied claim that must NOT count -> exact months oldest-first,
 *     6 entries; empty clinic -> 6 zero months;
 *   - recent activity: latest 5 audit rows for the clinic only, newest
 *     first, plain server-built texts, other clinic's rows absent,
 *     empty -> [].
 *
 * NOTE: src/app.js wiring is the coordinator's job (this workstream may
 * not touch it), so the routers are mounted here on a small test Express
 * app at the same paths the coordinator uses:
 *   /api/clinics/:clinicId/branding  ->  src/routes/branding.js
 *   /api/clinics/:clinicId           ->  src/routes/analytics.js
 *   /api/clinics                     ->  src/routes/clinics.js
 * Once the coordinator wires them into src/app.js, the same checks
 * should also pass against the full app.
 *
 * Run with: node test/pass13-backend.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-only';
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const express = require('express');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

// The exact resolved-theme field set (contract with the frontend):
// no more, no less.
const THEME_KEYS = ['preset', 'sidebar', 'sidebarText', 'sidebarMuted', 'sidebarHover',
  'sidebarActive', 'sidebarBorder', 'accent', 'mode', 'bg', 'surface', 'ink',
  'inkSoft', 'muted', 'line', 'lineSoft', 'hover'].sort();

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
  const dbMod = require('../src/db');
  dbMod.setPool(memPool);
  const { migrate } = require('../src/migrate');
  await migrate();
  console.log('[test] migrations applied to in-memory DB');

  // Migration 021 added the theme + cover columns.
  const cols = await memPool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'clinics' AND column_name IN ('theme_preset', 'theme_sidebar', 'theme_accent', 'theme_mode', 'cover_data')"
  );
  check('migration 021 added theme_preset, theme_sidebar, theme_accent, theme_mode, cover_data',
    cols.rows.length === 5);
  let checkRejected = false;
  try {
    await memPool.query("INSERT INTO clinics (name, theme_preset) VALUES ('Bad Preset', 'neon')");
  } catch { checkRejected = true; }
  check('theme_preset CHECK rejects an invalid preset at the DB', checkRejected);

  // Test app: same mount paths as src/app.js will use (coordinator wires
  // the real one); same error handler (ApiError -> status + plain message,
  // constraint failures -> plain language, never raw SQL).
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/public', require('../src/routes/public'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use('/api/clinics/:clinicId/branding', require('../src/routes/branding'));
  app.use('/api/clinics/:clinicId', require('../src/routes/analytics'));
  app.use((err, req, res, next) => {
    if (err && err.status) {
      return res.status(err.status).json({ ok: false, error: err.message });
    }
    if (err && err.code === '23505') {
      return res.status(400).json({ ok: false, error: 'That record already exists — check for a duplicate and try again.' });
    }
    if (err && err.code === '23503') {
      return res.status(409).json({ ok: false, error: 'That record is still linked to other records — remove the links first.' });
    }
    console.error('[error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server — please try again.' });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function req(method, path, body, useCookie) {
    const h = { 'Content-Type': 'application/json' };
    if (useCookie) h.Cookie = useCookie;
    const r = await fetch(base + path, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  const auditCount = async (action) => {
    const { rows } = await memPool.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE entity = 'branding' AND action = $1", [action]
    );
    return rows[0].n;
  };

  // --- themes helper (unit) ---------------------------------------------
  const { THEME_PRESETS, resolveTheme } = require('../src/themes');
  check('THEME_PRESETS has 5 entries (purple, zenvy, teal, dark, custom) — Purple first, it is the default',
    THEME_PRESETS.length === 5
    && THEME_PRESETS.map((p) => p.id).join(',') === 'purple,zenvy,teal,dark,custom'
    && THEME_PRESETS.every((p) => ['id', 'name', 'sidebar', 'accent', 'mode'].every((k) => k in p)));
  check('purple picker entry keeps the gradient sidebar',
    THEME_PRESETS.find((p) => p.id === 'purple').sidebar === 'linear-gradient(180deg,#4c1d95,#6d28d9)');
  for (const preset of ['zenvy', 'purple', 'teal', 'dark', 'custom']) {
    const t = resolveTheme({ preset });
    check(`resolveTheme(${preset}) returns exactly the 17 contract fields`,
      JSON.stringify(Object.keys(t).sort()) === JSON.stringify(THEME_KEYS) && t.preset === preset);
  }
  const zenvy = resolveTheme({ preset: 'zenvy' });
  check('zenvy resolved theme is navy + gold, light',
    zenvy.sidebar === '#0b1f3a' && zenvy.sidebarText === '#ffffff' && zenvy.sidebarMuted === '#b9c4d6'
    && zenvy.sidebarHover === 'rgba(255,255,255,.08)' && zenvy.sidebarActive === 'rgba(255,255,255,.13)'
    && zenvy.sidebarBorder === 'rgba(255,255,255,.10)' && zenvy.accent === '#c9a227'
    && zenvy.mode === 'light' && zenvy.bg === '#f8f9fa' && zenvy.lineSoft === '#e8eaed' && zenvy.hover === '#f1f3f4');
  const purple = resolveTheme({ preset: 'purple' });
  check('purple resolved theme: gradient sidebar, violet page colours',
    purple.sidebar === 'linear-gradient(180deg,#4c1d95,#6d28d9)' && purple.sidebarMuted === '#d8b4fe'
    && purple.accent === '#7c3aed' && purple.bg === '#f5f3ff' && purple.line === '#ddd6fe'
    && purple.lineSoft === '#ede9fe' && purple.hover === '#ede9fe'
    && purple.sidebarHover === 'rgba(255,255,255,.08)');
  const teal = resolveTheme({ preset: 'teal' });
  check('teal resolved theme: white sidebar, dark text, light tints',
    teal.sidebar === '#ffffff' && teal.sidebarText === '#202124' && teal.sidebarMuted === '#5f6368'
    && teal.sidebarHover === '#f1f3f4' && teal.sidebarActive === '#ccfbf1' && teal.sidebarBorder === '#dadce0'
    && teal.accent === '#0d9488' && teal.mode === 'light');
  const dark = resolveTheme({ preset: 'dark' });
  check('dark resolved theme: dark page, gold accent',
    dark.mode === 'dark' && dark.sidebar === '#0f1113' && dark.sidebarText === '#e8eaed'
    && dark.accent === '#c9a227' && dark.bg === '#121417' && dark.surface === '#1e2126'
    && dark.lineSoft === '#2a2e35' && dark.hover === '#2a2e35');
  const customDark = resolveTheme({ preset: 'custom', sidebar: '#123456', accent: '#abcdef', mode: 'dark' });
  check('custom dark sidebar: stored colours used, white rgba overlays, dark page',
    customDark.sidebar === '#123456' && customDark.accent === '#abcdef' && customDark.mode === 'dark'
    && customDark.sidebarText === '#ffffff' && customDark.sidebarHover === 'rgba(255,255,255,.08)'
    && customDark.sidebarActive === 'rgba(255,255,255,.13)' && customDark.sidebarBorder === 'rgba(255,255,255,.10)'
    && customDark.bg === '#121417' && customDark.lineSoft === '#2a2e35');
  const customLight = resolveTheme({ preset: 'custom', sidebar: '#ffffff', accent: '#111111', mode: 'light' });
  check('custom light sidebar: dark text + dark rgba overlays, light page',
    customLight.sidebarText === '#202124' && customLight.sidebarMuted === '#5f6368'
    && customLight.sidebarHover === 'rgba(0,0,0,.06)' && customLight.sidebarActive === 'rgba(0,0,0,.09)'
    && customLight.sidebarBorder === '#dadce0' && customLight.mode === 'light' && customLight.bg === '#f8f9fa');
  check('custom with nothing stored falls back to zenvy defaults',
    resolveTheme({ preset: 'custom' }).sidebar === '#0b1f3a'
    && resolveTheme({ preset: 'custom' }).accent === '#c9a227'
    && resolveTheme({ preset: 'custom' }).mode === 'light');
  check('invalid preset resolves as purple, missing input resolves as purple (Purple is the default)',
    resolveTheme({ preset: 'neon' }).preset === 'purple'
    && resolveTheme(null).preset === 'purple' && resolveTheme({}).preset === 'purple');
  check('zenvy still resolves explicitly (navy + gold) when a clinic picks it',
    resolveTheme({ preset: 'zenvy' }).preset === 'zenvy'
    && resolveTheme({ preset: 'zenvy' }).sidebar === '#0b1f3a'
    && resolveTheme({ preset: 'zenvy' }).accent === '#c9a227');

  // --- test images ------------------------------------------------------
  // Real 1x1 transparent PNG (magic bytes 89 50 4E 47).
  const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  // Valid GIF bytes under a GIF prefix — wrong type for this endpoint.
  const GIF_URL = `data:image/gif;base64,${Buffer.from('GIF89a').toString('base64')}`;
  // PNG prefix but plain-text bytes — bad magic.
  const BAD_MAGIC_PNG = `data:image/png;base64,${Buffer.from('this is not a png').toString('base64')}`;
  // Valid PNG header, then padding to 1MB + 1 byte decoded — oversize cover.
  const oversizeCoverBuf = Buffer.alloc(1024 * 1024 + 1);
  oversizeCoverBuf[0] = 0x89; oversizeCoverBuf[1] = 0x50; oversizeCoverBuf[2] = 0x4e; oversizeCoverBuf[3] = 0x47;
  const OVERSIZE_COVER = `data:image/png;base64,${oversizeCoverBuf.toString('base64')}`;
  // Valid PNG header, then padding to 500KB + 1 byte decoded — oversize logo.
  const oversizeLogoBuf = Buffer.alloc(500 * 1024 + 1);
  oversizeLogoBuf[0] = 0x89; oversizeLogoBuf[1] = 0x50; oversizeLogoBuf[2] = 0x4e; oversizeLogoBuf[3] = 0x47;
  const OVERSIZE_LOGO = `data:image/png;base64,${oversizeLogoBuf.toString('base64')}`;

  // --- setup: owner + clinic A, clinic B (paid signup), clinic C -------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;

  r = await req('POST', '/api/clinics', { name: 'Clinic A', state: 'TX' }, ownerCookie);
  check('platform owner creates clinic A', r.status === 201);
  const clinicA = r.json.clinic.id;

  r = await req('POST', '/api/public/start-signup',
    { clinicName: 'Clinic B', name: 'Bee Owner', email: 'trial@clinicb.com', password: 'password123' },
    null);
  check('paid signup creates clinic B', r.status === 201);
  const clinicB = r.json.clinic.id;
  await memPool.query("UPDATE users SET email_verified = TRUE WHERE email = 'trial@clinicb.com'");
  r = await req('POST', '/api/auth/login', { email: 'trial@clinicb.com', password: 'password123' });
  check('clinic B user signs in after verification', r.status === 200 && !!r.setCookie);
  const trialCookie = r.setCookie;

  r = await req('POST', '/api/clinics', { name: 'Clinic C', state: 'FL' }, ownerCookie);
  check('platform owner creates clinic C (recent-activity clinic)', r.status === 201);
  const clinicC = r.json.clinic.id;

  // --- GET: theme defaults ----------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('GET defaults: themePreset purple, purple theme, hasCover false, 5 themes (Purple first)',
    r.status === 200 && r.json.branding.themePreset === 'purple'
    && r.json.branding.themeSidebar === null && r.json.branding.themeAccent === null
    && r.json.branding.themeMode === null
    && r.json.branding.hasCover === false && r.json.branding.coverDataUrl === null
    && r.json.branding.theme.sidebar === 'linear-gradient(180deg,#4c1d95,#6d28d9)' && r.json.branding.theme.accent === '#7c3aed'
    && r.json.branding.theme.mode === 'light'
    && JSON.stringify(Object.keys(r.json.branding.theme).sort()) === JSON.stringify(THEME_KEYS)
    && Array.isArray(r.json.branding.themes) && r.json.branding.themes.length === 5
    && r.json.branding.themes.map((t) => t.id).join(',') === 'purple,zenvy,teal,dark,custom');
  check('GET defaults keep the old branding fields',
    r.json.branding.name === 'Clinic A' && r.json.branding.tagline === null
    && r.json.branding.accentColor === null && r.json.branding.hasLogo === false);

  // --- PATCH each preset --------------------------------------------------
  const presetExpect = {
    purple: { sidebar: 'linear-gradient(180deg,#4c1d95,#6d28d9)', accent: '#7c3aed', bg: '#f5f3ff', lineSoft: '#ede9fe' },
    teal: { sidebar: '#ffffff', accent: '#0d9488', sidebarText: '#202124', sidebarHover: '#f1f3f4' },
    dark: { sidebar: '#0f1113', accent: '#c9a227', mode: 'dark', bg: '#121417' },
    zenvy: { sidebar: '#0b1f3a', accent: '#c9a227', mode: 'light', bg: '#f8f9fa' },
  };
  for (const preset of ['purple', 'teal', 'dark', 'zenvy']) {
    r = await req('PATCH', `/api/clinics/${clinicA}/branding`, { name: 'Clinic A', themePreset: preset }, ownerCookie);
    const want = presetExpect[preset];
    const t = r.json.branding && r.json.branding.theme;
    check(`PATCH preset ${preset} -> GET shows it with matching resolved values`,
      r.status === 200 && r.json.branding.themePreset === preset
      && t && t.preset === preset && t.sidebar === want.sidebar && t.accent === want.accent
      && (want.bg === undefined || t.bg === want.bg)
      && (want.mode === undefined || t.mode === want.mode)
      && (want.lineSoft === undefined || t.lineSoft === want.lineSoft)
      && (want.sidebarText === undefined || t.sidebarText === want.sidebarText)
      && (want.sidebarHover === undefined || t.sidebarHover === want.sidebarHover));
  }

  // --- custom values stored while a preset is active ---------------------
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`,
    { name: 'Clinic A', themePreset: 'purple', themeSidebar: '#112233', themeAccent: '#445566', themeMode: 'dark' },
    ownerCookie);
  check('custom values stored while purple is active (preset still resolves)',
    r.status === 200 && r.json.branding.themePreset === 'purple'
    && r.json.branding.themeSidebar === '#112233' && r.json.branding.themeAccent === '#445566'
    && r.json.branding.themeMode === 'dark' && r.json.branding.theme.accent === '#7c3aed');
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`, { name: 'Clinic A', themePreset: 'custom' }, ownerCookie);
  check('returning to Custom restores the stored values',
    r.status === 200 && r.json.branding.themePreset === 'custom'
    && r.json.branding.theme.sidebar === '#112233' && r.json.branding.theme.accent === '#445566'
    && r.json.branding.theme.mode === 'dark' && r.json.branding.theme.bg === '#121417');

  // --- PATCH custom (brief's exact example) ------------------------------
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`,
    { name: 'Clinic A', themePreset: 'custom', themeSidebar: '#123456', themeAccent: '#abcdef', themeMode: 'dark' },
    ownerCookie);
  check("PATCH custom {sidebar #123456, accent #abcdef, mode dark} resolves to them",
    r.status === 200 && r.json.branding.theme.sidebar === '#123456'
    && r.json.branding.theme.accent === '#abcdef' && r.json.branding.theme.mode === 'dark'
    && r.json.branding.theme.bg === '#121417' && r.json.branding.theme.sidebarText === '#ffffff'
    && r.json.branding.theme.sidebarHover === 'rgba(255,255,255,.08)');
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('GET after custom PATCH shows the stored custom theme',
    r.json.branding.themePreset === 'custom' && r.json.branding.themeSidebar === '#123456'
    && r.json.branding.themeAccent === '#abcdef' && r.json.branding.themeMode === 'dark');

  // --- PATCH validation: invalid theme values -----------------------------
  const beforeBad = (await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie)).json.branding;
  const badPatches = [
    ['invalid preset', { name: 'Clinic A', themePreset: 'neon' }],
    ['bad themeSidebar hex', { name: 'Clinic A', themeSidebar: '#xyz' }],
    ['short themeSidebar hex', { name: 'Clinic A', themeSidebar: '#12345' }],
    ['bad themeAccent hex', { name: 'Clinic A', themeAccent: 'red' }],
    ['bad themeMode', { name: 'Clinic A', themeMode: 'sepia' }],
  ];
  for (const [label, body] of badPatches) {
    r = await req('PATCH', `/api/clinics/${clinicA}/branding`, body, ownerCookie);
    check(`PATCH rejected: ${label} (400)`, r.status === 400 && typeof r.json.error === 'string' && r.json.error.length > 0);
  }
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('rejected theme PATCHes did not change the stored theme',
    r.json.branding.themePreset === beforeBad.themePreset
    && r.json.branding.themeSidebar === beforeBad.themeSidebar
    && r.json.branding.themeAccent === beforeBad.themeAccent
    && r.json.branding.themeMode === beforeBad.themeMode);
  // Null clears a custom colour / mode (preset stays custom, resolves to defaults).
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`,
    { name: 'Clinic A', themeSidebar: null, themeAccent: null, themeMode: null }, ownerCookie);
  check('PATCH null themeSidebar/themeAccent/themeMode clears them',
    r.status === 200 && r.json.branding.themeSidebar === null && r.json.branding.themeAccent === null
    && r.json.branding.themeMode === null && r.json.branding.theme.sidebar === '#0b1f3a'
    && r.json.branding.theme.mode === 'light');

  // --- cover upload: accept ----------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/branding/cover`, { coverDataUrl: PNG_1X1 }, ownerCookie);
  check('small valid PNG cover accepted',
    r.status === 200 && r.json.branding.hasCover === true && r.json.branding.coverDataUrl === PNG_1X1);
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('GET shows the stored PNG cover', r.json.branding.hasCover === true && r.json.branding.coverDataUrl === PNG_1X1);

  // --- cover upload: reject ----------------------------------------------
  const coverRejects = [
    ['GIF data URL (wrong type)', { coverDataUrl: GIF_URL }],
    ['text data URL (wrong type)', { coverDataUrl: 'data:text/plain;base64,aGVsbG8=' }],
    ['PNG prefix, bad magic bytes', { coverDataUrl: BAD_MAGIC_PNG }],
    ['oversize cover (>1MB decoded)', { coverDataUrl: OVERSIZE_COVER }],
    ['missing coverDataUrl', {}],
    ['empty coverDataUrl', { coverDataUrl: '' }],
  ];
  for (const [label, body] of coverRejects) {
    r = await req('POST', `/api/clinics/${clinicA}/branding/cover`, body, ownerCookie);
    check(`cover rejected: ${label} (400)`, r.status === 400 && typeof r.json.error === 'string' && r.json.error.length > 0);
  }
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('rejected cover uploads did not change the stored PNG cover',
    r.json.branding.hasCover === true && r.json.branding.coverDataUrl === PNG_1X1);

  // --- cover delete --------------------------------------------------------
  r = await req('DELETE', `/api/clinics/${clinicA}/branding/cover`, undefined, ownerCookie);
  check('cover delete answers ok', r.status === 200 && r.json.deleted === true);
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('cover delete clears it', r.json.branding.hasCover === false && r.json.branding.coverDataUrl === null);
  r = await req('DELETE', `/api/clinics/${clinicA}/branding/cover`, undefined, ownerCookie);
  check('deleting when no cover is stored still answers ok', r.status === 200 && r.json.deleted === true);
  check('cover uploads audit-logged (1 upload)', (await auditCount('cover-upload')) === 1);
  check('cover deletes audit-logged (2 deletes)', (await auditCount('cover-delete')) === 2);

  // --- logo: 500KB cap ------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/branding/logo`, { logoDataUrl: PNG_1X1 }, ownerCookie);
  check('small valid PNG logo accepted',
    r.status === 200 && r.json.branding.hasLogo === true && r.json.branding.logoDataUrl === PNG_1X1);
  r = await req('POST', `/api/clinics/${clinicA}/branding/logo`, { logoDataUrl: OVERSIZE_LOGO }, ownerCookie);
  check('logo over 500KB rejected (400)',
    r.status === 400 && /500KB/.test(r.json.error || ''));
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('rejected oversize logo did not change the stored PNG logo',
    r.json.branding.hasLogo === true && r.json.branding.logoDataUrl === PNG_1X1);

  // --- clinic scoping: clinic B cannot touch clinic A ----------------------
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, trialCookie);
  check('clinic B cannot read clinic A branding (403)', r.status === 403);
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`, { name: 'Sneaky', themePreset: 'dark' }, trialCookie);
  check('clinic B cannot change clinic A theme (403)', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/branding/logo`, { logoDataUrl: PNG_1X1 }, trialCookie);
  check('clinic B cannot upload a logo to clinic A (403)', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/branding/cover`, { coverDataUrl: PNG_1X1 }, trialCookie);
  check('clinic B cannot upload a cover to clinic A (403)', r.status === 403);
  r = await req('DELETE', `/api/clinics/${clinicA}/branding/cover`, undefined, trialCookie);
  check('clinic B cannot delete clinic A cover (403)', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicB}/branding/logo`, { logoDataUrl: PNG_1X1 }, trialCookie);
  check('clinic B can upload its own logo', r.status === 200 && r.json.branding.logoDataUrl === PNG_1X1);
  r = await req('POST', `/api/clinics/${clinicB}/branding/cover`, { coverDataUrl: PNG_1X1 }, trialCookie);
  check('clinic B can upload its own cover', r.status === 200 && r.json.branding.coverDataUrl === PNG_1X1);
  r = await req('GET', `/api/clinics/${clinicB}/branding`, undefined, trialCookie);
  check("clinic B's own GET has B's logo/cover, never A's data",
    r.status === 200 && r.json.branding.logoDataUrl === PNG_1X1 && r.json.branding.coverDataUrl === PNG_1X1);
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check("clinic B changes did not leak into clinic A",
    r.json.branding.logoDataUrl === PNG_1X1 && r.json.branding.hasCover === false
    && r.json.branding.themePreset === 'custom');
  // A's logo/cover are the same tiny PNG bytes as B's here, so prove
  // isolation by content: give A a distinct cover, then B's GET must
  // not contain it.
  const PNG_A_COVER = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x41, 0x41, 0x41]).toString('base64')}`;
  r = await req('POST', `/api/clinics/${clinicA}/branding/cover`, { coverDataUrl: PNG_A_COVER }, ownerCookie);
  check('clinic A gets a distinct cover', r.status === 200 && r.json.branding.coverDataUrl === PNG_A_COVER);
  r = await req('GET', `/api/clinics/${clinicB}/branding`, undefined, trialCookie);
  check("clinic B's GET never contains clinic A's distinct cover data",
    r.status === 200 && r.json.branding.coverDataUrl !== PNG_A_COVER
    && r.json.branding.coverDataUrl === PNG_1X1);

  // --- revenue ---------------------------------------------------------------
  // Seed claims directly: a patient + paid/partial claims in 3 UTC months,
  // plus a draft and a denied claim that must NOT count. updated_at is
  // explicit so the month buckets are deterministic.
  const q = (text, params) => memPool.query(text, params);
  const mkPatient = async (clinicId, initials) => (await q(
    'INSERT INTO patients (clinic_id, initials, payer, member_id) VALUES ($1, $2, $3, $4) RETURNING *',
    [clinicId, initials, 'BCBS', `M-${initials}`]
  )).rows[0];
  const mkClaim = async (clinicId, patientId, status, billed, paid, dos, updatedAt) => (await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units,
                         billed_amount, paid_amount, status, updated_at)
     VALUES ($1, $2, $3, '97153', 1, $4, $5, $6, $7) RETURNING *`,
    [clinicId, patientId, dos, billed, paid, status, updatedAt]
  )).rows[0];

  const now = new Date();
  const monthKey = (offset) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  };
  const monthLabel = (offset) => ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1)).getUTCMonth()];
  const monthDate = (offset, day) => new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth() - offset, day || 15, 12, 0, 0)).toISOString();
  const dosDate = (offset) => new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth() - offset, 1)).toISOString().slice(0, 10);

  const pA = await mkPatient(clinicA, 'L.M.');
  await mkClaim(clinicA, pA.id, 'paid', 100, 100, dosDate(0), monthDate(0)); // current month
  await mkClaim(clinicA, pA.id, 'partial', 80, 50, dosDate(1), monthDate(1)); // last month
  await mkClaim(clinicA, pA.id, 'paid', 200, 200, dosDate(3), monthDate(3)); // 3 months ago
  await mkClaim(clinicA, pA.id, 'paid', 25, 25, dosDate(5), monthDate(5)); // 5 months ago (oldest bucket)
  await mkClaim(clinicA, pA.id, 'draft', 999, 0, dosDate(0), monthDate(0)); // must NOT count
  await mkClaim(clinicA, pA.id, 'denied', 777, 0, dosDate(1), monthDate(1)); // must NOT count

  const expectedMonths = [5, 4, 3, 2, 1, 0].map((off) => ({
    month: monthKey(off),
    label: monthLabel(off),
    total: { 5: 25, 4: 0, 3: 200, 2: 0, 1: 50, 0: 100 }[off],
  }));
  r = await req('GET', `/api/clinics/${clinicA}/analytics/revenue`, undefined, ownerCookie);
  check('revenue: 6 months oldest-first with exact totals, draft/denied excluded',
    r.status === 200 && r.json.ok === true
    && JSON.stringify(r.json.revenue.months) === JSON.stringify(expectedMonths)
    && r.json.revenue.total === 375);
  // Clinic B is NOT empty: paid signup loads sample data (a $240 paid
  // claim), so the empty-clinic check uses owner-created clinic C,
  // which has no claims at all.
  r = await req('GET', `/api/clinics/${clinicC}/analytics/revenue`, undefined, ownerCookie);
  check('revenue: empty clinic gets 6 zero months, total 0',
    r.status === 200 && r.json.revenue.months.length === 6
    && r.json.revenue.months.every((m) => m.total === 0) && r.json.revenue.total === 0);
  r = await req('GET', `/api/clinics/${clinicA}/analytics/revenue`, undefined, trialCookie);
  check('revenue: clinic B user cannot read clinic A revenue (403)', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicA}/analytics/revenue`);
  check('revenue: unauthenticated rejected (401)', r.status === 401);

  // --- recent activity --------------------------------------------------------
  // Dedicated clinic C: clear the create-audit row, then seed 8 rows with
  // explicit timestamps (plus one row for clinic B, which must not appear).
  await memPool.query('DELETE FROM audit_log WHERE clinic_id = $1', [clinicC]);
  const seedAudit = async (clinicId, entity, entityId, action, createdAt) => {
    await q(
      `INSERT INTO audit_log (actor_name, actor_role, clinic_id, entity, entity_id, action, detail, created_at)
       VALUES ('Tester', 'owner', $1, $2, $3, $4, '{}', $5)`,
      [clinicId, entity, entityId, action, createdAt]
    );
  };
  const at = (hhmm) => `2026-11-02T${hhmm}:00.000Z`;
  await seedAudit(clinicC, 'claim', 12, 'create', at('10:00'));
  await seedAudit(clinicC, 'claim', 12, 'update', at('10:01'));
  await seedAudit(clinicC, 'branding', clinicC, 'logo-upload', at('10:02'));
  await seedAudit(clinicC, 'user', 7, 'login', at('10:03'));
  await seedAudit(clinicC, 'denial', 5, 'create', at('10:04'));
  await seedAudit(clinicC, 'branding', clinicC, 'cover-delete', at('10:05'));
  await seedAudit(clinicC, 'clinic', clinicC, 'baa-signed', at('10:06'));
  await seedAudit(clinicC, 'automation_rule', 3, 'rule-run', at('10:07'));
  await seedAudit(clinicB, 'claim', 99, 'create', at('10:08')); // other clinic — must not appear

  r = await req('GET', `/api/clinics/${clinicC}/recent-activity`, undefined, ownerCookie);
  check('recent activity: latest 5, newest first, plain texts',
    r.status === 200 && r.json.ok === true && Array.isArray(r.json.activity)
    && r.json.activity.length === 5
    && JSON.stringify(r.json.activity.map((a) => a.text)) === JSON.stringify([
      'Rule run Automation rule',
      'BAA signed',
      'Cover photo removed',
      'Denial #5 created',
      'Signed in',
    ])
    && r.json.activity[0].at === '2026-11-02T10:07:00.000Z'
    && r.json.activity.every((a) => typeof a.id === 'number' && typeof a.at === 'string'));
  check("recent activity: other clinic's rows absent",
    !r.json.activity.some((a) => a.text.includes('#99')));
  r = await req('GET', `/api/clinics/${clinicC}/recent-activity`, undefined, trialCookie);
  check('recent activity: clinic B user cannot read clinic C activity (403)', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicC}/recent-activity`);
  check('recent activity: unauthenticated rejected (401)', r.status === 401);
  await memPool.query('DELETE FROM audit_log WHERE clinic_id = $1', [clinicC]);
  r = await req('GET', `/api/clinics/${clinicC}/recent-activity`, undefined, ownerCookie);
  check('recent activity: empty clinic -> []', r.status === 200 && JSON.stringify(r.json.activity) === '[]');

  server.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
