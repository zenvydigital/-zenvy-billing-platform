# VAPID Keys — Push Notification Setup

Push notifications (PWA + Web Push, catalog #54) are built into the app,
but they stay OFF until the VAPID key pair is set. The keys are NOT in
this repo and must never be committed. This note has the steps only —
no key values.

## 1. Generate a fresh key pair (30 seconds)

From the repo root:

```bash
node scripts/generate-vapid.js
```

It prints two lines (`VAPID_PUBLIC_KEY=...` and
`VAPID_PRIVATE_KEY=...`). The script uses Node's built-in crypto only
and stores nothing — copy the two lines immediately. If you close the
terminal without copying them, generate a new pair (the old one is
gone; that is fine, nothing was using it yet).

## 2. Set them in Vercel (production + preview)

Vercel Dashboard → project `zenvy-billing-platform` → **Settings →
Environment Variables** → add both:

| Name | Value |
| --- | --- |
| `VAPID_PUBLIC_KEY` | the public line from step 1 |
| `VAPID_PRIVATE_KEY` | the private line from step 1 |

Scope: **Production + Preview** (both, so the preview agent/push
works too). Then **redeploy** — environment variables only take
effect on a new deployment.

## 3. Local development (.env)

Add the same two lines to `.env` (the repo's `.env.example` already
lists them). `.env` is git-ignored — never commit it.

## 4. Verify

1. Sign in to the app → Settings → Push notifications.
2. The push status endpoint (`GET /api/push/status`) should report
   `configured: true` and show the public key.
3. Subscribe a device, then trigger a test push (the app's
   "Send test" in Settings). The device should receive it.

If it reports `configured: false`, the env vars are missing on that
deployment — re-check step 2 and redeploy.

## Rotating keys

Generate a new pair and replace both env vars (Vercel + `.env`),
then redeploy. Existing device subscriptions were made with the OLD
public key — those devices must re-subscribe (the app shows the
subscribe button again). Rotate only when a key has leaked or on a
schedule the owner sets; there is no automatic expiry.

## Security

- The **private** key must never be shared, printed in chat, or
  committed. Anyone with it can send push notifications as Zenvy.
- The **public** key is safe to expose (the browser needs it to
  subscribe) — it is served by the app itself at
  `GET /api/push/status` when configured.
- The code reads both keys from env vars only
  (`src/routes/push.js`: `vapidConfigured()`); there is no fallback
  and no hardcoded key anywhere.
