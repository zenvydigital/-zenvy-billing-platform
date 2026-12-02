'use strict';

/**
 * Vendor integrations (Pass 4, extended Pass 7) — CentralReach, Rethink BH,
 * Catalyst, Availity, Office Ally, Waystar, Change Healthcare, Optum,
 * Trizetto, WPS EDI, Twilio.
 *
 * Every vendor starts in Simulation mode. There is NO live connection
 * until the real vendor account, credentials and approvals exist —
 * `setConnectionMode('live')` is REFUSED, always, with a plain-language
 * message (never a fake live status). The steps listed for each vendor
 * are the exact authorization steps the clinic must complete before
 * a live connection is even possible.
 *
 * Two-way sync mapping (per vendor):
 *   syncIn  — what flows FROM the vendor system INTO this platform.
 *   syncOut — what flows FROM this platform back to the vendor system.
 * For the EHRs (CentralReach, Rethink BH, Catalyst) sessions, attendance,
 * authorizations and the client roster come IN, and claim status, payments,
 * denials and AR go back OUT. Scheduling, session notes and clinical work
 * stay in the clinic's own system — this platform never replaces it.
 * For clearinghouses / payers the flows are the EDI transactions already
 * documented in each vendor's `edi` field (270/271, 276/277, 837, 835).
 *
 * EDI is the real route for payers (270/271 eligibility, 276/277 claim
 * status, 837 claim submission, 835 ERA) via a clearinghouse — payer
 * portals have no open APIs, and portal scraping is never used.
 *
 * Honest split (also returned by GET /api/integrations):
 *   "Scheduling, session notes and clinical work stay in the clinic's own
 *    system — we do not replace it. This platform is the billing/money hub:
 *    eligibility, claims, denials, AR and payments."
 * Until a live connection exists the working path is file upload (ERA file,
 * aging report, CSV import) — the bridge, not a failure.
 *
 * Self-service auth (Pass 7 extension): each vendor also carries
 * `authKind` ('api_key' | 'oauth') and `credentialFields` (the fields the
 * clinic types in on the My Connections page). API-key entry is supported
 * now; OAuth vendors store a client id + client secret the same encrypted
 * way, but the OAuth redirect/callback flow itself is a documented
 * follow-up and is NOT built or faked — see NOTES-integrations.md. The
 * exact auth mechanism for several vendors has not been confirmed against
 * that vendor's own documentation; the field sets below are the generic
 * true shape for the kind, and any vendor whose exact mechanism is
 * unconfirmed is flagged in NOTES-integrations.md.
 */

const { ApiError } = require('./util');
const { audit } = require('./audit');

const SPLIT =
  "Scheduling, session notes and clinical work stay in the clinic's own system — we do not replace it. " +
  'This platform is the billing/money hub: eligibility, claims, denials, AR and payments.';

const BRIDGE =
  'Until a live connection exists, the working path is file upload: ERA file, aging report and CSV import — the bridge, not a failure.';

