'use strict';

/**
 * Public paid signup (Pass 5, trial REMOVED Pass 11 — owner order
 * 2026-12-02): the free trial has ended. New signups pay first.
 *
 *   POST /api/public/start-signup
 *        { clinicName, name, email, password }
 *        → creates the clinic (status 'none', NO trial_ends_at) + a
 *          clinic-scoped owner account (role 'clinic', clinic_id = the
 *          new clinic), auto-loads sample data, and emails a 6-digit
 *          verification code. The account starts UNVERIFIED and cannot
 *          sign in until the code is confirmed (POST /verify-email).
 *          The clinic can sign in and use the Subscribe screen, but
 *          billing screens stay gated until the $500/month Paddle
 *          subscription is active (see middleware.requireActiveSubscription).
 *          The website's Subscribe button links here:
 *          https://app.zenvydigitals.online/#subscribe
 *   POST /api/public/start-trial
 *        → 410, gone: "The free trial has ended — subscribe for
 *          $500/month to start." Kept only so old links/bookmarks get
 *          a plain answer instead of a dead end.
 *   POST /api/public/verify-email { email, code }
 *        → marks the account verified, sends the paid welcome +
 *          notify emails, signs the user in.
 *   POST /api/public/resend-code { email }
 *        → fresh signup code for an existing unverified account
 *          (generic response either way).
 *   POST /api/public/forgot-password { email }
 *        → reset code for an existing account (identical 200
 *          whether the email exists or not).
 *   POST /api/public/reset-password { email, code, newPassword }
 *        → sets the new password, invalidates all sessions, and
 *          marks the account verified.
 *
 * ONE signup per email: an email that already has any account is
 * rejected with a plain message ("sign in instead").
 *
 * Pass 5 follow-up #2: after a successful signup the clinic also gets
 * sample data auto-loaded (same is_demo rows as the manual loader, so
 * the dashboard is not empty). Pass 8.1 moved the two emails — a
 * welcome email to the clinic and a notification to
 * billing@zenvydigitals.online (see src/trial-emails.js) — from signup
 * to verification: they are sent by POST /verify-email, so only a
 * proven, reachable inbox ever triggers them. Both are best-effort:
 * they never fail or delay the request, and their real outcome is
 * logged. Without RESEND_API_KEY the emails are skipped and the
 * signup still returns 201.
 *
 * Anti-abuse (v1, simple): max 5 attempts per hour per IP, in-memory.
 * The client IP is the first X-Forwarded-For entry (Vercel sets it),
 * falling back to req.ip. Email format + password ≥ 8 chars are
 * validated like the normal register route.
 *
 * The hard BAA gate is untouched: a new clinic still cannot enter
 * real patient data until its BAA is recorded (see routes/patients.js).
 */

const express = require('express');
const { query, getPool } = require('../db');
const { ApiError, cleanRow } = require('../util');
const { hashPassword, signToken, setSessionCookie } = require('../auth');
const { audit } = require('../audit');
const { loadClinicSampleData, loadMagicSignupDemoData } = require('../sample-data');
const { sendTrialEmails, sendCodeEmail } = require('../trial-emails');
const { requestCode, verifyCode, MAGIC_SIGNUP_CODE_TTL_MS } = require('../email-codes');
const { validateStrongPassword } = require('../passwords');
const { verifyNpi, isValidNpi, isBusinessEmail } = require('../npi');
const { recordSignupReferral } = require('../referrals');
const { grantTestPass } = require('../test-pass');

/** A filled honeypot field means a bot — refused with a generic 400 (never named). */
function honeypotFilled(req) {
  return String(req.body.website || '').trim() !== '';
}

const router = express.Router();

const PRICE_MONTHLY = 500;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const attemptsByIp = new Map(); // ip -> [timestamps]

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.ip || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now();
  const list = (attemptsByIp.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (list.length >= RATE_LIMIT_MAX) return true;
  list.push(now);
  attemptsByIp.set(ip, list);
  return false;
}

