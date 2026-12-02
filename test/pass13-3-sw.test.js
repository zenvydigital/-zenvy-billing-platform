'use strict';

/**
 * Pass 13.3 verification test — service worker stale-first-load fix
 * (Issue 6) + no-cache static headers.
 *
 * The live 13.2 re-test showed the first load after a deploy served
 * the OLD build: CACHE_NAME was 'zenvy-shell-v1' (never bumped) and
 * the shell fetch handler was CACHE-FIRST. This test runs the REAL
 * public/sw.js in a vm sandbox with stubbed caches/fetch/Response
 * and asserts the new strategy executes:
 *   - CACHE_NAME is 'zenvy-shell-v2' (not v1); install precaches
 *     into v2; activate deletes v1 (and any other old cache).
 *   - App code (/, /index.html, /app.js, /style.css, /agent.js,
 *     /pwa.js, /screens/*) is NETWORK-FIRST: fetch is called and
 *     its response returned even when the cache holds a stale entry;
 *     the cache is refreshed with the fresh response; offline the
 *     cached copy is the fallback.
 *   - /api/* is NETWORK-ONLY: responses are NEVER written to the
 *     cache; offline the request fails with the 503 offlineJson.
 *   - Static assets (logo, icons, manifest) stay cache-first.
 *   - public/pwa.js calls registration.update() after registering.
 *   - src/app.js serves *.html / app.js / agent.js / pwa.js / sw.js
 *     with Cache-Control: no-cache (live check against the real
 *     server), while /logo.png is NOT forced no-cache.
 *
 * Run with: node test/pass13-3-sw.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-3-sw';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;

const assert = require('node:assert/strict');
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
const swSrc = fs.readFileSync(path.join(root, 'public', 'sw.js'), 'utf8');
const pwaSrc = fs.readFileSync(path.join(root, 'public', 'pwa.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
const ORIGIN = 'https://zenvy.test';
const tick = () => new Promise((r) => setImmediate(r));

/* --- fake Response / Cache / caches ---------------------------------- */
class FakeResponse {
  constructor(body, init = {}) {
    this._body = typeof body === 'string' ? body : '';
    this.status = init.status || 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = init.headers || {};
  }
  clone() { return new FakeResponse(this._body, { status: this.status, headers: this.headers }); }
  async text() { return this._body; }
  async json() { return JSON.parse(this._body); }
}

function makeCaches() {
  const stores = new Map(); // name -> Map(url -> FakeResponse)
  const puts = []; // { cache, url } — every cache.put call, in order
  const storeFor = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  return {
    stores, puts,
    open: async (name) => {
      const store = storeFor(name);
      return {
        put: async (req, res) => { puts.push({ cache: name, url: String(req.url || req) }); store.set(String(req.url || req), res); },
        match: async (req) => store.get(String(req.url || req)) || undefined,
        addAll: async (urls) => { for (const u of urls) store.set(u, new FakeResponse(`shell:${u}`)); },
      };
    },
    match: async (req) => {
      for (const store of stores.values()) {
        const hit = store.get(String(req.url || req));
        if (hit) return hit;
      }
      return undefined;
    },
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
  };
}

/** Load sw.js in a vm with controllable fetch; returns the captured
 *  event listeners plus the stubs, so each test drives fetch events. */
