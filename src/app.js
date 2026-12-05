'use strict';

/**
 * Zenvy Digitals Billing Platform — Express app factory (shared entry).
 *
 * This module builds the Express app and exports it. It does NOT listen
 * and does NOT run migrations — the two entry points own that:
 *   - src/index.js  — long-running server (Render / Docker / local):
 *                     runs migrations at startup, then app.listen(PORT).
 *   - api/index.js  — Vercel serverless (Hobby): exports this app as a
 *                     function; Vercel invokes it per request. Migrations
 *                     NEVER run here (see db/all-migrations.sql — they are
 *                     applied once in the Supabase SQL Editor instead).
 *
 * Serves:
 *   GET /health   — liveness + DB status (used by Render's health check)
 *   GET /         — the app UI (public/index.html + public/app.js)
 *   GET /terms, /privacy, /refund — public legal pages (static HTML in
 *     public/: Terms of Service, Privacy Policy, Refund Policy)
 *   GET /api/config — public Paddle checkout config (client-side token,
 *     price ID, environment; never the server API key)
 *   /api/auth     — register / login / logout / me (+ /change-password,
 *                     /sessions/revoke-all; login rate-limited, sessions
 *                     revocable via token_version)
 *   /api/clinics  — clinics, flags, dashboard, AR, reports, alerts, audit
 *   /api/clinics/:clinicId/* — patients, referrals, verifications,
 *     authorizations, sessions, claims, denials, ERA, CSV
 *   /api/clinics/:clinicId/credentials — credentialing tracker (Pass 7)
 *   /api/clinics/:clinicId/analytics — payer performance analytics (Pass 7)
 *   /api/clinics/:clinicId/verifications/batch — batch eligibility (Pass 7)
 *   /api/clinics/:clinicId/locations + /copay — multi-location + copays (Pass 7)
 *   /api/clinics/:clinicId/branding — clinic branding / white-label (Pass 7)
 *   /api/clinics/:clinicId/connections + /vendor-credentials — self-service
 *     vendor connections, credentials encrypted at rest (Pass 7)
 *   /api/clinics/:clinicId/subscription — active/pause/resume/cancel (trial is legacy only)
 *   /api/clinics/:clinicId/alerts/send-digest + /alert-digests (Pass 3)
 *   /api/paddle/webhook — Paddle subscription events (Pass 3, raw body)
 *   /api/automation — the 5 automation rules + run history (Pass 3)
 *   /api/internal/run-daily — daily sweep for the external scheduler (Pass 3)
 *   /api/zenvy/costs — Costs & Model, Zenvy owner only (Pass 3)
 *   /api/demo     — demo data loader + one-click remove (owner only)
 *   /api/clinics/:clinicId/demo — sample data inside a clinic
 *     (Pass 5: clinic owner loads/removes sample data in their OWN clinic)
 *   /api/public   — public paid signup, no login (Pass 5, trial removed Pass 11)
 *   /api/integrations — vendor connections + setConnectionMode (Pass 4)
 *   /api/clinics/:clinicId/edi/batches + /claims/:id/status-check (Pass 4)
 *   /api/clinics/:clinicId/appeal-drafts — auto-appeal drafts (Pass 4)
 *   /api/portal   — per-clinic owner view (Pass 4)
 *   /api/clinics/:clinicId/claims/:id/risk — denial-risk score (Pass 4)
 *
 * A missing database never blocks startup — /health simply reports
 * db: "not-configured".
 */

require('dotenv').config();
const path = require('path');
const express = require('express');
const { ping } = require('./db');
const { securityHeaders, loginRateLimiter } = require('./security');

const app = express();

// Security headers on EVERY response (CSP, X-Frame-Options DENY, HSTS,
// nosniff, Referrer-Policy) — first, before any route.
app.use(securityHeaders);

// Pass 13.4 (stale first load, 3 Dec): API responses must NEVER be
// cached anywhere — not by the browser, not by the Vercel edge, not
// by any proxy. Until this pass, GET /api/* responses carried NO
// Cache-Control header at all (Express only sets an ETag), so any
// intermediary was free to serve a stored copy — and the first
// dashboard load of the 3 Dec re-test showed another moment's
// figures ($14,200 open AR, 24 claims, 8 drafts) that never
// reappeared. The service worker is already network-only for /api/*
// (public/sw.js), and the client fetch below sends cache: 'no-store'
// too; this header is the server-side leg, so a stale copy cannot
// come from the CDN or a proxy even if the client or SW is bypassed.
// Static app code gets its no-cache from express.static below (and
// from vercel.json headers on Vercel, where static is served before
// this app runs).
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Paddle webhook first, with a RAW body parser — the signature is verified
// against the exact request bytes, so the JSON parser must not run first.
app.use('/api/paddle/webhook', express.raw({ type: 'application/json', limit: '2mb' }), require('./routes/paddle-webhook'));