router.post('/start-signup', async (req, res, next) => {
  try {
    // Pass 21 — honeypot first (a bot never reaches the rate limiter).
    if (honeypotFilled(req)) {
      throw new ApiError(400, 'Something went wrong — please try again.');
    }
    const ip = clientIp(req);
    if (rateLimited(ip)) {
      throw new ApiError(429, 'Too many signups from this address — please try again in an hour.');
    }

    const clinicName = String(req.body.clinicName || req.body.clinic_name || '').trim();
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!clinicName) throw new ApiError(400, 'Clinic name is required.');
    if (!name) throw new ApiError(400, 'Your name is required.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, 'A valid work email address is required.');
    // Pass 21 — strong passwords (12+ chars, upper + lower + number + special).
    validateStrongPassword(password);

    // ONE signup per email — but an existing UNVERIFIED account is not
    // a dead end: the owner started signing up and never finished
    // (no code, or the code expired). Proper companies resume the
    // signup — send a fresh code and put them on the verification
    // screen (Pass 16). Only an existing VERIFIED account blocks a
    // new signup, and then the answer is to sign in.
    const existing = await query('SELECT id, email_verified FROM users WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      if (!existing.rows[0].email_verified) {
        let codeEmailSent = false;
        let emailError;
        try {
          const code = await requestCode({ email, purpose: 'signup_verify' });
          const outcome = await sendCodeEmail({ to: email, code, purpose: 'signup_verify' });
          codeEmailSent = !!outcome.delivered;
          if (!codeEmailSent) emailError = outcome.error || 'We could not send the verification code.';
        } catch (err) {
          console.error(`[signup] resume code failed for ${email}: ${err.message}`);
          codeEmailSent = false;
          emailError = err.message || 'We could not send the verification code.';
        }
        return res.json({ ok: true, needsVerification: true, email, resumed: true, codeEmailSent, emailError });
      }
      throw new ApiError(400, 'An account with that email already exists — sign in instead, or use a different work email.');
    }

    const pool = getPool();
    const client = await pool.connect();
    let clinic;
    let user;
    let reusedTestPassClinic = false;
    try {
      await client.query('BEGIN');
      const q = (t, p) => client.query(t, p);
      // Pass 18 — a clinic whose Test Pass was already approved by the
      // owner exists (created by POST /test-pass-requests/:id/approve)
      // but has no owner account yet. The doctor signs up here to
      // create that account — reuse the approved clinic instead of
      // creating a duplicate. Only clinics with NO users at all are
      // reused (a clinic that already has an owner keeps its own
      // signup); the lookup runs inside this transaction so two
      // concurrent signups cannot both claim the same clinic.
      // (LEFT JOIN + IS NULL, not NOT EXISTS — the in-memory test DB
      // (pg-mem) cannot resolve a correlated outer alias inside
      // NOT EXISTS; the two forms are equivalent.)
      const approved = (await q(
        `SELECT c.* FROM clinics c LEFT JOIN users u ON u.clinic_id = c.id
          WHERE lower(c.contact_email) = $1 AND u.id IS NULL`,
        [email]
      )).rows[0];
      if (approved) {
        clinic = approved;
        reusedTestPassClinic = true;
      } else {
        clinic = (await q(
          `INSERT INTO clinics (name, contact_name, contact_email, subscription_status, subscription_plan, trial_ends_at)
           VALUES ($1, $2, $3, 'none', 'platform-500', NULL) RETURNING *`,
          [clinicName, name, email]
        )).rows[0];
      }
      const hash = await hashPassword(password);
      user = (await q(
        `INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified)
         VALUES ($1, $2, $3, $4, 'clinic', FALSE) RETURNING id, clinic_id, name, email, role`,
        [clinic.id, name, email, hash]
      )).rows[0];
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === '23505') {
        throw new ApiError(400, 'An account with that email already exists — sign in instead, or use a different work email.');
      }
      throw err;
    } finally {
      client.release();
    }

    await audit(query, {
      actor: user, clinicId: clinic.id, entity: 'clinic', entityId: clinic.id,
      action: reusedTestPassClinic ? 'test-pass-link' : 'create',
      detail: reusedTestPassClinic
        ? { name: clinicName, source: 'public-signup', testPass: true }
        : { name: clinicName, source: 'public-signup' },
    });
    // Pass 21 — a signup that arrived with a referral link (?ref=<code>
    // or referralCode in the body) creates a 'pending' referral row.
    // A bad/unknown code is ignored silently — it never blocks a
    // signup — and a referral failure never fails the signup either.
    try {
      const referralCode = String(req.body.referralCode || req.body.ref || '').trim();
      if (referralCode) {
        await recordSignupReferral(query, { code: referralCode, referredEmail: email, referredClinicId: clinic.id });
      }
    } catch (err) {
      console.error(`[signup] referral record failed for clinic ${clinic.id}: ${err.message}`);
    }
    await audit(query, {
      actor: user, clinicId: clinic.id, entity: 'user', entityId: user.id,
      action: 'create', detail: { email, role: 'clinic', source: 'public-signup' },
    });
    await audit(query, {
      actor: user, clinicId: clinic.id, entity: 'subscription', entityId: clinic.id,
      action: 'signup',
      detail: { from: 'none', to: 'none', priceMonthly: PRICE_MONTHLY, source: 'public-signup' },
    });

    // Auto-load sample data into the new clinic (Pass 5 follow-up
    // #2): a fresh clinic must not look empty — the scrubber, risk
    // scores, appeals, ERA matching and AR aging are invisible until
    // there is data. Same is_demo rows as the manual loader, removable
    // in one click from the dashboard checklist; BAA untouched;
    // real-patient gate still enforced. Best-effort: a failed load is
    // logged and the signup still succeeds.
    // Pass 22 — the Magic NPI wizard already seeds its own demo set
    // when the pass activates; a clinic that already has demo
    // patients must NOT get the standard set on top of it (two demo
    // sets would double every number on the dashboard).
    let sampleDataLoaded = false;
    try {
      const sclient = await pool.connect();
      try {
        await sclient.query('BEGIN');
        const hasDemo = await sclient.query(
          'SELECT 1 FROM patients WHERE clinic_id = $1 AND is_demo = TRUE LIMIT 1',
          [clinic.id]
        );
        if (hasDemo.rows.length === 0) {
          await loadClinicSampleData((t, p) => sclient.query(t, p), clinic.id);
          console.log(`[signup] sample data loaded for clinic ${clinic.id}`);
        } else {
          console.log(`[signup] demo data already present for clinic ${clinic.id} (Magic NPI wizard) — standard set skipped`);
        }
        await sclient.query('COMMIT');
        sampleDataLoaded = true;
      } catch (err) {
        await sclient.query('ROLLBACK');
        console.error(`[signup] sample data load failed for clinic ${clinic.id}: ${err.message}`);
      } finally {
        sclient.release();
      }
    } catch (err) {
      console.error(`[signup] sample data load failed for clinic ${clinic.id}: ${err.message}`);
    }
    if (sampleDataLoaded) {
      try {
        await audit(query, {
          actor: user, clinicId: clinic.id, entity: 'demo', entityId: clinic.id,
          action: 'load', detail: { clinic: clinicName, source: 'public-signup-auto' },
        });
      } catch (err) {
        console.error(`[signup] audit of auto sample load failed for clinic ${clinic.id}: ${err.message}`);
      }
    }

    // Verification code (Pass 8.1) — the account is created UNVERIFIED
    // and stays that way until the owner proves the email with the
    // 6-digit code. No session cookie here: an unverified account
    // cannot sign in (see POST /login). The welcome + notify emails
    // move to verification (POST /verify-email) — only a real,
    // reachable inbox ever triggers them.
    //
    // Best-effort, never fails the signup: if code generation or the
    // email send fails, the signup still returns 201 with
    // codeEmailSent false and a human message — the user retries via
    // POST /resend-code, which is the recovery path.
    let codeEmailSent = false;
    let emailError;
    try {
      const code = await requestCode({ email, purpose: 'signup_verify' });
      const outcome = await sendCodeEmail({ to: email, code, purpose: 'signup_verify' });
      codeEmailSent = !!outcome.delivered;
      if (!codeEmailSent) emailError = outcome.error || 'We could not send the verification code.';
    } catch (err) {
      console.error(`[signup] verification code failed for clinic ${clinic.id} (${email}): ${err.message}`);
      codeEmailSent = false;
      emailError = err.message || 'We could not send the verification code.';
    }

    // Pass 18 — a reused Test Pass clinic already has a live pass:
    // the note says so (with its expiry date, MM/DD/YYYY) instead of
    // telling the clinic to subscribe first.
    const passLive = clinic.access_status === 'test_pass' && clinic.test_pass_expires_at
      && new Date(clinic.test_pass_expires_at).getTime() > Date.now();
    let signupNote = 'Account created — check your email for the 6-digit verification code, then complete your $500/month subscription to start using Zenvy.';
    if (passLive) {
      const d = new Date(clinic.test_pass_expires_at);
      const passDate = `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()}`;
      signupNote = `Account created — check your email for the 6-digit verification code. Your 1-to-3-day test pass is active until ${passDate} — upgrade to the $500/month plan before then to keep access.`;
    }
    const body = {
      ok: true,
      needsVerification: true,
      email,
      clinic: cleanRow(clinic, [], ['trial_ends_at']),
      note: signupNote,
      sampleDataLoaded,
      codeEmailSent,
    };
    if (!codeEmailSent) {
      body.emailError = 'We could not send the verification code — email billing@zenvydigitals.online';
    }
    res.status(201).json(body);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/public/start-trial — GONE (Pass 11). The free trial has
 * ended; new clinics subscribe for $500/month first. Kept as a 410
 * with a plain message so old links, bookmarks and the website's old
 * #trial hash get an answer instead of a dead end.
 *
 * POST /api/public/test-pass-request — Pass 18. Website 1's "Request
 * 1-to-3 Day Clinic Test Pass" form. No auth. Validates every field
 * and stores a PENDING request for the Super Admin to approve (24h
 * or 72h) or reject (see routes/test-pass.js). Never "Free Trial" —
 * it is always a Test Pass.
 */
router.post('/start-trial', (req, res) => {
  res.status(410).json({
    ok: false,
    error: 'The free trial has ended — subscribe for $500/month to start.',
    subscribeUrl: '/#subscribe',
  });
});

/**
 * POST /api/public/test-pass-request — Pass 18. Website 1's "Request
 * 1-to-3 Day Clinic Test Pass" form (no auth). The strict 1-to-3-day
 * rule: preferredDurationHours must be 24 (1 day) or 72 (3 days) —
 * nothing else, under any circumstances. A pending request is stored
 * for the Super Admin; nothing is activated here.
 *
 * Pass 21 — NPI verification is MANDATORY: the request now REQUIRES
 * a 10-digit US NPI + a business email. The NPI is verified live
 * against the NPPES NPI Registry (a failed verification is a 400 —
 * only real US clinics get access). A free personal email
 * (gmail, yahoo, …) is accepted but flagged manual_review, so the
 * Super Admin sees a "Free email — manual review" tag.
 * NOTE: Website 1's form posts to the Cloudflare Worker (not this
 * endpoint) — the Worker payload should carry npi + business_email
 * too, and this endpoint is the shape it must match.
 */
router.post('/test-pass-request', async (req, res, next) => {
  try {
    // Pass 21 — honeypot first (a bot never reaches the rate limiter).
    if (honeypotFilled(req)) {
      throw new ApiError(400, 'Something went wrong — please try again.');
    }
    const ip = clientIp(req);
    if (rateLimited(ip)) {
      throw new ApiError(429, 'Too many requests from this address — please try again in an hour.');
    }
    const clinicName = String(req.body.clinicName || req.body.clinic_name || '').trim();
    const doctorName = String(req.body.doctorName || req.body.doctor_name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const phone = String(req.body.phone || '').trim();
    const npi = String(req.body.npi || '').trim();
    const businessEmail = String(req.body.businessEmail || req.body.business_email || email).trim().toLowerCase();
    const duration = Number(req.body.preferredDurationHours ?? req.body.preferred_duration_hours ?? req.body.durationHours);
    if (!clinicName) throw new ApiError(400, 'Clinic name is required.');
    if (!doctorName) throw new ApiError(400, 'Doctor / admin name is required.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, 'A valid work email address is required.');
    if (!phone) throw new ApiError(400, 'Phone number is required.');
    if (duration !== 24 && duration !== 72) throw new ApiError(400, 'Test pass duration must be 1 day (24 hours) or 3 days (72 hours).');
    if (!isValidNpi(npi)) throw new ApiError(400, 'A 10-digit US NPI is required — only real US ABA clinics get access.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(businessEmail)) throw new ApiError(400, 'A valid business email address is required.');
    // Pass 21 — verify the NPI live against the NPPES registry. A
    // failed verification is a plain 400 (fail closed: no access on
    // an unverified NPI). A free personal email is accepted but
    // flagged manual_review for the Super Admin.
    const npiResult = await verifyNpi(npi);
    if (!npiResult.valid) throw new ApiError(400, npiResult.reason || 'That NPI could not be verified — only real US clinics get access.');
    const npiStatus = isBusinessEmail(businessEmail) ? 'verified' : 'manual_review';
    const ins = await query(
      `INSERT INTO test_pass_requests (clinic_name, doctor_name, email, phone, preferred_duration_hours, npi, business_email, npi_verification_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [clinicName, doctorName, email, phone, duration, npi, businessEmail, npiStatus]
    );
    res.status(201).json({ ok: true, requestId: ins.rows[0].id, npiVerified: true, npiVerificationStatus: npiStatus });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/public/signup/lookup — Pass 22, Step 1: Instant Clinic
 * Lookup (15 seconds). ONLY 4 fields: 10-digit US NPI, Work Email,
 * Phone, Preferred Evaluation Pass (1 Day / 3 Days). The NPI is
 * verified live against the NPPES NPI Registry (the Pass 21
 * verifier, reused) and the official clinic name, practice address,
 * city/state and taxonomy are auto-filled and returned. An invalid /
 * inactive / not-found NPI is a plain 400 and NO session is created
 * — signup is blocked immediately. A free personal email is accepted
 * but tagged for "Pending Super Admin Verification". On success the
 * 6-digit OTP is sent by the existing email-code flow (purpose
 * 'magic_signup', 10-minute expiry) and the session moves to
 * otp_pending. A repeat lookup for the same NPI + email reuses the
 * open session instead of spamming the admin queue.
 */
router.post('/signup/lookup', async (req, res, next) => {
  try {
    // Pass 21 — honeypot first (a bot never reaches the rate limiter).
    if (honeypotFilled(req)) {
      throw new ApiError(400, 'Something went wrong — please try again.');
    }
    const ip = clientIp(req);
    if (rateLimited(ip)) {
      throw new ApiError(429, 'Too many requests from this address — please try again in an hour.');
    }
    const npi = String(req.body.npi || '').trim();
    const workEmail = String(req.body.workEmail || req.body.work_email || req.body.email || '').trim().toLowerCase();
    const phone = String(req.body.phone || '').trim();
    const duration = Number(req.body.preferredDurationHours ?? req.body.preferred_duration_hours ?? req.body.durationHours);
    if (duration !== 24 && duration !== 72) throw new ApiError(400, 'Test pass duration must be 1 day (24 hours) or 3 days (72 hours).');
    if (!isValidNpi(npi)) throw new ApiError(400, 'A 10-digit US NPI is required — only real US ABA clinics get access.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(workEmail)) throw new ApiError(400, 'A valid work email address is required.');
    if (!phone) throw new ApiError(400, 'Phone number is required.');
    // Verify the NPI live against the NPPES registry. A failed
    // verification is a plain 400 (fail closed: no access on an
    // unverified NPI) and NO session is created.
    const npiResult = await verifyNpi(npi);
    if (!npiResult.valid) throw new ApiError(400, npiResult.reason || 'That NPI could not be verified — only real US clinics get access.');
    const emailType = isBusinessEmail(workEmail) ? 'work' : 'free';
    // Reuse an open session for the same NPI + email (a repeat lookup
    // must not spam the admin queue with a duplicate row).
    const open = await query(
      `SELECT * FROM signup_sessions WHERE npi = $1 AND work_email = $2
         AND status IN ('step1', 'otp_pending') ORDER BY id DESC LIMIT 1`,
      [npi, workEmail]
    );
    let session;
    if (open.rows.length > 0) {
      session = (await query(
        `UPDATE signup_sessions SET clinic_name = $2, practice_address = $3, city = $4, state = $5,
           taxonomy = $6, email_type = $7, phone = $8, preferred_duration_hours = $9, last_step_at = now()
         WHERE id = $1 RETURNING *`,
        [open.rows[0].id, npiResult.name, npiResult.address, npiResult.city, npiResult.state, npiResult.taxonomy, emailType, phone, duration]
      )).rows[0];
    } else {
      session = (await query(
        `INSERT INTO signup_sessions
           (npi, clinic_name, practice_address, city, state, taxonomy, work_email, email_type, phone, preferred_duration_hours, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'step1') RETURNING *`,
        [npi, npiResult.name, npiResult.address, npiResult.city, npiResult.state, npiResult.taxonomy, workEmail, emailType, phone, duration]
      )).rows[0];
    }
    // The OTP is sent by the existing email-code flow (purpose
    // 'magic_signup', 10-minute expiry). Best-effort, like the account
    // signup: a failed send never fails the lookup — the user retries
    // via resend-otp, which is the recovery path.
    let codeEmailSent = false;
    let emailError;
    try {
      const code = await requestCode({ email: workEmail, purpose: 'magic_signup', ttlMs: MAGIC_SIGNUP_CODE_TTL_MS });
      const outcome = await sendCodeEmail({ to: workEmail, code, purpose: 'magic_signup' });
      codeEmailSent = !!outcome.delivered;
      if (!codeEmailSent) emailError = outcome.error || 'We could not send the verification code.';
    } catch (err) {
      console.error(`[magic-signup] code failed for ${workEmail}: ${err.message}`);
      codeEmailSent = false;
      emailError = err.message || 'We could not send the verification code.';
    }
    if (codeEmailSent) {
      await query(`UPDATE signup_sessions SET status = 'otp_pending', last_step_at = now() WHERE id = $1`, [session.id]);
      session.status = 'otp_pending';
    }
    res.status(201).json({
      ok: true,
      sessionId: session.id,
      clinic: {
        name: npiResult.name,
        address: npiResult.address,
        city: npiResult.city,
        state: npiResult.state,
        taxonomy: npiResult.taxonomy,
      },
      emailType,
      needsSuperAdminVerification: emailType === 'free',
      codeEmailSent,
      ...(emailError ? { emailError } : {}),
      note: emailType === 'free'
        ? 'Your clinic was found — but a free personal email needs Super Admin verification before live billing. Your test pass still starts now.'
        : 'Your clinic was found — check your email for the 6-digit code (it expires in 10 minutes).',
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/public/signup/verify-otp — Pass 22, Step 2: Email OTP +
 * Pre-Loaded Sandbox. Checks the 6-digit code against the existing
 * email-code flow (purpose 'magic_signup' — a wrong or expired code
 * is the generic 400 and the pass is NOT activated). On success the
 * 24h or 72h Evaluation Pass activates IMMEDIATELY via the existing
 * grantTestPass (the clinic is created or linked by email, the same
 * way the test-pass approval does) and the pre-loaded ABA Demo
 * Environment is seeded (5 sample patients, authorizations 97153 +
 * 97155, 3 sample claims — all is_demo, cleared by the existing
 * 1-click demo remove). Replaying an already-activated session
 * returns the same answer without re-checking the (consumed) code.
 */
router.post('/signup/verify-otp', async (req, res, next) => {
  try {
    // Pass 21 — honeypot first (a bot never reaches the rate limiter).
    if (honeypotFilled(req)) {
      throw new ApiError(400, 'Something went wrong — please try again.');
    }
    const ip = clientIp(req);
    if (rateLimited(ip)) {
      throw new ApiError(429, 'Too many requests from this address — please try again in an hour.');
    }
    const sessionId = Number(req.body.sessionId);
    const otp = String(req.body.otp || req.body.code || '').trim();
    if (!Number.isFinite(sessionId) || sessionId <= 0) throw new ApiError(400, 'This signup session is not valid — start again from Step 1.');
    if (!/^\d{6}$/.test(otp)) throw new ApiError(400, 'Enter the 6-digit code we emailed you.');
    const found = await query('SELECT * FROM signup_sessions WHERE id = $1', [sessionId]);
    if (found.rows.length === 0) throw new ApiError(400, 'This signup session is not valid — start again from Step 1.');
    const session = found.rows[0];
    if (session.status === 'frozen') throw new ApiError(400, 'This signup was frozen by the Super Admin — email billing@zenvydigitals.online.');
    if (session.status === 'active' || session.status === 'live') {
      // Already activated — idempotent replay (the code was consumed
      // on the first success, so it must not be re-checked).
      const clinicRows = session.clinic_id
        ? await query('SELECT * FROM clinics WHERE id = $1', [session.clinic_id])
        : { rows: [] };
      const clinic = clinicRows.rows[0] || null;
      return res.json({
        ok: true,
        alreadyActive: true,
        sessionId: session.id,
        clinic: clinic ? cleanRow(clinic, [], ['trial_ends_at']) : null,
        passExpiresAt: clinic ? clinic.test_pass_expires_at : null,
        durationHours: session.preferred_duration_hours,
      });
    }
    // The OTP check (existing flow, purpose magic_signup, 10-minute
    // expiry). Every failure is the generic 400 — the pass is NOT
    // activated and the session stays otp_pending.
    await verifyCode({ email: session.work_email, purpose: 'magic_signup', code: otp });

    const pool = getPool();
    const client = await pool.connect();
    let clinic;
    let demo;
    try {
      await client.query('BEGIN');
      const q = (t, p) => client.query(t, p);
      // Create (or link) the clinic by email — the same rule as the
      // test-pass approval (a second wizard run for the same email
      // reuses the clinic, never a duplicate). The NPI was verified
      // live via NPPES in Step 1, so the clinic is stamped verified.
      const email = String(session.work_email || '').trim().toLowerCase();
      const existing = await q(
        'SELECT * FROM clinics WHERE lower(contact_email) = $1 ORDER BY id ASC LIMIT 1',
        [email]
      );
      if (existing.rows.length > 0) {
        clinic = existing.rows[0];
        await q(
          `UPDATE clinics SET npi = COALESCE(npi, $2), npi_verified = TRUE, npi_verified_at = now(),
             business_email = COALESCE(business_email, $3), updated_at = now() WHERE id = $1`,
          [clinic.id, session.npi, email]
        );
      } else {
        clinic = (await q(
          `INSERT INTO clinics (name, contact_name, contact_email, phone, subscription_status, subscription_plan, access_status, npi, npi_verified, npi_verified_at, business_email)
           VALUES ($1, NULL, $2, $3, 'none', 'platform-500', 'test_pass', $4, TRUE, now(), $2) RETURNING *`,
          [session.clinic_name, email, session.phone, session.npi]
        )).rows[0];
        await audit(q, {
          actor: null, clinicId: clinic.id, entity: 'clinic', entityId: clinic.id,
          action: 'create', detail: { name: session.clinic_name, source: 'magic-signup', sessionId: session.id },
        });
      }
      // The pass activates IMMEDIATELY — the existing grantTestPass,
      // no second pass mechanism.
      clinic = await grantTestPass(q, clinic.id, session.preferred_duration_hours, null);
      // The pre-loaded sandbox — but only when the clinic has no demo
      // data yet (a second wizard run for the same email must not
      // seed a second demo set on top of the first).
      const hasDemo = await q(
        'SELECT 1 FROM patients WHERE clinic_id = $1 AND is_demo = TRUE LIMIT 1',
        [clinic.id]
      );
      if (hasDemo.rows.length === 0) {
        demo = await loadMagicSignupDemoData(q, clinic.id);
        demo.alreadyLoaded = false;
      } else {
        demo = { patients: 0, authorizations: 0, sessions: 0, claims: 0, alreadyLoaded: true };
      }
      await q(
        `UPDATE signup_sessions SET otp_verified = TRUE, status = 'active', clinic_id = $1, last_step_at = now() WHERE id = $2`,
        [clinic.id, session.id]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    await audit(query, {
      actor: null, clinicId: clinic.id, entity: 'signup_session', entityId: session.id,
      action: 'otp-verified', detail: { email: session.work_email, durationHours: session.preferred_duration_hours, clinicId: clinic.id, demoPatients: demo.patients, demoClaims: demo.claims },
      ip,
    });
    res.json({
      ok: true,
      sessionId: session.id,
      clinic: cleanRow(clinic, [], ['trial_ends_at']),
      passExpiresAt: clinic.test_pass_expires_at,
      durationHours: session.preferred_duration_hours,
      demo,
      note: `Your ${session.preferred_duration_hours === 24 ? '1-day' : '3-day'} test pass is active — your demo clinic is loaded (5 sample patients, 3 sample claims). Create your account to sign in.`,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/public/signup/resend-otp — a fresh code for an open
 * wizard session (Step 2's "Send a new code" link). The 5/hour
 * per-email limit lives in requestCode itself. A finished session
 * (active/live) has nothing to resend.
 */
router.post('/signup/resend-otp', async (req, res, next) => {
  try {
    if (honeypotFilled(req)) {
      throw new ApiError(400, 'Something went wrong — please try again.');
    }
    const ip = clientIp(req);
    if (rateLimited(ip)) {
      throw new ApiError(429, 'Too many requests from this address — please try again in an hour.');
    }
    const sessionId = Number(req.body.sessionId);
    if (!Number.isFinite(sessionId) || sessionId <= 0) throw new ApiError(400, 'This signup session is not valid — start again from Step 1.');
    const found = await query('SELECT * FROM signup_sessions WHERE id = $1', [sessionId]);
    if (found.rows.length === 0) throw new ApiError(400, 'This signup session is not valid — start again from Step 1.');
    const session = found.rows[0];
    if (session.status === 'active' || session.status === 'live') {
      return res.json({ ok: true, alreadyActive: true, message: 'Your test pass is already active — create your account to sign in.' });
    }
    if (session.status === 'frozen') throw new ApiError(400, 'This signup was frozen by the Super Admin — email billing@zenvydigitals.online.');
    const email = session.work_email;
    let codeEmailSent = false;
    let emailError;
    try {
      const code = await requestCode({ email, purpose: 'magic_signup', ttlMs: MAGIC_SIGNUP_CODE_TTL_MS });
      const outcome = await sendCodeEmail({ to: email, code, purpose: 'magic_signup' });
      codeEmailSent = !!outcome.delivered;
      if (!codeEmailSent) emailError = outcome.error || 'We could not send the verification code.';
    } catch (err) {
      // A 429 from the code rate limit surfaces; a send failure stays
      // a plain 200 with the real outcome.
      if (err instanceof ApiError) throw err;
      console.error(`[magic-signup] resend failed for ${email}: ${err.message}`);
      codeEmailSent = false;
      emailError = err.message || 'We could not send the verification code.';
    }
    await query(`UPDATE signup_sessions SET status = 'otp_pending', last_step_at = now() WHERE id = $1`, [session.id]);
    res.json({
      ok: true,
      codeEmailSent,
      ...(emailError ? { emailError } : {}),
      message: codeEmailSent ? 'A new code is on its way — it expires in 10 minutes.' : 'We could not send the code — email billing@zenvydigitals.online',
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/public/verify-email { email, code }
 * Checks the signup code, marks the account verified, sends the
 * welcome + notify emails (best-effort), signs the user in and
 * returns the clinic.
 */
router.post('/verify-email', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, 'A valid email address is required.');
    if (!code) throw new ApiError(400, 'Enter the 6-digit code we emailed you.');
    await verifyCode({ email, purpose: 'signup_verify', code });

    const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
    if (rows.length === 0) throw new ApiError(400, 'That code is not correct or has expired.');
    const user = rows[0];
    const updated = await query(
      'UPDATE users SET email_verified = TRUE WHERE id = $1 RETURNING id, clinic_id, name, email, role, token_version',
      [user.id]
    );
    const verifiedUser = updated.rows[0];
    const clinicRows = verifiedUser.clinic_id
      ? await query('SELECT * FROM clinics WHERE id = $1', [verifiedUser.clinic_id])
      : { rows: [] };
    const clinic = clinicRows.rows[0] || null;

    await audit(query, {
      actor: verifiedUser, clinicId: verifiedUser.clinic_id, entity: 'user', entityId: verifiedUser.id,
      action: 'email-verify', detail: { email },
    });

    // Welcome + notify emails now (Pass 5 follow-up #2, moved from
    // signup to verification): only a proven inbox triggers them.
    // Best-effort — a failed send never blocks the sign-in.
    const cleanClinic = clinic ? cleanRow(clinic, [], ['trial_ends_at']) : null;
    if (clinic) {
      let sampleDataLoaded = false;
      try {
        const s = await query(
          'SELECT 1 FROM patients WHERE clinic_id = $1 AND is_demo = TRUE LIMIT 1',
          [clinic.id]
        );
        sampleDataLoaded = s.rows.length > 0;
      } catch (err) {
        console.error(`[signup] sample-data check failed for clinic ${clinic.id}: ${err.message}`);
      }
      try {
        await sendTrialEmails({
          clinic, user: verifiedUser, trialEndsAt: cleanClinic.trial_ends_at, sampleDataLoaded,
        });
      } catch (err) {
        console.error(`[signup] welcome emails failed after verification for clinic ${clinic.id}: ${err.message}`);
      }
    }

    setSessionCookie(res, signToken(verifiedUser));
    res.json({
      ok: true,
      user: cleanRow(verifiedUser),
      clinic: cleanClinic,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/public/resend-code { email }
 * Same generic response in every case — never reveals whether an
 * account exists or is already verified. Only an existing UNVERIFIED
 * account gets a fresh code. A 429 from the code rate limit may
 * surface (intended).
 */
router.post('/resend-code', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const generic = { ok: true, message: 'If an account exists for that email, a new code is on its way.' };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.json(generic);
    const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
    if (rows.length === 0 || rows[0].email_verified) return res.json(generic);
    try {
      const code = await requestCode({ email, purpose: 'signup_verify' });
      const outcome = await sendCodeEmail({ to: email, code, purpose: 'signup_verify' });
      if (outcome.delivered) return res.json({ ...generic, codeEmailSent: true });
      return res.json({
        ...generic,
        codeEmailSent: false,
        emailError: 'We could not send the verification code — email billing@zenvydigitals.online',
      });
    } catch (err) {
      // Rate limit (429) surfaces; a send failure stays a plain 200.
      if (err instanceof ApiError) throw err;
      console.error(`[signup] resend-code failed for ${email}: ${err.message}`);
      return res.json({
        ...generic,
        codeEmailSent: false,
        emailError: 'We could not send the verification code — email billing@zenvydigitals.online',
      });
    }
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/public/forgot-password { email }
 * ALWAYS returns the same 200 body, whether the email exists or not.
 * Only an existing account gets a reset code (best-effort, silent
 * send failures). The audit row is internal and never user-visible.
 */
router.post('/forgot-password', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const generic = { ok: true, message: 'If an account exists for that email, a reset code is on its way. Check your inbox (and spam).' };
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
      if (rows.length > 0) {
        const user = rows[0];
        try {
          const code = await requestCode({ email, purpose: 'password_reset' });
          await sendCodeEmail({ to: email, code, purpose: 'password_reset' });
        } catch (err) {
          // Best-effort: a rate limit or send failure never changes
          // the response — the user retries, or contacts Zenvy.
          console.error(`[signup] reset code failed for ${email}: ${err.message}`);
        }
        try {
          await audit(query, {
            actor: user, clinicId: user.clinic_id, entity: 'user', entityId: user.id,
            action: 'password-reset-request', detail: { email },
          });
        } catch (err) {
          console.error(`[signup] audit of reset request failed for ${email}: ${err.message}`);
        }
      }
    }
    res.json(generic);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/public/reset-password { email, code, newPassword }
 * Verifies the reset code, then sets the new password, bumps
 * token_version (invalidates ALL sessions everywhere) and marks the
 * account verified (proving email ownership verifies it too).
 * Does NOT sign the user in — they sign in with the new password.
 * Failures are the generic verifyCode errors — never revealing
 * whether the email exists.
 */
router.post('/reset-password', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    const newPassword = String(req.body.newPassword || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, 'A valid email address is required.');
    // Pass 21 — strong passwords (12+ chars, upper + lower + number + special).
    validateStrongPassword(newPassword);
    if (!code) throw new ApiError(400, 'Enter the 6-digit code we emailed you.');
    await verifyCode({ email, purpose: 'password_reset', code });

    const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
    if (rows.length === 0) throw new ApiError(400, 'That code is not correct or has expired.');
    const user = rows[0];
    const hash = await hashPassword(newPassword);
    await query(
      `UPDATE users SET password_hash = $1, token_version = token_version + 1, email_verified = TRUE
        WHERE id = $2`,
      [hash, user.id]
    );
    await audit(query, {
      actor: user, clinicId: user.clinic_id, entity: 'user', entityId: user.id,
      action: 'password-reset', detail: { email },
    });
    res.json({ ok: true, message: 'Password updated — sign in with your new password.' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
