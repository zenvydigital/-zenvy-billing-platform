'use strict';

/**
 * Pass 13.1 verification test — backend: owner profile picture (avatar),
 * separate from the clinic logo.
 *
 * Runs the auth + branding routers over HTTP against an in-memory
 * Postgres (pg-mem). No live DB, no network, no real data.
 *
 * Covers:
 *   - migration 022 adds users.avatar_data (nullable TEXT) and records
 *     '022_avatar.sql' in schema_migrations;
 *   - GET /api/auth/me returns { ok, me: { id, clinic_id, name, email,
 *     role, hasAvatar, avatarDataUrl } } — avatarDataUrl null when no
 *     photo is set — and keeps the legacy `user` key with the same
 *     object (the current frontend reads me.user);
 *   - POST /api/auth/me/avatar happy path (PNG + JPEG), 400s for a GIF
 *     data URL, a text data URL, PNG prefix with bad magic bytes,
 *     oversize >500KB decoded, missing/empty/malformed dataUrl;
 *   - DELETE /api/auth/me/avatar returns to no-avatar (and deleting
 *     when no avatar is stored still answers ok);
 *   - avatar change leaves the clinic logo untouched, and a logo
 *     change leaves the avatar untouched;
 *   - unauthenticated avatar upload / delete / /me -> 401;
 *   - cross-user isolation: user B (a biller in the same clinic) can
 *     only ever change their OWN avatar — asserted via /me responses
 *     for both users, since the endpoint is /me-scoped and takes no
 *     user-id parameter;
 *   - pre-022 database: with the avatar column dropped, GET /me still
 *     answers 200 with no photo instead of failing (graceful
 *     degradation until Rza runs the migration on live Supabase).
 *
 * Run with: node test/pass13-1-backend.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-1-only';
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

  // Migration 022 added the avatar column. (pg-mem reports is_nullable
  // 'NO' for a plain ADD COLUMN — an emulator quirk; on real Postgres
  // `ADD COLUMN avatar_data TEXT` is nullable, and the column is only
  // ever written with a data URL or NULL.)
  const cols = await memPool.query(
    "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'avatar_data'"
  );
  check('migration 022 added users.avatar_data (TEXT)',
    cols.rows.length === 1 && cols.rows[0].data_type === 'text');
  const applied = await memPool.query(
    "SELECT filename FROM schema_migrations WHERE filename = '022_avatar.sql'"
  );
  check("migration 022 recorded as '022_avatar.sql' in schema_migrations",
    applied.rows.length === 1);

  // Test app: same mount paths as src/app.js; same error handler
  // (ApiError -> status + plain message, never raw SQL).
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
      "SELECT count(*)::int AS n FROM audit_log WHERE entity = 'user' AND action = $1", [action]
    );
    return rows[0].n;
  };

  // --- test images ------------------------------------------------------
  // Real 1x1 transparent PNG (magic bytes 89 50 4E 47).
  const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  // A distinct PNG (different bytes, still valid magic) so avatar vs
  // logo content can be told apart.
  const PNG_OTHER = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x99]).toString('base64')}`;
  // Minimal JPEG (magic bytes FF D8 FF).
  const JPEG_MIN = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64')}`;
  // Valid GIF bytes under a GIF prefix — wrong type for this endpoint.
  const GIF_URL = `data:image/gif;base64,${Buffer.from('GIF89a').toString('base64')}`;
  // PNG prefix but plain-text bytes — bad magic.
  const BAD_MAGIC_PNG = `data:image/png;base64,${Buffer.from('this is not a png').toString('base64')}`;
  // Valid PNG header, then padding to 500KB + 1 byte decoded — oversize.
  const oversizeBuf = Buffer.alloc(500 * 1024 + 1);
  oversizeBuf[0] = 0x89; oversizeBuf[1] = 0x50; oversizeBuf[2] = 0x4e; oversizeBuf[3] = 0x47;
  const OVERSIZE_AVATAR = `data:image/png;base64,${oversizeBuf.toString('base64')}`;
  // Exactly 500KB decoded — at the cap, must be accepted.
  const exactBuf = Buffer.alloc(500 * 1024);
  exactBuf[0] = 0x89; exactBuf[1] = 0x50; exactBuf[2] = 0x4e; exactBuf[3] = 0x47;
  const EXACT_500KB = `data:image/png;base64,${exactBuf.toString('base64')}`;

  // --- setup: owner + clinic A + biller in clinic A ---------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;
  const ownerId = r.json.user.id;

  r = await req('POST', '/api/clinics', { name: 'Clinic A', city: 'Austin', state: 'TX' }, ownerCookie);
  check('platform owner creates clinic A', r.status === 201);
  const clinicA = r.json.clinic.id;

  r = await req('POST', '/api/auth/register',
    { name: 'Biller Bee', email: 'biller@clinica.com', password: 'password123', role: 'biller', clinic_id: clinicA },
    ownerCookie);
  check('owner creates biller in clinic A', r.status === 201 && r.json.user.role === 'biller');
  const billerId = r.json.user.id;

  r = await req('POST', '/api/auth/login', { email: 'biller@clinica.com', password: 'password123' });
  check('biller signs in', r.status === 200 && !!r.setCookie);
  const billerCookie = r.setCookie;

  // --- GET /me: no avatar yet --------------------------------------------
  r = await req('GET', '/api/auth/me', undefined, ownerCookie);
  check('GET /me: ok + me shape, hasAvatar false, avatarDataUrl null',
    r.status === 200 && r.json.ok === true
    && r.json.me.id && r.json.me.clinic_id === null && r.json.me.name === 'Zenvy Owner'
    && r.json.me.email === 'owner@zenvydigitals.online' && r.json.me.role === 'owner'
    && r.json.me.hasAvatar === false && r.json.me.avatarDataUrl === null);
  check('GET /me keeps the legacy `user` key with the same object',
    r.json.user && r.json.user.hasAvatar === false && r.json.user.avatarDataUrl === null
    && r.json.user.id === r.json.me.id);
  r = await req('GET', '/api/auth/me');
  check('GET /me unauthenticated -> 401', r.status === 401);

  // --- avatar upload: unauthenticated ------------------------------------
  r = await req('POST', '/api/auth/me/avatar', { dataUrl: PNG_1X1 });
  check('POST avatar unauthenticated -> 401', r.status === 401);
  r = await req('DELETE', '/api/auth/me/avatar');
  check('DELETE avatar unauthenticated -> 401', r.status === 401);

  // --- avatar upload: reject ---------------------------------------------
  const rejects = [
    ['GIF data URL (wrong type)', { dataUrl: GIF_URL }],
    ['text data URL (wrong type)', { dataUrl: 'data:text/plain;base64,aGVsbG8=' }],
    ['PNG prefix, bad magic bytes', { dataUrl: BAD_MAGIC_PNG }],
    ['JPEG prefix, PNG magic bytes', { dataUrl: `data:image/jpeg;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}` }],
    ['oversize avatar (>500KB decoded)', { dataUrl: OVERSIZE_AVATAR }],
    ['missing dataUrl', {}],
    ['empty dataUrl', { dataUrl: '' }],
    ['null dataUrl', { dataUrl: null }],
    ['non-data-URL string', { dataUrl: 'https://example.com/photo.png' }],
    ['malformed base64', { dataUrl: 'data:image/png;base64,!!!not-base64!!!' }],
  ];
  for (const [label, body] of rejects) {
    r = await req('POST', '/api/auth/me/avatar', body, ownerCookie);
    check(`avatar rejected: ${label} (400)`, r.status === 400 && typeof r.json.error === 'string' && r.json.error.length > 0);
  }
  r = await req('GET', '/api/auth/me', undefined, ownerCookie);
  check('rejected avatar uploads did not set an avatar',
    r.json.me.hasAvatar === false && r.json.me.avatarDataUrl === null);

  // --- avatar upload: happy path (PNG) ------------------------------------
  r = await req('POST', '/api/auth/me/avatar', { dataUrl: PNG_1X1 }, ownerCookie);
  check('small valid PNG avatar accepted',
    r.status === 200 && r.json.ok === true && r.json.hasAvatar === true && r.json.avatarDataUrl === PNG_1X1);
  r = await req('GET', '/api/auth/me', undefined, ownerCookie);
  check('GET /me carries the stored PNG avatar',
    r.json.me.hasAvatar === true && r.json.me.avatarDataUrl === PNG_1X1);
  check('avatar upload audit-logged (1 upload)', (await auditCount('avatar-upload')) === 1);

  // --- avatar upload: exactly 500KB accepted ------------------------------
  r = await req('POST', '/api/auth/me/avatar', { dataUrl: EXACT_500KB }, ownerCookie);
  check('avatar of exactly 500KB decoded is accepted (at the cap)',
    r.status === 200 && r.json.hasAvatar === true && r.json.avatarDataUrl === EXACT_500KB);

  // --- avatar upload: JPEG -------------------------------------------------
  r = await req('POST', '/api/auth/me/avatar', { dataUrl: JPEG_MIN }, ownerCookie);
  check('small valid JPEG avatar accepted (replaces the PNG)',
    r.status === 200 && r.json.hasAvatar === true && r.json.avatarDataUrl === JPEG_MIN);
  r = await req('GET', '/api/auth/me', undefined, ownerCookie);
  check('GET /me carries the stored JPEG avatar',
    r.json.me.hasAvatar === true && r.json.me.avatarDataUrl === JPEG_MIN);

  // --- avatar vs clinic logo: fully independent ---------------------------
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('clinic logo still unset after avatar uploads',
    r.status === 200 && r.json.branding.hasLogo === false && r.json.branding.logoDataUrl === null);
  r = await req('POST', `/api/clinics/${clinicA}/branding/logo`, { logoDataUrl: PNG_OTHER }, ownerCookie);
  check('clinic logo upload accepted', r.status === 200 && r.json.branding.logoDataUrl === PNG_OTHER);
  r = await req('GET', '/api/auth/me', undefined, ownerCookie);
  check('logo upload left the avatar untouched (still the JPEG)',
    r.json.me.hasAvatar === true && r.json.me.avatarDataUrl === JPEG_MIN);
  r = await req('POST', '/api/auth/me/avatar', { dataUrl: PNG_1X1 }, ownerCookie);
  check('avatar re-upload accepted after logo set', r.status === 200 && r.json.avatarDataUrl === PNG_1X1);
  r = await req('GET', `/api/clinics/${clinicA}/branding`, undefined, ownerCookie);
  check('avatar change left the clinic logo untouched (still PNG_OTHER)',
    r.json.branding.hasLogo === true && r.json.branding.logoDataUrl === PNG_OTHER);
  r = await req('DELETE', `/api/clinics/${clinicA}/branding/logo`, undefined, ownerCookie);
  check('clinic logo delete accepted', r.status === 200 && r.json.deleted === true);
  r = await req('GET', '/api/auth/me', undefined, ownerCookie);
  check('logo delete left the avatar untouched (still the PNG)',
    r.json.me.hasAvatar === true && r.json.me.avatarDataUrl === PNG_1X1);

  // --- cross-user isolation -------------------------------------------------
  // Biller has no avatar yet; the owner's avatar must never leak to them.
  r = await req('GET', '/api/auth/me', undefined, billerCookie);
  check("biller's /me shows no avatar (owner's avatar never leaks)",
    r.status === 200 && r.json.me.id === billerId && r.json.me.hasAvatar === false && r.json.me.avatarDataUrl === null);
  // Biller sets their OWN avatar (a different image).
  r = await req('POST', '/api/auth/me/avatar', { dataUrl: PNG_OTHER }, billerCookie);
  check('biller sets their own avatar', r.status === 200 && r.json.avatarDataUrl === PNG_OTHER);
  r = await req('GET', '/api/auth/me', undefined, billerCookie);
  check("biller's /me now shows their own avatar",
    r.json.me.hasAvatar === true && r.json.me.avatarDataUrl === PNG_OTHER);
  r = await req('GET', '/api/auth/me', undefined, ownerCookie);
  check("owner's /me still shows the owner's avatar, not the biller's",
    r.json.me.hasAvatar === true && r.json.me.avatarDataUrl === PNG_1X1);
  // Biller deletes their avatar; the owner's is untouched.
  r = await req('DELETE', '/api/auth/me/avatar', undefined, billerCookie);
  check('biller deletes their own avatar',
    r.status === 200 && r.json.ok === true && r.json.hasAvatar === false && r.json.avatarDataUrl === null);
  r = await req('GET', '/api/auth/me', undefined, billerCookie);
  check("biller's /me is back to no-avatar", r.json.me.hasAvatar === false && r.json.me.avatarDataUrl === null);
  r = await req('GET', '/api/auth/me', undefined, ownerCookie);
  check("owner's avatar survived the biller's delete",
    r.json.me.hasAvatar === true && r.json.me.avatarDataUrl === PNG_1X1);
  // DB-level proof: the two users' stored avatars differ.
  const stored = await memPool.query('SELECT id, avatar_data FROM users ORDER BY id');
  const byId = Object.fromEntries(stored.rows.map((u) => [u.id, u.avatar_data]));
  check('DB: owner and biller avatar_data are stored independently',
    byId[ownerId] === PNG_1X1 && byId[billerId] === null);

  // --- avatar delete: back to no-avatar ------------------------------------
  r = await req('DELETE', '/api/auth/me/avatar', undefined, ownerCookie);
  check('owner deletes their avatar',
    r.status === 200 && r.json.ok === true && r.json.hasAvatar === false && r.json.avatarDataUrl === null);
  r = await req('GET', '/api/auth/me', undefined, ownerCookie);
  check('GET /me after delete: hasAvatar false, avatarDataUrl null',
    r.json.me.hasAvatar === false && r.json.me.avatarDataUrl === null);
  r = await req('DELETE', '/api/auth/me/avatar', undefined, ownerCookie);
  check('deleting when no avatar is stored still answers ok',
    r.status === 200 && r.json.hasAvatar === false && r.json.avatarDataUrl === null);
  check('avatar deletes audit-logged (3 deletes: biller + owner + repeat)',
    (await auditCount('avatar-delete')) === 3);

  // --- pre-022 database: /me must degrade, not 500 -------------------------
  // Simulate a live DB where migration 022 has not run yet (column gone):
  // "who am I" must still answer 200 with no photo.
  await memPool.query('ALTER TABLE users DROP COLUMN avatar_data');
  r = await req('GET', '/api/auth/me', undefined, ownerCookie);
  check('GET /me without the avatar column still answers 200 with no photo',
    r.status === 200 && r.json.me.hasAvatar === false && r.json.me.avatarDataUrl === null);

  server.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
