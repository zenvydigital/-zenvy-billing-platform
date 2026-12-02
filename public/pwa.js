'use strict';
/* Zenvy PWA + push (Pass 12, catalog #54).
 *
 * Fragment, not a standalone page. The coordinator wires it:
 *   - <script src="/pwa.js"></script> in public/index.html AFTER
 *     public/app.js (it uses app.js globals: get, post, esc, toast,
 *     cid, state)
 *   - the Settings screen (or a small card on the dashboard) calls
 *     renderPwaCard() for the install / alerts UI — see the UI spec
 *     in the Pass 12 report for the exact placement
 *   - src/app.js mounts the API: /api/clinics/:clinicId/push
 *     (src/routes/push.js) — without it, status() reports
 *     pushApi: false and subscribe is disabled
 *
 * What it does:
 *   - registers /sw.js (https or localhost only — service workers
 *     do not run on plain http), and reports installability:
 *     beforeinstallprompt is captured so the UI can offer a real
 *     "Install app" button instead of relying on the browser menu.
 *   - subscribes / unsubscribes this device to server push via the
 *     VAPID public key from GET /push/vapid-key. No key configured
 *     on the server → push stays off with an honest message.
 *   - in-app alerts that work TODAY, with no server push at all:
 *     while the app is open it polls GET /agent/watch every 5
 *     minutes and shows a local notification (via the service
 *     worker when one is registered, else a toast) the first time
 *     it sees a NEW urgent denial or an auth expiring within 7
 *     days. Seen item ids are kept in memory only — a reload
 *     re-checks, it never invents an alert.
 *
 * Nothing here sends data anywhere except the clinic's own push
 * endpoints. A push subscription belongs to this device and this
 * clinic only; unsubscribing deletes it server-side.
 */

let pwaInstallPrompt = null;
let pwaStatus = {
  supported: 'serviceWorker' in navigator && 'PushManager' in window,
  installed: false,
  serviceWorker: false,
  pushApi: false,
  vapidConfigured: false,
  subscribed: false,
  endpoint: null,
};
let pwaSeenAlerts = new Set();
let pwaPollTimer = null;

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  pwaInstallPrompt = event;
  pwaStatus.installable = true;
  if (typeof renderPwaCard === 'function') renderPwaCard();
});

window.addEventListener('appinstalled', () => {
  pwaInstallPrompt = null;
  pwaStatus.installed = true;
  if (typeof renderPwaCard === 'function') renderPwaCard();
});

// Standalone display mode (launched from the home screen) counts
// as installed even when the install event was missed.
if (window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone)) {
  pwaStatus.installed = true;
}

/** Register the service worker. Returns true when registered. */
async function pwaRegisterServiceWorker() {
  if (!('serviceWorker' in navigator)) return false;
  if (window.location.protocol !== 'https:' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
    return false; // service workers need a secure context
  }
  try {
    const reg = await navigator.serviceWorker.register('/sw.js');
    // Pass 13.3: check for a newer worker on every load, so a deploy
    // is picked up without waiting for the browser's own (up to 24h)
    // update check — the worker itself is network-first for app code
    // too, but an old worker would still serve the old shell.
    if (reg && typeof reg.update === 'function') {
      try { await reg.update(); } catch { /* update failure is not fatal — the old worker still runs */ }
    }
    pwaStatus.serviceWorker = true;
    return true;
  } catch {
    return false;
  }
}