const VENDORS = {
  centralreach: {
    label: 'CentralReach',
    kind: 'Practice management / EHR',
    what: 'Scheduling, session notes and billing for ABA clinics. The platform reads sessions and authorizations from CentralReach instead of re-typing them.',
    edi: 'No EDI — API only.',
    authKind: 'api_key',
    credentialFields: [{ key: 'api_key', label: 'API key' }],
    syncIn: [
      'Sessions and attendance',
      'Authorizations',
      'Client/patient roster',
    ],
    syncOut: [
      'Claim status updates against CentralReach records',
      'Payments and ERA applied',
      'Denials and AR updates',
    ],
    steps: [
      'The clinic asks its CentralReach account admin to approve API access (partner API) for Zenvy Digitals.',
      'CentralReach issues an API key for the clinic — the key is stored only on the Zenvy server, never in the browser.',
      'The clinic signs a data-use authorization naming Zenvy Digitals as its billing vendor (covered by the BAA).',
      'Zenvy tests the connection in Simulation mode first, then the clinic confirms its own sessions appear correctly.',
    ],
  },
  rethink: {
    label: 'Rethink BH',
    kind: 'Practice management / EHR',
    what: 'Scheduling, data collection and billing for ABA clinics. Same role as CentralReach: sessions and authorizations flow in automatically.',
    edi: 'No EDI — API only.',
    authKind: 'api_key',
    credentialFields: [{ key: 'api_key', label: 'API key' }],
    syncIn: [
      'Sessions and attendance',
      'Authorizations',
      'Client/patient roster',
    ],
    syncOut: [
      'Claim status updates against Rethink BH records',
      'Payments and ERA applied',
      'Denials and AR updates',
    ],
    steps: [
      'The clinic asks Rethink BH support to enable API / integration access for Zenvy Digitals.',
      'Rethink BH issues API credentials for the clinic — stored only on the Zenvy server.',
      'The clinic signs a data-use authorization naming Zenvy Digitals as its billing vendor (covered by the BAA).',
      'Zenvy tests the connection in Simulation mode first, then the clinic confirms its own data appears correctly.',
    ],
  },
  catalyst: {
    label: 'Catalyst',
    kind: 'Data collection / practice software',
    what: 'Session data and authorizations for ABA clinics. Sessions recorded in Catalyst flow into claims here.',
    edi: 'No EDI — API only.',
    authKind: 'api_key',
    credentialFields: [{ key: 'api_key', label: 'API key' }],
    syncIn: [
      'Sessions and attendance',
      'Authorizations',
      'Client/patient roster',
    ],
    syncOut: [
      'Claim status updates against Catalyst records',
      'Payments and ERA applied',
      'Denials and AR updates',
    ],
    steps: [
      'The clinic asks Catalyst (Therapy Brands) support to enable API access for Zenvy Digitals.',
      'Catalyst issues an API key for the clinic — the key is stored only on the Zenvy server.',
      'The clinic signs a data-use authorization naming Zenvy Digitals as its billing vendor (covered by the BAA).',
      'Zenvy tests the connection in Simulation mode first, then the clinic confirms its own sessions appear correctly.',
    ],
  },
  availity: {
    label: 'Availity',
    kind: 'Clearinghouse / payer portal network',
    what: 'Eligibility checks (270/271), claim status (276/277) and ERA (835) for many payers through one connection.',
    edi: '270/271 eligibility · 276/277 claim status · 835 ERA.',
    authKind: 'oauth',
    credentialFields: [
      { key: 'client_id', label: 'Client ID' },
      { key: 'client_secret', label: 'Client secret' },
    ],
    syncIn: [
      'Eligibility responses (271)',
      'Claim status responses (277)',
      'ERA (835) — payments and adjustments',
    ],
    syncOut: [
      'Eligibility requests (270)',
      'Claim status requests (276)',
    ],
    steps: [
      'The clinic enrolls with Availity (Availity Essentials) and completes Availity’s trading-partner agreement.',
      'The clinic enables 270/271 eligibility, 276/277 claim status and 835 ERA for each payer it bills.',
      'Availity approves the enrollment — this takes days to weeks per payer, and Availity may ask for the clinic’s NPI and tax ID.',
      'The clinic gives Zenvy Digitals its Availity organization ID so claims can be routed under the clinic, not under Zenvy.',
    ],
  },
  office_ally: {
    label: 'Office Ally',
    kind: 'Clearinghouse',
    what: 'Claim submission (837) and ERA (835). The route most small ABA clinics already use to send claims.',
    edi: '837 claim submission · 835 ERA.',
    authKind: 'api_key',
    credentialFields: [
      { key: 'sender_id', label: 'Sender ID' },
      { key: 'password', label: 'Password' },
    ],
    syncIn: [
      'ERA (835) — payments and adjustments',
    ],
    syncOut: [
      'Claim submissions (837)',
    ],
    steps: [
      'The clinic enrolls with Office Ally as a clearinghouse (free enrollment for most payers).',
      'The clinic completes payer enrollment for each payer it bills — Office Ally confirms each payer one by one.',
      'The clinic gives Zenvy Digitals its Office Ally sender ID so 837 files go out under the clinic.',
      'Zenvy tests with one real claim in Simulation mode first, then switches that payer to live only after the payer confirms receipt.',
    ],
  },
  waystar: {
    label: 'Waystar',
    kind: 'Clearinghouse / revenue cycle',
    what: 'Claim submission (837), claim status and ERA (835) for clinics that already bill through Waystar.',
    edi: '837 claim submission · 276/277 claim status · 835 ERA.',
    authKind: 'api_key',
    credentialFields: [{ key: 'api_key', label: 'API key' }],
    syncIn: [
      'Claim status responses (277)',
      'ERA (835) — payments and adjustments',
    ],
    syncOut: [
      'Claim submissions (837)',
      'Claim status requests (276)',
    ],
    steps: [
      'The clinic enrolls with Waystar and completes its payer enrollments.',
      'The clinic authorizes Zenvy Digitals as a submitter on its Waystar account.',
      'Waystar approves the submitter — this takes days to weeks per payer.',
      'Zenvy tests with one real claim in Simulation mode first, then switches that payer to live only after Waystar confirms receipt.',
    ],
  },
  change_healthcare: {
    label: 'Change Healthcare',
    kind: 'Clearinghouse',
    what: 'Claim submission (837), claim status (276/277) and ERA (835) for clinics that already bill through Change Healthcare.',
    edi: '837 claim submission · 276/277 claim status · 835 ERA.',
    authKind: 'oauth',
    credentialFields: [
      { key: 'client_id', label: 'Client ID' },
      { key: 'client_secret', label: 'Client secret' },
    ],
    syncIn: [
      'Claim status responses (277)',
      'ERA (835) — payments and adjustments',
    ],
    syncOut: [
      'Claim submissions (837)',
      'Claim status requests (276)',
    ],
    steps: [
      'The clinic enrolls with Change Healthcare as a clearinghouse and completes its trading-partner / enrollment agreement.',
      'The clinic completes payer enrollment for each payer it bills — Change Healthcare confirms each payer one by one.',
      'Change Healthcare issues the clinic’s submitter / sender credentials — stored only on the Zenvy server, never in the browser.',
      'The clinic authorizes Zenvy Digitals as its submitter, then Zenvy tests with one real claim in Simulation mode first and switches a payer to live only after the payer confirms receipt.',
    ],
  },
  optum: {
    label: 'Optum',
    kind: 'Clearinghouse / EDI network',
    what: 'Claim submission (837), claim status (276/277) and ERA (835) for clinics that already bill through Optum EDI.',
    edi: '837 claim submission · 276/277 claim status · 835 ERA.',
    authKind: 'oauth',
    credentialFields: [
      { key: 'client_id', label: 'Client ID' },
      { key: 'client_secret', label: 'Client secret' },
    ],
    syncIn: [
      'Claim status responses (277)',
      'ERA (835) — payments and adjustments',
    ],
    syncOut: [
      'Claim submissions (837)',
      'Claim status requests (276)',
    ],
    steps: [
      'The clinic enrolls with Optum EDI as a clearinghouse and completes its trading-partner / enrollment agreement.',
      'The clinic completes payer enrollment for each payer it bills — Optum confirms each payer one by one.',
      'Optum issues the clinic’s submitter / sender credentials — stored only on the Zenvy server, never in the browser.',
      'The clinic authorizes Zenvy Digitals as its submitter, then Zenvy tests with one real claim in Simulation mode first and switches a payer to live only after the payer confirms receipt.',
    ],
  },
  trizetto: {
    label: 'Trizetto',
    kind: 'Clearinghouse',
    what: 'Claim submission (837), claim status (276/277) and ERA (835) for clinics that already bill through Trizetto (Cognizant).',
    edi: '837 claim submission · 276/277 claim status · 835 ERA.',
    authKind: 'api_key',
    credentialFields: [{ key: 'api_key', label: 'API key' }],
    syncIn: [
      'Claim status responses (277)',
      'ERA (835) — payments and adjustments',
    ],
    syncOut: [
      'Claim submissions (837)',
      'Claim status requests (276)',
    ],
    steps: [
      'The clinic enrolls with Trizetto as a clearinghouse and completes its trading-partner / enrollment agreement.',
      'The clinic completes payer enrollment for each payer it bills — Trizetto confirms each payer one by one.',
      'Trizetto issues the clinic’s submitter / sender credentials — stored only on the Zenvy server, never in the browser.',
      'The clinic authorizes Zenvy Digitals as its submitter, then Zenvy tests with one real claim in Simulation mode first and switches a payer to live only after the payer confirms receipt.',
    ],
  },
  wps_edi: {
    label: 'WPS EDI',
    kind: 'Clearinghouse',
    what: 'Claim submission (837), claim status (276/277) and ERA (835) for clinics that already bill through WPS EDI.',
    edi: '837 claim submission · 276/277 claim status · 835 ERA.',
    authKind: 'api_key',
    credentialFields: [
      { key: 'submitter_id', label: 'Submitter ID' },
      { key: 'password', label: 'Password' },
    ],
    syncIn: [
      'Claim status responses (277)',
      'ERA (835) — payments and adjustments',
    ],
    syncOut: [
      'Claim submissions (837)',
      'Claim status requests (276)',
    ],
    steps: [
      'The clinic enrolls with WPS EDI as a clearinghouse and completes its trading-partner / enrollment agreement.',
      'The clinic completes payer enrollment for each payer it bills — WPS confirms each payer one by one.',
      'WPS issues the clinic’s submitter / sender credentials — stored only on the Zenvy server, never in the browser.',
      'The clinic authorizes Zenvy Digitals as its submitter, then Zenvy tests with one real claim in Simulation mode first and switches a payer to live only after the payer confirms receipt.',
    ],
  },
  twilio: {
    label: 'Twilio',
    kind: 'Phone — Sara payer calls',
    what: 'The phone line Sara calls payers on. Live calling needs a Twilio account, a US number and an approved business profile.',
    edi: 'No EDI — voice only.',
    authKind: 'api_key',
    credentialFields: [
      { key: 'account_sid', label: 'Account SID' },
      { key: 'auth_token', label: 'Auth token' },
    ],
    syncIn: [
      'Call delivery status for payer calls placed through Twilio',
      'Payer-call outcomes recorded against the call queue',
    ],
    syncOut: [
      'Outbound payer calls (voice) placed by Sara',
    ],
    steps: [
      'Zenvy creates a Twilio account and verifies a US phone number for the platform.',
      'Twilio approves the Business Primary Customer Profile (required for accounts created outside the US/Canada before +1 numbers can be called).',
      'The Twilio Account SID, Auth Token and number are stored only on the server (.env) — never in the website or the app code.',
      'Payer calls stay opt-in per clinic: a clinic that has not enabled payer calls is never called, live or simulated.',
    ],
  },
};

