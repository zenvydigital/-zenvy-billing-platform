'use strict';

/**
 * Push subscriptions + server push (Pass 12, catalog #54).
 *
 *   GET    /api/clinics/:clinicId/push/vapid-key     — VAPID public key
 *   GET    /api/clinics/:clinicId/push/subscriptions — this clinic's devices
 *   POST   /api/clinics/:clinicId/push/subscriptions — subscribe a device
 *   DELETE /api/clinics/:clinicId/push/subscriptions — unsubscribe a device
 *   POST   /api/clinics/:clinicId/push/send-test     — owner only: send a
 *            test notification to every subscribed device of this clinic
 *
 * Every route is behind requireAuth + loadClinic + the subscription
 * gate, exactly like the agent routes: a clinic user only ever
 * touches their own clinic (403 on any other clinic). Subscription
 * changes are audited (entity 'push_subscription').
 *
 * Server push uses the `web-push` library (payload encryption is
 * part of the Web Push protocol — a raw HTTP POST cannot do it).
 * web-push v4 is ESM-only: a top-level require() of it crashes the
 * server on runtimes without require(esm) — Vercel's Node 26 function
 * runtime rejects it with ERR_REQUIRE_ESM at startup and every
 * request 500s. So it is loaded LAZILY with dynamic import(), only
 * inside the send paths, never at require time (see loadWebPush).
 * The VAPID keys come from env (VAPID_PUBLIC_KEY /
 * VAPID_PRIVATE_KEY, see .env.example + scripts/generate-vapid.js)
 * and are read at send time, never invented or stored in code. If
 * the keys are unset, /vapid-key answers { configured: false } and
 * any send answers 409 — the PWA still works: pwa.js polls the
 * agent watch list and shows local alerts while the app is open.
 *
 * Also exported for other server code (e.g. the daily alert sweep):
 *   sendPushToClinic(query, clinicId, { title, body, tag, url })
 * sends to every subscription of one clinic. Endpoints the push
 * service reports as gone (410/404) are deleted so dead devices
 * never pile up. It never throws for a missing key or a dead
 * endpoint — it reports { configured, sent, failed, removed }.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError } = require('../util');
const { requireAuth, requireClinicOwner, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');
const { getClientIp } = require('../security');

/**
 * Lazy web-push loader. web-push v4 is ESM-only, so require('web-push')
 * at module load crashes the server on runtimes without require(esm)
 * (Vercel's Node 26 function runtime: ERR_REQUIRE_ESM at startup,
 * every request 500s). Dynamic import() works in all CommonJS modules
 * and is only ever reached inside the send paths, after the VAPID +
 * subscription checks have passed. Cached after the first load.
 */
let webPushPromise = null;
function loadWebPush() {
  if (!webPushPromise) {
    // web-push v4 has named exports only (no default export), so the
    // module namespace itself is the API object.
    webPushPromise = import('web-push').then((m) => m.default ?? m);
  }
  return webPushPromise;
}

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

const VAPID_SUBJECT = 'mailto:billing@zenvydigitals.online';

