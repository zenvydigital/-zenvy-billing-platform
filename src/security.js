'use strict';

/**
 * Security hardening (Pass 7 workstream: security & privacy).
 *
 * Three pieces, all dependency-free:
 *
 *   1. createLoginRateLimiter() — login rate limiting (in-memory).
 *      Tracked per IP AND per account (email), so an attacker cannot
 *      dodge an account lockout by rotating IPs, and cannot dodge an
 *      IP block by rotating accounts. After `maxAttempts` failed logins
 *      inside `windowMs`, that IP / account is locked out for
 *      `lockoutMs` and every further attempt answers 429 with a plain
 *      message (never revealing whether the account exists). A
 *      successful login resets the counters for that IP and account.
 *      The limiter observes the outcome of the real login handler
 *      (via the response status), so src/routes/auth.js is untouched.
 *
 *   2. securityHeaders — security headers (manual, no dependency):
 *      Content-Security-Policy, X-Frame-Options DENY,
 *      Strict-Transport-Security, X-Content-Type-Options nosniff,
 *      Referrer-Policy. The CSP allows the app itself, Paddle.js
 *      (cdn.paddle.com) and the Paddle checkout frames — and nothing
 *      else. If a new third-party script is ever added, the CSP in
 *      this file must be widened first, deliberately, in a review.
 *
 *   3. checkTokenVersion — session revocation check. Sessions are
 *      stateless JWTs, so "sign out everywhere" works through a token
 *      version: db/migrations/013_security.sql adds
 *      `users.token_version` (default 0); POST
 *      /api/auth/sessions/revoke-all bumps it for every user of the
 *      clinic; a token carries the version it was issued at (`tv` in
 *      the JWT payload — see the coordinator note in
 *      NOTES-security.md: src/auth.js signToken MUST include
 *      `tv: user.token_version ?? 0`). This check compares the two
 *      and answers 401 when they differ. Tokens issued before the
 *      `tv` claim existed carry no version and are treated as version
 *      0 — they keep working until the first revoke-all for their
 *      clinic, after which the user signs in again.
 *
 * Wiring (coordinator-owned files — NOT done here):
 *   src/app.js:  app.use(securityHeaders) before any route, and
 *                app.use('/api/auth/sessions', require('./routes/sessions'))
 *                plus app.post('/api/auth/login', loginRateLimiter)
 *                mounted BEFORE the auth router (see NOTES-security.md
 *                for the exact lines).
 *   src/middleware.js (requireAuth): after `req.user = rows[0];`
 *                replace `next();` with
 *                `return checkTokenVersion(req, res, next);`
 *   src/auth.js (signToken): add `tv: user.token_version ?? 0`
 *                to the signed payload.
 */

const { query } = require('./db');
const { ApiError } = require('./util');
const { parseCookies, verifyToken, COOKIE_NAME } = require('./auth');

/** Client IP: first X-Forwarded-For entry (Vercel sets it), else req.ip. */
function getClientIp(req) {
  const forwarded = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  return forwarded || req.ip || 'unknown';
}

/** Normalised account key from the login body, or null when no email sent. */
function accountKey(req) {
  const email = req.body && typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  return email ? `acct:${email}` : null;
}

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Login rate-limit middleware factory.
 *
 * Options: { maxAttempts (default 5), windowMs (default 15 min),
 *            lockoutMs (default 15 min) }.
 * The returned middleware has a `.reset()` test/ops hook that clears
 * all counters (never called by the app itself).
 */
