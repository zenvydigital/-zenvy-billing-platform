'use strict';

/**
 * Referral system — clinic side (Pass 21).
 *
 * Mounted at /api/clinics/:clinicId (see src/app.js). Clinic-scoped;
 * any clinic member may read their own link (it is meant to be shared).
 *
 *   GET /referral — the clinic's referral code + link + how much it
 *                    has earned. The link points at the marketing
 *                    site (Website 1): https://zenvydigitals.online/?ref=<code>
 *                    — the app only stores the code.
 *
 * The $50 credit itself is paid by maybeCreditReferral
 * (src/referrals.js) when a referred clinic becomes paid — hooked
 * into the Paddle webhook and the Super Admin's activate-paid.
 */

const express = require('express');
const { query } = require('../db');
const { requireAuth, loadClinic } = require('../middleware');
const {
  REFERRAL_CREDIT_CENTS, referralLink, getOrCreateReferralCode,
} = require('../referrals');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic);

router.get('/referral', async (req, res, next) => {
  try {
    const code = await getOrCreateReferralCode(query, req.clinic.id);
    const earned = (await query(
      `SELECT COALESCE(SUM(credit_amount_cents), 0)::int AS total_cents,
              COUNT(*) FILTER (WHERE status = 'credited')::int AS credited,
              COUNT(*) FILTER (WHERE status = 'pending')::int AS pending
         FROM clinic_referrals WHERE referrer_clinic_id = $1`,
      [req.clinic.id]
    )).rows[0];
    const recent = (await query(
      `SELECT referred_email, status, credit_amount_cents, created_at, credited_at
         FROM clinic_referrals WHERE referrer_clinic_id = $1
        ORDER BY created_at DESC LIMIT 10`,
      [req.clinic.id]
    )).rows;
    res.json({
      ok: true,
      referral: {
        code,
        link: referralLink(code),
        creditCents: REFERRAL_CREDIT_CENTS,
        creditDollars: REFERRAL_CREDIT_CENTS / 100,
        earnedCents: Number(earned.total_cents) || 0,
        creditedCount: Number(earned.credited) || 0,
        pendingCount: Number(earned.pending) || 0,
        recent,
      },
      note: 'Share your link — when a referred US ABA clinic subscribes and pays, $50 is credited to your Prepaid Claim Wallet.',
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