const VENDOR_ORDER = ['centralreach', 'rethink', 'catalyst', 'availity', 'office_ally', 'waystar', 'change_healthcare', 'optum', 'trizetto', 'wps_edi', 'twilio'];

/**
 * Per-clinic connection status (self-service, Pass 7 extension).
 *
 *   connected     — credentials saved + the connection test passed +
 *                   sync enabled.
 *   not_connected — no credentials saved, or the test has not passed yet,
 *                   or sync is still off. The reason says which one.
 *   error         — the last connection test failed; the reason is the
 *                   plain-language failure reason.
 *
 * This is a derived display status: it never claims a live vendor sync
 * happened. A 'connected' clinic is still in Simulation mode until a
 * live vendor connection is approved (see setConnectionMode).
 */
function connectionStatusFor({ hasCredentials, lastTestResult, lastTestError, syncEnabled }) {
  if (lastTestResult === 'failed') {
    return {
      status: 'error',
      reason: lastTestError || 'The connection test failed — check the credentials and try again.',
    };
  }
  if (!hasCredentials) {
    return { status: 'not_connected', reason: 'No credentials saved yet — enter them below to connect.' };
  }
  if (lastTestResult !== 'passed') {
    return { status: 'not_connected', reason: 'Credentials saved — run Test connection to check them.' };
  }
  if (!syncEnabled) {
    return { status: 'not_connected', reason: 'Credentials saved and the test passed — turn sync on to finish connecting.' };
  }
  return { status: 'connected', reason: 'Connected — credentials saved, test passed and sync is on.' };
}

