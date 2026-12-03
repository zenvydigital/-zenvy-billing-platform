'use strict';

/**
 * Pass 12 verification test — PWA mobile app + push notifications
 * (catalog #54).
 *
 * Runs the push router in its own minimal Express app over HTTP
 * against an in-memory Postgres (pg-mem). No live DB, no network,
 * no real keys, no real push service. The route is mounted here
 * directly — this test does NOT rely on src/app.js mounting it
 * (the coordinator wires that mount separately).
 *
 * Covers:
 *   - manifest parses as JSON with the required fields (name,
 *     short_name, start_url, display standalone, theme +
 *     background #ffffff — Google Day) and both icons exist at the
 *     right pixel sizes (192x192, 512x512).
 *   - sw.js exists, caches the app shell, and has a push handler
 *     (showNotification) + notificationclick handler.
 *   - pwa.js registers the service worker, subscribes via the
 *     VAPID key, and polls the agent watch list for in-app alerts.
 *   - GET /vapid-key returns configured:false when no VAPID keys
 *     are set, and returns the public key when one is set (never
 *     invents a key).
 *   - subscription upsert (same endpoint twice = one row, keys
 *     updated), list, delete (404 on a second delete); invalid
 *     bodies are 400; unauthenticated is 401.
 *   - clinic scoping: a clinic-B user gets 403 on clinic A's
 *     push routes; clinic B's list never shows clinic A's devices.
 *   - subscription gate: an unsubscribed clinic gets 402.
 *   - send-test is 409 while VAPID is unset (honest, no fake push)
 *     and owner-only (biller gets 403).
 *   - sendPushToClinic() with no keys returns configured:false
 *     and sends nothing, without throwing.
 *   - regression: requiring the push router (and the full app) must
 *     NOT load web-push at startup — web-push v4 is ESM-only and a
 *     top-level require() crashes the server on runtimes without
 *     require(esm) (Vercel Node 26: ERR_REQUIRE_ESM, preview down).
 *   - audit rows are written for subscribe + unsubscribe.
 *
 * Run with: node test/pass12-pwa.test.js
 */

process.env.JWT_SECRET = 'test-jwt-secret-for-pass12-pwa';
process.env.NODE_ENV = 'test';
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { newDb } = require('pg-mem');

const realFetch = global.fetch;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

