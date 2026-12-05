'use strict';

/**
 * Pass 13 verification test — backend: themes + cover photo + revenue
 * chart + recent activity. (Pass 14: the theme system is now exactly
 * two Google modes — 'light' (Day) and 'dark' (Night). The old presets
 * purple / zenvy / teal / custom are gone; resolveTheme() falls back
 * to 'light' for any legacy id, and the branding PATCH rejects them.)
 *
 * Runs the branding + analytics + clinics routers over HTTP against an
 * in-memory Postgres (pg-mem). No live DB, no network, no real data.
 *
 * Covers:
 *   - migration 021 columns (theme_preset/sidebar/accent/mode, cover_data)
 *     + the theme_preset CHECK (invalid preset rejected by the DB —
 *     Pass 14: only 'light' / 'dark', per migration 024);
 *   - src/themes.js resolveTheme: the exact 17-field resolved shape for
 *     both modes; invalid / legacy preset -> light, missing input ->
 *     light defaults;
 *   - branding GET defaults (themePreset 'light', resolved light theme,
 *     hasCover false, themes picker list of 2);
 *   - PATCH each mode -> GET shows it with matching resolved values;
 *     themeSidebar / themeAccent / themeMode are still STORED but no
 *     longer change the resolved theme (Custom is gone);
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
  // Pass 14: exactly TWO modes — 'light' (Google Day) and 'dark'
  // (Google Night). No presets, no custom/manual colours.
  const { THEME_PRESETS, resolveTheme } = require('../src/themes');
  check("THEME_PRESETS has 2 entries (light/Day, dark/Night) — Light first, it is the default",
    THEME_PRESETS.length === 2
    && THEME_PRESETS.map((p) => p.id).join(',') === 'light,dark'
    && THEME_PRESETS.map((p) => p.name).join(',') === 'Day,Night'
    && THEME_PRESETS.every((p) => ['id', 'name', 'sidebar', 'accent', 'mode'].every((k) => k in p)));
  check('light picker entry is the white Day sidebar, dark is the dark Night sidebar',
    THEME_PRESETS.find((p) => p.id === 'light').sidebar === '#ffffff'
    && THEME_PRESETS.find((p) => p.id === 'dark').sidebar === '#303134');
  for (const preset of ['light', 'dark']) {
    const t = resolveTheme({ preset });
    check(`resolveTheme(${preset}) returns exactly the 17 contract fields`,
      JSON.stringify(Object.keys(t).sort()) === JSON.stringify(THEME_KEYS) && t.preset === preset);
  }
  const light = resolveTheme({ preset: 'light' });
  check('light resolved theme is Google Day (white, Google blue)',
    light.sidebar === '#ffffff' && light.sidebarText === '#202124' && light.sidebarMuted === '#5f6368'
    && light.sidebarHover === '#f1f3f4' && light.sidebarActive === '#e8f0fe'
    && light.sidebarBorder === '#dadce0' && light.accent === '#1a73e8'
    && light.mode === 'light' && light.bg === '#ffffff' && light.surface === '#f8f9fa'
    && light.ink === '#202124' && light.inkSoft === '#3c4043' && light.muted === '#5f6368'
    && light.line === '#dadce0' && light.lineSoft === '#e8eaed' && light.hover === '#f1f3f4');
  const dark = resolveTheme({ preset: 'dark' });
  check('dark resolved theme is Google Night (dark, light Google blue)',
    dark.sidebar === '#303134' && dark.sidebarText === '#e8eaed' && dark.sidebarMuted === '#9aa0a6'
    && dark.sidebarHover === 'rgba(255,255,255,.08)' && dark.sidebarActive === 'rgba(255,255,255,.13)'
    && dark.sidebarBorder === '#5f6368' && dark.accent === '#8ab4f8'
    && dark.mode === 'dark' && dark.bg === '#202124' && dark.surface === '#303134'
    && dark.ink === '#e8eaed' && dark.inkSoft === '#c8cdd2' && dark.muted === '#9aa0a6'
    && dark.line === '#5f6368' && dark.lineSoft === '#3c4043' && dark.hover === '#35363a');
  // Every legacy id falls back to light — the old presets are gone,
  // not renamed: 'zenvy', 'purple', 'teal', 'custom', 'neon', missing.
  for (const legacy of ['zenvy', 'purple', 'teal', 'custom', 'neon']) {
    check(`legacy preset '${legacy}' resolves as light (the preset is gone)`,
      resolveTheme({ preset: legacy }).preset === 'light'
      && resolveTheme({ preset: legacy }).sidebar === '#ffffff'
      && resolveTheme({ preset: legacy }).accent === '#1a73e8');
  }
  check('missing input resolves as light (Light is the default)',
    resolveTheme(null).preset === 'light' && resolveTheme({}).preset === 'light'
    && resolveTheme().preset === 'light');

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
    { clinicName: 'Clinic B', name: 'Bee Owner', email: 'trial@clinicb.com', password: 'Zenvy!2026-Secure' },
    null);
  check('paid signup creates clinic B', r.status === 201);
  const clinicB = r.json.clinic.id;
  await memPool.query("UPDATE users SET email_verified = TRUE WHERE email = 'trial@clinicb.com'");
  r = await req('POST', '/api/auth/login', { email: 'trial@clinicb.com', password: 'Zenvy!2026-Secure' });
  check('clinic B user signs in after verification', r.status === 200 && !!r.setCookie);
  const trialCookie = r.setCookie;

  r = await req('POST', '/api/clinics', { name: 'Clinic C', state: 'FL' }, ownerCookie);
  check('platform owner creates clinic C (recent-activity clinic)', r.status === 201);
  const clinicC = r.json.clinic.id;

  // --- GET: theme defaults ----------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('GET defaults: themePreset light, light theme, hasCover false, 2 themes (Light first)',
    r.status === 200 && r.json.branding.themePreset === 'light'
    && r.json.branding.themeSidebar === null && r.json.branding.themeAccent === null
    && r.json.branding.themeMode === null
    && r.json.branding.hasCover === false && r.json.branding.coverDataUrl === null
    && r.json.branding.theme.sidebar === '#ffffff' && r.json.branding.theme.accent === '#1a73e8'
    && r.json.branding.theme.mode === 'light' && r.json.branding.theme.bg === '#ffffff'
    && JSON.stringify(Object.keys(r.json.branding.theme).sort()) === JSON.stringify(THEME_KEYS)
    && Array.isArray(r.json.branding.themes) && r.json.branding.themes.length === 2
    && r.json.branding.themes.map((t) => t.id).join(',') === 'light,dark');
  check('GET defaults keep the old branding fields',
    r.json.branding.name === 'Clinic A' && r.json.branding.tagline === null
    && r.json.branding.accentColor === null && r.json.branding.hasLogo === false);

  // --- PATCH each mode --------------------------------------------------
  const presetExpect = {
    light: { sidebar: '#ffffff', accent: '#1a73e8', bg: '#ffffff', lineSoft: '#e8eaed', mode: 'light' },
    dark: { sidebar: '#303134', accent: '#8ab4f8', mode: 'dark', bg: '#202124' },
  };
  for (const preset of ['light', 'dark']) {
    r = await req('PATCH', `/api/clinics/${clinicA}/branding`, { name: 'Clinic A', themePreset: preset }, ownerCookie);
    const want = presetExpect[preset];
    const t = r.json.branding && r.json.branding.theme;
    check(`PATCH mode ${preset} -> GET shows it with matching resolved values`,
      r.status === 200 && r.json.branding.themePreset === preset
      && t && t.preset === preset && t.sidebar === want.sidebar && t.accent === want.accent
      && (want.bg === undefined || t.bg === want.bg)
      && (want.mode === undefined || t.mode === want.mode)
      && (want.lineSoft === undefined || t.lineSoft === want.lineSoft)
      && (want.sidebarText === undefined || t.sidebarText === want.sidebarText)
      && (want.sidebarHover === undefined || t.sidebarHover === want.sidebarHover));
  }

  // --- stored custom colours no longer change the resolved theme -------
  // themeSidebar / themeAccent / themeMode are still accepted and
  // stored (the columns are kept, nullable) but the Custom preset is
  // gone, so they must NOT move the resolved theme off the Google mode.
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`,
    { name: 'Clinic A', themePreset: 'light', themeSidebar: '#112233', themeAccent: '#445566', themeMode: 'dark' },
    ownerCookie);
  check('stored custom colours do not change the resolved Light theme',
    r.status === 200 && r.json.branding.themePreset === 'light'
    && r.json.branding.themeSidebar === '#112233' && r.json.branding.themeAccent === '#445566'
    && r.json.branding.themeMode === 'dark' && r.json.branding.theme.accent === '#1a73e8'
    && r.json.branding.theme.bg === '#ffffff' && r.json.branding.theme.mode === 'light');
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('GET after storing custom colours still shows the Light theme',
    r.json.branding.themePreset === 'light' && r.json.branding.themeSidebar === '#112233'
    && r.json.branding.themeAccent === '#445566' && r.json.branding.themeMode === 'dark'
    && r.json.branding.theme.accent === '#1a73e8');

  // --- PATCH validation: invalid theme values -----------------------------
  const beforeBad = (await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie)).json.branding;
  const badPatches = [
    ['invalid preset', { name: 'Clinic A', themePreset: 'neon' }],
    ['legacy preset purple', { name: 'Clinic A', themePreset: 'purple' }],
    ['legacy preset zenvy', { name: 'Clinic A', themePreset: 'zenvy' }],
    ['legacy preset teal', { name: 'Clinic A', themePreset: 'teal' }],
    ['legacy preset custom', { name: 'Clinic A', themePreset: 'custom' }],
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
  // Null clears a stored custom colour / mode (preset stays light,
  // resolved theme is still the Google Light theme).
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`,
    { name: 'Clinic A', themeSidebar: null, themeAccent: null, themeMode: null }, ownerCookie);
  check('PATCH null themeSidebar/themeAccent/themeMode clears them',
    r.status === 200 && r.json.branding.themeSidebar === null && r.json.branding.themeAccent === null
    && r.json.branding.themeMode === null && r.json.branding.theme.sidebar === '#ffffff'
    && r.json.branding.theme.mode === 'light' && r.json.branding.theme.accent === '#1a73e8');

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
    && r.json.branding.themePreset === 'light');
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
