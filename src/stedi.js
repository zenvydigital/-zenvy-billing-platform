'use strict';

/**
 * Stedi clearinghouse client — Pass 17 (the first REAL clearinghouse).
 *
 * Stedi is an API-first US healthcare clearinghouse. Every call here is
 * a real HTTP call to Stedi with the CLINIC's own Stedi API key — never
 * a Zenvy key, never a shared key. The clinic creates its own Stedi
 * account, signs Stedi's BAA, completes per-payer enrollment, and pastes
 * its own API key into My Connections (encrypted, AES-256-GCM).
 *
 * Auth (Stedi docs): `Authorization: <api-key>` — the RAW key, NO
 * "Bearer" prefix. `Content-Type: application/json`. `Idempotency-Key`
 * on submissions (retry-safe 24h). A test key returns mock responses;
 * a production key reaches real payers.
 *
 * Base URLs (Stedi docs, verified against the official OpenAPI spec at
 * github.com/Stedi/openApi, 2026-12-04):
 *   Healthcare API (legacy + raw X12 + reports)  2024-04-01
 *   Redesigned eligibility (JSON)                2026-06-01
 *   CMS-1500 claims (new JSON)                   2025-03-07 (not used — raw X12 covers COB)
 *   Polling / transactions                       2023-08-01 (core)
 *
 * Endpoints used (all verified in the OpenAPI spec):
 *   POST /change/medicalnetwork/professionalclaims/v3/raw-x12-submission
 *        — 837P in raw X12. Request body is JSON: { "x12": "<raw X12>" }.
 *        Stedi generates its own ISA/GS envelopes; ST03 must be
 *        005010X222A1. 200 means Stedi accepted the file for routing —
 *        NOT that the payer accepted it (that comes later, 277CA).
 *        The response carries claimReference.correlationId (our
 *        submission id), editStatus, errors, warnings, and a 277CA
 *        (Stedi's own edit acknowledgement) in `x12`.
 *   POST /change/medicalnetwork/claimstatus/v2 — 276/277 real-time
 *        claim status (JSON). PRODUCTION keys only, and only for claims
 *        the payer has already accepted — a sandbox call fails, and the
 *        route says so plainly instead of pretending.
 *   GET  /change/medicalnetwork/reports/v2/{transactionId}/835 — 835 ERA.
 *   GET  /change/medicalnetwork/reports/v2/{transactionId}/277 — 277CA.
 *   GET  /polling/transactions?startDateTime=... — discover processed
 *        277CA/835 transactions. Filter by
 *        x12.metadata.transaction.transactionSetIdentifier ('277'/'835').
 *   POST /eligibility-check — redesigned 270/271 (JSON). Requires
 *        payerId + provider (npi) + subscriber (at least one of
 *        memberId / dateOfBirth / name.person.lastName).
 *   GET  /payers/search?query=... — Payer Network search (used by the
 *        connection test and by the clinic to find a payer ID).
 *
 * What Stedi does NOT have: a 278 prior-auth endpoint (documented gap).
 * There is no prior-auth call here — do not add one.
 *
 * The gate (no integration can skip it): each clinic needs its OWN
 * Stedi account + production API key + signed BAA + per-payer
 * enrollment (claims/eligibility usually same day; ERA enrollment
 * 2–4 weeks; ERA is EXCLUSIVE — enrolling moves ERAs off the old
 * clearinghouse). RethinkBH uses Stedi natively for ABA; CentralReach
 * uses Change Healthcare; Theralytics uses Office Ally + Claim.MD.
 *
 * This module is pure: no DB, no I/O, no logging of the key. `fetch`
 * is injectable (fetchImpl) so tests can run it with a mock and never
 * touch the network. The production code path uses the global fetch.
 *
 * Error mapping: Stedi's HTTP status + message are translated to
 * plain-language errors. The API key NEVER appears in an error, a log
 * line, or a response.
 */

const HEALTHCARE_BASE = 'https://healthcare.us.stedi.com/2024-04-01';
const ELIGIBILITY_BASE = 'https://healthcare.us.stedi.com/2026-06-01';
const CORE_BASE = 'https://core.us.stedi.com/2023-08-01';