/** PNG width/height from the IHDR chunk (no image library needed). */
function pngSize(file) {
  const buf = fs.readFileSync(file);
  assert.equal(buf.slice(1, 4).toString(), 'PNG', `${file} is a PNG`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function main() {
  // --- static PWA files (no server needed) ---------------------------
  const manifestPath = path.join(__dirname, '..', 'public', 'manifest.webmanifest');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  check('manifest parses as JSON', typeof manifest === 'object');
  check('manifest name is "Zenvy Billing Platform"', manifest.name === 'Zenvy Billing Platform');
  check('manifest short_name is "Zenvy"', manifest.short_name === 'Zenvy');
  check('manifest start_url is "/"', manifest.start_url === '/');
  check('manifest display is standalone', manifest.display === 'standalone');
  check('manifest theme + background are white #ffffff (Google Day)',
    manifest.theme_color === '#ffffff' && manifest.background_color === '#ffffff');
  check('manifest lists a 192x192 and a 512x512 PNG icon',
    Array.isArray(manifest.icons)
    && manifest.icons.some((i) => i.sizes === '192x192' && i.src === '/icon-192.png')
    && manifest.icons.some((i) => i.sizes === '512x512' && i.src === '/icon-512.png'));
  const icon192 = pngSize(path.join(__dirname, '..', 'public', 'icon-192.png'));
  const icon512 = pngSize(path.join(__dirname, '..', 'public', 'icon-512.png'));
  check('icon-192.png is really 192x192', icon192.width === 192 && icon192.height === 192);
  check('icon-512.png is really 512x512', icon512.width === 512 && icon512.height === 512);

  const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  check('sw.js exists and caches the app shell on install',
    sw.includes("addEventListener('install'") && sw.includes('/app.js') && sw.includes('/style.css') && sw.includes('/logo.png'));
  check('sw.js handles fetch with a network-first /api path', sw.includes('/api/') && sw.includes("addEventListener('fetch'"));
  check('sw.js has a push handler that shows a notification',
    sw.includes("addEventListener('push'") && sw.includes('showNotification'));
  check('sw.js has a notificationclick handler that opens the app',
    sw.includes("addEventListener('notificationclick'") && sw.includes('openWindow'));
  check('sw.js has an offline fallback', /offline/i.test(sw));

  const pwa = fs.readFileSync(path.join(__dirname, '..', 'public', 'pwa.js'), 'utf8');
  check('pwa.js registers the service worker', pwa.includes("serviceWorker.register('/sw.js')"));
  check('pwa.js fetches the VAPID key and subscribes via pushManager',
    pwa.includes('/push/vapid-key') && pwa.includes('pushManager.subscribe'));
  check('pwa.js polls the agent watch list for in-app alerts',
    pwa.includes('/agent/watch') && pwa.includes('setInterval'));
  check('pwa.js only registers on https/localhost', pwa.includes("https:") && pwa.includes('localhost'));

  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  check('index.html links the manifest', indexHtml.includes('rel="manifest"') && indexHtml.includes('/manifest.webmanifest'));
  check('index.html loads pwa.js after app.js',
    indexHtml.indexOf('/app.js') !== -1 && indexHtml.indexOf('/pwa.js') > indexHtml.indexOf('/app.js'));
  check('index.html theme-color is white #ffffff (Google Day)', indexHtml.includes('name="theme-color" content="#ffffff"'));

  // --- in-memory DB + minimal app (push router mounted here) ---------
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

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use('/api/clinics/:clinicId/push', require('../src/routes/push'));
  app.use((err, req, res, next) => {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    console.error(err);
    return res.status(500).json({ ok: false, error: 'Something went wrong.' });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  let cookie = '';
  async function req(method, path, body, useCookie) {
    const headers = { 'Content-Type': 'application/json' };
    const c = useCookie !== undefined ? useCookie : cookie;
    if (c) headers.Cookie = c;
    const r = await realFetch(base + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;

  // --- bootstrap ------------------------------------------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
  check('owner login works', r.status === 200 && !!cookie);
  const ownerCookie = cookie;

  r = await req('POST', '/api/clinics', { name: 'PWA Clinic A', city: 'Columbus', state: 'OH' }, ownerCookie);
  check('clinic A created', r.status === 201);
  const clinicA = r.json.clinic.id;
  r = await req('POST', '/api/clinics', { name: 'PWA Clinic B', city: 'Austin', state: 'TX' }, ownerCookie);
  check('clinic B created', r.status === 201);
  const clinicB = r.json.clinic.id;
  await memPool.query("UPDATE clinics SET subscription_status = 'active' WHERE id IN ($1, $2)", [clinicA, clinicB]);
  r = await req('POST', '/api/clinics', { name: 'PWA Clinic D (unsubscribed)', city: 'Miami', state: 'FL' }, ownerCookie);
  check('clinic D created (status none)', r.status === 201);
  const clinicD = r.json.clinic.id;

  const hash = await bcrypt.hash('password123', 10);
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic B Owner', 'b-owner@example.com', $2, 'owner', TRUE)",
    [clinicB, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic A Biller', 'a-biller@example.com', $2, 'biller', TRUE)",
    [clinicA, hash]
  );
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic D Owner', 'd-owner@example.com', $2, 'owner', TRUE)",
    [clinicD, hash]
  );
  r = await req('POST', '/api/auth/login', { email: 'b-owner@example.com', password: 'password123' });
  check('clinic B owner login works', r.status === 200 && !!r.setCookie);
  const bCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'a-biller@example.com', password: 'password123' });
  check('clinic A biller login works', r.status === 200 && !!r.setCookie);
  const aBillerCookie = r.setCookie;
  r = await req('POST', '/api/auth/login', { email: 'd-owner@example.com', password: 'password123' });
  check('clinic D owner login works', r.status === 200 && !!r.setCookie);
  const dCookie = r.setCookie;

  const endpointA = 'https://fcm.googleapis.com/fcm/send/test-endpoint-clinic-a-device-1';
  const endpointB = 'https://fcm.googleapis.com/fcm/send/test-endpoint-clinic-b-device-1';
  const keysA = { p256dh: 'test-p256dh-a', auth: 'test-auth-a' };
  const keysA2 = { p256dh: 'test-p256dh-a-rotated', auth: 'test-auth-a2' };

  // --- vapid-key: honest when unset ------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/push/vapid-key`, undefined, ownerCookie);
  check('vapid-key returns configured:false when no keys are set',
    r.status === 200 && r.json.configured === false && !r.json.publicKey);
  process.env.VAPID_PUBLIC_KEY = 'test-vapid-public-key';
  process.env.VAPID_PRIVATE_KEY = 'test-vapid-private-key';
  r = await req('GET', `/api/clinics/${clinicA}/push/vapid-key`, undefined, ownerCookie);
  check('vapid-key returns the configured public key (never invents one)',
    r.status === 200 && r.json.configured === true && r.json.publicKey === 'test-vapid-public-key');
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;

  // --- auth + scoping ---------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/push/subscriptions`, undefined, '');
  check('subscriptions without a session is 401', r.status === 401);
  r = await req('GET', `/api/clinics/${clinicA}/push/subscriptions`, undefined, bCookie);
  check('clinic B user gets 403 on clinic A subscriptions', r.status === 403);
  r = await req('GET', `/api/clinics/${clinicD}/push/subscriptions`, undefined, dCookie);
  check('unsubscribed clinic D gets 402 on push routes', r.status === 402);

  // --- subscribe / upsert / list ----------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/push/subscriptions`, { endpoint: endpointA, keys: keysA }, ownerCookie);
  check('subscribe returns 201 with the subscription', r.status === 201 && r.json.ok === true && r.json.subscription.id);
  const subId = r.json.subscription.id;
  check('subscribe stores the keys', JSON.stringify(r.json.subscription.keys).includes('test-p256dh-a'));
  r = await req('POST', `/api/clinics/${clinicA}/push/subscriptions`, { endpoint: endpointA, keys: keysA2 }, ownerCookie);
  check('re-subscribing the same endpoint upserts (201, same row)',
    r.status === 201 && r.json.subscription.id === subId);
  check('upsert replaced the keys (no duplicate row)',
    JSON.stringify(r.json.subscription.keys).includes('test-p256dh-a-rotated')
    && (await q('SELECT count(*)::int AS n FROM push_subscriptions WHERE endpoint = $1', [endpointA]))[0].n === 1);
  r = await req('POST', `/api/clinics/${clinicB}/push/subscriptions`, { endpoint: endpointB, keys: { p256dh: 'b-key', auth: 'b-auth' } }, bCookie);
  check('clinic B can subscribe its own device', r.status === 201);
  r = await req('GET', `/api/clinics/${clinicA}/push/subscriptions`, undefined, ownerCookie);
  check('list A returns only clinic A devices (1 row)',
    r.status === 200 && r.json.subscriptions.length === 1 && r.json.subscriptions[0].endpoint === endpointA);
  r = await req('GET', `/api/clinics/${clinicB}/push/subscriptions`, undefined, bCookie);
  check('list B returns only clinic B devices (1 row, no clinic A endpoint)',
    r.status === 200 && r.json.subscriptions.length === 1 && r.json.subscriptions[0].endpoint === endpointB);

  // --- validation --------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicA}/push/subscriptions`, { endpoint: 'http://not-https.example/x', keys: keysA }, ownerCookie);
  check('non-https endpoint is 400', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicA}/push/subscriptions`, { endpoint: endpointA }, ownerCookie);
  check('missing keys is 400', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicA}/push/subscriptions`, { endpoint: endpointA, keys: { p256dh: 'x' } }, ownerCookie);
  check('keys without auth is 400', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicA}/push/subscriptions`, { endpoint: endpointA, keys: keysA }, bCookie);
  check('clinic B user gets 403 subscribing into clinic A', r.status === 403);

  // --- unsubscribe --------------------------------------------------------
  r = await req('DELETE', `/api/clinics/${clinicA}/push/subscriptions`, { endpoint: endpointA }, aBillerCookie);
  check('biller can unsubscribe their own clinic device', r.status === 200 && r.json.removed === 1);
  check('row is really gone',
    (await q('SELECT count(*)::int AS n FROM push_subscriptions WHERE endpoint = $1', [endpointA]))[0].n === 0);
  r = await req('DELETE', `/api/clinics/${clinicA}/push/subscriptions`, { endpoint: endpointA }, ownerCookie);
  check('deleting again is 404', r.status === 404);
  r = await req('DELETE', `/api/clinics/${clinicA}/push/subscriptions`, {}, ownerCookie);
  check('delete without an endpoint is 400', r.status === 400);
  r = await req('DELETE', `/api/clinics/${clinicB}/push/subscriptions`, { endpoint: endpointB }, ownerCookie);
  check('platform owner can unsubscribe a clinic B device (own-clinic rule is for scoped users)',
    r.status === 200);
  r = await req('GET', `/api/clinics/${clinicB}/push/subscriptions`, undefined, bCookie);
  check('clinic B list is empty after unsubscribe', r.status === 200 && r.json.subscriptions.length === 0);

  // --- send-test: honest while VAPID is unset, owner-only ---------------
  r = await req('POST', `/api/clinics/${clinicA}/push/send-test`, {}, aBillerCookie);
  check('send-test by a biller is 403 (owner only)', r.status === 403);
  r = await req('POST', `/api/clinics/${clinicA}/push/send-test`, {}, ownerCookie);
  check('send-test with no VAPID keys is 409 (no fake push)',
    r.status === 409 && /VAPID/i.test(r.json.error || ''));

  // --- sendPushToClinic helper never throws without keys ----------------
  const { sendPushToClinic } = require('../src/routes/push');
  const helperResult = await sendPushToClinic(memPool.query.bind(memPool), clinicA, { title: 't', body: 'b' });
  check('sendPushToClinic with no VAPID keys reports configured:false and sends nothing',
    helperResult.configured === false && helperResult.sent === 0 && helperResult.failed === 0);

  // --- regression: web-push v4 is ESM-only. A top-level require() of it
  //     crashes the whole server at startup on runtimes without
  //     require(esm) (Vercel Node 26: ERR_REQUIRE_ESM, every request
  //     500s — preview down 2 Dec 2026). It must load lazily, via
  //     dynamic import() inside the send paths only. --------------------
  check('requiring the push router does not load web-push at startup',
    !Object.keys(require.cache).some((k) => k.includes('web-push')));
  require('../src/app');
  check('requiring the full app does not load web-push at startup either',
    !Object.keys(require.cache).some((k) => k.includes('web-push')));

  // --- audit rows -----------------------------------------------------------
  const auditRows = await q(
    "SELECT action FROM audit_log WHERE clinic_id = $1 AND entity = 'push_subscription' ORDER BY id",
    [clinicA]
  );
  check('audit has subscribe rows', auditRows.some((a) => a.action === 'subscribe'));
  check('audit has an unsubscribe row', auditRows.some((a) => a.action === 'unsubscribe'));
  check('audit has no subscribe row for clinic B in clinic A log',
    !auditRows.some((a) => a.action === 'subscribe' && JSON.stringify(a).includes('clinic-b')));

  server.close();
  console.log(`\n[pass12] pwa: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