/**
 * Change a vendor's connection mode. 'off' and 'simulation' are allowed
 * (Zenvy owner only, enforced in the route). 'live' is REFUSED — always —
 * until the real vendor account, credentials and approvals exist. The
 * refusal is recorded in the audit log so nobody can claim it was tried
 * silently.
 */
async function setConnectionMode(q, vendor, mode, actor) {
  if (!VENDORS[vendor]) throw new ApiError(404, `Unknown vendor: ${vendor}.`);
  if (!['off', 'simulation', 'live'].includes(mode)) {
    throw new ApiError(400, "Mode must be off, simulation or live.");
  }
  if (mode === 'live') {
    await audit(q, {
      actor, clinicId: null, entity: 'connection', entityId: null, action: 'connection-live-refused',
      detail: { vendor },
    });
    throw new ApiError(
      409,
      `${VENDORS[vendor].label} cannot be switched to Live yet — the real vendor account, credentials and approvals are not in place. Complete the authorization steps listed for ${VENDORS[vendor].label} first; until then the connection stays in Simulation mode and no live data is sent or received.`
    );
  }
  const { rows } = await q(
    'UPDATE connections SET mode = $1, updated_at = now() WHERE vendor = $2 RETURNING *',
    [mode, vendor]
  );
  await audit(q, {
    actor, clinicId: null, entity: 'connection', entityId: rows[0].id, action: 'update',
    detail: { vendor, mode },
  });
  return rows[0];
}

module.exports = { VENDORS, VENDOR_ORDER, SPLIT, BRIDGE, setConnectionMode, connectionStatusFor };
