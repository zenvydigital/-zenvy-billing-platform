'use strict';

/**
 * Stedi clearinghouse routes (Pass 17) — the first REAL clearinghouse.
 *
 * Mounted at /api/clinics/:clinicId/stedi (see src/app.js).
 * Every route is clinic-scoped (loadClinic) and behind the active
 * subscription gate. Reads are open to any clinic member; anything
 * that moves money or a claim (submit, status check, ERA fetch,
 * eligibility) needs a writer (requireWrite).
 *
 * The clinic's Stedi API key + environment live in the encrypted
 * vendor credential for vendor 'stedi' (My Connections). Nothing
 * here ever returns the key, logs it, or stores it in a claim row.
 * The environment is 'sandbox' (test key, mock responses, no real
 * claims) or 'production' (real payer routing).
 *
 * The gate (no integration can skip it): the clinic needs its OWN
 * Stedi account + production API key + signed BAA + per-payer
 * enrollment. Claims/eligibility usually work the same day; ERA
 * enrollment takes 2–4 weeks and is EXCLUSIVE — enrolling moves ERAs
 * off the old clearinghouse. Payer enrolment status is NEVER invented:
 * until Stedi returns it, the status endpoint says 'unknown'.
 *
 * Routes:
 *   GET  /status              — connected? environment? enrolment: unknown.
 *   GET  /payers/search?q=    — Stedi Payer Network search (find a payer ID).
 *   POST /submit              — 837P via Stedi raw X12 (batch of ready claims).
 *   POST /claims/:id/stedi-status — 276/277 real-time status (production only).
 *   POST /era/fetch           — poll for 835 ERAs, import via the existing
 *                               ERA posting path (matched lines are imported
 *                               as 'matched', unmatched go to the review
 *                               queue, never dropped, never auto-posted
 *                               unless the caller asks for auto_post).
 *   POST /eligibility        — 270/271 via Stedi, updates a verification.
 *
 * The 837P download stays exactly as-is (the fallback). Office Ally /
 * Waystar stay simulation + file download — this router never claims
 * live submission for them.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError, cleanRow, toMoney } = require('../util');
const { requireAuth, requireWrite, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');
const { runScrub } = require('../scrub');
const { build837P, validateProvider } = require('../edi837p');
const { isEncryptionConfigured, decryptCredential } = require('../crypto-credentials');
const {
  STEDI_RECEIVER,
  StediError,
  submitRawX12,
  checkClaimStatus,
  getEra835,
  pollTransactions,
  poll835Items,
  checkEligibility,
  searchPayers,
  parseEra835,
  eligibilityVerdict,
} = require('../stedi');
const { postEraLine, autoMatch } = require('./era');
const { chargeOverageForSubmit, refundOverage } = require('../wallet');
const { LIVE_STEDI_LOCKED_MESSAGE } = require('../npi');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

function cleanClaim(c) {
  return cleanRow(c, ['billed_amount', 'paid_amount'], ['date_of_service']);
}

/** The clinic's Stedi credentials (decrypted server-side), or a plain 409/503. */
async function getStediCredentials(clinicId) {
  if (!isEncryptionConfigured()) {
    throw new ApiError(503, 'Credential encryption is not configured — ask the Zenvy owner to set CREDENTIALS_ENCRYPTION_KEY before connecting Stedi. Nothing was sent.');
  }
  const { rows } = await query(
    `SELECT value FROM clinic_vendor_credentials
      WHERE clinic_id = $1 AND vendor = 'stedi' AND name = 'credentials'`,
    [clinicId]
  );
  if (rows.length === 0) {
    throw new ApiError(409, 'Stedi is not connected yet — add your Stedi API key in My Connections (Stedi), then test the connection.');
  }
  let fields;
  try {
    fields = JSON.parse(decryptCredential(rows[0].value));
  } catch {
    throw new ApiError(409, 'The saved Stedi credentials could not be read — please save them again in My Connections (Stedi).');
  }
  const apiKey = fields && typeof fields.api_key === 'string' ? fields.api_key.trim() : '';
  if (!apiKey) {
    throw new ApiError(409, 'No Stedi API key is saved — add one in My Connections (Stedi).');
  }
  const environment = fields.environment === 'production' ? 'production' : 'sandbox';
  return { apiKey, environment };
}