/** Interchange receiver + usage indicator for the 837P envelope. */
const STEDI_RECEIVER = Object.freeze({
  sandbox: { id: 'STEDITEST', usage: 'T' },
  production: { id: 'STEDI', usage: 'P' },
});

const DEFAULT_TIMEOUT_MS = 30000;
/** Eligibility holds the request up to 120s while it retries the payer. */
const ELIGIBILITY_TIMEOUT_MS = 120000;

let fetchOverride = null;
/** Test-only hook: replace the fetch implementation for this module. */
function __setFetchForTests(fn) {
  fetchOverride = fn || null;
}
function getFetch(fetchImpl) {
  if (typeof fetchImpl === 'function') return fetchImpl;
  if (fetchOverride) return fetchOverride;
  if (typeof fetch === 'function') return fetch;
  throw new Error('No fetch implementation available for Stedi calls.');
}

/** Error type for Stedi failures — carries the HTTP status + a plain message. */
class StediError extends Error {
  constructor(message, { status = null, code = null, retryable = false } = {}) {
    super(message);
    this.name = 'StediError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Map a Stedi HTTP failure to a plain-language StediError.
 * `body` is the parsed JSON (or null). The key is never in the message.
 */
function mapStediError(status, body) {
  // Stedi's error detail lives in one of two places: a top-level
  // `message` (most endpoints) or an `errors` array whose first item
  // carries a `description` (raw-X12 submissions return
  // { errors: [{ code, description }] } with NO top-level message).
  // Read both, or the biller only ever sees the generic "check the
  // claim data" line and cannot tell WHAT Stedi rejected. Proven live
  // 5 Dec: the 400 for a fake test NPI carries errors[0].description
  // = "Invalid NPI. The Billing Provider NPI of 1234567890 is
  // invalid. ..." — without this, the submit toast + audit entry
  // showed only the generic refusal and the re-test could not tell
  // the NPI error from any other refusal.
  const topMessage = body && typeof body.message === 'string' && body.message.trim()
    ? body.message.trim()
    : null;
  const firstErr = body && Array.isArray(body.errors) && body.errors.length > 0 ? body.errors[0] : null;
  const errDetail = firstErr && typeof firstErr === 'object'
    ? (typeof firstErr.description === 'string' && firstErr.description.trim() ? firstErr.description.trim()
      : (typeof firstErr.message === 'string' && firstErr.message.trim() ? firstErr.message.trim() : null))
    : (typeof firstErr === 'string' && firstErr.trim() ? firstErr.trim() : null);
  const specific = topMessage || errDetail;
  const detail = specific ? ` — ${specific}` : '';
  if (status === 401 || status === 403) {
    return new StediError(
      `Stedi rejected the API key${detail ? `: ${specific}` : ' — check the key in My Connections (Stedi → Replace credentials). A test key cannot submit production claims.'}`,
      { status, code: 'auth', retryable: false }
    );
  }
  if (status === 400) {
    return new StediError(
      `Stedi refused the request${detail ? `: ${specific}` : ' — check the claim data and try again.'}`,
      { status, code: 'validation', retryable: false }
    );
  }
  if (status === 404) {
    return new StediError(
      `Stedi could not find that transaction${detail ? `: ${specific}` : ' — it may not exist yet, or the transaction ID is wrong.'}`,
      { status, code: 'not_found', retryable: false }
    );
  }
  if (status === 413) {
    return new StediError(
      'That ERA is too large for Stedi to return as one response — open it in the Stedi portal instead.',
      { status, code: 'too_large', retryable: false }
    );
  }
  if (status === 429) {
    return new StediError(
      'Stedi is rate-limiting requests right now — wait a minute and try again.',
      { status, code: 'rate_limited', retryable: true }
    );
  }
  if (status === 504) {
    return new StediError(
      'Stedi did not answer in time — the request may still have gone through. Check the Stedi portal before resubmitting.',
      { status, code: 'timeout', retryable: true }
    );
  }
  if (status && status >= 500) {
    return new StediError(
      `Stedi is having trouble right now (HTTP ${status}) — try again in a few minutes.`,
      { status, code: 'unavailable', retryable: true }
    );
  }
  return new StediError(
    `Stedi returned HTTP ${status || 'unknown'}${detail}.`,
    { status, code: 'unknown', retryable: false }
  );
}

/**
 * One Stedi HTTP call. `body` is a JSON value (or a raw string for the
 * rare raw-body case). Returns the parsed JSON response. Throws
 * StediError on any non-2xx status, on a timeout, or on a network
 * failure. The API key is sent in the Authorization header only and
 * never appears in any error.
 */
async function stediRequest({
  apiKey,
  base,
  path,
  method = 'GET',
  body = undefined,
  idempotencyKey = undefined,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl,
}) {
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new StediError('No Stedi API key is configured — add one in My Connections (Stedi).', { code: 'no_key' });
  }
  const url = `${base}${path}`;
  const fetchFn = getFetch(fetchImpl);
  const headers = {
    Authorization: apiKey.trim(),
    'Content-Type': 'application/json',
  };
  if (idempotencyKey) headers['Idempotency-Key'] = String(idempotencyKey);
  // ERA responses can exceed the size limit; gzip keeps them under it.
  if (path.includes('/835')) headers['Accept-Encoding'] = 'gzip';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // Belt and braces: AbortController alone is not enough — if the fetch
  // implementation ignores the signal (or DNS hangs), the await would
  // never resolve and the serverless function would hang until the
  // platform kills it, leaving the user staring at a spinner with no
  // error. Promise.race guarantees this call ALWAYS settles within
  // timeoutMs, with a clear timeout error the UI can show.
  const timeoutPromise = new Promise((_, reject) => {
    const t = setTimeout(() => {
      controller.abort();
      reject(new StediError(
        'Stedi did not answer in time — the request may still have gone through. Check the Stedi portal before resubmitting.',
        { code: 'timeout', retryable: true }
      ));
    }, timeoutMs);
    // Do not let the timeout timer itself keep the process alive.
    if (typeof t.unref === 'function') t.unref();
  });
  let res;
  try {
    res = await Promise.race([
      fetchFn(url, {
        method,
        headers,
        body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new StediError(
        'Stedi did not answer in time — the request may still have gone through. Check the Stedi portal before resubmitting.',
        { code: 'timeout', retryable: true }
      );
    }
    if (err instanceof StediError) throw err;
    throw new StediError(
      'Could not reach Stedi — check the network connection and try again.',
      { code: 'network', retryable: true }
    );
  } finally {
    clearTimeout(timer);
  }
  let parsed = null;
  try {
    const text = await res.text();
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) throw mapStediError(res.status, parsed);
  return parsed;
}

/**
 * Submit one 837P file (raw X12) to Stedi.
 * The body is JSON { x12 } — the raw X12 string inside a JSON wrapper
 * (Stedi OpenAPI: ClaimsRawX12SubmissionRequestContent).
 * Returns the normalized submission:
 *   { submissionId, controlNumber, status, editStatus, errors[],
 *     warnings[], payer, tradingPartnerServiceId, x12 (Stedi 277CA) }
 * `submissionId` is claimReference.correlationId (falling back to the
 * control number) — the id to correlate the later 277CA / 835 with.
 * 200 means Stedi accepted the file for routing; it does NOT mean the
 * payer accepted the claim (that comes later, via 277CA).
 */
async function submitRawX12({ apiKey, x12, idempotencyKey, fetchImpl }) {
  if (!x12 || typeof x12 !== 'string' || !x12.trim()) {
    throw new StediError('No 837P file was provided to submit to Stedi.', { code: 'validation' });
  }
  const json = await stediRequest({
    apiKey,
    base: HEALTHCARE_BASE,
    path: '/change/medicalnetwork/professionalclaims/v3/raw-x12-submission',
    method: 'POST',
    body: { x12: x12.trim() },
    idempotencyKey,
    fetchImpl,
  });
  const ref = (json && json.claimReference) || {};
  const errors = Array.isArray(json && json.errors) ? json.errors : [];
  const warnings = Array.isArray(json && json.warnings) ? json.warnings : [];
  return {
    submissionId: ref.correlationId || json.controlNumber || null,
    controlNumber: json.controlNumber || null,
    status: json.status || null,
    editStatus: json.editStatus || null,
    errors: errors.map((e) => (typeof e === 'string' ? e : (e && (e.message || e.description)) || 'Unknown Stedi edit error')),
    warnings: warnings.map((w) => (typeof w === 'string' ? w : (w && (w.message || w.description)) || 'Unknown Stedi warning')),
    payer: json.payer || null,
    tradingPartnerServiceId: json.tradingPartnerServiceId || null,
    claimReference: ref,
    x12: (json && json.x12) || null,
    raw: json,
  };
}

/**
 * Real-time 276/277 claim status check (JSON).
 * Requires a PRODUCTION key and a claim the payer has already accepted
 * (Stedi docs) — a sandbox call fails, and the caller should say so
 * plainly. `providers` is [{ providerType: 'BillingProvider', npi,
 * organizationName }]; `subscriber` is { firstName, lastName,
 * dateOfBirth, gender, memberId }. Returns the normalized 277 answer:
 *   { id, status, claims: [{ claimStatus: { statusCategoryCode,
 *     statusCode, statusCategoryCodeValue, statusCodeValue, amountPaid,
 *     tradingPartnerClaimNumber, patientAccountNumber, ... },
 *     serviceDetails }], x12 }
 */
async function checkClaimStatus({ apiKey, tradingPartnerServiceId, tradingPartnerName, providers, subscriber, dependent, fetchImpl }) {
  if (!tradingPartnerServiceId) {
    throw new StediError('A payer ID is required for a claim status check — find it in the Stedi Payer Network.', { code: 'validation' });
  }
  if (!Array.isArray(providers) || providers.length === 0) {
    throw new StediError('A billing provider (NPI) is required for a claim status check.', { code: 'validation' });
  }
  if (!subscriber || typeof subscriber !== 'object') {
    throw new StediError('Subscriber information is required for a claim status check.', { code: 'validation' });
  }
  const body = {
    tradingPartnerServiceId,
    ...(tradingPartnerName ? { tradingPartnerName } : {}),
    providers,
    subscriber,
    ...(dependent ? { dependent } : {}),
  };
  const json = await stediRequest({
    apiKey,
    base: HEALTHCARE_BASE,
    path: '/change/medicalnetwork/claimstatus/v2',
    method: 'POST',
    body,
    fetchImpl,
  });
  const claims = Array.isArray(json && json.claims) ? json.claims : [];
  return {
    id: (json && json.id) || null,
    status: (json && json.status) || null,
    tradingPartnerServiceId: (json && json.tradingPartnerServiceId) || tradingPartnerServiceId,
    claims: claims.map((c) => ({
      claimStatus: (c && c.claimStatus) || {},
      serviceDetails: (c && c.serviceDetails) || [],
    })),
    x12: (json && json.x12) || null,
    raw: json,
  };
}

/**
 * Retrieve one processed 835 ERA as JSON.
 * Response: { transactions: [ { payer, payee, financialInformation,
 * detailInfo: [ { paymentInfo: [ { claimPaymentInfo: {
 * patientControlNumber, payerClaimControlNumber, claimPaymentAmount,
 * claimStatusCode, totalClaimChargeAmount, ... }, patientName,
 * subscriber, serviceLines: [...] } ] } ], providerAdjustments } ] }
 * See parseEra835() for the conversion to era-line candidates.
 */
async function getEra835({ apiKey, transactionId, fetchImpl }) {
  if (!transactionId) throw new StediError('A Stedi transaction ID is required to fetch an ERA.', { code: 'validation' });
  return stediRequest({
    apiKey,
    base: HEALTHCARE_BASE,
    path: `/change/medicalnetwork/reports/v2/${encodeURIComponent(String(transactionId))}/835`,
    method: 'GET',
    fetchImpl,
  });
}

/** Retrieve one processed 277CA claim acknowledgment as JSON. */
async function get277CA({ apiKey, transactionId, fetchImpl }) {
  if (!transactionId) throw new StediError('A Stedi transaction ID is required to fetch a 277CA.', { code: 'validation' });
  return stediRequest({
    apiKey,
    base: HEALTHCARE_BASE,
    path: `/change/medicalnetwork/reports/v2/${encodeURIComponent(String(transactionId))}/277`,
    method: 'GET',
    fetchImpl,
  });
}

/**
 * Poll for processed transactions (277CA / 835 responses).
 * `startDateTime` is an ISO timestamp (e.g. 30 days ago). Returns the
 * raw list: { items: [ { transactionId, status, direction, mode,
 * processedAt, x12: { metadata: { transaction: {
 * transactionSetIdentifier, controlNumber } } }, businessIdentifiers } ],
 * nextPageToken }. Use poll835Items() / poll277Items() to filter.
 */
async function pollTransactions({ apiKey, startDateTime, fetchImpl }) {
  if (!startDateTime) throw new StediError('A start date/time is required to poll Stedi transactions.', { code: 'validation' });
  const json = await stediRequest({
    apiKey,
    base: CORE_BASE,
    path: `/polling/transactions?startDateTime=${encodeURIComponent(String(startDateTime))}`,
    method: 'GET',
    fetchImpl,
  });
  return {
    items: Array.isArray(json && json.items) ? json.items : [],
    nextPageToken: (json && json.nextPageToken) || null,
    raw: json,
  };
}

/** The X12 transaction set identifier for one polled transaction. */
function pollTransactionSetId(item) {
  if (!item || typeof item !== 'object') return null;
  const direct = item.transactionSetIdentifier || item.x12TransactionSetIdentifier;
  if (typeof direct === 'string' && direct) return direct;
  const meta = item.x12 && item.x12.metadata;
  const txn = meta && meta.transaction;
  if (txn && typeof txn.transactionSetIdentifier === 'string') return txn.transactionSetIdentifier;
  if (meta && typeof meta.transactionSetIdentifier === 'string') return meta.transactionSetIdentifier;
  return null;
}

/** Poll items that are 835 ERAs (inbound, processed). */
function poll835Items(pollResult) {
  const items = (pollResult && pollResult.items) || [];
  return items.filter((it) => pollTransactionSetId(it) === '835');
}

/** Poll items that are 277CA acknowledgments (inbound, processed). */
function poll277Items(pollResult) {
  const items = (pollResult && pollResult.items) || [];
  return items.filter((it) => pollTransactionSetId(it) === '277');
}

/**
 * Redesigned 270/271 eligibility check (JSON).
 * Requires payerId + provider { npi } + subscriber (at least one of
 * memberId / dateOfBirth / name.person.lastName). Returns:
 *   { id, payerId, payer, plans[], subscriber, errors[], warnings[], x12 }
 * `plans` carry the benefits; `errors` carry AAA rejections.
 */
async function checkEligibility({ apiKey, payerId, payerName, provider, subscriber, dependent, externalPatientId, fetchImpl }) {
  if (!payerId) {
    throw new StediError('A payer ID is required for an eligibility check — find it in the Stedi Payer Network.', { code: 'validation' });
  }
  if (!provider || !provider.npi) {
    throw new StediError('A billing provider NPI is required for an eligibility check.', { code: 'validation' });
  }
  if (!subscriber || typeof subscriber !== 'object') {
    throw new StediError('Subscriber information is required for an eligibility check.', { code: 'validation' });
  }
  const hasIdentifier = subscriber.memberId || subscriber.dateOfBirth
    || (subscriber.name && subscriber.name.person && subscriber.name.person.lastName);
  if (!hasIdentifier) {
    throw new StediError('An eligibility check needs at least one subscriber identifier: member ID, date of birth, or last name.', { code: 'validation' });
  }
  const body = {
    payerId,
    ...(payerName ? { payerName } : {}),
    provider,
    subscriber,
    ...(dependent ? { dependent } : {}),
    ...(externalPatientId ? { externalPatientId } : {}),
  };
  const json = await stediRequest({
    apiKey,
    base: ELIGIBILITY_BASE,
    path: '/eligibility-check',
    method: 'POST',
    body,
    timeoutMs: ELIGIBILITY_TIMEOUT_MS,
    fetchImpl,
  });
  return {
    id: (json && json.id) || null,
    payerId: (json && json.payerId) || payerId,
    payer: (json && json.payer) || null,
    plans: Array.isArray(json && json.plans) ? json.plans : [],
    subscriber: (json && json.subscriber) || null,
    errors: Array.isArray(json && json.errors) ? json.errors : [],
    warnings: Array.isArray(json && json.warnings) ? json.warnings : [],
    x12: (json && json.x12) || null,
    raw: json,
  };
}

/**
 * Search the Stedi Payer Network. Used by the connection test (a
 * lightweight read-only call that proves the key works) and by the
 * clinic to find a payer ID. Returns { items: [ { payer, matches,
 * score } ], nextPageToken }.
 */
async function searchPayers({ apiKey, query, fetchImpl }) {
  const q = String(query || '').trim();
  const path = q ? `/payers/search?query=${encodeURIComponent(q)}` : '/payers/search';
  const json = await stediRequest({ apiKey, base: HEALTHCARE_BASE, path, method: 'GET', fetchImpl });
  return {
    items: Array.isArray(json && json.items) ? json.items : [],
    nextPageToken: (json && json.nextPageToken) || null,
    raw: json,
  };
}

/** A money string from Stedi ("240.00") as a number, or null. */
function stediMoney(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Convert one Stedi 835 ERA JSON response into era-line candidates.
 * Field names are from Stedi's official OpenAPI spec
 * (ConvertReport835ResponseContent → ClaimPaymentAdviceResponse →
 * DetailInfo → PaymentInfo → PaymentInfoClaimPaymentInfo):
 *   transactions[].detailInfo[].paymentInfo[].claimPaymentInfo
 *     .patientControlNumber   — our claim id (CLM01 from the 837P)
 *     .payerClaimControlNumber — the payer's claim number (CLP07)
 *     .claimPaymentAmount     — amount paid (CLP04)
 *     .claimStatusCode        — CLP02 (1 = processed as primary, 2 = denied, ...)
 *     .totalClaimChargeAmount
 *   serviceLines[0].serviceDate / serviceStartDate — date of service
 *   serviceLines[0].servicePaymentInformation.adjudicatedProcedureCode — CPT
 * Patient NAMES from the ERA are deliberately NOT returned: this app
 * stores initials only, and the claim is matched by patient control
 * number (our claim id), so no name is needed.
 * Returns { candidates: [ { patientControlNumber, payerClaimNumber,
 * paidAmount, claimStatusCode, dateOfService, cptCode, payerName,
 * transactionId } ], payerName, transactionIds }.
 * A response whose shape is not recognized yields zero candidates
 * (never invented rows) — the caller reports that plainly.
 */
function parseEra835(json, transactionId) {
  const out = { candidates: [], payerName: null, transactionIds: [] };
  const transactions = (json && Array.isArray(json.transactions)) ? json.transactions : [];
  for (const txn of transactions) {
    if (!txn || typeof txn !== 'object') continue;
    const payerName = (txn.payer && txn.payer.name) || null;
    if (payerName && !out.payerName) out.payerName = payerName;
    const details = Array.isArray(txn.detailInfo) ? txn.detailInfo : [];
    for (const detail of details) {
      const payments = Array.isArray(detail && detail.paymentInfo) ? detail.paymentInfo : [];
      for (const pay of payments) {
        const info = (pay && pay.claimPaymentInfo) || {};
        const patientControlNumber = info.patientControlNumber != null ? String(info.patientControlNumber) : null;
        const paidAmount = stediMoney(info.claimPaymentAmount);
        if (!patientControlNumber || paidAmount === null) continue;
        const lines = Array.isArray(pay.serviceLines) ? pay.serviceLines : [];
        const firstLine = lines[0] || {};
        const serviceDateRaw = firstLine.serviceDate || firstLine.serviceStartDate || null;
        const serviceDate = serviceDateRaw ? String(serviceDateRaw).replace(/(\d{4})(\d{2})(\d{2}).*/, '$1-$2-$3') : null;
        const cpt = (firstLine.servicePaymentInformation && firstLine.servicePaymentInformation.adjudicatedProcedureCode)
          || (firstLine.servicePaymentInformation && firstLine.servicePaymentInformation.submittedAdjudicatedProcedureCode)
          || null;
        out.candidates.push({
          patientControlNumber,
          payerClaimNumber: info.payerClaimControlNumber != null ? String(info.payerClaimControlNumber) : null,
          paidAmount,
          claimStatusCode: info.claimStatusCode != null ? String(info.claimStatusCode) : null,
          totalClaimChargeAmount: stediMoney(info.totalClaimChargeAmount),
          dateOfService: serviceDate,
          cptCode: cpt ? String(cpt) : null,
          payerName,
          transactionId: transactionId || null,
        });
      }
    }
  }
  return out;
}

/**
 * Extract the per-claim accepted/rejected outcome from a 277CA JSON
 * response (ConvertReport277ResponseContent →
 * ReportsClaimAcknowledgmentResponse → payers[] →
 * claimStatusTransactions[] → providerClaimStatuses[] →
 * providerStatuses[]). Tolerant: unknown shapes yield an empty list,
 * never invented statuses.
 * Returns { claims: [ { status, statusCodes[], payerClaimNumber,
 * patientControlNumber } ] }.
 */
function parse277CA(json) {
  const out = { claims: [] };
  const transactions = (json && Array.isArray(json.transactions)) ? json.transactions : [];
  for (const txn of transactions) {
    if (!txn || typeof txn !== 'object') continue;
    const payers = Array.isArray(txn.payers) ? txn.payers : [];
    for (const payer of payers) {
      const txns = Array.isArray(payer && payer.claimStatusTransactions) ? payer.claimStatusTransactions : [];
      for (const t of txns) {
        const statuses = Array.isArray(t && t.providerClaimStatuses) ? t.providerClaimStatuses : [];
        for (const ps of statuses) {
          const provStatuses = Array.isArray(ps && ps.providerStatuses) ? ps.providerStatuses : [];
          for (const s of provStatuses) {
            const codes = [];
            const pushCode = (v) => { if (v !== null && v !== undefined && v !== '') codes.push(String(v)); };
            if (s && typeof s === 'object') {
              pushCode(s.statusCode);
              pushCode(s.statusCategoryCode);
              if (Array.isArray(s.statusCodes)) s.statusCodes.forEach(pushCode);
              if (Array.isArray(s.claimStatusCodes)) s.claimStatusCodes.forEach(pushCode);
            }
            out.claims.push({
              status: (s && (s.status || s.claimStatus)) || null,
              statusCodes: codes,
              payerClaimNumber: (s && (s.payerClaimNumber || s.tradingPartnerClaimNumber)) || null,
              patientControlNumber: (s && (s.patientControlNumber || s.patientAccountNumber)) || null,
              raw: s || null,
            });
          }
        }
      }
    }
  }
  return out;
}

/**
 * Summarize an eligibility response for the verification record.
 * 'eligible' only when the payer returned plans with benefits and no
 * errors; 'ineligible' when the response carries AAA rejection errors
 * and no plans; anything else is 'unknown' (leave the verification
 * pending and let the biller read the raw result).
 */
function eligibilityVerdict(result) {
  const errors = (result && result.errors) || [];
  const plans = (result && result.plans) || [];
  if (errors.length > 0 && plans.length === 0) return 'ineligible';
  if (plans.length > 0 && errors.length === 0) return 'eligible';
  return 'unknown';
}

module.exports = {
  HEALTHCARE_BASE,
  ELIGIBILITY_BASE,
  CORE_BASE,
  STEDI_RECEIVER,
  DEFAULT_TIMEOUT_MS,
  ELIGIBILITY_TIMEOUT_MS,
  StediError,
  mapStediError,
  stediRequest,
  submitRawX12,
  checkClaimStatus,
  getEra835,
  get277CA,
  pollTransactions,
  pollTransactionSetId,
  poll835Items,
  poll277Items,
  checkEligibility,
  searchPayers,
  parseEra835,
  parse277CA,
  eligibilityVerdict,
  stediMoney,
  __setFetchForTests,
};
