'use strict';
/* Zenvy Billing Platform — service worker (Pass 12, catalog #54).
 *
 * - Caches the app shell on install so the app opens offline.
 * - Network-first for /api/* (fresh data when online, last good
 *   response when the network drops); cache-first for the shell.
 * - `push` shows a notification from the server payload (title /
 *   body / tag / url) — the server sends these through web-push
 *   (see src/routes/push.js). `notificationclick` opens or focuses
 *   the app at the payload URL (default: the dashboard).
 */

const CACHE_NAME = 'zenvy-shell-v1';
const SHELL = ['/', '/index.html', '/app.js', '/style.css', '/logo.png', '/logo-light.png'];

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
    // API: network first, fall back to the last cached response.
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return res;
        })
        .catch(() => caches.match(event.request).then((cached) => cached || offlineJson()))
    );
    return;
  }

  // App shell + assets: cache first, network fills the cache.
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return res;
      });
      return cached || network.catch(() => offlinePage());
    })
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