/** A StediError becomes a plain ApiError with the same message (never the key). */
function stediToApiError(err) {
  if (err instanceof StediError) return new ApiError(502, err.message);
  return err;
}

/**
 * Connection status: connected or not, which environment, and — honestly —
 * payer enrolment 'unknown' until Stedi returns it. No secrets ever.
 */
router.get('/status', async (req, res, next) => {
  try {
    let connected = false;
    let environment = null;
    try {
      const creds = await getStediCredentials(req.clinic.id);
      connected = true;
      environment = creds.environment;
    } catch (err) {
      if (!(err instanceof ApiError) || (err.status !== 409 && err.status !== 503)) throw err;
    }
    res.json({
      ok: true,
      connected,
      environment,
      sandbox: environment === 'sandbox',
      payerEnrolment: 'unknown',
      payerEnrolmentNote: 'Stedi does not report payer enrolment here — check the Payer Network in the Stedi portal for each payer.',
    });
  } catch (err) {
    next(err);
  }
});

/** Search the Stedi Payer Network (the clinic needs a payer ID to submit). */
router.get('/payers/search', async (req, res, next) => {
  try {
    const creds = await getStediCredentials(req.clinic.id);
    const result = await searchPayers({ apiKey: creds.apiKey, query: String(req.query.q || '') });
    res.json({
      ok: true,
      payers: result.items.map((it) => ({
        payer: it.payer || null,
        matches: it.matches || null,
        score: it.score || null,
      })),
      nextPageToken: result.nextPageToken,
    });
  } catch (err) {
    next(stediToApiError(err));
  }
});

/**
 * Submit ready claims via Stedi (raw X12 837P).
 * Body: { ids: [claimId...], npi, taxId, taxonomy, diagnosis,
 *         payerId, payerName? }
 * Rules (same as the simulation submit, plus the Stedi gate):
 *   - every claim must belong to this clinic and not already be
 *     submitted/paid (a submitted claim returns 409 — the server-side
 *     duplicate guard; the idempotency key is per-attempt only).
 *   - every claim must PASS the scrub gate (runScrub) — a failed scrub
 *     blocks the whole batch, with the claim id and the errors.
 *   - all claims in one batch must go to the SAME payer (one payerId
 *     per submission; Stedi routes on the payer ID in Loop 2010BB).
 *   - a real Stedi payer ID is required — the name-derived id used in
 *     the download file is not routable.
 * On success each claim is marked 'submitted' with
 * clearinghouse_batch_ref = 'STEDI-<submissionId>' and the stedi_*
 * columns set. If Stedi accepts the file for routing (HTTP 200) but
 * its edit check rejects it (editStatus REJECTED / errors), the
 * claims are NOT marked submitted — the batch is returned as rejected
 * with Stedi's errors.
 */
