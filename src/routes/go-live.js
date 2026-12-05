'use strict';

/**
 * Go-Live checklist (Pass 22, Step 3) — the 1-click "Go Live &
 * Submit Real Claims" upgrade.
 *
 * Mounted at /api/clinics/:clinicId (see src/app.js). Clinic-scoped
 * + requireWrite (the check can flip the unlock, so it is a write).
 *
 *   POST /go-live-check
 *        → the three checklist items, each done/pending, and whether
 *          the clinic is unlocked. When all three are done the
 *          clinic's live_stedi_unlocked flips to true HERE (the
 *          Pass 21 unlock check, reused — never a second gate) and
 *          the linked signup session (if any) moves to 'live'.
 *
 * The three items — each one is an EXISTING flow, only surfaced here:
 *   (1) HIPAA BAA & Terms signed (POST /baa-sign, Pass 21).
 *   (2) Monthly plan + card attached: the subscription is ACTIVE —
 *       paying through Paddle means a card was attached and charged
 *       at checkout (3D Secure), so 'active' is the observable state.
 *   (3) Prepaid Claim Wallet topped up: balance > 0 (POST
 *       /wallet/topup, Pass 19).
 * The checklist never re-implements any of the three — it only reads
 * their state and points the clinic at the flow that completes them.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow } = require('../util');
const { requireAuth, requireWrite, loadClinic } = require('../middleware');
const { audit } = require('../audit');
const { checkLiveStediUnlocked } = require('../npi');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic);

router.post('/go-live-check', requireWrite, async (req, res, next) => {
  try {
    const clinicId = req.clinic.id;
    const fresh = (await query('SELECT * FROM clinics WHERE id = $1', [clinicId])).rows[0];
    if (!fresh) throw new ApiError(404, 'Clinic not found.');
    const wallet = (await query(
      'SELECT balance_cents FROM claim_wallets WHERE clinic_id = $1',
      [clinicId]
    )).rows[0];
    const balanceCents = wallet ? Number(wallet.balance_cents) || 0 : 0;

    const checklist = {
      baa: {
        done: fresh.baa_signed === true,
        label: 'Digital HIPAA BAA & Terms Acceptance',
        detail: fresh.baa_signed
          ? `Signed${fresh.baa_signed_at ? ` on ${String(fresh.baa_signed_at).slice(0, 10)}` : ''} — timestamp and IP recorded.`
          : 'Not signed yet — sign below (1-click e-signature).',
      },
      plan: {
        done: fresh.subscription_status === 'active',
        label: 'Monthly Plan + Clinic Credit Card Attachment',
        detail: fresh.subscription_status === 'active'
          ? 'Subscription active — your card was attached and charged through Paddle (3D Secure).'
          : 'No active subscription yet — choose a plan and attach your card on the Subscribe page.',
      },
      wallet: {
        done: balanceCents > 0,
        label: 'Prepaid Claim Wallet Initial Top-Up',
        detail: balanceCents > 0
          ? `Wallet balance $${(balanceCents / 100).toFixed(2)} — ready for overage claims.`
          : 'Wallet is empty — top up $50 or $100 below.',
      },
    };
    const allDone = checklist.baa.done && checklist.plan.done && checklist.wallet.done;

    let unlocked = fresh.live_stedi_unlocked === true;
    if (allDone && !unlocked) {
      // The Pass 21 unlock check, reused — it re-verifies all three
      // gates (NPI verified + paid + wallet topped up + BAA signed)
      // and only then flips the flag. Never a partial unlock.
      const { unlocked: nowUnlocked, missing } = await checkLiveStediUnlocked(query, fresh, balanceCents);
      if (nowUnlocked) {
        const updated = (await query(
          `UPDATE clinics SET live_stedi_unlocked = TRUE, updated_at = now() WHERE id = $1 RETURNING *`,
          [clinicId]
        )).rows[0];
        unlocked = true;
        await audit(query, {
          actor: req.user, clinicId, entity: 'clinic', entityId: clinicId,
          action: 'go-live-unlock', detail: { source: 'go-live-checklist', npiVerified: true, paid: true, walletToppedUp: true, baaSigned: true },
        });
        // The wizard session that started this clinic is done too.
        await query(
          `UPDATE signup_sessions SET status = 'live', last_step_at = now()
            WHERE clinic_id = $1 AND status = 'active'`,
          [clinicId]
        );
        res.json({
          ok: true,
          checklist,
          allDone,
          liveStediUnlocked: true,
          clinic: cleanRow(updated, [], ['trial_ends_at']),
          note: 'Live — real claim submissions unlocked.',
        });
        return;
      }
      // All three checklist items read done but the gate still fails
      // (e.g. the NPI was never verified) — say exactly what is left.
      res.json({
        ok: true,
        checklist,
        allDone,
        liveStediUnlocked: false,
        missingGates: missing,
        clinic: cleanRow(fresh, [], ['trial_ends_at']),
        note: `Almost there — the checklist is done but live Stedi still needs: ${missing.join(', ')}.`,
      });
      return;
    }
    res.json({
      ok: true,
      checklist,
      allDone,
      liveStediUnlocked: unlocked,
      clinic: cleanRow(fresh, [], ['trial_ends_at']),
      note: unlocked
        ? 'Live — real claim submissions unlocked.'
        : 'Complete the three steps above to unlock live Stedi billing.',
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