function pwaBase64ToBytes(base64) {
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Refresh pwaStatus from the server (VAPID key + my subscriptions).
 *  Safe to call before login — it just reports pushApi: false. */
async function pwaRefreshStatus() {
  pwaStatus.supported = 'serviceWorker' in navigator && 'PushManager' in window;
  if (!pwaStatus.supported || !cid()) return { ...pwaStatus };
  try {
    const keyRes = await get(`/api/clinics/${cid()}/push/vapid-key`);
    pwaStatus.vapidConfigured = !!keyRes.configured;
    pwaStatus.pushApi = true;
    const subs = await get(`/api/clinics/${cid()}/push/subscriptions`);
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    pwaStatus.subscribed = !!sub && (subs.subscriptions || []).some((s) => s.endpoint === sub.endpoint);
    pwaStatus.endpoint = sub ? sub.endpoint : null;
  } catch {
    pwaStatus.pushApi = false;
  }
  return { ...pwaStatus };
}

/** Subscribe this device to push alerts for the current clinic. */
async function pwaSubscribe() {
  if (!pwaStatus.supported) { toast('Push alerts are not supported in this browser.'); return false; }
  if (!pwaStatus.serviceWorker) await pwaRegisterServiceWorker();
  if (!pwaStatus.serviceWorker) { toast('Notifications need a secure connection (https) — open the app on its https address.'); return false; }
  const keyRes = await get(`/api/clinics/${cid()}/push/vapid-key`);
  if (!keyRes.configured) { toast('Push alerts are not set up on the server yet — ask Zenvy to add the VAPID keys.'); return false; }
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: pwaBase64ToBytes(keyRes.publicKey),
    });
  }
  const saved = await post(`/api/clinics/${cid()}/push/subscriptions`, {
    endpoint: sub.endpoint,
    keys: sub.toJSON().keys,
  });
  if (!saved.ok) { toast('Could not save this device for alerts — try again.'); return false; }
  pwaStatus.subscribed = true;
  pwaStatus.endpoint = sub.endpoint;
  toast('Alerts on — this phone will get denial and auth-expiry alerts.');
  return true;
}

/** Unsubscribe this device (also deletes the server-side row). */
async function pwaUnsubscribe() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (sub) {
    try {
      await fetch(`/api/clinics/${cid()}/push/subscriptions`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: sub.endpoint }),
      });
    } catch { /* server row may already be gone — still unsubscribe locally */ }
    await sub.unsubscribe();
  }
  pwaStatus.subscribed = false;
  pwaStatus.endpoint = null;
  toast('Alerts off for this phone.');
  return true;
}

/** Offer the captured install prompt (the real "Install app" button). */
async function pwaInstall() {
  if (!pwaInstallPrompt) { toast('Use your browser menu → "Install app" / "Add to Home screen".'); return false; }
  pwaInstallPrompt.prompt();
  const choice = await pwaInstallPrompt.userChoice;
  pwaInstallPrompt = null;
  return choice.outcome === 'accepted';
}

/** Show a local alert for a new watch item (in-app path — works
 *  today, no server push needed). Prefers a service-worker
 *  notification so it looks like a real alert; falls back to toast. */
async function pwaShowLocalAlert(title, body) {
  try {
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification(title, { body, tag: 'zenvy-local-alert', icon: '/icon-192.png', data: { url: '/' } });
    return;
  } catch { /* no service worker — toast below */ }
  toast(`${title} — ${body}`);
}

/** Poll the agent watch list for NEW urgent items. Called once at
 *  login and every 5 minutes while the app is open. Only the first
 *  sighting of an item alerts — re-polls stay quiet. */
async function pwaPollWatchAlerts() {
  if (!cid()) return;
  let watch;
  try {
    const res = await get(`/api/clinics/${cid()}/agent/watch`);
    watch = res.watch || [];
  } catch {
    return; // offline or not signed in — stay quiet, try next poll
  }
  for (const item of watch) {
    const key = `${item.type}:${item.denialId || item.claimId || item.authNumber || item.title}`;
    if (pwaSeenAlerts.has(key)) continue;
    pwaSeenAlerts.add(key);
    const isNewDenial = item.type === 'denial';
    const isSoonAuth = item.type === 'auth-expiring' && typeof item.daysLeft === 'number' && item.daysLeft <= 7;
    if (isNewDenial || isSoonAuth) {
      await pwaShowLocalAlert(
        isNewDenial ? `New denial ${item.title}` : 'Authorization expiring soon',
        item.detail || item.title || ''
      );
    }
  }
}

function pwaStartWatchPolling() {
  if (pwaPollTimer) return;
  pwaPollWatchAlerts();
  pwaPollTimer = setInterval(pwaPollWatchAlerts, 5 * 60 * 1000);
}

/** Boot: register the worker at load; the coordinator calls
 *  pwaRefreshStatus() + pwaStartWatchPolling() after sign-in. */
pwaRegisterServiceWorker();