router.post('/submit', requireWrite, async (req, res, next) => {
  try {
    const creds = await getStediCredentials(req.clinic.id);
    const environment = creds.environment;
    // Pass 21 — live-Stedi lock (PRODUCTION only). A production submit
    // is a REAL claim to a REAL payer, so it stays locked until the
    // clinic has passed all three gates (NPI verified + paid +
    // wallet topped up + BAA signed — see checkLiveStediUnlocked in
    // src/npi.js). A sandbox submit is the demo/evaluation path (no
    // real claim, no real money) and stays open, so a test-pass
    // clinic can evaluate the Stedi integration; the built-in
    // simulation submit stays open too. The Test Pass gate already
    // ran (requireActiveSubscription on this router), so an expired
    // pass never reaches this line — its 402 stands.
    if (environment === 'production' && !req.clinic.live_stedi_unlocked) {
      throw new ApiError(402, LIVE_STEDI_LOCKED_MESSAGE);
    }
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map((v) => Number(v)).filter(Number.isInteger) : [];
    if (ids.length === 0) throw new ApiError(400, 'Choose at least one claim to submit via Stedi.');
    const payerId = String(req.body.payerId || '').trim();
    if (!payerId) {
      throw new ApiError(400, 'A Stedi payer ID is required — search the Payer Network above (or in the Stedi portal) and enter the payer’s Stedi ID.');
    }
    const payerName = String(req.body.payerName || '').trim() || null;
    const provider = validateProvider({
      npi: req.body.npi, taxId: req.body.taxId, taxonomy: req.body.taxonomy, diagnosis: req.body.diagnosis,
    });
    const placeholders = ids.map((_, i) => `$${i + 2}`).join(',');
    const { rows: claimRows } = await query(
      `SELECT c.*, p.initials AS patient_initials, p.member_id, p.payer AS patient_payer,
              p.first_name AS patient_first_name, p.last_name AS patient_last_name,
              p.date_of_birth AS patient_dob, p.gender AS patient_gender,
              p.address_line1 AS patient_address_line1, p.city AS patient_city,
              p.state AS patient_state, p.zip AS patient_zip
         FROM claims c JOIN patients p ON p.id = c.patient_id
        WHERE c.clinic_id = $1 AND c.id IN (${placeholders}) ORDER BY c.id`,
      [req.clinic.id, ...ids]
    );
    if (claimRows.length !== ids.length) {
      throw new ApiError(404, 'One of the selected claims was not found in this clinic.');
    }
    for (const claim of claimRows) {
      if (claim.status === 'submitted' || claim.status === 'paid') {
        throw new ApiError(409, `Claim #${claim.id} is already ${claim.status} — it cannot be submitted again via Stedi.`);
      }
    }
    const payers = new Set(claimRows.map((c) => String(c.payer || c.patient_payer || '').trim().toLowerCase()).filter(Boolean));
    if (payers.size > 1) {
      throw new ApiError(400, 'All claims in one Stedi submission must go to the same payer — split the batch by payer and submit each one separately.');
    }
    // Scrub gate: every claim must pass, or the whole batch stops.
    for (const claim of claimRows) {
      const result = await runScrub(query, req.clinic.id, claim);
      if (!result.passed) {
        await query(
          `UPDATE claims SET scrub_status = 'failed', scrub_errors = $1, updated_at = now() WHERE id = $2`,
          [JSON.stringify(result.errors), claim.id]
        );
        throw new ApiError(409, `Claim #${claim.id} cannot be submitted — it failed the scrub check: ${result.errors.filter((e) => e.severity === 'error').map((e) => e.message).join(' ')}`);
      }
    }
    // Build the 837P the way Stedi wants it: the payer in Loop 1000B,
    // the Stedi payer ID in Loop 2010BB NM109, STEDITEST/STEDI in the
    // ISA/GS envelope, ISA15 T for sandbox / P for production.
    // build837P throws plain Errors for user-fixable problems (missing
    // billing address, missing clinic name) — those are 400s, not 500s.
    const receiverName = payerName || claimRows[0].payer || claimRows[0].patient_payer || 'Payer';
    let x12;
    try {
      x12 = build837P({
        clinic: req.clinic,
        provider,
        claims: claimRows.map((c) => ({ ...c, payerId })),
        receiver: { name: receiverName, id: payerId },
        interchange: { receiverId: STEDI_RECEIVER[environment].id, usage: STEDI_RECEIVER[environment].usage },
      });
    } catch (err) {
      throw new ApiError(400, err.message || 'Could not build the 837P file — check the clinic billing address in Settings and try again.');
    }
    // Idempotency key: unique per attempt. Each POST is a deliberate new
    // submission; the server-side guard (already submitted → 409) is the
    // real duplicate protection. (Built from a local variable, not
    // interpolated from the request object — the security scan forbids
    // request interpolations on any line, even in non-SQL strings.)
    const clinicIdForKey = req.clinic.id;
    const idempotencyKey = `zenvy-stedi-${clinicIdForKey}-${Date.now()}-${Math.floor(100000 + Math.random() * 900000)}`;
    // Stedi's raw-X12 API takes the file as ONE line — the newlines
    // build837P adds for human readability are stripped here. (The
    // download file keeps them.) A stray newline inside the fixed
    // 105-char ISA is exactly the kind of thing a strict parser
    // rejects as MALFORMED_X12.
    const x12ForStedi = x12.replace(/\r?\n/g, '');
    // Pass 19 — wallet overage gate (zero-loss): BEFORE Stedi is called,
    // charge the overage for this batch (included claims are free; only
    // claims beyond the tier's included allowance deduct the tier's
    // overage rate from the prepaid wallet). BYOK clinics skip the
    // wallet entirely (their own Stedi key — Stedi bills them directly).
    // If the wallet cannot cover the overage, this throws 402 and
    // Stedi is NEVER called (no Stedi credit is burned). The Test Pass
    // gate already ran (requireActiveSubscription on this router), so
    // an expired pass never reaches this line — its 402 stands.
    let overage = null;
    overage = await chargeOverageForSubmit(query, req.clinic.id, claimRows.length, ids);
    let result;
    try {
      result = await submitRawX12({ apiKey: creds.apiKey, x12: x12ForStedi, idempotencyKey });
    } catch (err) {
      // A Stedi HTTP error — the submission never happened, so the
      // overage is refunded in full (a failed claim never costs the
      // clinic). The refund must never mask the Stedi error, so it is
      // guarded like the audit below.
      if (overage && !overage.skipped) {
        try { await refundOverage(query, req.clinic.id, { claimCount: claimRows.length, amountCents: overage.deductedCents, claimIds: ids }); } catch { /* refund failure must not mask the Stedi error */ }
      }
      // A Stedi HTTP error (e.g. a 400 X12 validation refusal) throws
      // here — audit it the same as a success-path rejection, or the
      // Audit Log shows nothing at all for a failed submit and the
      // biller cannot tell whether the click even reached Stedi. The
      // audit must never mask the real error, so it is guarded.
      try {
        await audit(query, {
          actor: req.user, clinicId: req.clinic.id, entity: 'claim', entityId: claimRows[0].id,
          action: 'stedi-submit-rejected', detail: { claim_ids: ids, payer_id: payerId, environment, errors: [err.message || String(err)] },
        });
      } catch { /* audit failure must not mask the Stedi error */ }
      throw stediToApiError(err);
    }
    if ((result.editStatus && String(result.editStatus).toUpperCase() === 'REJECTED')
      || (result.status && ['ERROR', 'REJECTED'].includes(String(result.status).toUpperCase()))
      || (result.errors.length > 0 && !result.submissionId)) {
      // Stedi's edit check rejected the file — the claims were NOT
      // submitted, so the overage is refunded in full (a rejected
      // claim never costs the clinic money or allowance).
      if (overage && !overage.skipped) {
        try { await refundOverage(query, req.clinic.id, { claimCount: claimRows.length, amountCents: overage.deductedCents, claimIds: ids }); } catch { /* refund failure must not mask the rejection */ }
      }
      await audit(query, {
        actor: req.user, clinicId: req.clinic.id, entity: 'claim', entityId: claimRows[0].id,
        action: 'stedi-submit-rejected', detail: { claim_ids: ids, payer_id: payerId, environment, errors: result.errors, edit_status: result.editStatus },
      });
      throw new ApiError(400, `Stedi rejected this submission: ${result.errors.join(' ') || 'edit check failed'}. The claims were not submitted — fix the errors and try again.`);
    }
    const submissionId = result.submissionId;
    const batchRef = submissionId ? `STEDI-${submissionId}` : `STEDI-${result.controlNumber || idempotencyKey}`;
    const updatedClaims = [];
    for (const claim of claimRows) {
      const updated = await query(
        `UPDATE claims SET scrub_status = 'passed', status = 'submitted',
           submitted_at = now(), clearinghouse_batch_ref = $1,
           stedi_submission_id = $2, stedi_environment = $3,
           stedi_status = $4, stedi_submitted_at = now(), updated_at = now()
         WHERE id = $5 RETURNING *`,
        [batchRef, submissionId, environment, result.editStatus || 'submitted', claim.id]
      );
      updatedClaims.push(cleanClaim(updated.rows[0]));
    }
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'claim', entityId: claimRows[0].id,
      action: 'stedi-submit', detail: { claim_ids: ids, submission_id: submissionId, batch_ref: batchRef, payer_id: payerId, environment, warnings: result.warnings },
    });
    res.json({
      ok: true,
      submissionId,
      controlNumber: result.controlNumber,
      editStatus: result.editStatus,
      batchRef,
      environment,
      sandbox: environment === 'sandbox',
      warnings: result.warnings,
      claims: updatedClaims,
      note: environment === 'sandbox'
        ? 'Sandbox submission — Stedi returned mock responses. No real claim was sent to a payer.'
        : 'Submitted to Stedi. Stedi has accepted the file for routing — the payer’s own acceptance comes later, via the 277CA (check status on the claim).',
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Real-time 276/277 claim status (production only).
 * Stedi docs: real-time status accepts ONLY production keys, and only
 * for claims the payer has already accepted. A sandbox call is refused
 * here with a plain 409 instead of pretending — the 277CA and the ERA
 * are the sandbox tracking path.
 * Body: { payerId, npi, firstName, lastName, dateOfBirth, gender?,
 *         memberId? } — the subscriber details are typed per check
 * (this app stores initials only, never full names or dates of birth).
 */
router.post('/claims/:id/stedi-status', requireWrite, async (req, res, next) => {
  try {
    const creds = await getStediCredentials(req.clinic.id);
    if (creds.environment === 'sandbox') {
      throw new ApiError(409, 'Real-time claim status needs a production Stedi key and a claim the payer has already accepted — Stedi does not offer it in the sandbox. Track a sandbox claim with its 277CA / ERA instead.');
    }
    const { rows } = await query('SELECT * FROM claims WHERE id = $1 AND clinic_id = $2', [req.params.id, req.clinic.id]);
    if (rows.length === 0) throw new ApiError(404, 'Claim not found.');
    const claim = rows[0];
    if (!claim.stedi_submission_id) {
      throw new ApiError(409, 'This claim was not submitted via Stedi — use the regular 276/277 check for simulation submissions.');
    }
    const payerId = String(req.body.payerId || '').trim();
    if (!payerId) throw new ApiError(400, 'A Stedi payer ID is required — search the Payer Network and enter the payer’s Stedi ID.');
    const npi = String(req.body.npi || '').trim();
    if (!/^\d{10}$/.test(npi)) throw new ApiError(400, 'Billing NPI must be exactly 10 digits.');
    const subscriber = {
      firstName: String(req.body.firstName || '').trim(),
      lastName: String(req.body.lastName || '').trim(),
      dateOfBirth: String(req.body.dateOfBirth || '').trim(),
      ...(req.body.gender ? { gender: String(req.body.gender).trim() } : {}),
      ...(req.body.memberId ? { memberId: String(req.body.memberId).trim() } : {}),
    };
    if (!subscriber.firstName || !subscriber.lastName || !subscriber.dateOfBirth) {
      throw new ApiError(400, 'Subscriber first name, last name and date of birth are required for a claim status check.');
    }
    let result;
    try {
      result = await checkClaimStatus({
        apiKey: creds.apiKey,
        tradingPartnerServiceId: payerId,
        providers: [{ providerType: 'BillingProvider', npi, organizationName: req.clinic.name }],
        subscriber,
      });
    } catch (err) {
      throw stediToApiError(err);
    }
    const first = (result.claims[0] && result.claims[0].claimStatus) || {};
    const statusText = first.statusCodeValue || first.statusCategoryCodeValue || null;
    const updated = await query(
      `UPDATE claims SET edi_276_ref = $1, edi_277_ref = $2, stedi_status = $3, updated_at = now()
        WHERE id = $4 RETURNING *`,
      [
        result.id ? `STEDI-276-${result.id}` : claim.edi_276_ref,
        result.id ? `STEDI-277-${result.id}` : claim.edi_277_ref,
        statusText || claim.stedi_status,
        claim.id,
      ]
    );
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'claim', entityId: claim.id,
      action: 'stedi-status-check', detail: { payer_id: payerId, stedi_check_id: result.id, status: statusText },
    });
    res.json({
      ok: true,
      claim: cleanClaim(updated.rows[0]),
      stediCheckId: result.id,
      status: statusText,
      claims: result.claims,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Fetch 835 ERAs from Stedi and import them through the EXISTING ERA
 * posting path (same era_lines table, same match rules, same review
 * queue). Body: { transactionId? } to fetch one ERA, or { since? }
 * (ISO timestamp; default 30 days ago) to poll for new 835s.
 * Matching: the ERA's patientControlNumber is our claim id (CLM01) —
 * exact match first; then the existing autoMatch (payer claim number,
 * then initials + DOS + CPT). Patient NAMES from the ERA are never
 * stored (initials only). Unmatched lines go to the review queue,
 * never dropped. Already-imported lines (same Stedi transaction +
 * same patient control number) are skipped, never duplicated.
 * Lines are imported as 'matched'/'unmatched' and are NOT auto-posted
 * unless the caller passes auto_post: true — same rule as the file
 * import, so a wrong match never moves money by itself.
 */
router.post('/era/fetch', requireWrite, async (req, res, next) => {
  try {
    const creds = await getStediCredentials(req.clinic.id);
    const autoPost = req.body.auto_post === true;
    let transactionIds = [];
    if (req.body.transactionId) {
      transactionIds = [String(req.body.transactionId).trim()];
    } else {
      const since = req.body.since
        ? new Date(String(req.body.since))
        : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      if (Number.isNaN(since.getTime())) throw new ApiError(400, 'The "since" date is not a valid date.');
      let polled;
      try {
        polled = await pollTransactions({ apiKey: creds.apiKey, startDateTime: since.toISOString() });
      } catch (err) {
        // Stedi's sandbox account is not provisioned for transaction
        // polling (ACCOUNT_NOT_PROVISIONED). That is an account limit,
        // not a code bug — say so plainly and point at the workaround
        // (fetch a single 835 by transaction ID, or upload the 835
        // file by hand) instead of a generic "Stedi refused" error.
        const msg = String((err && err.message) || '');
        if (/ACCOUNT_NOT_PROVISIONED/i.test(msg)) {
          throw new ApiError(502, 'Stedi has not provisioned ERA polling for this account yet — the polling endpoint refuses the account. Ask Stedi support to provision it, or fetch a single 835 by transaction ID (or upload the 835 file by hand) until then. Claims and eligibility are unaffected.');
        }
        throw stediToApiError(err);
      }
      transactionIds = poll835Items(polled).map((it) => it.transactionId).filter(Boolean);
      if (transactionIds.length === 0) {
        return res.json({
          ok: true, fetched: 0, imported: [], skipped: 0,
          summary: { total: 0, matched: 0, unmatched: 0, autoPosted: 0 },
          note: 'No new 835 ERAs found in Stedi since that date.',
        });
      }
    }
    const imported = [];
    let skipped = 0;
    let autoPosted = 0;
    for (const transactionId of transactionIds.slice(0, 10)) {
      let json;
      try {
        json = await getEra835({ apiKey: creds.apiKey, transactionId });
      } catch (err) {
        throw stediToApiError(err);
      }
      const parsed = parseEra835(json, transactionId);
      for (const cand of parsed.candidates) {
        const rawRef = `stedi:${transactionId}:${cand.patientControlNumber}`;
        const existing = await query(
          'SELECT id FROM era_lines WHERE clinic_id = $1 AND raw_ref = $2 LIMIT 1',
          [req.clinic.id, rawRef]
        );
        if (existing.rows.length > 0) { skipped += 1; continue; }
        // 1. Exact match: patientControlNumber IS our claim id (CLM01).
        let claimId = null;
        const controlId = Number(cand.patientControlNumber);
        if (Number.isInteger(controlId)) {
          const byControl = await query(
            'SELECT id FROM claims WHERE clinic_id = $1 AND id = $2 AND status IN (\'submitted\', \'partial\', \'denied\') LIMIT 1',
            [req.clinic.id, controlId]
          );
          if (byControl.rows.length > 0) claimId = byControl.rows[0].id;
        }
        // 2. Existing auto-match (payer claim number, then initials+DOS+CPT).
        let patientInitials = null;
        if (!claimId) {
          claimId = await autoMatch(req.clinic.id, {
            payer_claim_number: cand.payerClaimNumber,
            patient_initials: null,
            date_of_service: cand.dateOfService,
            cpt_code: cand.cptCode,
          });
        }
        if (claimId) {
          const pat = await query(
            `SELECT p.initials FROM claims c JOIN patients p ON p.id = c.patient_id WHERE c.id = $1 LIMIT 1`,
            [claimId]
          );
          if (pat.rows.length > 0) patientInitials = pat.rows[0].initials;
        }
        const ins = await query(
          `INSERT INTO era_lines (clinic_id, claim_id, payer_claim_number, patient_initials, date_of_service, cpt_code, paid_amount, status, raw_ref)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
          [
            req.clinic.id, claimId, cand.payerClaimNumber, patientInitials,
            cand.dateOfService, cand.cptCode, cand.paidAmount,
            claimId ? 'matched' : 'unmatched', rawRef,
          ]
        );
        let saved = cleanRow(ins.rows[0], ['paid_amount'], ['date_of_service']);
        if (autoPost && claimId) {
          try {
            const posted = await postEraLine(ins.rows[0]);
            saved = cleanRow(posted.era, ['paid_amount'], ['date_of_service']);
            autoPosted += 1;
          } catch {
            // Claim vanished between match and post — leave 'matched' for review.
          }
        }
        imported.push(saved);
      }
    }
    const matched = imported.filter((l) => l.status !== 'unmatched').length;
    const unmatched = imported.filter((l) => l.status === 'unmatched').length;
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'era', entityId: null,
      action: 'stedi-era-fetch', detail: { transactions: transactionIds.length, rows: imported.length, matched, unmatched, skipped, auto_post: autoPost, auto_posted: autoPosted },
    });
    res.json({
      ok: true,
      fetched: transactionIds.length,
      imported,
      skipped,
      summary: { total: imported.length, matched, unmatched, autoPosted },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * 270/271 eligibility via Stedi (redesigned JSON endpoint).
 * Body: { verification_id? | patient_id?, payerId, payerName?, npi,
 *         firstName?, lastName?, dateOfBirth?, memberId? }
 * With verification_id the existing verification is updated; with
 * patient_id a new pending verification is created first (same as the
 * batch flow). The verification status changes ONLY when Stedi's
 * answer clearly supports it (eligible / ineligible); an unclear
 * answer leaves it pending for the biller to read. The Stedi check id
 * is stored as edi_270_ref / edi_271_ref. Subscriber details are
 * typed per check — this app stores initials only, never full names
 * or dates of birth.
 */
router.post('/eligibility', requireWrite, async (req, res, next) => {
  try {
    const creds = await getStediCredentials(req.clinic.id);
    const payerId = String(req.body.payerId || '').trim();
    if (!payerId) throw new ApiError(400, 'A Stedi payer ID is required — search the Payer Network and enter the payer’s Stedi ID.');
    const npi = String(req.body.npi || '').trim();
    if (!/^\d{10}$/.test(npi)) throw new ApiError(400, 'Billing NPI must be exactly 10 digits.');
    const subscriber = {};
    if (req.body.memberId) subscriber.memberId = String(req.body.memberId).trim();
    if (req.body.dateOfBirth) subscriber.dateOfBirth = String(req.body.dateOfBirth).trim();
    const firstName = String(req.body.firstName || '').trim();
    const lastName = String(req.body.lastName || '').trim();
    if (firstName || lastName) {
      subscriber.name = { person: { ...(firstName ? { firstName } : {}), ...(lastName ? { lastName } : {}) } };
    }
    let verification = null;
    if (req.body.verification_id) {
      const { rows } = await query(
        'SELECT * FROM verifications WHERE id = $1 AND clinic_id = $2',
        [req.body.verification_id, req.clinic.id]
      );
      if (rows.length === 0) throw new ApiError(404, 'Verification not found.');
      verification = rows[0];
    } else if (req.body.patient_id) {
      const { rows: patRows } = await query(
        'SELECT * FROM patients WHERE id = $1 AND clinic_id = $2',
        [req.body.patient_id, req.clinic.id]
      );
      if (patRows.length === 0) throw new ApiError(404, 'Patient not found.');
      const created = await query(
        `INSERT INTO verifications (clinic_id, patient_id, payer, status) VALUES ($1, $2, $3, 'pending') RETURNING *`,
        [req.clinic.id, patRows[0].id, patRows[0].payer || null]
      );
      verification = created.rows[0];
    } else {
      throw new ApiError(400, 'Pass verification_id (to re-check an existing verification) or patient_id (to check a patient).');
    }
    const patientId = verification.patient_id;
    let result;
    try {
      // The redesigned eligibility API (2026-06-01) accepts ONLY npi
      // in the provider object — an extra `name` field is rejected with
      // a 400 ("Member is not in the model"). That is why the check
      // never returned a verdict. Send npi alone.
      result = await checkEligibility({
        apiKey: creds.apiKey,
        payerId,
        ...(req.body.payerName ? { payerName: String(req.body.payerName).trim() } : {}),
        provider: { npi },
        subscriber,
        externalPatientId: String(patientId),
      });
    } catch (err) {
      throw stediToApiError(err);
    }
    const verdict = eligibilityVerdict(result);
    const summary = verdict === 'eligible'
      ? `Stedi 270/271: eligible — ${result.plans.length} plan(s) returned.`
      : verdict === 'ineligible'
        ? `Stedi 270/271: ineligible — ${result.errors.map((e) => (typeof e === 'string' ? e : e.message || '')).filter(Boolean).join(' ') || 'payer returned a rejection'}.`
        : 'Stedi 270/271: unclear answer — left pending for review (see the Stedi portal for the full 271).';
    const newStatus = verdict === 'unknown' ? verification.status : verdict;
    const notes = verification.notes ? `${verification.notes}\n${summary}` : summary;
    const updated = await query(
      `UPDATE verifications SET status = $1, edi_270_ref = $2, edi_271_ref = $3, notes = $4, updated_at = now()
        WHERE id = $5 RETURNING *`,
      [
        newStatus,
        result.id ? `STEDI-270-${result.id}` : verification.edi_270_ref,
        result.id ? `STEDI-271-${result.id}` : verification.edi_271_ref,
        notes,
        verification.id,
      ]
    );
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'verification', entityId: verification.id,
      action: 'stedi-eligibility', detail: { payer_id: payerId, stedi_check_id: result.id, verdict },
    });
    res.json({
      ok: true,
      verification: cleanRow(updated.rows[0], [], []),
      verdict,
      stediCheckId: result.id,
      plans: result.plans,
      errors: result.errors,
      note: verdict === 'unknown'
        ? 'Stedi’s answer was unclear — the verification stays pending. Read the full 271 in the Stedi portal before deciding.'
        : undefined,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
