'use strict';
/* Zenvy Billing Platform — service worker (Pass 13.3, catalog #54).
 *
 * Pass 13.3 fixed the stale-first-load bug: CACHE_NAME was
 * 'zenvy-shell-v1' and the shell handler was CACHE-FIRST, so the
 * first load after a deploy served the OLD build and only a reload
 * showed the new one. Now:
 *   - CACHE_NAME is 'zenvy-shell-v2' (bumped on every strategy or
 *     shell change); activate() still deletes every older cache.
 *   - App code (/, /index.html, /app.js, /style.css, /agent.js,
 *     /pwa.js, /screens/*) is NETWORK-FIRST with cache fallback
 *     only when offline — a deploy is live on the next load.
 *   - Cache-first ONLY for truly static assets (logo, icons,
 *     manifest, avatar) that never change without a new filename.
 *   - /api/* is NETWORK-ONLY — API responses are never cached;
 *     offline the request fails with the offlineJson() 503.
 * - `push` shows a notification from the server payload (title /
 *   body / tag / url) — the server sends these through web-push
 *   (see src/routes/push.js). `notificationclick` opens or focuses
 *   the app at the payload URL (default: the dashboard).
 */

const CACHE_NAME = 'zenvy-shell-v2';
const SHELL = ['/', '/index.html', '/app.js', '/style.css', '/logo.png', '/logo-light.png'];

/** App code — must always be fresh; a stale copy is a stale build. */
function isAppCode(pathname) {
  if (pathname === '/' || pathname === '/index.html') return true;
  if (pathname === '/app.js' || pathname === '/style.css' || pathname === '/agent.js' || pathname === '/pwa.js') return true;
  return pathname.startsWith('/screens/');
}

/** Truly static assets — safe to serve from cache first. */
function isStaticAsset(pathname) {
  if (pathname === '/logo.png' || pathname === '/logo-light.png' || pathname === '/agent-avatar.png') return true;
  if (pathname === '/manifest.webmanifest') return true;
  if (/^\/icon-\d+\.png$/.test(pathname)) return true;
  return /\.(png|jpg|jpeg|gif|svg|webp|ico|woff|woff2|ttf)$/.test(pathname);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (url.pathname.startsWith('/api/')) {
    // API: NETWORK-ONLY. Never cache an API response — a cached
    // denial / AR figure is worse than an honest offline error.
    event.respondWith(fetch(event.request).catch(() => offlineJson()));
    return;
  }

  if (isAppCode(url.pathname)) {
    // App code: NETWORK-FIRST. Fresh build on every load when
    // online; the cache is only a fallback when offline.
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return res;
        })
        .catch(() => caches.match(event.request).then((cached) => cached || offlinePage()))
    );
    return;
  }

  if (isStaticAsset(url.pathname)) {
    // Static assets: CACHE-FIRST. Served from the cache when present
    // (no network request at all); the network only runs on a miss
    // and fills the cache for next time.
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return res;
        }).catch(() => offlinePage());
      })
    );
    return;
  }

  // Anything else same-origin (terms.html, privacy.html, refund.html):
  // network-first like app code — they are content, not assets.
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request).then((cached) => cached || offlinePage()))
  );
});

function offlineJson() {
  return new Response(JSON.stringify({ ok: false, error: 'You are offline — this data could not be refreshed.' }), {
    status: 503,
    headers: { 'Content-Type': 'application/json' },
  });
}

function offlinePage() {
  return new Response(
    '<!DOCTYPE html><title>Zenvy — offline</title><body style="font-family:sans-serif;padding:24px">' +
      '<h1>Zenvy Billing Platform</h1><p>You are offline. The app shell is cached — ' +
      'reconnect and reload to see your clinic data.</p></body>',
    { status: 200, headers: { 'Content-Type': 'text/html' } }
  );
}

/** Server push (denial / auth-expiry alerts). Payload is JSON:
 *  { title, body, tag, url }. Anything missing falls back to a
 *  plain "Zenvy" notification — a push is never dropped silently. */
self.addEventListener('push', (event) => {
  let data = {};
  try {
    if (event.data) data = event.data.json();
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = typeof data.title === 'string' && data.title ? data.title : 'Zenvy Billing';
  const options = {
    body: typeof data.body === 'string' ? data.body : 'You have a new billing alert.',
    tag: typeof data.tag === 'string' && data.tag ? data.tag : 'zenvy-alert',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { url: typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

/** Tapping a notification opens the app (or focuses the open tab)
 *  at the notification's URL. */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.navigate(url);
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
      return undefined;
    })
  );
});
