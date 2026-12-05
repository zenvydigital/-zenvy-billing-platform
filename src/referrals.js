'use strict';

/**
 * Referral system (Pass 21) — "Refer & Earn $50".
 *
 * Every active clinic gets a unique referral link. When a referred
 * US ABA clinic subscribes (pays the $500/month plan), the referrer's
 * Prepaid Claim Wallet is credited $50. The credit is the owner's
 * default ($50, inside the $50–$100 range he gave) — NOT the old
 * $250 idea, which was never built and is superseded.
 *
 * Flow:
 *   1. GET /referral gives the clinic its code + link
 *      (https://zenvydigitals.online/?ref=<code> — a Website 1 URL;
 *      the app only stores the code, on clinics.referral_code).
 *   2. A signup carrying ?ref=<code> (or referralCode in the body)
 *      creates a clinic_referrals row: status 'pending'.
 *   3. When the referred clinic's subscription becomes paid — the
 *      Paddle webhook flipping subscription_status to 'active', or
 *      the Super Admin's activate-paid — maybeCreditReferral runs:
 *      the row flips to 'subscribed', the referrer's wallet is
 *      credited $50 as a 'referral_credit' transaction, and the row
 *      becomes 'credited' with credited_at. Only 'pending' rows are
 *      ever processed, so a second call (a renewal, a re-activation)
 *      can never credit twice.
 */

const crypto = require('node:crypto');
const { ApiError } = require('./util');
const { getOrCreateWallet, recordTransaction } = require('./wallet');

/** The referral credit: $50 (5000 cents) to the referrer's wallet. */
const REFERRAL_CREDIT_CENTS = 5000;
/** The referral link points at the marketing site (Website 1). */
const REFERRAL_LINK_BASE = 'https://zenvydigitals.online/?ref=';

/** Short, URL-safe, uppercase code (8 chars, no look-alike letters). */
function generateReferralCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (const b of bytes) code += alphabet[b % alphabet.length];
  return code;
}

function referralLink(code) {
  return `${REFERRAL_LINK_BASE}${code}`;
}

/**
 * The clinic's referral code, creating one when it has none yet.
 * The code is the clinic's to share — it never changes once set.
 */
async function getOrCreateReferralCode(q, clinicId) {
  const existing = (await q('SELECT referral_code FROM clinics WHERE id = $1', [clinicId])).rows[0];
  if (!existing) throw new ApiError(404, 'Clinic not found.');
  if (existing.referral_code) return existing.referral_code;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = generateReferralCode();
    const updated = await q(
      `UPDATE clinics SET referral_code = $2, updated_at = now()
        WHERE id = $1 AND referral_code IS NULL RETURNING referral_code`,
      [clinicId, code]
    );
    if (updated.rows.length > 0) return updated.rows[0].referral_code;
    const again = (await q('SELECT referral_code FROM clinics WHERE id = $1', [clinicId])).rows[0];
    if (again && again.referral_code) return again.referral_code;
  }
  throw new ApiError(500, 'Could not generate a referral code — please try again.');
}

/** The clinic that owns a referral code, or null (an unknown code is never an error at signup). */
async function findReferrerByCode(q, code) {
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return null;
  const { rows } = await q('SELECT * FROM clinics WHERE referral_code = $1', [clean]);
  return rows[0] || null;
}

/**
 * Record a signup that arrived with a referral code: a 'pending'
 * clinic_referrals row (referrer, code, the new clinic's email +
 * id). A code that matches no clinic, or a clinic referring itself,
 * is ignored silently — a bad link never blocks a signup.
 */
async function recordSignupReferral(q, { code, referredEmail, referredClinicId }) {
  const referrer = await findReferrerByCode(q, code);
  if (!referrer) return null;
  if (Number(referrer.id) === Number(referredClinicId)) return null;
  const { rows } = await q(
    `INSERT INTO clinic_referrals (referrer_clinic_id, referral_code, referred_email, referred_clinic_id, status, credit_amount_cents)
     VALUES ($1, $2, $3, $4, 'pending', $5) RETURNING *`,
    [referrer.id, referrer.referral_code, String(referredEmail || '').trim().toLowerCase(), referredClinicId, REFERRAL_CREDIT_CENTS]
  );
  return rows[0];
}

/**
 * Credit the referrer when a referred clinic becomes paid. Runs from
 * the Paddle webhook (subscription flips to 'active') and from the
 * Super Admin's activate-paid. Idempotent: only a 'pending' row is
 * processed, so renewals and re-activations never credit twice.
 * Returns the referral row (now 'credited') or null when there was
 * no pending referral for this clinic.
 */
async function maybeCreditReferral(q, clinicId) {
  const pending = (await q(
    `SELECT * FROM clinic_referrals
      WHERE referred_clinic_id = $1 AND status = 'pending'
      ORDER BY created_at ASC LIMIT 1`,
    [clinicId]
  )).rows[0];
  if (!pending) return null;
  await q(`UPDATE clinic_referrals SET status = 'subscribed' WHERE id = $1`, [pending.id]);
  const wallet = await getOrCreateWallet(q, pending.referrer_clinic_id);
  const updated = await q(
    `UPDATE claim_wallets SET balance_cents = balance_cents + $2::int, updated_at = now()
      WHERE clinic_id = $1 RETURNING *`,
    [pending.referrer_clinic_id, REFERRAL_CREDIT_CENTS]
  );
  const after = updated.rows[0] || wallet;
  await recordTransaction(q, wallet.id, {
    type: 'referral_credit', status: 'completed', amountCents: REFERRAL_CREDIT_CENTS,
    balanceAfterCents: after.balance_cents,
    description: `Referral credit — $${(REFERRAL_CREDIT_CENTS / 100).toFixed(2)} for a referred clinic that subscribed (${pending.referred_email || `clinic #${clinicId}`}).`,
  });
  const { rows } = await q(
    `UPDATE clinic_referrals SET status = 'credited', credited_at = now() WHERE id = $1 RETURNING *`,
    [pending.id]
  );
  return rows[0];
}

module.exports = {
  REFERRAL_CREDIT_CENTS,
  REFERRAL_LINK_BASE,
  generateReferralCode,
  referralLink,
  getOrCreateReferralCode,
  findReferrerByCode,
  recordSignupReferral,
  maybeCreditReferral,
};
