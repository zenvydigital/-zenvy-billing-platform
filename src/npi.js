'use strict';

/**
 * NPI verification + the live-Stedi unlock gate (Pass 21).
 *
 * Only real US ABA clinics get access. A clinic's 10-digit NPI is
 * verified against the free public NPPES NPI Registry
 * (https://npiregistry.cms.hhs.gov/api/ — no key, no account) and a
 * free personal email (gmail, yahoo, …) is flagged for manual Super
 * Admin review instead of being trusted as a business email.
 *
 * Live Stedi stays LOCKED until all three gates pass:
 *   (a) the NPI is verified (or the Super Admin manually approved it),
 *   (b) the subscription is paid AND the wallet has been topped up
 *       (balance > 0),
 *   (c) the HIPAA BAA is signed.
 * The lock is PRODUCTION-only: a sandbox Stedi submit is the
 * demo/evaluation path (no real claim, no real money) and stays open
 * so a test-pass clinic can evaluate the Stedi integration, and the
 * built-in simulation submit stays open too. Production is never
 * reachable while locked — that is the gate that protects the
 * business from fake clinics burning real Stedi credits.
 */

const { ApiError } = require('./util');

/** The exact refusal a locked clinic gets on a production submit. */
const LIVE_STEDI_LOCKED_MESSAGE =
  'Live Stedi billing is locked — complete your NPI verification, subscription + wallet top-up, and HIPAA BAA signature to unlock real claim submissions.';

/** Free personal-email providers — never a business email. */
const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com',
  'aol.com', 'icloud.com', 'protonmail.com', 'zoho.com',
]);

/** True for a well-formed 10-digit NPI (digits only). */
function isValidNpi(npi) {
  return /^\d{10}$/.test(String(npi || '').trim());
}

/**
 * True when the address is a work/business domain. A free provider
 * (gmail, yahoo, hotmail, …) is NOT a business email — the caller
 * flags it for manual Super Admin review instead of refusing it
 * outright (a small clinic may genuinely only have gmail today).
 */
function isBusinessEmail(email) {
  const domain = String(email || '').trim().toLowerCase().split('@')[1] || '';
  if (!domain) return false;
  return !FREE_EMAIL_DOMAINS.has(domain);
}

// The NPPES fetch — a module-level seam so tests can inject a mock
// without touching the network (there is no network in the test env).
let nppesFetch = null;
function __setNppesFetchForTests(fn) { nppesFetch = fn || null; }
function nppesFetchImpl() { return nppesFetch || fetch; }

/**
 * Verify a 10-digit NPI against the NPPES NPI Registry (free, no key).
 * Returns { valid: true, name, address, city, state, taxonomy } when
 * the NPI is found (and not deactivated), or { valid: false, reason }
 * when it is not found, inactive, or the registry cannot be reached.
 * A registry outage is NOT treated as "valid" — it is a failure the
 * Super Admin can override by hand (fail closed: no access on an
 * unverified NPI).
 */
async function verifyNpi(npi, { timeoutMs } = {}) {
  const number = String(npi || '').trim();
  if (!isValidNpi(number)) {
    return { valid: false, reason: 'NPI must be exactly 10 digits.' };
  }
  const url = `https://npiregistry.cms.hhs.gov/api/?version=2.1&number=${number}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 10000);
  let res;
  try {
    res = await nppesFetchImpl()(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
  } catch (err) {
    return { valid: false, reason: `The NPI registry could not be reached (${err.name === 'AbortError' ? 'timed out' : 'network error'}) — ask the Super Admin to verify it by hand.` };
  } finally {
    clearTimeout(timer);
  }
  if (!res || !res.ok) {
    return { valid: false, reason: 'The NPI registry returned an error — ask the Super Admin to verify it by hand.' };
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return { valid: false, reason: 'The NPI registry returned an unreadable answer — ask the Super Admin to verify it by hand.' };
  }
  const results = Array.isArray(data && data.results) ? data.results : [];
  if (results.length === 0) {
    return { valid: false, reason: 'That NPI was not found in the NPPES NPI Registry — only real US clinics get access.' };
  }
  const first = results[0];
  const basic = first.basic || {};
  // A deactivated NPI (deactivation_date set, no reactivation) is not
  // a live clinic — it is refused the same as a not-found NPI.
  if (basic.deactivation_date && !basic.reactivation_date) {
    return { valid: false, reason: 'That NPI is deactivated in the NPPES NPI Registry — only active US clinics get access.' };
  }
  const addr = (first.addresses || []).find((a) => a.address_purpose === 'LOCATION') || (first.addresses || [])[0] || {};
  const taxonomy = (first.taxonomies || []).find((t) => t.primary) || (first.taxonomies || [])[0] || {};
  return {
    valid: true,
    name: basic.organization_name || [basic.first_name, basic.last_name].filter(Boolean).join(' ') || null,
    address: [addr.address_1, addr.address_2].filter(Boolean).join(' ') || null,
    city: addr.city || null,
    state: addr.state || null,
    taxonomy: taxonomy.desc || null,
  };
}

/**
 * The three live-Stedi unlock gates for a clinic row (plus its wallet
 * balance, when the caller has it — otherwise the balance is read
 * here). Returns { unlocked, missing: [] } — missing names the gates
 * still failing ('npi', 'paid', 'wallet', 'baa') so the caller can
 * say exactly what is left. A clinic is unlocked ONLY when all
 * three are true; there is no partial unlock.
 */
async function checkLiveStediUnlocked(q, clinic, walletBalanceCents) {
  const missing = [];
  if (!clinic) return { unlocked: false, missing: ['clinic'] };
  if (!clinic.npi_verified) missing.push('npi');
  const paid = clinic.access_status === 'paid' || clinic.subscription_status === 'active';
  if (!paid) missing.push('paid');
  let balance = walletBalanceCents;
  if (balance === undefined || balance === null) {
    const w = (await q('SELECT balance_cents FROM claim_wallets WHERE clinic_id = $1', [clinic.id])).rows[0];
    balance = w ? Number(w.balance_cents) || 0 : 0;
  }
  if (!(Number(balance) > 0)) missing.push('wallet');
  if (!clinic.baa_signed) missing.push('baa');
  return { unlocked: missing.length === 0, missing };
}

/** The same three gates as plain words, for the unlock endpoint. */
const GATE_LABELS = {
  npi: 'NPI verification (verify the clinic NPI, or approve it by hand)',
  paid: 'Paid subscription (the $500/month plan must be active)',
  wallet: 'Wallet top-up (load $50 or $100 into the Prepaid Claim Wallet)',
  baa: 'HIPAA BAA signature (the clinic must sign the BAA & Terms)',
};

module.exports = {
  LIVE_STEDI_LOCKED_MESSAGE,
  FREE_EMAIL_DOMAINS,
  isValidNpi,
  isBusinessEmail,
  verifyNpi,
  __setNppesFetchForTests,
  checkLiveStediUnlocked,
  GATE_LABELS,
  ApiError,
};
