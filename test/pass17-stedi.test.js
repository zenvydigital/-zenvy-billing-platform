'use strict';

/**
 * Pass 17 — Stedi clearinghouse integration tests.
 *
 * Stedi is the first REAL clearinghouse: the clinic's own Stedi API key
 * submits the 837P to the payer (raw X12), checks claim status (276/277),
 * fetches 835 ERAs and runs 270/271 eligibility — all through Stedi's
 * API. No real Stedi call is made anywhere in this file: the Stedi
 * client's fetch is replaced with a mock (__setFetchForTests) that
 * returns canned Stedi responses and records every request, so the
 * request shapes (auth header, JSON {x12} body, idempotency key,
 * endpoint URLs) are asserted exactly.
 *
 * Covers:
 *   - src/stedi.js client: request shapes (Authorization = raw key, NO
 *     Bearer; raw-X12 body is JSON {x12}; Idempotency-Key sent;
 *     eligibility on the 2026-06-01 base; poll on the core base),
 *     error mapping (401/403 auth, 400 validation, 404, 413, 429
 *     rate-limit, 5xx unavailable, network failure, timeout — the key
 *     NEVER appears in any error), parseEra835 (patientControlNumber
 *     = claim id, paid amount, CPT, DOS; patient NAMES never returned),
 *     parse277CA, eligibilityVerdict, poll 835/277 filtering;
 *   - src/edi837p.js Stedi parameters: STEDITEST/T envelope, payer in
 *     Loop 1000B, real payer ID in 2010BB NM109 — and the default
 *     (download) path unchanged (OFFICEALLY/P, Office Ally 1000B);
 *   - routes (pg-mem + test Express app, mocked Stedi):
 *     GET /stedi/status (connected, sandbox, enrolment 'unknown');
 *     POST /stedi/submit (scrub gate, same-payer batch, payerId
 *       required, no-credentials 409, already-submitted 409, success
 *       stores STEDI-<submissionId> + stedi_* columns, sandbox note,
 *       rejected edit check leaves claims untouched, audit-logged);
 *     POST /stedi/claims/:id/stedi-status (sandbox 409 — production
 *       only; production path stores STEDI-276/277 refs);
 *     POST /stedi/era/fetch (poll → 835 → import via the existing ERA
 *       path, exact patientControlNumber match first, unmatched to
 *       the review queue, dedup by stedi raw_ref, never auto-posted
 *       unless asked);
 *     POST /stedi/eligibility (eligible / ineligible / unknown-leaves
 *       -pending, edi_270/271 refs stored);
 *     GET /stedi/payers/search (proxy shape);
 *     connections: Stedi credential save (api_key + environment),
 *       GET list exposes environment + sandbox (never the key),
 *       Test connection does a REAL (mocked) Stedi payer search —
 *       a rejected key fails the test, a good key passes with a live
 *       note (not the format-only note); other vendors keep the
 *       format-only test;
 *   - frontend (vm): claims render has the Stedi panel (Submit via
 *     Stedi button, stediPayerId input, Sandbox badge when sandbox,
 *     per-row Submit via Stedi / Stedi status buttons, Stedi badge on
 *     a submitted claim); ERA render has Fetch ERAs from Stedi;
 *     verifications render has Check eligibility (Stedi); connCard
 *     renders a <select> for the environment field + a Sandbox pill.
 *
 * Run with: node test/pass17-stedi.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass15-837p-only';
process.env.NODE_ENV = 'test';
process.env.CREDENTIALS_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');

const assert = require('node:assert/strict');
const express = require('express');
const { newDb } = require('pg-mem');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const PROVIDER = { npi: '1234567890', taxId: '123456789', taxonomy: '103K00000X', diagnosis: 'F84.0' };
const STEDI_KEY = 'st_test_FAKEKEY_for_tests_only_12345678';

// ---------------------------------------------------------------- mock Stedi
// Canned Stedi responses. `scenario` switches the behaviour per test.
// Every call is recorded (url, method, headers, body) for shape checks.
// The key must never appear in any returned body or error — the mock
// asserts that itself (a real Stedi never echoes the key either).
const stediCalls = [];
let scenario = 'ok';

function mockResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  };
}

async function mockStediFetch(url, opts = {}) {
  const u = String(url);
  const method = opts.method || 'GET';
  let body = null;
  try { body = opts.body ? JSON.parse(opts.body) : null; } catch { body = opts.body || null; }
  const headers = opts.headers || {};
  stediCalls.push({ url: u, method, headers: { ...headers }, body });
  // The key is never echoed back by Stedi — fail loudly if a test ever
  // builds a mock that does.
  if (JSON.stringify(body || {}).includes(STEDI_KEY)) throw new Error('mock leaked the API key into a response body');
  if (scenario === 'auth-fail') return mockResponse(401, { message: 'Invalid API key' });
  if (scenario === 'rate-limited') return mockResponse(429, { message: 'Too many requests' });
  if (scenario === 'server-error') return mockResponse(503, { message: 'Service unavailable' });
  // Raw-X12 400s carry NO top-level `message` — only an `errors` array
  // (live Stedi shape, 5 Dec: { errors: [{ code: '33', description:
  // 'Invalid NPI. ...' }] }). The error mapper must surface that
  // description, or the biller only sees the generic refusal.
  if (scenario === 'validation-errors-array') return mockResponse(400, {
    status: 'ERROR', controlNumber: '261205001', tradingPartnerServiceId: '60054',
    errors: [{ code: '33', description: 'Invalid NPI. The Billing Provider NPI of 1234567890 is invalid. The National Provider Identifier must be valid with 10 digits and no prefixes or dashes. Correct and resubmit.' }],
  });
  if (u.includes('/raw-x12-submission')) {
    if (scenario === 'edit-rejected') {
      return mockResponse(200, {
        claimReference: { correlationId: null, patientControlNumber: '1', payerID: '62308' },
        controlNumber: '000000001', editStatus: 'REJECTED',
        errors: ['Loop 2300 CLM02 is missing'], warnings: [], status: 'rejected',
        tradingPartnerServiceId: '62308', x12: null,
      });
    }
    return mockResponse(200, {
      claimReference: { correlationId: 'corr-abc-123', patientControlNumber: '1', payerID: '62308' },
      controlNumber: '000000001', editStatus: 'ACCEPTED', errors: [],
      warnings: ['Payer requires a rendering provider NPI'],
      status: 'accepted', tradingPartnerServiceId: '62308',
      x12: 'ISA*00*          *00*          *ZZ*STEDITEST      *ZZ*ZENVY          *261204*1620*U*00501*000000001*0*T*:~',
    });
  }
  if (u.includes('/claimstatus/v2')) {
    return mockResponse(200, {
      id: 'csc_456', status: 'completed',
      claims: [{
        claimStatus: {
          statusCategoryCode: 'A1', statusCode: 'A1',
          statusCategoryCodeValue: 'Accepted', statusCodeValue: 'Paid',
          amountPaid: '240.00', tradingPartnerClaimNumber: 'PAYER-CLM-1',
          patientAccountNumber: '1', submittedAmount: '240.00', effectiveDate: '20261120',
        },
        serviceDetails: [],
      }],
      x12: null,
    });
  }
  if (u.includes('/eligibility-check')) {
    if (scenario === 'eligibility-ineligible') {
      return mockResponse(200, {
        id: 'ec_124', payerId: '62308', plans: [], subscriber: {},
        errors: [{ message: 'AAA rejection: subscriber not found' }], warnings: [], x12: null,
      });
    }
    if (scenario === 'eligibility-unclear') {
      // Neither plans nor errors — Stedi answered but said nothing
      // usable. The verdict must be 'unknown', never a guess.
      return mockResponse(200, {
        id: 'ec_125', payerId: '62308', plans: [], subscriber: {},
        errors: [], warnings: [],
        x12: null,
      });
    }
    return mockResponse(200, {
      id: 'ec_123', payerId: '62308',
      plans: [{ name: 'PPO', benefits: [{ type: 'active' }] }],
      subscriber: {}, errors: [], warnings: [], x12: null,
    });
  }
  if (u.includes('/reports/v2/') && u.endsWith('/835')) {
    return mockResponse(200, {
      transactions: [{
        controlNumber: '12345',
        payer: { name: 'Cigna', payerIdentificationNumber: '62308' },
        payee: {},
        financialInformation: { totalActualProviderPaymentAmount: '240.00' },
        detailInfo: [{
          paymentInfo: [{
            claimPaymentInfo: {
              patientControlNumber: String(globalThis.__eraClaimId || '1'),
              payerClaimControlNumber: 'PAYER-CLM-1',
              claimPaymentAmount: '240.00', claimStatusCode: '1',
              totalClaimChargeAmount: '240.00', claimReceivedDate: '20261120',
            },
            patientName: { firstName: 'Luna', lastName: 'Mason', memberId: 'M12345' },
            serviceLines: [{
              serviceDate: '20261115',
              servicePaymentInformation: {
                adjudicatedProcedureCode: '97153',
                lineItemChargeAmount: '240.00', lineItemProviderPaymentAmount: '240.00',
              },
            }],
          }],
        }],
      }],
    });
  }
  if (u.includes('/reports/v2/') && u.endsWith('/277')) {
    return mockResponse(200, {
      transactions: [{
        controlNumber: '1',
        payers: [{
          claimStatusTransactions: [{
            providerClaimStatuses: [{
              providerStatuses: [{
                statusCode: 'A1', statusCategoryCode: 'A1', status: 'Accepted',
                payerClaimNumber: 'PAYER-CLM-1', patientControlNumber: '1',
              }],
            }],
          }],
        }],
      }],
    });
  }
  if (u.includes('/polling/transactions')) {
    if (scenario === 'poll-empty') return mockResponse(200, { items: [], nextPageToken: null });
    return mockResponse(200, {
      items: [
        { transactionId: 'txn-835-1', status: 'processed', direction: 'inbound', mode: 'production', processedAt: '2026-12-04T10:00:00Z', x12: { metadata: { transaction: { transactionSetIdentifier: '835', controlNumber: '1' } } } },
        { transactionId: 'txn-277-1', status: 'processed', direction: 'inbound', mode: 'production', processedAt: '2026-12-04T10:00:00Z', x12: { metadata: { transaction: { transactionSetIdentifier: '277', controlNumber: '2' } } } },
      ],
      nextPageToken: null,
    });
  }
  if (u.includes('/payers/search')) {
    // Real Stedi Payer Network shape (verified live 5 Dec 2026): the
    // payer carries displayName + primaryPayerId (the routable ID for
    // claims) + stediId — NOT name / payerId / id. The frontend must
    // read the real fields or "Use this payer" fills nothing.
    return mockResponse(200, {
      items: [{ payer: { displayName: 'Cigna', primaryPayerId: '62308', stediId: 'CGNA1', aliases: ['Cigna Health'] }, matches: [], score: 100 }],
      nextPageToken: null,
    });
  }
  return mockResponse(404, { message: 'Not found in mock' });
}

function lastCall() { return stediCalls[stediCalls.length - 1]; }
function callsTo(fragment) { return stediCalls.filter((c) => c.url.includes(fragment)); }

async function main() {
  const stedi = require('../src/stedi');
  stedi.__setFetchForTests(mockStediFetch);

  // ------------------------------------------------- client: request shapes
  stediCalls.length = 0;
  scenario = 'ok';
  const submitted = await stedi.submitRawX12({
    apiKey: STEDI_KEY,
    x12: 'ISA*00*test~',
    idempotencyKey: 'zenvy-stedi-1-123-456789',
  });
  const submitCall = lastCall();
  check('submitRawX12: posts to the raw-X12 endpoint on the healthcare base',
    submitCall.url === 'https://healthcare.us.stedi.com/2024-04-01/change/medicalnetwork/professionalclaims/v3/raw-x12-submission'
    && submitCall.method === 'POST');
  check('submitRawX12: Authorization is the RAW key (no Bearer prefix)',
    submitCall.headers.Authorization === STEDI_KEY && !String(submitCall.headers.Authorization).startsWith('Bearer'));
  check('submitRawX12: body is JSON {x12} (the raw file inside a JSON wrapper)',
    submitCall.body && submitCall.body.x12 === 'ISA*00*test~');
  check('submitRawX12: Idempotency-Key header is sent',
    submitCall.headers['Idempotency-Key'] === 'zenvy-stedi-1-123-456789');
  check('submitRawX12: returns the submission id (correlationId) + edit status + warnings',
    submitted.submissionId === 'corr-abc-123' && submitted.editStatus === 'ACCEPTED'
    && submitted.warnings.length === 1 && submitted.controlNumber === '000000001');

  stediCalls.length = 0;
  const status = await stedi.checkClaimStatus({
    apiKey: STEDI_KEY, tradingPartnerServiceId: '62308',
    providers: [{ providerType: 'BillingProvider', npi: '1234567890', organizationName: 'Sunrise ABA Therapy' }],
    subscriber: { firstName: 'Luna', lastName: 'Mason', dateOfBirth: '2018-03-04', gender: 'F', memberId: 'M12345' },
  });
  const statusCall = lastCall();
  check('checkClaimStatus: posts to claimstatus/v2 on the healthcare base',
    statusCall.url === 'https://healthcare.us.stedi.com/2024-04-01/change/medicalnetwork/claimstatus/v2');
  check('checkClaimStatus: body carries payer id, billing provider NPI, subscriber',
    statusCall.body.tradingPartnerServiceId === '62308'
    && statusCall.body.providers[0].npi === '1234567890'
    && statusCall.body.subscriber.memberId === 'M12345');
  check('checkClaimStatus: returns the normalized 277 answer (status value + payer claim number)',
    status.claims[0].claimStatus.statusCodeValue === 'Paid'
    && status.claims[0].claimStatus.tradingPartnerClaimNumber === 'PAYER-CLM-1');

  stediCalls.length = 0;
  const elig = await stedi.checkEligibility({
    apiKey: STEDI_KEY, payerId: '62308', provider: { npi: '1234567890' },
    subscriber: { memberId: 'M12345', dateOfBirth: '2018-03-04', name: { person: { firstName: 'Luna', lastName: 'Mason' } } },
  });
  const eligCall = lastCall();
  check('checkEligibility: posts to /eligibility-check on the REDESIGNED 2026-06-01 base',
    eligCall.url === 'https://healthcare.us.stedi.com/2026-06-01/eligibility-check');
  check('checkEligibility: returns plans + check id',
    elig.id === 'ec_123' && elig.plans.length === 1);

  stediCalls.length = 0;
  await stedi.getEra835({ apiKey: STEDI_KEY, transactionId: 'txn-835-1' });
  check('getEra835: GETs the 835 report for the transaction id',
    lastCall().url === 'https://healthcare.us.stedi.com/2024-04-01/change/medicalnetwork/reports/v2/txn-835-1/835'
    && lastCall().method === 'GET');
  stediCalls.length = 0;
  await stedi.get277CA({ apiKey: STEDI_KEY, transactionId: 'txn-277-1' });
  check('get277CA: GETs the 277 report for the transaction id',
    lastCall().url === 'https://healthcare.us.stedi.com/2024-04-01/change/medicalnetwork/reports/v2/txn-277-1/277');

  stediCalls.length = 0;
  const polled = await stedi.pollTransactions({ apiKey: STEDI_KEY, startDateTime: '2026-11-04T00:00:00.000Z' });
  check('pollTransactions: GETs the core-base polling endpoint with startDateTime',
    lastCall().url === 'https://core.us.stedi.com/2023-08-01/polling/transactions?startDateTime=2026-11-04T00%3A00%3A00.000Z');
  check('poll835Items filters to 835s only, poll277Items to 277CAs only',
    stedi.poll835Items(polled).length === 1 && stedi.poll835Items(polled)[0].transactionId === 'txn-835-1'
    && stedi.poll277Items(polled).length === 1 && stedi.poll277Items(polled)[0].transactionId === 'txn-277-1');

  stediCalls.length = 0;
  const payers = await stedi.searchPayers({ apiKey: STEDI_KEY, query: 'Cigna' });
  check('searchPayers: GETs the Payer Network search with the query',
    lastCall().url === 'https://healthcare.us.stedi.com/2024-04-01/payers/search?query=Cigna');
  check('searchPayers: returns payer records (real displayName + primaryPayerId shape)',
    payers.items[0].payer.displayName === 'Cigna' && payers.items[0].payer.primaryPayerId === '62308');

  // ------------------------------------------------- client: error mapping
  scenario = 'auth-fail';
  let threw = null;
  try { await stedi.submitRawX12({ apiKey: STEDI_KEY, x12: 'ISA*00*~', idempotencyKey: 'k1' }); } catch (e) { threw = e; }
  check('error mapping: 401/403 becomes a plain auth error (check the key in My Connections)',
    threw instanceof stedi.StediError && threw.code === 'auth' && /rejected the API key/i.test(threw.message));
  check('error mapping: the API key NEVER appears in the error message',
    threw && !threw.message.includes(STEDI_KEY));
  scenario = 'rate-limited';
  threw = null;
  try { await stedi.submitRawX12({ apiKey: STEDI_KEY, x12: 'ISA*00*~', idempotencyKey: 'k2' }); } catch (e) { threw = e; }
  check('error mapping: 429 is a retryable rate-limit error',
    threw instanceof stedi.StediError && threw.code === 'rate_limited' && threw.retryable === true);
  scenario = 'server-error';
  threw = null;
  try { await stedi.submitRawX12({ apiKey: STEDI_KEY, x12: 'ISA*00*~', idempotencyKey: 'k3' }); } catch (e) { threw = e; }
  check('error mapping: 5xx is a retryable unavailable error',
    threw instanceof stedi.StediError && threw.code === 'unavailable' && threw.retryable === true);
  // Pass 17 fix (5 Dec, live-proven): a raw-X12 400 carries its detail
  // in errors[0].description, not in a top-level message — the mapper
  // must surface it, or the submit toast + audit entry show only the
  // generic "Stedi refused the request" and the biller cannot tell an
  // invalid NPI from any other refusal.
  scenario = 'validation-errors-array';
  threw = null;
  try { await stedi.submitRawX12({ apiKey: STEDI_KEY, x12: 'ISA*00*~', idempotencyKey: 'k3b' }); } catch (e) { threw = e; }
  check('error mapping: a 400 with an errors array surfaces the first error description (Invalid NPI), not just the generic refusal',
    threw instanceof stedi.StediError && threw.code === 'validation' && /Invalid NPI/.test(threw.message) && /1234567890/.test(threw.message));
  scenario = 'ok';
  threw = null;
  try { await stedi.submitRawX12({ apiKey: STEDI_KEY, x12: 'ISA*00*~', idempotencyKey: 'k4' }); } catch (e) { threw = e; }
  check('error mapping: a 200 with no submission id and no errors still returns a result (not a throw)',
    threw === null);
  threw = null;
  const callsBefore = stediCalls.length;
  try { await stedi.submitRawX12({ apiKey: '', x12: 'ISA*00*~', idempotencyKey: 'k5' }); } catch (e) { threw = e; }
  check('error mapping: a missing API key is refused before any network call',
    threw instanceof stedi.StediError && threw.code === 'no_key' && stediCalls.length === callsBefore);
  // Timeout: a fetch that honours the abort signal, tiny timeout.
  threw = null;
  const hangingFetch = (url, opts) => new Promise((resolve, reject) => {
    if (opts && opts.signal) opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  try {
    await stedi.stediRequest({ apiKey: STEDI_KEY, base: stedi.HEALTHCARE_BASE, path: '/payers/search', timeoutMs: 50, fetchImpl: hangingFetch });
  } catch (e) { threw = e; }
  check('error mapping: a call Stedi never answers becomes a timeout error (retryable, never a silent hang)',
    threw instanceof stedi.StediError && threw.code === 'timeout' && threw.retryable === true);
  threw = null;
  try {
    await stedi.stediRequest({ apiKey: STEDI_KEY, base: stedi.HEALTHCARE_BASE, path: '/payers/search', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  } catch (e) { threw = e; }
  check('error mapping: a network failure becomes a plain "could not reach Stedi" error',
    threw instanceof stedi.StediError && threw.code === 'network');

  // ------------------------------------------------- client: parsers
  const eraJson = {
    transactions: [{
      controlNumber: '12345',
      payer: { name: 'Cigna', payerIdentificationNumber: '62308' },
      detailInfo: [{
        paymentInfo: [{
          claimPaymentInfo: {
            patientControlNumber: '42', payerClaimControlNumber: 'PAYER-CLM-9',
            claimPaymentAmount: '240.00', claimStatusCode: '1', totalClaimChargeAmount: '240.00',
          },
          patientName: { firstName: 'Luna', lastName: 'Mason', memberId: 'M12345' },
          serviceLines: [{
            serviceDate: '20261115',
            servicePaymentInformation: { adjudicatedProcedureCode: '97153' },
          }],
        }],
      }],
    }],
  };
  const parsed = stedi.parseEra835(eraJson, 'txn-835-9');
  check('parseEra835: one candidate per paid claim — patientControlNumber (claim id), payer claim number, paid amount, CPT, DOS',
    parsed.candidates.length === 1
    && parsed.candidates[0].patientControlNumber === '42'
    && parsed.candidates[0].payerClaimNumber === 'PAYER-CLM-9'
    && parsed.candidates[0].paidAmount === 240
    && parsed.candidates[0].cptCode === '97153'
    && parsed.candidates[0].dateOfService === '2026-11-15'
    && parsed.candidates[0].transactionId === 'txn-835-9');
  check('parseEra835: patient NAMES from the ERA are never returned (initials only)',
    !JSON.stringify(parsed).includes('Luna') && !JSON.stringify(parsed).includes('Mason'));
  check('parseEra835: an unrecognized shape yields zero candidates (never invented rows)',
    stedi.parseEra835({ nope: true }, 'txn-x').candidates.length === 0
    && stedi.parseEra835(null, 'txn-x').candidates.length === 0);

  const caJson = {
    transactions: [{
      payers: [{
        claimStatusTransactions: [{
          providerClaimStatuses: [{
            providerStatuses: [{ statusCode: 'A1', statusCategoryCode: 'A1', status: 'Accepted', payerClaimNumber: 'PAYER-CLM-1', patientControlNumber: '7' }],
          }],
        }],
      }],
    }],
  };
  const parsedCA = stedi.parse277CA(caJson);
  check('parse277CA: extracts the per-claim accepted outcome (status codes + payer claim number)',
    parsedCA.claims.length === 1 && parsedCA.claims[0].statusCodes.includes('A1')
    && parsedCA.claims[0].payerClaimNumber === 'PAYER-CLM-1');
  check('parse277CA: an unrecognized shape yields zero claims',
    stedi.parse277CA({ nope: true }).claims.length === 0);

  check('eligibilityVerdict: plans + no errors is eligible',
    stedi.eligibilityVerdict({ plans: [{ name: 'PPO' }], errors: [] }) === 'eligible');
  check('eligibilityVerdict: errors + no plans is ineligible',
    stedi.eligibilityVerdict({ plans: [], errors: [{ message: 'AAA' }] }) === 'ineligible');
  check('eligibilityVerdict: anything unclear is unknown (leave pending, never guess)',
    stedi.eligibilityVerdict({ plans: [], errors: [] }) === 'unknown'
    && stedi.eligibilityVerdict({ plans: [{ name: 'PPO' }], errors: [{ message: 'AAA' }] }) === 'unknown');

  // ------------------------------------------------- edi837p: Stedi params
  const { build837P } = require('../src/edi837p');
  const clinic = { name: 'Sunrise ABA Therapy', address_line1: '123 Test Ave', city: 'Fort Lauderdale', state: 'FL', zip: '33301', phone: '9545550100' };
  const claims = [{
    id: 1, date_of_service: '2026-11-15', cpt_code: '97153', units: 4, billed_amount: 240,
    patient_initials: 'L.M.', member_id: 'M12345', payer: 'Cigna', payerId: '62308',
    patient_first_name: 'Liam', patient_last_name: 'Morgan', patient_dob: '2018-03-15', patient_gender: 'M',
    patient_address_line1: '456 Oak St', patient_city: 'Fort Lauderdale', patient_state: 'FL', patient_zip: '33301',
  }];
  const def = build837P({ clinic, provider: PROVIDER, claims: claims.map(({ payerId, ...c }) => c) });
  check('edi837p default (download) path is UNCHANGED: OFFICEALLY envelope, P usage, Office Ally 1000B, name-derived 2010BB',
    def.includes('*OFFICEALLY*') && def.includes('*0*P*:')
    && def.includes('NM1*40*2*OFFICE ALLY*****46*OFFICEALLY')
    && def.includes('NM1*PR*2*CIGNA*****PI*CIGNA'));
  const stediFile = build837P({
    clinic, provider: PROVIDER, claims,
    receiver: { name: 'Cigna', id: '62308' },
    interchange: { receiverId: 'STEDITEST', usage: 'T' },
  });
  check('edi837p Stedi path: STEDITEST envelope + T usage, payer in Loop 1000B, real payer ID in 2010BB NM109',
    stediFile.includes('*STEDITEST*') && stediFile.includes('*0*T*:')
    && stediFile.includes('NM1*40*2*CIGNA*****46*62308')
    && stediFile.includes('NM1*PR*2*CIGNA*****PI*62308'));
  check('edi837p Stedi path: ST03 is still 005010X222A1',
    stediFile.includes('ST*837*0001*005010X222A1'));
  const prodFile = build837P({
    clinic, provider: PROVIDER, claims,
    receiver: { name: 'Cigna', id: '62308' },
    interchange: { receiverId: 'STEDI', usage: 'P' },
  });
  check('edi837p Stedi production path: STEDI envelope + P usage',
    prodFile.includes('*STEDI*') && prodFile.includes('*0*P*:'));
  // Pass 17 fix (5 Dec): the 837P Stedi used to reject as MALFORMED_X12.
  // ISA is a fixed 106-char segment (17 elements — ISA15 + ISA16 are
  // separate), PER is required in Loop 1000A, N3+N4 are required in
  // Loop 2010AA (the old N1*PE was invalid), PRV*BI sits right after
  // HL (before 2010AA), DTP*472 is only valid in Loop 2400 (never
  // Loop 2300), SBR09 (not SBR08) carries the claim filing indicator,
  // and the SV1 diagnosis pointer is "1" (one diagnosis), never the
  // place-of-service code.
  const isa = stediFile.slice(0, stediFile.indexOf('~') + 1);
  check('edi837p ISA is exactly 106 chars with 17 elements (ISA15 T + ISA16 : separate)',
    isa.length === 106 && isa.slice(0, -1).split('*').length === 17);
  check('edi837p Loop 1000A has a PER submitter-contact segment',
    stediFile.includes('PER*IC*'));
  check('edi837p Loop 2010AA has N3+N4 billing-provider address, no invalid N1*PE',
    stediFile.includes('N3*123 TEST AVE') && stediFile.includes('N4*FORT LAUDERDALE*FL*33301')
    && !stediFile.includes('N1*PE'));
  check('edi837p PRV*BI sits before NM1*85 (Loop 2000A level, not inside 2010AA)',
    stediFile.indexOf('PRV*BI') < stediFile.indexOf('NM1*85'));
  check('edi837p Loop 2300 has no DTP*472 (service date lives on the 2400 line only)',
    !stediFile.split('CLM*')[1].split('LX*')[0].includes('DTP*472'));
  // Pass 17 fix (5 Dec, live-proven against Stedi): in Loop 2300 the
  // REF*G1 prior-authorization segment comes BEFORE the HI diagnosis
  // segment. The old order (HI first, REF*G1 after) made Stedi's
  // parser lose Loop 2400 entirely ("Loop 2400 has fewer than the
  // minimum of 1 items") even though LX/SV1/DTP were all present —
  // and the submit then failed silently (no toast, no audit entry).
  // A claim with an authorization must therefore build CLM, REF*G1,
  // HI, LX in that order.
  const authFile = build837P({
    clinic, provider: PROVIDER,
    claims: [{ ...claims[0], authorization_id: 7, auth_number: 'AUTH-DEMO-1' }],
    receiver: { name: 'Cigna', id: '62308' },
    interchange: { receiverId: 'STEDITEST', usage: 'T' },
  });
  check('edi837p Loop 2300 puts REF*G1 (prior auth) BEFORE HI (diagnosis) — reversed order makes Stedi lose Loop 2400',
    authFile.includes('REF*G1*AUTH-DEMO-1')
    && authFile.indexOf('REF*G1*AUTH-DEMO-1') < authFile.indexOf('HI*ABK:')
    && authFile.indexOf('HI*ABK:') < authFile.indexOf('LX*1'));
  check('edi837p SBR carries the filing indicator in SBR09 (five stars before CI)',
    stediFile.includes('SBR*P*18**CIGNA*****CI'));
  check('edi837p SV1 diagnosis pointer is 1 (not the place-of-service code)',
    stediFile.includes('SV1*HC:97153*240.00*UN*4***1'));
  check('edi837p refuses to build without a billing address (plain message names Settings)',
    (() => { try { build837P({ clinic: { name: 'No Address Clinic' }, provider: PROVIDER, claims }); return false; } catch (e) { return /billing address/.test(e.message); } })());
  // Pass 17 fix (5 Dec): subscriber demographics. The patient IS the
  // subscriber (SBR02 = 18), so Loop 2010BA needs last + first name
  // (NM1*IL), DOB + gender (DMG) and address (N3 + N4) — initials
  // alone make Stedi reject the file. NM1 star counts: a PERSON
  // (NM1*IL) has two name fields so FOUR stars before the ID
  // qualifier; an ORGANIZATION (NM1*41/40/85/PR) has one name field
  // so FIVE stars. Getting either wrong violates P0809.
  check('edi837p Loop 2010BA carries subscriber name + DOB + gender + address',
    stediFile.includes('NM1*IL*1*MORGAN*LIAM****MI*M12345')
    && stediFile.includes('DMG*D8*20180315*M')
    && stediFile.includes('N3*456 OAK ST')
    && stediFile.includes('N4*FORT LAUDERDALE*FL*33301'));
  check('edi837p NM1*IL (person) uses four stars before the ID qualifier (NM108 = MI)',
    stediFile.includes('NM1*IL*1*MORGAN*LIAM****MI*M12345'));
  check('edi837p organization NM1 segments use five stars before the ID qualifier',
    stediFile.includes('NM1*41*2*SUNRISE ABA THERAPY*****46*ZENVY')
    && stediFile.includes('NM1*85*2*SUNRISE ABA THERAPY*****XX*1234567890'));
  check('edi837p refuses to build without patient demographics (plain message names the patient + missing fields)',
    (() => { try { build837P({ clinic, provider: PROVIDER, claims: [{ ...claims[0], patient_first_name: undefined, patient_dob: undefined }] }); return false; } catch (e) { return /L\.M\./.test(e.message) && /first name/.test(e.message) && /date of birth/.test(e.message); } })());

  // ------------------------------------------------- route tests (pg-mem)
  const db = newDb({ autoCreateForeignKeyIndices: true });
  db.public.registerFunction({
    name: 'char_length', args: ['text'], returns: 'int',
    implementation: (s) => (s === null || s === undefined ? null : [...s].length),
  });
  db.public.registerFunction({
    name: 'length', args: ['text'], returns: 'int',
    implementation: (s) => (s === null || s === undefined ? null : [...s].length),
  });
  const { Pool } = db.adapters.createPg();
  const memPool = new Pool();
  const dbMod = require('../src/db');
  dbMod.setPool(memPool);
  const { migrate } = require('../src/migrate');
  await migrate();
  console.log('[test] migrations applied to in-memory DB');

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use('/api/clinics/:clinicId', require('../src/routes/billing'));
  app.use('/api/clinics/:clinicId', require('../src/routes/era'));
  app.use('/api/clinics/:clinicId/connections', require('../src/routes/clinic-connections'));
  app.use('/api/clinics/:clinicId/stedi', require('../src/routes/stedi'));
  app.use((err, req, res, next) => {
    if (err && err.status) return res.status(err.status).json({ ok: false, error: err.message });
    console.error('[error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server — please try again.' });
  });

  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function req(method, p, body, useCookie) {
    const h = { 'Content-Type': 'application/json' };
    if (useCookie) h.Cookie = useCookie;
    const r = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const setCookie = r.headers.get('set-cookie');
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: r.status, json, text, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }

  // --- setup: owner + clinic + BAA + patient + verification + auth + claims
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('setup: bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;
  r = await req('POST', '/api/clinics', { name: 'Sunrise ABA Therapy', address_line1: '123 Test Ave', city: 'Dallas', state: 'TX', zip: '75201', phone: '2145550100' }, ownerCookie);
  check('setup: clinic created', r.status === 201);
  const clinicId = r.json.clinic.id;
  const q = (text, params) => memPool.query(text, params);
  await q(`UPDATE clinics SET subscription_status = 'trial', trial_ends_at = '2027-12-31', baa_signed = true WHERE id = $1`, [clinicId]);

  const mkPatient = async (initials, payer, memberId) => (await q(
    `INSERT INTO patients (clinic_id, initials, payer, member_id,
       first_name, last_name, date_of_birth, gender,
       address_line1, city, state, zip)
     VALUES ($1, $2, $3, $4, 'Liam', 'Morgan', '2018-03-15', 'M',
       '456 Oak St', 'Fort Lauderdale', 'FL', '33301') RETURNING *`,
    [clinicId, initials, payer, memberId]
  )).rows[0];
  const mkVerification = async (patientId, status) => (await q(
    "INSERT INTO verifications (clinic_id, patient_id, payer, status) VALUES ($1, $2, 'Cigna', $3) RETURNING *",
    [clinicId, patientId, status]
  )).rows[0];
  const mkAuth = async (patientId, authNumber) => (await q(
    `INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, cpt_codes,
       total_units, units_used, start_date, end_date, status)
     VALUES ($1, $2, $3, 'Cigna', '97153,97155', 32, 0, '2026-01-01', '2027-12-31', 'active') RETURNING *`,
    [clinicId, patientId, authNumber]
  )).rows[0];
  const mkClaim = async (patientId, authId, status, cpt, units, billed, dos) => (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code,
                         units, billed_amount, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [clinicId, patientId, authId, dos, cpt, units, billed, status]
  )).rows[0];

  const pA = await mkPatient('L.M.', 'Cigna', 'M12345');
  const verA = await mkVerification(pA.id, 'eligible');
  const authA = await mkAuth(pA.id, 'AUTH-987');
  const readyClaim = await mkClaim(pA.id, authA.id, 'ready', '97153', 4, 240.00, '2026-11-15');
  const pB = await mkPatient('A.K.', 'Cigna', 'M67890');
  await mkVerification(pB.id, 'eligible');
  const authB = await mkAuth(pB.id, 'AUTH-988');
  const readyClaimB = await mkClaim(pB.id, authB.id, 'ready', '97153', 4, 240.00, '2026-11-16');
  // A draft claim with NO authorization linked — it must FAIL the scrub
  // gate (auth-missing), so a batch containing it is refused.
  const draftClaim = await mkClaim(pA.id, null, 'draft', '97153', 4, 240.00, '2026-11-17');
  globalThis.__eraClaimId = String(readyClaim.id);

  // --- Stedi status before connecting ------------------------------------
  r = await req('GET', `/api/clinics/${clinicId}/stedi/status`, undefined, ownerCookie);
  check('GET /stedi/status before connecting: connected false, enrolment unknown (never invented)',
    r.status === 200 && r.json.connected === false && r.json.payerEnrolment === 'unknown');

  // --- submit with no credentials ----------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [readyClaim.id], payerId: '62308', ...PROVIDER }, ownerCookie);
  check('POST /stedi/submit with no Stedi credentials: 409 naming My Connections',
    r.status === 409 && /My Connections/.test(r.json.error || ''));

  // --- save Stedi credentials (sandbox) ----------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/connections/stedi/credentials`,
    { fields: { api_key: STEDI_KEY, environment: 'sandbox' } }, ownerCookie);
  check('Stedi credentials save: 201, encrypted (the key is never returned)',
    r.status === 201 && !JSON.stringify(r.json).includes(STEDI_KEY));
  r = await req('GET', `/api/clinics/${clinicId}/connections`, undefined, ownerCookie);
  const stediConn = (r.json.connections || []).find((c) => c.vendor === 'stedi');
  check('GET /connections: 11 vendors listed, Stedi last',
    r.status === 200 && r.json.connections.length === 11
    && r.json.connections[10].vendor === 'stedi');
  check('GET /connections: Stedi row exposes environment + sandbox (never the key)',
    stediConn && stediConn.environment === 'sandbox' && stediConn.sandbox === true
    && !JSON.stringify(stediConn).includes(STEDI_KEY));
  check('GET /connections: other vendors do NOT expose an environment',
    (r.json.connections || []).filter((c) => c.vendor !== 'stedi').every((c) => c.environment === undefined));

  // --- connection test: Stedi does a REAL (mocked) check -----------------
  stediCalls.length = 0;
  scenario = 'ok';
  r = await req('POST', `/api/clinics/${clinicId}/connections/stedi/test`, {}, ownerCookie);
  check('Stedi connection test (good key): passes with a LIVE check note, not the format-only note',
    r.status === 200 && r.json.testResult === 'passed' && r.json.liveCheck === true
    && r.json.simulation === false && /live check/i.test(r.json.reason || ''));
  check('Stedi connection test actually called Stedi (payer search)',
    callsTo('/payers/search').length === 1);
  scenario = 'auth-fail';
  r = await req('POST', `/api/clinics/${clinicId}/connections/stedi/test`, {}, ownerCookie);
  check('Stedi connection test (rejected key): fails with Stedi’s own words',
    r.status === 200 && r.json.testResult === 'failed' && /rejected the API key/i.test(r.json.reason || ''));
  scenario = 'ok';
  // Another vendor keeps the format-only test (no Stedi call).
  await req('POST', `/api/clinics/${clinicId}/connections/centralreach/credentials`,
    { fields: { api_key: 'cr_test_key_12345678' } }, ownerCookie);
  stediCalls.length = 0;
  r = await req('POST', `/api/clinics/${clinicId}/connections/centralreach/test`, {}, ownerCookie);
  check('Other vendors keep the format-only test (no vendor API called)',
    r.status === 200 && r.json.testResult === 'passed' && r.json.simulation === true
    && /Format check only/.test(r.json.simulationNote || '') && stediCalls.length === 0);

  // --- Stedi status after connecting --------------------------------------
  r = await req('GET', `/api/clinics/${clinicId}/stedi/status`, undefined, ownerCookie);
  check('GET /stedi/status after connecting: connected, sandbox, enrolment still unknown',
    r.status === 200 && r.json.connected === true && r.json.environment === 'sandbox'
    && r.json.sandbox === true && r.json.payerEnrolment === 'unknown');

  // --- payer search proxy --------------------------------------------------
  stediCalls.length = 0;
  r = await req('GET', `/api/clinics/${clinicId}/stedi/payers/search?q=Cigna`, undefined, ownerCookie);
  check('GET /stedi/payers/search: returns Stedi payer records (real displayName + primaryPayerId shape)',
    r.status === 200 && r.json.payers.length === 1 && r.json.payers[0].payer.displayName === 'Cigna' && r.json.payers[0].payer.primaryPayerId === '62308');

  // --- submit: validation errors -------------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [readyClaim.id], ...PROVIDER }, ownerCookie);
  check('submit without a payer ID: 400 naming the Payer Network',
    r.status === 400 && /payer ID/i.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [], payerId: '62308', ...PROVIDER }, ownerCookie);
  check('submit with no claims: 400', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [readyClaim.id, readyClaimB.id, draftClaim.id], payerId: '62308', ...PROVIDER }, ownerCookie);
  check('submit a batch containing a draft claim: 409 (scrub gate blocks the batch)',
    r.status === 409 && /scrub/i.test(r.json.error || ''));
  const pC = await mkPatient('T.K.', 'Aetna', 'M99999');
  await mkVerification(pC.id, 'eligible');
  const authC = await mkAuth(pC.id, 'AUTH-989');
  const aetnaClaim = await mkClaim(pC.id, authC.id, 'ready', '97153', 4, 240.00, '2026-11-18');
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [readyClaim.id, aetnaClaim.id], payerId: '62308', ...PROVIDER }, ownerCookie);
  check('submit claims for two different payers in one batch: 400 (one payer per submission)',
    r.status === 400 && /same payer/i.test(r.json.error || ''));

  // --- submit: success (sandbox) -------------------------------------------
  stediCalls.length = 0;
  scenario = 'ok';
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [readyClaim.id, readyClaimB.id], payerId: '62308', payerName: 'Cigna', ...PROVIDER }, ownerCookie);
  check('submit two ready claims (sandbox): 200, submission id + batch ref returned',
    r.status === 200 && r.json.submissionId === 'corr-abc-123'
    && r.json.batchRef === 'STEDI-corr-abc-123' && r.json.sandbox === true);
  check('submit: the 837P sent to Stedi used the Stedi envelope (STEDITEST/T) + payer 1000B + payer ID 2010BB',
    (() => {
      const call = callsTo('/raw-x12-submission')[0];
      if (!call || !call.body || !call.body.x12) return false;
      const x = call.body.x12;
      return x.includes('*STEDITEST*') && x.includes('*0*T*:')
        && x.includes('NM1*40*2*CIGNA*****46*62308')
        && x.includes('NM1*PR*2*CIGNA*****PI*62308')
        && x.includes(`CLM*${readyClaim.id}*240.00`) && x.includes(`CLM*${readyClaimB.id}*240.00`);
    })());
  check('submit: warnings from Stedi are returned (not swallowed)',
    Array.isArray(r.json.warnings) && r.json.warnings.length === 1);
  check('submit: sandbox note says no real claim was sent',
    /Sandbox/.test(r.json.note || '') && /no real claim/i.test(r.json.note || ''));
  const afterSubmit = await q('SELECT * FROM claims WHERE id = $1', [readyClaim.id]);
  const c1 = afterSubmit.rows[0];
  check('submit: claim is marked submitted with STEDI batch ref + stedi_* columns',
    c1.status === 'submitted' && c1.clearinghouse_batch_ref === 'STEDI-corr-abc-123'
    && c1.stedi_submission_id === 'corr-abc-123' && c1.stedi_environment === 'sandbox'
    && c1.stedi_status === 'ACCEPTED' && c1.stedi_submitted_at !== null);
  const auditRows = await q(
    "SELECT * FROM audit_log WHERE clinic_id = $1 AND action = 'stedi-submit'",
    [clinicId]
  );
  check('submit: audited as stedi-submit',
    auditRows.rows.length === 1);

  // --- submit again: duplicate guard ---------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [readyClaim.id], payerId: '62308', ...PROVIDER }, ownerCookie);
  check('submit an already-submitted claim: 409 (server-side duplicate guard)',
    r.status === 409 && /already submitted/i.test(r.json.error || ''));

  // --- submit: Stedi edit rejection leaves claims untouched ----------------
  scenario = 'edit-rejected';
  r = await req('POST', `/api/clinics/${clinicId}/stedi/submit`,
    { ids: [aetnaClaim.id], payerId: '99999', payerName: 'Aetna', ...PROVIDER }, ownerCookie);
  check('Stedi edit rejection (200 + REJECTED): 400 with Stedi’s errors',
    r.status === 400 && /CLM02 is missing/.test(r.json.error || ''));
  const aetnaAfter = await q('SELECT status FROM claims WHERE id = $1', [aetnaClaim.id]);
  check('Stedi edit rejection: the claim is NOT marked submitted',
    aetnaAfter.rows[0].status === 'ready');
  scenario = 'ok';

  // --- Stedi status check: sandbox refuses ---------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/stedi/claims/${readyClaim.id}/stedi-status`,
    { payerId: '62308', npi: PROVIDER.npi, firstName: 'Luna', lastName: 'Mason', dateOfBirth: '2018-03-04', memberId: 'M12345' }, ownerCookie);
  check('stedi-status in sandbox: 409 — real-time status needs a production key (said plainly, not faked)',
    r.status === 409 && /production/i.test(r.json.error || '') && /sandbox/i.test(r.json.error || ''));

  // --- Stedi status check: production path (mocked) ------------------------
  await req('POST', `/api/clinics/${clinicId}/connections/stedi/credentials`,
    { fields: { api_key: STEDI_KEY, environment: 'production' } }, ownerCookie);
  stediCalls.length = 0;
  r = await req('POST', `/api/clinics/${clinicId}/stedi/claims/${readyClaim.id}/stedi-status`,
    { payerId: '62308', npi: PROVIDER.npi, firstName: 'Luna', lastName: 'Mason', dateOfBirth: '2018-03-04', memberId: 'M12345' }, ownerCookie);
  check('stedi-status in production: 200, returns Stedi’s status value + payer claim number',
    r.status === 200 && r.json.status === 'Paid'
    && r.json.claims[0].claimStatus.tradingPartnerClaimNumber === 'PAYER-CLM-1');
  const afterStatus = await q('SELECT edi_276_ref, edi_277_ref, stedi_status FROM claims WHERE id = $1', [readyClaim.id]);
  check('stedi-status: STEDI-276/277 refs + status stored on the claim',
    afterStatus.rows[0].edi_276_ref === 'STEDI-276-csc_456'
    && afterStatus.rows[0].edi_277_ref === 'STEDI-277-csc_456'
    && afterStatus.rows[0].stedi_status === 'Paid');
  // Back to sandbox for the rest of the suite.
  await req('POST', `/api/clinics/${clinicId}/connections/stedi/credentials`,
    { fields: { api_key: STEDI_KEY, environment: 'sandbox' } }, ownerCookie);

  // --- ERA fetch: poll empty -----------------------------------------------
  scenario = 'poll-empty';
  r = await req('POST', `/api/clinics/${clinicId}/stedi/era/fetch`, {}, ownerCookie);
  check('ERA fetch with no new 835s: 200, fetched 0, honest note',
    r.status === 200 && r.json.fetched === 0 && r.json.summary.total === 0);
  scenario = 'ok';

  // --- ERA fetch: poll → 835 → import via the existing ERA path ------------
  r = await req('POST', `/api/clinics/${clinicId}/stedi/era/fetch`, {}, ownerCookie);
  check('ERA fetch: 200, one line imported, matched by patientControlNumber (claim id)',
    r.status === 200 && r.json.summary.total === 1 && r.json.summary.matched === 1
    && r.json.summary.unmatched === 0);
  const eraLine = r.json.imported[0];
  check('ERA fetch: the line carries the payer claim number, DOS, CPT, paid amount — and the claim’s initials (never the ERA name)',
    eraLine.payer_claim_number === 'PAYER-CLM-1' && eraLine.date_of_service === '2026-11-15'
    && eraLine.cpt_code === '97153' && Number(eraLine.paid_amount) === 240
    && eraLine.patient_initials === 'L.M.');
  check('ERA fetch: the line is NOT auto-posted by default (matched, awaiting review)',
    eraLine.status === 'matched');
  const eraRows = await q('SELECT * FROM era_lines WHERE clinic_id = $1', [clinicId]);
  check('ERA fetch: the line is stored with the stedi raw_ref (dedup key)',
    eraRows.rows.length === 1 && eraRows.rows[0].raw_ref === `stedi:txn-835-1:${readyClaim.id}`);
  // Second fetch: same ERA is skipped, never duplicated.
  r = await req('POST', `/api/clinics/${clinicId}/stedi/era/fetch`, {}, ownerCookie);
  check('ERA fetch again: the same ERA is skipped (dedup by raw_ref), nothing imported twice',
    r.status === 200 && r.json.skipped === 1 && r.json.summary.total === 0);
  const eraRows2 = await q('SELECT COUNT(*) AS n FROM era_lines WHERE clinic_id = $1', [clinicId]);
  check('ERA fetch dedup: still exactly one era line in the table',
    Number(eraRows2.rows[0].n) === 1);

  // --- ERA fetch: single transaction id ------------------------------------
  const unmatchedBefore = await q("SELECT COUNT(*) AS n FROM era_lines WHERE clinic_id = $1 AND status = 'unmatched'", [clinicId]);
  globalThis.__eraClaimId = '999999';
  r = await req('POST', `/api/clinics/${clinicId}/stedi/era/fetch`, { transactionId: 'txn-835-9' }, ownerCookie);
  check('ERA fetch by transaction id: an ERA for an unknown claim goes to the review queue (unmatched, never dropped)',
    r.status === 200 && r.json.summary.total === 1 && r.json.summary.unmatched === 1);
  const unmatchedAfter = await q("SELECT COUNT(*) AS n FROM era_lines WHERE clinic_id = $1 AND status = 'unmatched'", [clinicId]);
  check('ERA fetch unmatched line is stored for manual matching',
    Number(unmatchedAfter.rows[0].n) === Number(unmatchedBefore.rows[0].n) + 1);
  globalThis.__eraClaimId = String(readyClaim.id);

  // --- Eligibility: eligible -------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/stedi/eligibility`,
    { verification_id: verA.id, payerId: '62308', npi: PROVIDER.npi, memberId: 'M12345', dateOfBirth: '2018-03-04', firstName: 'Luna', lastName: 'Mason' }, ownerCookie);
  check('eligibility (plans returned): 200, verdict eligible, verification updated',
    r.status === 200 && r.json.verdict === 'eligible' && r.json.verification.status === 'eligible');
  // The redesigned eligibility API rejects ANY extra provider field
  // (verified live 5 Dec 2026: `name` → 400 "Member is not in the
  // model"). The route must send provider { npi } alone.
  const eligRouteCall = callsTo('/eligibility-check').pop();
  check('eligibility: provider sent to Stedi is { npi } only — no name field',
    eligRouteCall && eligRouteCall.body && eligRouteCall.body.provider && eligRouteCall.body.provider.npi === PROVIDER.npi && !('name' in eligRouteCall.body.provider));
  const verAfter = await q('SELECT edi_270_ref, edi_271_ref FROM verifications WHERE id = $1', [verA.id]);
  check('eligibility: STEDI-270/271 refs stored on the verification',
    verAfter.rows[0].edi_270_ref === 'STEDI-270-ec_123' && verAfter.rows[0].edi_271_ref === 'STEDI-271-ec_123');

  // --- Eligibility: ineligible ----------------------------------------------
  scenario = 'eligibility-ineligible';
  const verB = await mkVerification(pB.id, 'pending');
  r = await req('POST', `/api/clinics/${clinicId}/stedi/eligibility`,
    { verification_id: verB.id, payerId: '62308', npi: PROVIDER.npi, memberId: 'M67890' }, ownerCookie);
  check('eligibility (AAA rejection, no plans): verdict ineligible, verification updated',
    r.status === 200 && r.json.verdict === 'ineligible' && r.json.verification.status === 'ineligible');

  // --- Eligibility: unclear leaves pending ----------------------------------
  scenario = 'eligibility-unclear';
  const verC = await mkVerification(pB.id, 'pending');
  r = await req('POST', `/api/clinics/${clinicId}/stedi/eligibility`,
    { verification_id: verC.id, payerId: '62308', npi: PROVIDER.npi, memberId: 'M67890' }, ownerCookie);
  check('eligibility (unclear answer): verdict unknown, verification stays pending',
    r.status === 200 && r.json.verdict === 'unknown' && r.json.verification.status === 'pending'
    && /unclear/i.test(r.json.note || ''));
  scenario = 'ok';

  // --- Eligibility: validation ----------------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/stedi/eligibility`,
    { verification_id: verA.id, npi: PROVIDER.npi, memberId: 'M12345' }, ownerCookie);
  check('eligibility without a payer ID: 400', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicId}/stedi/eligibility`,
    { verification_id: 999999, payerId: '62308', npi: PROVIDER.npi, memberId: 'M12345' }, ownerCookie);
  check('eligibility for a missing verification: 404', r.status === 404);

  // --- 837P download still works exactly as before ---------------------------
  // aetnaClaim is still 'ready' (its Stedi submit was rejected), so it is
  // the download candidate — the submitted claims can no longer download.
  const provQs = `npi=${PROVIDER.npi}&taxId=${PROVIDER.taxId}&taxonomy=${PROVIDER.taxonomy}&diagnosis=${PROVIDER.diagnosis}`;
  r = await req('GET', `/api/clinics/${clinicId}/claims/837p?ids=${aetnaClaim.id}&${provQs}`, undefined, ownerCookie);
  check('the 837P download fallback still works (200, real .837, Office Ally envelope)',
    r.status === 200 && r.text.includes('ISA*00*') && r.text.includes('*OFFICEALLY*')
    && r.text.includes(`CLM*${aetnaClaim.id}*240.00`));

  server.close();
  stedi.__setFetchForTests(null);

  // ------------------------------------------------- frontend (vm renders)
  await vmRenderChecks();

  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

async function vmRenderChecks() {
  const root = path.join(__dirname, '..');
  const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const screensJs = fs.readFileSync(path.join(root, 'public', 'screens', 'self-service-integrations.js'), 'utf8');
  // Minimal sandbox (same pattern as pass16): only what the renders need.
  const els = {};
  class FakeEl {
    constructor(tag) { this.tagName = tag; this.children = []; this._innerHTML = ''; this._attrs = {}; this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } }; this.classList = { add() {}, remove() {}, contains() { return false; }, toggle() { return false; } }; }
    set innerHTML(v) { this._innerHTML = String(v); }
    get innerHTML() { return this._innerHTML; }
    appendChild(c) { this.children.push(c); return c; }
    addEventListener() {} removeEventListener() {} setAttribute(k, v) { this._attrs[k] = String(v); }
    getAttribute(k) { return this._attrs[k] ?? null; }
    querySelector() { return null; } querySelectorAll() { return []; } closest() { return null; }
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 }; }
    focus() {} click() {} scrollIntoView() {}
  }
  const elFor = (id) => { if (!els[id]) { const e = new FakeEl('div'); e.id = id; els[id] = e; } return els[id]; };
  const documentStub = {
    getElementById: (id) => elFor(id),
    querySelector: (sel) => (/^#[A-Za-z][\w-]*$/.test(sel) ? elFor(sel.slice(1)) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (tag) => new FakeEl(tag),
    documentElement: { dataset: {}, style: { _props: {}, setProperty(k, v) { this._props[k] = v; }, removeProperty(k) { delete this._props[k]; }, getPropertyValue(k) { return this._props[k] || ''; } } },
    body: new FakeEl('body'),
  };
  const fetchStub = async (url) => {
    const u = String(url);
    // boot() runs at load and fetches /api/auth/me — answer 401 (like
    // pass16) so boot() never overwrites the test user we set below.
    if (u.includes('/api/auth/me') || u.includes('/api/auth/status')) {
      return { ok: false, status: 401, json: async () => ({}), headers: { get: () => null } };
    }
    const json = async () => {
      if (u.includes('/stedi/status')) return { ok: true, connected: true, environment: 'sandbox', sandbox: true, payerEnrolment: 'unknown' };
      if (u.includes('/claims')) {
        return {
          ok: true,
          claims: [
            { id: 1, patient_initials: 'L.M.', date_of_service: '2026-11-15', cpt_code: '97153', units: 4, billed_amount: 240, paid_amount: 0, status: 'ready', scrub_status: 'passed', scrub_errors: [], risk_score: 10, risk_factors: [] },
            { id: 2, patient_initials: 'A.K.', date_of_service: '2026-11-16', cpt_code: '97153', units: 4, billed_amount: 240, paid_amount: 0, status: 'submitted', scrub_status: 'passed', scrub_errors: [], risk_score: 5, risk_factors: [], payer_claim_number: 'PAYER-CLM-1', stedi_submission_id: 'corr-abc-123', stedi_environment: 'sandbox', stedi_status: 'ACCEPTED' },
          ],
        };
      }
      if (u.includes('/era')) return { ok: true, era: [] };
      if (u.includes('/verifications')) {
        return {
          ok: true,
          verifications: [
            { id: 1, patient_initials: 'L.M.', payer: 'Cigna', status: 'pending', coverage_start: null, coverage_end: null, notes: '' },
          ],
        };
      }
      if (u.includes('/patients')) return { ok: true, patients: [{ id: 1, initials: 'L.M.', payer: 'Cigna' }] };
      if (u.includes('/authorizations')) return { ok: true, authorizations: [] };
      return { ok: true };
    };
    return { ok: true, status: 200, json, headers: { get: () => null } };
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fetchStub,
    document: documentStub,
    location: { search: '', pathname: '/', href: 'http://127.0.0.1/', hash: '' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    navigator: {},
    innerWidth: 1280, innerHeight: 900,
    localStorage: { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    FileReader: class { readAsDataURL() {} readAsText() {} },
    Image: class { constructor() { this.onload = null; } set src(v) { if (this.onload) this.onload(); } },
    FormData: class { constructor(f) { this._f = f; } *entries() { yield* (this._f._formData || []); } },
    confirm: () => { throw new Error('window.confirm() must never be called here'); },
    alert: () => {},
    performance: { now: () => Date.now() },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
    Blob: class {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const combined = appJs + '\n' + screensJs + '\n;globalThis.__test = { renderClaims, renderEra, renderVerifications, renderPatients, connCard, state, esc };';
  vm.runInContext(combined, sandbox, { filename: 'pass17-vm-bundle.js' });
  check('vm: frontend app.js + connections screen load without throwing', true);
  const T = sandbox.__test;
  T.state.user = { id: 1, role: 'owner', clinic_id: 1, name: 'Test Owner' };
  T.state.clinics = [{ id: 1, name: 'Sunrise ABA Therapy', city: 'Dallas', state: 'TX', baa_signed: true, alerts_enabled: true, is_demo: false, subscription_status: 'trial', subscription_plan: 'platform-500', trial_ends_at: '2027-12-31' }];
  T.state.clinicId = 1;
  T.state.branding = null;

  let html = await T.renderClaims();
  check('vm: claims render has the Stedi panel (Submit via Stedi button + Stedi payer ID input)',
    html.includes('Submit via Stedi') && html.includes('id="stediPayerId"'));
  check('vm: claims render shows the Sandbox badge when Stedi is sandbox-connected',
    html.includes('Sandbox — test only, no real claims'));
  check('vm: claims render says payer enrolment is unknown (never invented)',
    html.includes('Payer enrolment: unknown / not checked'));
  check('vm: ready claim row has a per-row "Submit via Stedi" button',
    html.includes('data-action="submit-stedi" data-id="1"'));
  check('vm: submitted Stedi claim row has a "Stedi status" button + a Stedi badge with the submission id',
    html.includes('data-action="stedi-status-check" data-id="2"')
    && html.includes('Stedi Sandbox') && html.includes('corr-abc-123'));
  check('vm: the 837P download panel is still there (the fallback is untouched)',
    html.includes('Download EDI 837P') && html.includes('data-action="download-837p"'));
  check('vm: the claims header still says the plain Submit is simulation (no live claim for Office Ally/Waystar)',
    html.includes('Simulation mode — submit goes to the built-in simulator'));

  T.state.stediStatusClaim = 2;
  html = await T.renderClaims();
  check('vm: opening Stedi status shows the status form (payer ID, NPI, subscriber fields)',
    html.includes('Run Stedi status check') && html.includes('name="payerId"')
    && html.includes('name="firstName"') && html.includes('name="dateOfBirth"'));
  T.state.stediStatusClaim = null;

  html = await T.renderEra();
  check('vm: ERA render has a "Fetch ERAs from Stedi" button',
    html.includes('Fetch ERAs from Stedi') && html.includes('data-action="stedi-fetch-era"'));
  check('vm: ERA render says fetched lines are not auto-posted',
    html.includes('not auto-posted'));

  html = await T.renderVerifications();
  check('vm: verifications render has a per-row "Check eligibility (Stedi)" button',
    html.includes('Check eligibility (Stedi)') && html.includes('data-action="stedi-eligibility" data-id="1"'));
  T.state.stediEligibilityVerification = 1;
  html = await T.renderVerifications();
  check('vm: opening Stedi eligibility shows the eligibility form',
    html.includes('Run Stedi eligibility check') && html.includes('name="payerId"') && html.includes('name="npi"'));
  T.state.stediEligibilityVerification = null;

  // --- patient demographics: inline edit form, never prompt() -----------
  // The old Edit flow used native prompt() dialogs, which automated
  // browsers auto-cancel before anything can be typed — the live
  // re-test proved it ("Nothing changed." on every click). The Edit
  // button now opens a real inline form (state.editPatientId).
  check('app.js has no prompt() call in the edit-patient flow',
    !appJs.includes("prompt('First name'") && !appJs.includes('prompt(`First name')
    && appJs.includes('state.editPatientId = Number(id)') && appJs.includes('data-form="edit-patient"'));
  html = await T.renderPatients();
  check('vm: patients render has an Edit button per row (no prompt)',
    html.includes('data-action="edit-patient" data-id="1"'));
  check('vm: patients render shows the demographics Complete/Missing pill',
    html.includes('Missing — claims will be refused') || html.includes('Complete'));
  T.state.editPatientId = 1;
  html = await T.renderPatients();
  check('vm: clicking Edit opens the inline demographics form (pre-filled, no prompt)',
    html.includes('data-form="edit-patient"') && html.includes('name="first_name"')
    && html.includes('name="date_of_birth"') && html.includes('name="address_line1"')
    && html.includes('Save demographics'));
  check('vm: the inline edit form has a Cancel button that closes it',
    html.includes('data-action="patient-edit-cancel"'));
  T.state.editPatientId = null;

  const cardHtml = T.connCard({
    vendor: 'stedi', label: 'Stedi', kind: 'Clearinghouse (live EDI)',
    what: 'The first REAL clearinghouse in Zenvy.',
    status: 'not_connected', statusReason: 'No credentials saved yet.',
    syncIn: ['ERA (835) — payments and adjustments'], syncOut: ['Claim submissions (837P via Stedi)'],
    authKind: 'api_key',
    credentialFields: [
      { key: 'api_key', label: 'Stedi API key' },
      { key: 'environment', label: 'Environment', type: 'select', options: ['sandbox', 'production'] },
    ],
    steps: ['Create your own Stedi account.'],
    hasCredentials: true, environment: 'sandbox', sandbox: true,
    syncEnabled: false, sync_sessions: false, sync_authorizations: false, sync_claims: false, sync_era: false,
    lastTestAt: null, lastTestResult: null, lastTestError: null,
  });
  check('vm: connCard renders a <select> for the Stedi environment field (not a password input)',
    cardHtml.includes('<select name="environment"') && cardHtml.includes('Sandbox — test only, no real claims'));
  check('vm: connCard shows a Sandbox pill for a sandbox Stedi connection',
    cardHtml.includes('Sandbox — test only'));
  check('vm: connCard says the Stedi test is a live check (not the format-only copy)',
    cardHtml.includes('really asks Stedi to check this key'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
