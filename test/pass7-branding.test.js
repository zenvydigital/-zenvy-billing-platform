'use strict';

/**
 * Pass 7 verification test — clinic branding / white-label.
 *
 * Runs the branding router (plus the real auth / public / clinics
 * routers it depends on for sessions) over HTTP against an in-memory
 * Postgres (pg-mem). No live DB, no network, no real data.
 *
 * Covers: branding GET/PATCH round-trip (name required, tagline max
 * 120 chars, accent colour must be #rrggbb, merge keeps omitted
 * fields, null clears tagline/accent); logo upload accept (small valid
 * PNG + small valid JPEG) and reject (wrong type, oversize >500KB,
 * bad magic bytes, prefix/magic mismatch, missing/empty); logo delete
 * clears it; clinic scoping (clinic B cannot read or change clinic
 * A's branding, logo included); viewer accounts are read-only;
 * unauthenticated requests are rejected; missing clinic is 404; every
 * mutation is audit-logged (entity 'branding'); the branding helper
 * (src/branding.js) maps rows and returns the exact powered-by line.
 *
 * NOTE: src/app.js wiring is the coordinator's job (this workstream may
 * not touch it), so the router is mounted here on a small test Express
 * app at the same path the coordinator will use:
 *   /api/clinics/:clinicId/branding  ->  src/routes/branding.js
 * Once the coordinator wires it into src/app.js, the same checks should
 * also pass against the full app.
 *
 * Run with: node test/pass7-branding.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass7-only';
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

  // Migration 012 added the branding columns.
  const cols = await memPool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'clinics' AND column_name IN ('logo_data', 'tagline', 'accent_color')"
  );
  check('migration 012 added logo_data, tagline, accent_color', cols.rows.length === 3);

  // Test app: same mount paths as src/app.js will use (coordinator wires
  // the real one); same error handler (ApiError -> status + plain message,
  // constraint failures -> plain language, never raw SQL).
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/public', require('../src/routes/public'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use('/api/clinics/:clinicId/branding', require('../src/routes/branding'));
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

  // --- branding helper (unit) ------------------------------------------
  const { brandingFor, poweredByLine } = require('../src/branding');
  check('poweredByLine is the exact credit string', poweredByLine() === 'Powered by Zenvy Digitals');
  const helperFull = brandingFor({ name: 'Acme ABA', tagline: 'Care first', accent_color: '#1a73e8', logo_data: 'data:image/png;base64,AAA' });
  check('brandingFor maps snake_case to the public shape',
    helperFull.name === 'Acme ABA' && helperFull.tagline === 'Care first'
    && helperFull.accentColor === '#1a73e8' && helperFull.hasLogo === true
    && helperFull.logoDataUrl === 'data:image/png;base64,AAA');
  const helperEmpty = brandingFor({ name: 'Plain Clinic', tagline: null, accent_color: null, logo_data: null });
  check('brandingFor with nothing set: nulls + hasLogo false',
    helperEmpty.tagline === null && helperEmpty.accentColor === null
    && helperEmpty.hasLogo === false && helperEmpty.logoDataUrl === null);
  check('brandingFor(null) is a safe empty shape',
    brandingFor(null).name === '' && brandingFor(null).hasLogo === false);

  // --- test images ------------------------------------------------------
  // Real 1x1 transparent PNG (magic bytes 89 50 4E 47).
  const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  // Minimal valid JPEG (magic bytes FF D8 FF).
  const JPEG_MIN = `data:image/jpeg;base64,${Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00,
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
  ]).toString('base64')}`;
  // Valid GIF bytes under a GIF prefix — wrong type for this endpoint.
  const GIF_URL = `data:image/gif;base64,${Buffer.from('GIF89a').toString('base64')}`;
  // PNG prefix but plain-text bytes — bad magic.
  const BAD_MAGIC_PNG = `data:image/png;base64,${Buffer.from('this is not a png').toString('base64')}`;
  // PNG prefix but JPEG bytes — prefix/magic mismatch.
  const MISMATCH_PNG = `data:image/png;base64,${Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00,
  ]).toString('base64')}`;
  // Valid PNG header, then padding to 500KB + 1 byte decoded — oversize.
  const oversizeBuf = Buffer.alloc(500 * 1024 + 1);
  oversizeBuf[0] = 0x89; oversizeBuf[1] = 0x50; oversizeBuf[2] = 0x4e; oversizeBuf[3] = 0x47;
  const OVERSIZE_PNG = `data:image/png;base64,${oversizeBuf.toString('base64')}`;

  // --- setup: owner + clinic A, clinic B (paid signup), viewer in clinic A ----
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
  // Pass 8: a signup no longer signs the user in — mark it
  // verified directly in the test DB (verify-code flow is covered by
  // pass8-auth) and sign in.
  await memPool.query("UPDATE users SET email_verified = TRUE WHERE email = 'trial@clinicb.com'");
  r = await req('POST', '/api/auth/login', { email: 'trial@clinicb.com', password: 'Zenvy!2026-Secure' });
  check('clinic B user signs in after verification', r.status === 200 && !!r.setCookie);
  const trialCookie = r.setCookie;

  r = await req('POST', '/api/auth/register',
    { name: 'Vera Viewer', email: 'viewer@clinica.com', password: 'password123', role: 'viewer', clinic_id: clinicA },
    ownerCookie);
  check('owner creates a viewer in clinic A', r.status === 201 && r.json.user.role === 'viewer');
  r = await req('POST', '/api/auth/login', { email: 'viewer@clinica.com', password: 'password123' });
  check('viewer can log in', r.status === 200 && !!r.setCookie);
  const viewerCookie = r.setCookie;

  // --- auth + 404 guards ------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/branding`);
  check('unauthenticated branding read rejected (401)', r.status === 401);
  r = await req('GET', '/api/clinics/99999/branding', undefined, ownerCookie);
  check('missing clinic is 404', r.status === 404);

  // --- GET: defaults ----------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('GET returns the branding shape with clinic defaults',
    r.status === 200 && r.json.branding.name === 'Clinic A'
    && r.json.branding.tagline === null && r.json.branding.accentColor === null
    && r.json.branding.hasLogo === false && r.json.branding.logoDataUrl === null);

  // --- PATCH validation -------------------------------------------------
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`, { tagline: 'no name' }, ownerCookie);
  check('PATCH without a name rejected (400)', r.status === 400 && /name/i.test(r.json.error || ''));
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`, { name: '   ' }, ownerCookie);
  check('PATCH with a blank name rejected (400)', r.status === 400);
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`, { name: 'Clinic A', tagline: 'x'.repeat(121) }, ownerCookie);
  check('tagline over 120 chars rejected (400)', r.status === 400 && /120/.test(r.json.error || ''));
  for (const bad of ['red', '#12345', '#GGGGGG', '#1234567', '1a73e8']) {
    r = await req('PATCH', `/api/clinics/${clinicA}/branding`, { name: 'Clinic A', accentColor: bad }, ownerCookie);
    check(`accent colour "${bad}" rejected (400)`, r.status === 400 && /hex|colour/i.test(r.json.error || ''));
  }

  // --- PATCH round-trip -------------------------------------------------
  const tagline120 = 't'.repeat(120);
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`,
    { name: 'Clinic A — Bright Minds', tagline: tagline120, accentColor: '#1a73e8' }, ownerCookie);
  check('PATCH with a 120-char tagline + valid hex passes',
    r.status === 200 && r.json.branding.name === 'Clinic A — Bright Minds'
    && r.json.branding.tagline === tagline120 && r.json.branding.accentColor === '#1a73e8');
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('GET after PATCH shows the saved branding',
    r.json.branding.name === 'Clinic A — Bright Minds' && r.json.branding.tagline === tagline120);
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`, { name: 'Clinic A — Renamed' }, ownerCookie);
  check('PATCH with name only merges — tagline and accent kept',
    r.status === 200 && r.json.branding.name === 'Clinic A — Renamed'
    && r.json.branding.tagline === tagline120 && r.json.branding.accentColor === '#1a73e8');
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`,
    { name: 'Clinic A — Renamed', tagline: null, accentColor: null }, ownerCookie);
  check('PATCH with null tagline/accent clears them',
    r.status === 200 && r.json.branding.tagline === null && r.json.branding.accentColor === null
    && r.json.branding.name === 'Clinic A — Renamed');
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`,
    { name: 'Clinic A — Renamed', accentColor: '#1A73E8' }, ownerCookie);
  check('uppercase hex accent passes', r.status === 200 && r.json.branding.accentColor === '#1A73E8');

  // --- logo upload: accept ----------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/branding/logo`, { logoDataUrl: PNG_1X1 }, ownerCookie);
  check('small valid PNG logo accepted',
    r.status === 200 && r.json.branding.hasLogo === true && r.json.branding.logoDataUrl === PNG_1X1);
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('GET shows the stored PNG logo', r.json.branding.hasLogo === true && r.json.branding.logoDataUrl === PNG_1X1);
  r = await req('POST', `/api/clinics/${clinicA}/branding/logo`, { logoDataUrl: JPEG_MIN }, ownerCookie);
  check('small valid JPEG logo accepted (replaces PNG)',
    r.status === 200 && r.json.branding.hasLogo === true && r.json.branding.logoDataUrl === JPEG_MIN);

  // --- logo upload: reject ----------------------------------------------
  const rejects = [
    ['GIF data URL (wrong type)', { logoDataUrl: GIF_URL }],
    ['text data URL (wrong type)', { logoDataUrl: 'data:text/plain;base64,aGVsbG8=' }],
    ['PNG prefix, bad magic bytes', { logoDataUrl: BAD_MAGIC_PNG }],
    ['PNG prefix, JPEG magic bytes', { logoDataUrl: MISMATCH_PNG }],
    ['oversize logo (>500KB decoded)', { logoDataUrl: OVERSIZE_PNG }],
    ['missing logoDataUrl', {}],
    ['empty logoDataUrl', { logoDataUrl: '' }],
    ['non-string logoDataUrl', { logoDataUrl: 123 }],
  ];
  for (const [label, body] of rejects) {
    r = await req('POST', `/api/clinics/${clinicA}/branding/logo`, body, ownerCookie);
    check(`logo rejected: ${label} (400)`, r.status === 400 && typeof r.json.error === 'string' && r.json.error.length > 0);
  }
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('rejected uploads did not change the stored JPEG logo',
    r.json.branding.hasLogo === true && r.json.branding.logoDataUrl === JPEG_MIN);

  // --- clinic scoping: clinic B cannot touch clinic A ------------------
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, trialCookie);
  check('clinic B cannot read clinic A branding (403)', r.status === 403);
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`, { name: 'Sneaky' }, trialCookie);
  check('clinic B cannot change clinic A branding (403)', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/branding/logo`, { logoDataUrl: PNG_1X1 }, trialCookie);
  check('clinic B cannot upload a logo to clinic A (403)', r.status === 403);
  r = await req('DELETE', `/api/clinics/${clinicA}/branding/logo`, undefined, trialCookie);
  check('clinic B cannot delete clinic A logo (403)', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicB}/branding`, undefined, trialCookie);
  check('clinic B sees its own (default) branding',
    r.status === 200 && r.json.branding.name === 'Clinic B' && r.json.branding.hasLogo === false);
  r = await req('PATCH', `/api/clinics/${clinicB}/branding`,
    { name: 'Clinic B — Own Brand', tagline: 'Bee kind', accentColor: '#c9a227' }, trialCookie);
  check('clinic B can brand its own clinic', r.status === 200 && r.json.branding.name === 'Clinic B — Own Brand');
  r = await req('POST', `/api/clinics/${clinicB}/branding/logo`, { logoDataUrl: PNG_1X1 }, trialCookie);
  check('clinic B can upload its own logo', r.status === 200 && r.json.branding.logoDataUrl === PNG_1X1);
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('clinic B changes did not leak into clinic A',
    r.json.branding.name === 'Clinic A — Renamed' && r.json.branding.logoDataUrl === JPEG_MIN);

  // --- viewer: read-only -------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, viewerCookie);
  check('viewer CAN read the branding', r.status === 200 && r.json.branding.name === 'Clinic A — Renamed');
  r = await req('PATCH', `/api/clinics/${clinicA}/branding`, { name: 'Nope' }, viewerCookie);
  check('viewer cannot change branding (403)', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/branding/logo`, { logoDataUrl: PNG_1X1 }, viewerCookie);
  check('viewer cannot upload a logo (403)', r.status === 403);
  r = await req('DELETE', `/api/clinics/${clinicA}/branding/logo`, undefined, viewerCookie);
  check('viewer cannot delete the logo (403)', r.status === 403);

  // --- logo delete -------------------------------------------------------
  r = await req('DELETE', `/api/clinics/${clinicA}/branding/logo`, undefined, ownerCookie);
  check('logo delete answers ok', r.status === 200 && r.json.deleted === true);
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('logo delete clears it', r.json.branding.hasLogo === false && r.json.branding.logoDataUrl === null);
  r = await req('DELETE', `/api/clinics/${clinicA}/branding/logo`, undefined, ownerCookie);
  check('deleting when no logo is stored still answers ok', r.status === 200 && r.json.deleted === true);

  // --- audit log ----------------------------------------------------------
  check('branding updates audit-logged (5 updates)', (await auditCount('update')) === 5);
  check('logo uploads audit-logged (3 uploads)', (await auditCount('logo-upload')) === 3);
  check('logo deletes audit-logged (2 deletes)', (await auditCount('logo-delete')) === 2);

  server.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