app.use(express.json({ limit: '2mb' }));
// Pass 13.3 (defense in depth for long-lived hosts): app code must
// never be served stale from an HTTP cache. The service worker is
// network-first for these files too; this header is the second line
// of defence. (Vercel serves static via its own CDN, so this mainly
// bites on self-hosted / Docker deploys.)
app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders(res, filePath) {
    const base = path.basename(filePath);
    if (filePath.endsWith('.html') || base === 'app.js' || base === 'agent.js'
      || base === 'pwa.js' || base === 'sw.js' || base === 'style.css') {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

app.get('/health', async (req, res) => {
  const db = await ping();
  res.json({
    ok: db !== 'down',
    service: 'zenvy-billing-platform',
    version: '0.7.0-pass8',
    db,
    time: new Date().toISOString(),
  });
});

// Login rate limit: 5 failed logins in 15 minutes → 15-minute lockout,
// per IP AND per account. The limiter observes the response status, so
// the auth route itself needs no change.
app.use('/api/auth/login', loginRateLimiter);
app.use('/api/auth', require('./routes/auth'));
app.use('/api/auth/sessions', require('./routes/sessions'));
app.use('/api/config', require('./routes/config'));
app.use('/api/public', require('./routes/public'));
app.use('/api/demo', require('./routes/demo').router);
app.use('/api/clinics/:clinicId/demo', require('./routes/demo').clinicDemo);
app.use('/api/automation', require('./routes/automation'));
app.use('/api/internal', require('./routes/internal'));
app.use('/api/zenvy', require('./routes/zenvy'));
app.use('/api/integrations', require('./routes/integrations').platform);
app.use('/api/portal', require('./routes/portal'));
app.use('/api/clinics', require('./routes/clinics'));
app.use('/api/clinics/:clinicId/subscription', require('./routes/subscriptions'));
app.use('/api/clinics/:clinicId', require('./routes/patients'));
app.use('/api/clinics/:clinicId', require('./routes/billing'));
app.use('/api/clinics/:clinicId', require('./routes/timesheet')); // Pass 15: Timesheet Converter
app.use('/api/clinics/:clinicId', require('./routes/era'));
app.use('/api/clinics/:clinicId', require('./routes/csv'));
app.use('/api/clinics/:clinicId', require('./routes/alerts'));
app.use('/api/clinics/:clinicId', require('./routes/appeals'));
app.use('/api/clinics/:clinicId/agent', require('./routes/agent'));
app.use('/api/clinics/:clinicId', require('./routes/fee-schedules'));
app.use('/api/clinics/:clinicId', require('./routes/underpayments'));
app.use('/api/clinics/:clinicId/ar-audit', require('./routes/ar-audit'));
app.use('/api/public/ar-audit', require('./routes/ar-audit').publicRouter);
app.use('/api/clinics/:clinicId', require('./routes/payer-rules'));
app.use('/api/clinics/:clinicId', require('./routes/timely-filing'));
app.use('/api/clinics/:clinicId/push', require('./routes/push'));
app.use('/api/clinics/:clinicId', require('./routes/integrations').clinic);
// Pass 7 — advanced features (credentialing, analytics, locations,
// copay, batch eligibility, branding, self-service vendor connections).
app.use('/api/clinics/:clinicId', require('./routes/credentialing'));
app.use('/api/clinics/:clinicId', require('./routes/analytics'));
app.use('/api/clinics/:clinicId', require('./routes/batch-eligibility'));
app.use('/api/clinics/:clinicId/locations', require('./routes/locations'));
app.use('/api/clinics/:clinicId/copay', require('./routes/copay'));
app.use('/api/clinics/:clinicId/branding', require('./routes/branding'));
app.use('/api/clinics/:clinicId/vendor-credentials', require('./routes/vendor-credentials'));
app.use('/api/clinics/:clinicId/connections', require('./routes/clinic-connections'));
app.use('/api/clinics/:clinicId/stedi', require('./routes/stedi')); // Pass 17: Stedi live clearinghouse
app.use('/api/admin', require('./routes/test-pass')); // Pass 18: Test Pass Super Admin (platform owner only)
app.use('/api/admin', require('./routes/signup-sessions')); // Pass 22: Signup & Risk Queue + Abandonment Recovery (platform owner only)
app.use('/api/clinics/:clinicId', require('./routes/wallet').router); // Pass 19: Prepaid Claim Wallet + 3-tier pricing
app.use('/api/admin', require('./routes/wallet').adminRouter); // Pass 19: wallet oversight (platform owner only)
app.use('/api/reference', require('./routes/reference')); // Pass 20: CPT reference (read-only)
app.use('/api/clinics/:clinicId', require('./routes/appeal-pdf')); // Pass 20: One-Click AI Appeal PDF
app.use('/api/clinics/:clinicId', require('./routes/baa')); // Pass 21: HIPAA BAA digital signing
app.use('/api/clinics/:clinicId', require('./routes/go-live')); // Pass 22: Go-Live checklist (BAA + plan/card + wallet top-up)
app.use('/api/clinics/:clinicId', require('./routes/referrals')); // Pass 21: Referral system ("Refer & Earn $50")
app.use('/api/agencies', require('./routes/agencies').router); // Pass 21: Agency / multi-clinic mode
app.use('/api/admin', require('./routes/admin')); // Pass 21: Super Admin audit log (all clinics)
app.use('/api/public/support', require('./routes/support-public')); // Pass 23: Website 1 Support Assistant (public, read-only, CORS allowlist)
app.use('/api/admin', require('./routes/ai-admin')); // Pass 23: AI Knowledge & Chat Logs (platform owner only)

// Unknown API route — plain JSON, never an HTML page.
app.use('/api', (req, res) => {
  res.status(404).json({ ok: false, error: 'Unknown API route.' });
});

// Error handler: ApiError → its status + plain message; database constraint
// failures → plain language (never raw SQL); everything else → 500.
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

module.exports = app;