function vapidConfigured() {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

async function vapidDetails() {
  const webPush = await loadWebPush();
  webPush.setVapidDetails(VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
}

/** VAPID public key for the browser (or an honest "not configured"). */
router.get('/vapid-key', (req, res) => {
  if (!vapidConfigured()) return res.json({ ok: true, configured: false });
  return res.json({ ok: true, configured: true, publicKey: process.env.VAPID_PUBLIC_KEY });
});

/** This clinic's subscribed devices (endpoint + keys, newest first). */
router.get('/subscriptions', async (req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT id, endpoint, keys, created_at FROM push_subscriptions WHERE clinic_id = $1 ORDER BY created_at DESC, id DESC',
      [req.clinic.id]
    );
    res.json({
      ok: true,
      subscriptions: rows.map((s) => ({
        id: s.id,
        endpoint: s.endpoint,
        keys: s.keys || {},
        created_at: s.created_at ? new Date(s.created_at).toISOString() : null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Subscribe a device. Body: { endpoint, keys: { p256dh, auth } }.
 * Upsert by endpoint — re-subscribing the same browser updates its
 * keys instead of duplicating the row. A device belongs to exactly
 * one clinic at a time: if the endpoint was registered under another
 * clinic (same browser, clinic switched), it moves to this clinic.
 */
router.post('/subscriptions', async (req, res, next) => {
  try {
    const endpoint = req.body && req.body.endpoint;
    const keys = req.body && req.body.keys;
    if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) {
      throw new ApiError(400, 'A push subscription needs a valid https endpoint.');
    }
    if (!keys || typeof keys !== 'object' || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') {
      throw new ApiError(400, 'A push subscription needs p256dh and auth keys.');
    }
    const { rows } = await query(
      `INSERT INTO push_subscriptions (clinic_id, endpoint, keys)
       VALUES ($1, $2, $3)
       ON CONFLICT (endpoint) DO UPDATE SET clinic_id = EXCLUDED.clinic_id, keys = EXCLUDED.keys
       RETURNING id, endpoint, keys, created_at`,
      [req.clinic.id, endpoint, JSON.stringify(keys)]
    );
    const sub = rows[0];
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'push_subscription', entityId: sub.id,
      action: 'subscribe', detail: { endpoint_preview: endpoint.slice(0, 60) },
    });
    res.status(201).json({
      ok: true,
      subscription: {
        id: sub.id, endpoint: sub.endpoint, keys: sub.keys || {},
        created_at: sub.created_at ? new Date(sub.created_at).toISOString() : null,
      },
    });
  } catch (err) {
    next(err);
  }
});

/** Unsubscribe a device. Body: { endpoint }. 404 when not found. */
router.delete('/subscriptions', async (req, res, next) => {
  try {
    const endpoint = req.body && req.body.endpoint;
    if (typeof endpoint !== 'string' || !endpoint) {
      throw new ApiError(400, 'Send the endpoint to unsubscribe.');
    }
    const { rows } = await query(
      'DELETE FROM push_subscriptions WHERE clinic_id = $1 AND endpoint = $2 RETURNING id',
      [req.clinic.id, endpoint]
    );
    if (rows.length === 0) throw new ApiError(404, 'That device is not subscribed for this clinic.');
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'push_subscription', entityId: rows[0].id,
      action: 'unsubscribe', detail: { endpoint_preview: endpoint.slice(0, 60) },
    });
    res.json({ ok: true, removed: rows.length });
  } catch (err) {
    next(err);
  }
});

/** Owner-only test: send one notification to every device of this clinic. */
router.post('/send-test', requireClinicOwner, async (req, res, next) => {
  try {
    if (!vapidConfigured()) {
      throw new ApiError(409, 'Push alerts are not set up on the server yet — add VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY first (see .env.example).');
    }
    const result = await sendPushToClinic(query, req.clinic.id, {
      title: 'Zenvy Billing — test alert',
      body: 'Push alerts are working for this clinic. Denial and auth-expiry alerts will arrive here.',
      tag: 'zenvy-test',
      url: '/',
    });
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'push_subscription', entityId: null,
      action: 'send-test', detail: { sent: result.sent, failed: result.failed, removed: result.removed },
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

/**
 * Send a push notification to every subscribed device of one clinic.
 * Payload: { title, body, tag, url }. Never throws for a missing key
 * or a dead endpoint — it reports what happened.
 */
async function sendPushToClinic(q, clinicId, payload) {
  const result = { configured: vapidConfigured(), sent: 0, failed: 0, removed: 0 };
  if (!result.configured) return result;
  const { rows } = await q(
    'SELECT id, endpoint, keys FROM push_subscriptions WHERE clinic_id = $1',
    [clinicId]
  );
  if (rows.length === 0) return result;
  const webPush = await loadWebPush();
  await vapidDetails();
  const body = JSON.stringify({
    title: payload.title || 'Zenvy Billing',
    body: payload.body || 'You have a new billing alert.',
    tag: payload.tag || 'zenvy-alert',
    url: payload.url || '/',
  });
  for (const sub of rows) {
    try {
      const keys = typeof sub.keys === 'string' ? JSON.parse(sub.keys) : sub.keys;
      await webPush.sendNotification({ endpoint: sub.endpoint, keys }, body);
      result.sent += 1;
    } catch (err) {
      // 410 Gone / 404 Not Found = the device uninstalled or revoked
      // the subscription — delete the dead row so it never retries.
      if (err && (err.statusCode === 410 || err.statusCode === 404)) {
        await q('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
        result.removed += 1;
      } else {
        result.failed += 1;
      }
    }
  }
  return result;
}

module.exports = router;
module.exports.sendPushToClinic = sendPushToClinic;
module.exports.vapidConfigured = vapidConfigured;