function loadWorker({ online = true } = {}) {
  const listeners = {};
  const fetchCalls = [];
  let fetchMode = online ? 'online' : 'offline';
  const caches = makeCaches();
  const sandbox = {
    console,
    URL,
    Response: FakeResponse,
    caches,
    fetch: async (req) => {
      fetchCalls.push(String(req.url || req));
      if (fetchMode === 'offline') throw new Error('offline');
      return new FakeResponse(`fresh:${req.url || req}`, { status: 200 });
    },
    location: { origin: ORIGIN },
    self: null,
    setTimeout, clearTimeout,
  };
  sandbox.self = {
    location: { origin: ORIGIN },
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    skipWaiting: () => {},
    clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => {} },
    registration: { showNotification: async () => {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(swSrc, sandbox, { filename: 'sw.js' });
  const fireFetch = async (pathname) => {
    const event = {
      request: { url: ORIGIN + pathname, method: 'GET' },
      _promise: null,
      _waited: [],
      respondWith(p) { this._promise = p; },
      waitUntil(p) { this._waited.push(p); },
    };
    for (const fn of listeners.fetch || []) fn(event);
    if (!event._promise) return { responded: false };
    const res = await event._promise;
    await tick(); // let fire-and-forget cache.put land
    return { responded: true, res, body: await res.text() };
  };
  const fire = async (type, event) => {
    for (const fn of listeners[type] || []) fn(event);
    await Promise.all((event._waited || []).map((p) => p.catch(() => {})));
    await tick();
  };
  return {
    listeners, caches, fetchCalls,
    setOnline: (v) => { fetchMode = v ? 'online' : 'offline'; },
    fireFetch, fire,
    cacheStore: (name) => caches.stores.get(name),
  };
}

async function main() {
  /* --- source-level pins --------------------------------------------- */
  check('CACHE_NAME is zenvy-shell-v2', swSrc.includes("const CACHE_NAME = 'zenvy-shell-v2'"));
  check("CACHE_NAME is never assigned the v1 name (the header comment may mention it as history)",
    !swSrc.includes("CACHE_NAME = 'zenvy-shell-v1'") && (swSrc.match(/zenvy-shell-v1/g) || []).length <= 1);
  const apiBlock = swSrc.slice(swSrc.indexOf("startsWith('/api/')"), swSrc.indexOf('if (isAppCode'));
  check('sw.js: /api/ handler never calls cache.put or caches.match',
    apiBlock.length > 0 && !apiBlock.includes('cache.put') && !apiBlock.includes('caches.match'));
  check('sw.js: activate still deletes every cache except the current one',
    /keys\.filter\(\(k\) => k !== CACHE_NAME\)/.test(swSrc));
  check('pwa.js calls registration.update() after registering',
    /navigator\.serviceWorker\.register\('\/sw\.js'\)[\s\S]{0,400}reg\.update\(\)/.test(pwaSrc));
  check('src/app.js sets no-cache headers for html/app.js/agent.js via setHeaders',
    /setHeaders[\s\S]{0,500}endsWith\('\.html'\)/.test(appSrc)
    && /base === 'app\.js'/.test(appSrc) && /base === 'agent\.js'/.test(appSrc));

  /* --- install + activate -------------------------------------------- */
  {
    const w = loadWorker();
    await w.fire('install', { waitUntil(p) { this._waited = [p]; }, _waited: [] });
    check('install precaches the shell into zenvy-shell-v2',
      !!w.cacheStore('zenvy-shell-v2') && w.cacheStore('zenvy-shell-v2').has('/app.js'));
    // Seed an old v1 cache, then activate: v1 must be deleted, v2 kept.
    await w.caches.open('zenvy-shell-v1').then((c) => c.put({ url: ORIGIN + '/app.js' }, new FakeResponse('old-build')));
    await w.fire('activate', { waitUntil(p) { this._waited = [p]; }, _waited: [] });
    check('activate deletes the old zenvy-shell-v1 cache', !w.cacheStore('zenvy-shell-v1'));
    check('activate keeps zenvy-shell-v2', !!w.cacheStore('zenvy-shell-v2'));
  }

  /* --- app code: network-first ---------------------------------------- */
  for (const pathname of ['/app.js', '/style.css', '/agent.js', '/pwa.js', '/', '/index.html', '/screens/branding.js']) {
    const w = loadWorker({ online: true });
    // Stale entry already in the cache — the old build.
    const cache = await w.caches.open('zenvy-shell-v2');
    await cache.put({ url: ORIGIN + pathname }, new FakeResponse('stale-build'));
    const out = await w.fireFetch(pathname);
    check(`network-first ${pathname}: fetch is called even with a stale cache entry`,
      out.responded && w.fetchCalls.includes(ORIGIN + pathname));
    check(`network-first ${pathname}: the FRESH network response wins over the stale cache`,
      out.body === `fresh:${ORIGIN + pathname}`);
    const after = await w.caches.match({ url: ORIGIN + pathname });
    check(`network-first ${pathname}: cache is refreshed with the fresh response`,
      after && (await after.text()) === `fresh:${ORIGIN + pathname}`);
  }

  /* --- app code: offline falls back to cache, then offline page ------ */
  {
    const w = loadWorker({ online: false });
    const cache = await w.caches.open('zenvy-shell-v2');
    await cache.put({ url: ORIGIN + '/app.js' }, new FakeResponse('cached-build'));
    const cached = await w.fireFetch('/app.js');
    check('offline /app.js: cached copy is served when the network fails',
      cached.responded && cached.body === 'cached-build' && w.fetchCalls.includes(ORIGIN + '/app.js'));
    const missing = await w.fireFetch('/style.css');
    check('offline /style.css with nothing cached: offline page, not a throw',
      missing.responded && /You are offline/.test(missing.body));
  }

  /* --- /api/*: network-only, never cached ----------------------------- */
  {
    const w = loadWorker({ online: true });
    const out = await w.fireFetch('/api/clinics/1/dashboard');
    check('api: fetch is called and its response returned',
      out.responded && out.body === `fresh:${ORIGIN}/api/clinics/1/dashboard`);
    check('api: the response is NEVER written to any cache',
      w.caches.puts.filter((p) => p.url.includes('/api/')).length === 0);
    w.setOnline(false);
    const off = await w.fireFetch('/api/clinics/1/dashboard');
    check('api offline: honest 503 offline JSON, not a cached figure',
      off.responded && off.res.status === 503 && /You are offline/.test(off.body));
    check('api offline: still nothing cached',
      w.caches.puts.filter((p) => p.url.includes('/api/')).length === 0);
  }

  /* --- static assets: cache-first ------------------------------------- */
  {
    const w = loadWorker({ online: true });
    const cache = await w.caches.open('zenvy-shell-v2');
    await cache.put({ url: ORIGIN + '/logo.png' }, new FakeResponse('cached-logo'));
    const hit = await w.fireFetch('/logo.png');
    check('cache-first /logo.png: cached logo served WITHOUT a network fetch',
      hit.responded && hit.body === 'cached-logo' && !w.fetchCalls.includes(ORIGIN + '/logo.png'));
    const miss = await w.fireFetch('/icon-192.png');
    check('cache-first /icon-192.png: network fills the cache on a miss',
      miss.responded && miss.body === `fresh:${ORIGIN}/icon-192.png`
      && (await w.caches.match({ url: ORIGIN + '/icon-192.png' })) !== undefined);
  }

  /* --- other same-origin pages: network-first ------------------------- */
  {
    const w = loadWorker({ online: true });
    const out = await w.fireFetch('/terms.html');
    check('network-first /terms.html: fresh response wins',
      out.responded && out.body === `fresh:${ORIGIN}/terms.html`);
  }

  /* --- pwa.js: registration.update() really runs ---------------------- */
  {
    let updateCalls = 0;
    const pwaSandbox = {
      console, setTimeout, clearTimeout, setInterval,
      window: {
        addEventListener() {},
        matchMedia: () => ({ matches: false }),
        navigator: { standalone: false },
        location: { protocol: 'https:', hostname: 'zenvy.test' },
      },
      navigator: {
        serviceWorker: {
          register: async () => {
            const reg = { update: async () => { updateCalls += 1; } };
            return reg;
          },
          ready: Promise.resolve({ pushManager: { getSubscription: async () => null } }),
        },
      },
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    };
    pwaSandbox.window.navigator = pwaSandbox.navigator;
    vm.createContext(pwaSandbox);
    vm.runInContext(pwaSrc, pwaSandbox, { filename: 'pwa.js' });
    await new Promise((r) => setTimeout(r, 50));
    check('pwa.js: registration.update() is called at boot', updateCalls >= 1);
    check('pwa.js: serviceWorker status is set after register',
      vm.runInContext('pwaStatus.serviceWorker', pwaSandbox) === true);
  }

  /* --- live no-cache headers from the real server --------------------- */
  {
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
    const app = require('../src/index');
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const p of ['/index.html', '/app.js', '/agent.js', '/pwa.js', '/sw.js']) {
        const r = await fetch(base + p);
        check(`live: ${p} served with Cache-Control: no-cache (status ${r.status})`,
          r.status === 200 && (r.headers.get('cache-control') || '').includes('no-cache'));
      }
      const logo = await fetch(base + '/logo.png');
      check('live: /logo.png is NOT forced no-cache (static assets may cache)',
        logo.status === 200 && !(logo.headers.get('cache-control') || '').includes('no-cache'));
    } finally {
      server.close();
    }
  }

  console.log(`\nPASS13-3-SW: ${passed} checks passed`);
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