function createLoginRateLimiter(options = {}) {
  const maxAttempts = options.maxAttempts || DEFAULT_MAX_ATTEMPTS;
  const windowMs = options.windowMs || DEFAULT_WINDOW_MS;
  const lockoutMs = options.lockoutMs || DEFAULT_LOCKOUT_MS;
  const store = new Map(); // key -> { failures: [epochMs], lockedUntil: epochMs|null }

  function entry(key) {
    let e = store.get(key);
    if (!e) { e = { failures: [], lockedUntil: null }; store.set(key, e); }
    return e;
  }

  function isLocked(key, now) {
    const e = store.get(key);
    return !!(e && e.lockedUntil && now < e.lockedUntil);
  }

  function recordFailure(key, now) {
    const e = entry(key);
    e.failures = e.failures.filter((t) => now - t < windowMs);
    e.failures.push(now);
    if (e.failures.length >= maxAttempts) e.lockedUntil = now + lockoutMs;
  }

  function resetKey(key) {
    store.delete(key);
  }

  function middleware(req, res, next) {
    const now = Date.now();
    const ipKey = `ip:${getClientIp(req)}`;
    const acctKey = accountKey(req);
    if (isLocked(ipKey, now) || (acctKey && isLocked(acctKey, now))) {
      return res.status(429).json({
        ok: false,
        error: 'Too many failed sign-in attempts — please try again in 15 minutes.',
      });
    }
    // Observe the real outcome: the login handler answers 401 on a bad
    // password and 2xx on success. Count failures, reset on success.
    // 'finish' fires for every response path (including ApiError 401s
    // from the error handler), so no outcome is missed.
    let settled = false;
    res.on('finish', () => {
      if (settled) return;
      settled = true;
      const at = Date.now();
      if (res.statusCode === 401) {
        recordFailure(ipKey, at);
        if (acctKey) recordFailure(acctKey, at);
      } else if (res.statusCode >= 200 && res.statusCode < 300) {
        resetKey(ipKey);
        if (acctKey) resetKey(acctKey);
      }
    });
    return next();
  }

  middleware.reset = () => store.clear();
  middleware._store = store; // test introspection only — never used by the app
  return middleware;
}

/** Default limiter: 5 failed logins in 15 minutes → 15-minute lockout. */
const loginRateLimiter = createLoginRateLimiter();

/**
 * Content-Security-Policy for the app. 'self' + Paddle only:
 * Paddle.js loads from cdn.paddle.com and opens checkout in a frame
 * from buy.paddle.com (sandbox-buy.paddle.com in sandbox); its
 * stylesheet comes from cdn.paddle.com (sandbox-cdn.paddle.com in
 * sandbox) and it loads the ProfitWell snippet from
 * public.profitwell.com. Inline styles are allowed ('unsafe-inline')
 * because the app uses them sparingly; inline SCRIPTS are not — a new
 * inline script must move to /app.js instead of widening this policy.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://cdn.paddle.com https://public.profitwell.com",
  "style-src 'self' 'unsafe-inline' https://cdn.paddle.com https://sandbox-cdn.paddle.com",
  "img-src 'self' data: https:",
  "font-src 'self' https:",
  "connect-src 'self' https://cdn.paddle.com https://buy.paddle.com https://sandbox-buy.paddle.com",
  "frame-src https://buy.paddle.com https://sandbox-buy.paddle.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Security headers on every response (mount globally, first). */
function securityHeaders(req, res, next) {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  return next();
}

/**
 * Session revocation check — call after requireAuth has set req.user.
 *
 * Re-reads the session cookie and compares the token version the
 * token was issued at (`tv` claim, default 0 for pre-feature tokens)
 * with the user's current `token_version` in the database. A mismatch
 * means POST /api/auth/sessions/revoke-all ran after this token was
 * issued: the session is dead and the user must sign in again.
 * A missing/expired token is left to requireAuth (this check never
 * masks its 401 with a different one).
 */
async function checkTokenVersion(req, res, next) {
  // Pass 13.4 — idempotent per request (see requireAuth above):
  // requireAuth already ends by calling this, and some routers list
  // it again in their own router.use() — a verified request must not
  // pay for the token_version lookup twice.
  if (req._authVerified) return next();
  try {
    const token = parseCookies(req)[COOKIE_NAME];
    if (!token) return next();
    let payload;
    try {
      payload = verifyToken(token);
    } catch {
      return next(); // expired / bad signature — requireAuth owns that 401
    }
    const { rows } = await query('SELECT token_version FROM users WHERE id = $1', [payload.uid]);
    if (rows.length === 0) {
      return next(new ApiError(401, 'Your account no longer exists — please sign in again.'));
    }
    const current = rows[0].token_version === null || rows[0].token_version === undefined
      ? 0
      : Number(rows[0].token_version);
    const issued = payload.tv === null || payload.tv === undefined ? 0 : Number(payload.tv);
    if (issued !== current) {
      return next(new ApiError(401, 'You signed out on another device — please sign in again.'));
    }
    req._authVerified = true;
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getClientIp,
  createLoginRateLimiter,
  loginRateLimiter,
  securityHeaders,
  CONTENT_SECURITY_POLICY,
  checkTokenVersion,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_WINDOW_MS,
  DEFAULT_LOCKOUT_MS,
};
