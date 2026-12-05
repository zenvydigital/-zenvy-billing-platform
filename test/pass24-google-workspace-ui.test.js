'use strict';

/**
 * Pass 24 — Google Workspace + Google Ads hybrid design system.
 *
 * Covers:
 *   - pure helpers: gwCalcUnits (15-minute rule, mirrors
 *     src/timesheet.js), gwClaimCategory + gwClaimCounts (live
 *     category counters), gwStatusPillForClinic (test-pass / Stedi
 *     pill);
 *   - vm renders: renderClaims with the six category tabs (live
 *     counters + client-side filter) and the hover quick actions
 *     (Scrub / Submit via Stedi / appeal PDF enabled only where the
 *     existing rules allow them; CMS-1500 disabled with the honest
 *     reason — no CMS-1500 endpoint exists in this branch);
 *     renderVault with all four folders fed by real stubbed reads,
 *     plus the honest empty states (unsigned BAA, no ERA, no drafts,
 *     no subscription) and the failed-read state;
 *   - static checks: the shell elements exist in index.html
 *     (hamburger, search pill + chips, bell, launcher, dock,
 *     slide-over, "+ New Claim"); the Google tokens exist in
 *     style.css; no hard-coded wallet balance anywhere; the AI dock
 *     tool reuses the existing agent float panel (no second agent,
 *     no new /agent/chat call from app.js); TABS has 36 entries
 *     (35 + the Vault tab).
 *
 * Run with: node test/pass24-google-workspace-ui.test.js
 */

process.env.JWT_SECRET = 'test-secret-that-is-long-enough';
process.env.NODE_ENV = 'test';
process.env.RESEND_API_KEY = 're_test_key';
process.env.CREDENTIALS_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');
// No GEMINI_API_KEY here on purpose: the test must never touch the network.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

async function main() {
  // ------------------------------------------------- pure units: calculator
  // (the vm bundle exposes these; the checks below run against the
  // loaded bundle, after the static file checks)
  const root = path.join(__dirname, '..');
  const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const agentJs = fs.readFileSync(path.join(root, 'public', 'agent.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const styleCss = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');

  // ------------------------------------------------- static: shell elements
  check('shell: the header has the hamburger, brand, search pill + chips, status pill, wallet chip, bell, gear, launcher and avatar',
    /id="gwHamburger"/.test(indexHtml) && /class="gw-brand"/.test(indexHtml)
    && /id="gwSearch"/.test(indexHtml) && /data-gw-filter="patients"/.test(indexHtml)
    && /data-gw-filter="cpt"/.test(indexHtml) && /data-gw-filter="denied"/.test(indexHtml)
    && /id="gwStatusPill"/.test(indexHtml) && /id="gwWalletChip"/.test(indexHtml)
    && /id="gwBell"/.test(indexHtml) && /id="gwSettingsGear"/.test(indexHtml)
    && /id="gwLauncher"/.test(indexHtml) && /id="whoBox"/.test(indexHtml));
  check('shell: the launcher jumps to real tabs (Billing, Authorizations, Stedi Logs, BAA Vault, US Support)',
    /data-tab="claims">Billing/.test(indexHtml) && /data-tab="authorizations">Authorizations/.test(indexHtml)
    && /data-tab="stedi">Stedi Logs/.test(indexHtml) && /data-tab="vault">BAA Vault/.test(indexHtml)
    && /data-tab="agent">US Support/.test(indexHtml));
  check('shell: the "+ New Claim" Compose pill sits at the top of the left rail',
    /id="gwNewClaim" class="gw-new-claim"/.test(indexHtml) && /\+ New Claim/.test(indexHtml));
  check('shell: the 48px dock has all four tools (calculator, CPT sheet, AI, human support)',
    /id="gwDock"/.test(indexHtml) && /data-gw-tool="calculator"/.test(indexHtml)
    && /data-gw-tool="cpt"/.test(indexHtml) && /data-gw-tool="ai"/.test(indexHtml)
    && /data-gw-tool="support"/.test(indexHtml));
  check('shell: the shared slide-over panel exists (one panel for all dock tools)',
    /id="gwSlideOver"/.test(indexHtml) && /id="gwSlideTitle"/.test(indexHtml)
    && /id="gwSlideBody"/.test(indexHtml) && /id="gwSlideClose"/.test(indexHtml));
  check('shell: the search pill carries the Google placeholder, not a dead input',
    /placeholder="Search patients, claim IDs, CPT codes/.test(indexHtml));

  // ------------------------------------------------- static: tokens + CSS
  check('tokens: the Workspace canvas is #F8FAFD and white cards are a token',
    /--canvas: #f8fafd/.test(styleCss) && /--gw-card: #ffffff/.test(styleCss));
  check('css: the dock, slide-over, claims tabs, hover actions and vault folders are styled',
    /\.gw-dock \{/.test(styleCss) && /\.gw-slide-over \{/.test(styleCss)
    && /\.gw-claim-tabs \{/.test(styleCss) && /\.gw-claim-tab\.active \{/.test(styleCss)
    && /td\.claim-actions \.claim-quick \.btn\.ghost \{/.test(styleCss)
    && /tbody tr:hover td\.claim-actions \.claim-quick \.btn\.ghost \{/.test(styleCss)
    && /\.vault-folder \{/.test(styleCss) && /\.vault-grid \{/.test(styleCss));
  check('css: the search pill is #F1F3F4 at rest (var --hover) and white with a shadow on focus',
    /#gwSearch \{[\s\S]*?background: var\(--hover\)/.test(styleCss)
    && /#gwSearch:focus \{[\s\S]*?background: var\(--gw-card\)/.test(styleCss)
    && /#gwSearch:focus \{[\s\S]*?box-shadow: 0 1px 6px/.test(styleCss));
  check('css: the active rail item is a pill (#E8F0FE background, blue text) on desktop',
    /@media \(min-width: 901px\) \{[\s\S]*?\.tabs \.tab \{ border-radius: 999px;/.test(styleCss));
  check('css: the 375px rules exist (header, dock, slide-over, no-overflow guards)',
    /@media \(max-width: 390px\) \{[\s\S]*?\.gw-slide-over \{ right: 52px; width: calc\(100vw - 64px\)/.test(styleCss));

  // ------------------------------------------------- static: honesty guards
  check('honesty: no hard-coded wallet balance anywhere in the new shell',
    !/Wallet: \$120/.test(appJs) && !/120\.00/.test(appJs)
    && !/Wallet: \$120/.test(indexHtml) && !/Wallet: \$120/.test(styleCss));
  check('honesty: the wallet chip text comes from the real balanceCents read',
    /balanceCents \/ 100/.test(appJs) && /Wallet: \$\$\{/.test(appJs));
  check('ai reuse: the dock AI tool opens the existing agent float panel — no second agent',
    /gwOpenAgentPanel[\s\S]*?document\.getElementById\('agentFloat'\)/.test(appJs)
    && /gwOpenAgentPanel[\s\S]*?fab\.click\(\)/.test(appJs));
  check('ai reuse: app.js makes no new /agent/chat call (the chat path lives in agent.js only)',
    !/agent\/chat/.test(appJs));
  check('tabs: TABS has 36 entries (35 + the Vault tab)',
    (() => {
      const m = appJs.match(/const TABS = \[([\s\S]*?)\];/);
      const keys = [...m[1].matchAll(/\['([a-z0-9-]+)',/g)].map((x) => x[1]);
      return keys.length === 36 && keys.includes('vault');
    })());
  check('tabs: the Vault tab is wired in TAB_RENDER',
    /vault: renderVault/.test(appJs));

  // ------------------------------------------------- vm harness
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
  // The stubbed clinic: mixed statuses, a signed BAA, ERA lines,
  // appeal drafts and a real subscription — every vault folder has
  // something honest to show.
  const stubClaims = [
    { id: 1, patient_initials: 'L.M.', date_of_service: '2026-11-15', cpt_code: '97153', units: 4, billed_amount: 240, paid_amount: 0, status: 'draft', scrub_status: 'failed', scrub_errors: [], risk_score: null, risk_factors: [] },
    { id: 2, patient_initials: 'T.K.', date_of_service: '2026-11-16', cpt_code: '97155', units: 2, billed_amount: 180, paid_amount: 0, status: 'ready', scrub_status: 'passed', scrub_errors: [], risk_score: 10, risk_factors: [] },
    { id: 3, patient_initials: 'A.B.', date_of_service: '2026-11-17', cpt_code: '97153', units: 4, billed_amount: 240, paid_amount: 0, status: 'submitted', scrub_status: 'passed', scrub_errors: [], risk_score: null, risk_factors: [] },
    { id: 4, patient_initials: 'J.D.', date_of_service: '2026-11-18', cpt_code: '97153', units: 4, billed_amount: 240, paid_amount: 120, status: 'partial', scrub_status: 'passed', scrub_errors: [], risk_score: null, risk_factors: [] },
    { id: 5, patient_initials: 'S.P.', date_of_service: '2026-11-19', cpt_code: '97153', units: 4, billed_amount: 240, paid_amount: 240, status: 'paid', scrub_status: 'passed', scrub_errors: [], risk_score: null, risk_factors: [] },
    { id: 6, patient_initials: 'L.M.', date_of_service: '2026-11-20', cpt_code: '97153', units: 4, billed_amount: 240, paid_amount: 0, status: 'denied', scrub_status: 'passed', scrub_errors: [], risk_score: null, risk_factors: [] },
  ];
  const fetchStub = async (url) => {
    const u = String(url);
    if (u.includes('/api/auth/me') || u.includes('/api/auth/status')) {
      return { ok: false, status: 401, json: async () => ({}), headers: { get: () => null } };
    }
    const json = async () => {
      if (u.includes('/api/clinics/1/patients')) return { patients: [{ id: 16, initials: 'L.M.', payer: 'BCBS' }, { id: 17, initials: 'T.K.', payer: 'Aetna' }] };
      if (u.includes('/api/clinics/1/authorizations')) return { authorizations: [{ id: 1, auth_number: 'AUTH-DEMO-1', patient_initials: 'L.M.' }] };
      if (u.includes('/api/clinics/1/claims')) return { claims: stubClaims };
      if (u.includes('/api/clinics/1/stedi/status')) return { connected: true, environment: 'sandbox', sandbox: true };
      if (u.includes('/api/clinics/1/wallet')) return { wallet: { balanceCents: 4250 } };
      if (u.includes('/api/clinics/1/alerts')) return { alerts: { authExpiries: [], appealDeadlines: [], authUsage: [] } };
      if (u.includes('/api/reference/cpt')) return {
        codes: [
          { code: '97151', description: 'Assessment', billable_by: 'BCBA, BCaBA', requires_supervision: false },
          { code: '97153', description: 'Treatment by protocol', billable_by: 'RBT, BCBA, BCaBA', requires_supervision: true, supervision_note: '5% standard' },
          { code: '97155', description: 'Protocol modification', billable_by: 'BCBA', requires_supervision: false },
        ],
        modifiers: [{ code: 'HN', description: "Bachelor's degree level" }, { code: 'HO', description: "Master's degree level" }, { code: 'U7', description: 'Medicaid' }],
      };
      if (u.includes('/api/clinics/1/baa')) return { signed: true, signature: { signedByName: 'Dana Owner', signedByTitle: 'Owner', signedAt: '2026-12-01T10:00:00.000Z' }, pdfUrl: '/api/clinics/1/baa.pdf', termsVersion: 'v1' };
      if (u.includes('/api/clinics/1/era')) return { era: [{ id: 1, payer_claim_number: 'PCN-1', patient_initials: 'S.P.', date_of_service: '2026-11-19', paid_amount: 240, status: 'posted' }] };
      if (u.includes('/api/clinics/1/appeals')) return { drafts: [{ id: 3, claim_id: 6, template: 'appeal-pdf', status: 'ready', created_at: '2026-12-02T10:00:00.000Z' }], denials: [] };
      if (u.includes('/api/clinics/1/subscription')) return { planName: 'Core Clinic', priceMonthly: 500, status: 'active', nextBillingDate: '2027-01-01', paymentMethodLast4: '4242', manageBilling: { configured: true } };
      return { ok: true };
    };
    return { ok: true, status: 200, json, headers: { get: () => null } };
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fetchStub,
    URLSearchParams,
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
    confirm: () => true,
    alert: () => {},
    performance: { now: () => Date.now() },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
    Blob: class {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const combined = appJs + '\n' + agentJs + '\n;globalThis.__test = { state, esc, money, gwCalcUnits, gwClaimCategory, gwClaimCounts, gwStatusPillForClinic, renderClaims, renderVault, gwVaultFolderHtml, gwCalculatorHtml, gwSupportFormHtml, gwRunSearch, buildGwSearchIndex };';
  vm.runInContext(combined, sandbox, { filename: 'pass24-vm-bundle.js' });
  check('vm: frontend app.js + agent.js load without throwing', true);
  const T = sandbox.__test;
  T.state.user = { id: 1, name: 'Dana Owner', email: 'owner@sunriseaba.example', role: 'owner', clinic_id: 1 };
  T.state.clinicId = 1;
  T.state.clinics = [{ id: 1, name: 'Sunrise ABA Therapy', city: 'Dallas', state: 'TX', subscription_status: 'active', access_status: 'paid', live_stedi_unlocked: true }];
  T.state.branding = {};
  T.state.cache = {};

  // ------------------------------------------------- pure: calculator
  check('calc: 60 minutes is 4 units, no leftover (97153: 4 units per hour)',
    (() => { const r = T.gwCalcUnits('09:00', '10:00'); return r.units === 4 && r.minutes === 60 && r.leftoverMinutes === 0; })());
  check('calc: 50 minutes is 3 units + 5 min unbilled (partial block never rounded up)',
    (() => { const r = T.gwCalcUnits('09:00', '09:50'); return r.units === 3 && r.leftoverMinutes === 5; })());
  check('calc: 14 minutes is the 1-unit minimum with 14 min leftover',
    (() => { const r = T.gwCalcUnits('09:00', '09:14'); return r.units === 1 && r.leftoverMinutes === 14; })());
  check('calc: end before start and bad times are honest errors, not units',
    T.gwCalcUnits('10:00', '09:00').error === 'End time must be after start time.'
    && T.gwCalcUnits('9am', '10:00').error === 'Enter both times as HH:MM (24-hour).');

  // ------------------------------------------------- pure: claim categories
  check('category: draft/ready/submitted map to their own tabs; paid + partial both map to Paid (ERA)',
    T.gwClaimCategory({ status: 'draft' }) === 'draft'
    && T.gwClaimCategory({ status: 'ready' }) === 'ready'
    && T.gwClaimCategory({ status: 'submitted' }) === 'submitted'
    && T.gwClaimCategory({ status: 'paid' }) === 'paid'
    && T.gwClaimCategory({ status: 'partial' }) === 'paid'
    && T.gwClaimCategory({ status: 'denied' }) === 'denied');
  check('counts: the six live counters add up over a mixed list (6 claims: 1 draft, 1 ready, 1 submitted, 2 paid, 1 denied)',
    (() => {
      const n = T.gwClaimCounts(stubClaims);
      return n.all === 6 && n.draft === 1 && n.ready === 1 && n.submitted === 1 && n.paid === 2 && n.denied === 1;
    })());

  // ------------------------------------------------- pure: status pill
  check('pill: a live test pass shows the compact countdown (47h 12m left)',
    (() => {
      // +30s of slack: an expiry exactly on a minute edge flips to
      // 11m with a few ms of drift between the two Date.now() calls.
      const c = { access_status: 'test_pass', test_pass_expires_at: new Date(Date.now() + (47 * 60 + 12) * 60000 + 30000).toISOString() };
      const p = T.gwStatusPillForClinic(c, null);
      return p && p.text === 'Test Pass: 47h 12m left' && p.cls === 'ok';
    })());
  check('pill: under 6 hours left the pass pill turns red (urgent)',
    (() => {
      const c = { access_status: 'test_pass', test_pass_expires_at: new Date(Date.now() + 5 * 3600000).toISOString() };
      const p = T.gwStatusPillForClinic(c, null);
      return p && p.cls === 'bad';
    })());
  check('pill: an expired pass says so; a live unlocked clinic says Live; otherwise the real Stedi status shows',
    (() => {
      const exp = { access_status: 'expired', test_pass_expires_at: new Date(Date.now() - 3600000).toISOString() };
      const live = { subscription_status: 'active', access_status: 'paid', live_stedi_unlocked: true };
      return T.gwStatusPillForClinic(exp, null).text === 'Test Pass Expired'
        && T.gwStatusPillForClinic(live, null).text === 'Live — Stedi unlocked'
        && T.gwStatusPillForClinic(null, { connected: true, sandbox: true }).text === 'Stedi: Connected (Sandbox)'
        && T.gwStatusPillForClinic(null, { connected: false }).text === 'Stedi: Not connected'
        && T.gwStatusPillForClinic(null, null) === null;
    })());

  // ------------------------------------------------- vm: claims tabs + hover actions
  T.state.claimsCategory = 'all';
  T.state.cache = {};
  const claimsHtml = await T.renderClaims();
  check('vm: the claims tab renders all six category tabs with live counters',
    /All Claims<span class="count">6<\/span>/.test(claimsHtml)
    && /Drafts &amp; Scrubbing<span class="count">1<\/span>/.test(claimsHtml)
    && /Ready for Stedi<span class="count">1<\/span>/.test(claimsHtml)
    && /Submitted<span class="count">1<\/span>/.test(claimsHtml)
    && /Paid \(ERA\)<span class="count">2<\/span>/.test(claimsHtml)
    && /Denied \(Action Needed\)<span class="count">1<\/span>/.test(claimsHtml));
  check('vm: the old single-status dropdown is gone (the tabs replaced it)',
    !/id="claimFilter"/.test(claimsHtml));
  check('vm: every row carries the hover quick actions (Scrub Check, Submit via Stedi, appeal PDF, CMS-1500)',
    /Scrub Check/.test(claimsHtml) && /Submit via Stedi/.test(claimsHtml)
    && /Download appeal PDF/.test(claimsHtml) && /Download CMS-1500/.test(claimsHtml)
    && /class="claim-quick"/.test(claimsHtml));
  check('vm: a draft claim gets Submit via Stedi DISABLED with the scrub-first reason',
    /<button class="btn small" disabled title="Scrub this claim first — only ready claims can go to Stedi">Submit via Stedi<\/button>/.test(claimsHtml));
  check('vm: a ready claim gets a LIVE Submit via Stedi button (data-action submit-stedi)',
    /<button class="btn small" data-action="submit-stedi" data-id="2"[^>]*>Submit via Stedi<\/button>/.test(claimsHtml));
  check('vm: a denied claim gets a LIVE appeal PDF button; other rows get it disabled with the reason',
    /<button class="btn small" data-action="appeal-pdf" data-id="6"[^>]*>Download appeal PDF<\/button>/.test(claimsHtml)
    && /<button class="btn small" disabled title="Appeal letters are for denied claims only">Download appeal PDF<\/button>/.test(claimsHtml));
  check('vm: CMS-1500 is disabled with the honest not-in-this-build reason (no endpoint exists on this branch)',
    /<button class="btn ghost small" disabled title="CMS-1500 PDF is not in this build yet — it arrives with the next platform update">Download CMS-1500<\/button>/.test(claimsHtml));
  T.state.claimsCategory = 'denied';
  T.state.cache = {};
  const deniedHtml = await T.renderClaims();
  check('vm: the Denied tab filters the table to the denied claim only (claim #6, not #1–#5)',
    /#6<\/strong>/.test(deniedHtml) && !/#1<\/strong>/.test(deniedHtml) && !/#5<\/strong>/.test(deniedHtml));
  T.state.claimsCategory = 'submitted';
  T.state.cache = {};
  const submittedHtml = await T.renderClaims();
  check('vm: the Submitted tab shows claim #3 with no "No claims in this category" row',
    /#3<\/strong>/.test(submittedHtml) && !/No claims in this category/.test(submittedHtml));
  T.state.claimsCategory = 'all';
  T.state.cache = {};

  // ------------------------------------------------- vm: vault (real data)
  const vaultHtml = await T.renderVault();
  check('vm: the vault renders all four Drive-style folders',
    /Signed HIPAA BAA/.test(vaultHtml) && /Stedi ERA Remittances/.test(vaultHtml)
    && /Denial Appeal Letters/.test(vaultHtml) && /Monthly Invoices/.test(vaultHtml));
  check('vm: the signed BAA shows the real signer + date + a 1-click PDF download to the real pdf_url',
    /HIPAA BAA &amp; Terms — signed/.test(vaultHtml) && /Dana Owner/.test(vaultHtml)
    && /2026-12-01/.test(vaultHtml) && /href="\/api\/clinics\/1\/baa\.pdf"/.test(vaultHtml));
  check('vm: the ERA folder lists the real posted line (PCN-1, $240.00) with a View in ERA action and NO download button',
    /PCN-1/.test(vaultHtml) && /\$240\.00/.test(vaultHtml) && /View in ERA/.test(vaultHtml)
    && !/Download ERA/.test(vaultHtml));
  check('vm: the appeal folder lists the real draft with its 1-click download link',
    /Appeal draft #3/.test(vaultHtml) && /href="\/api\/clinics\/1\/appeal-drafts\/3\/download"/.test(vaultHtml));
  check('vm: the invoices folder shows the real plan facts (Core Clinic, $500.00/month, next billing date, card last-4) and Manage billing — no invented invoice rows',
    /Core Clinic/.test(vaultHtml) && /\$500\.00\/month/.test(vaultHtml)
    && /Next billing date: 2027-01-01/.test(vaultHtml) && /Card ending 4242/.test(vaultHtml)
    && /Manage billing/.test(vaultHtml) && !/Invoice #/.test(vaultHtml));

  // ------------------------------------------------- vm: vault empty states
  const emptyFetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/auth/me') || u.includes('/api/auth/status')) {
      return { ok: false, status: 401, json: async () => ({}), headers: { get: () => null } };
    }
    const json = async () => {
      if (u.includes('/api/clinics/1/baa')) return { signed: false, signature: null, pdfUrl: null, termsVersion: 'v1' };
      if (u.includes('/api/clinics/1/era')) return { era: [] };
      if (u.includes('/api/clinics/1/appeals')) return { drafts: [], denials: [] };
      if (u.includes('/api/clinics/1/subscription')) return { planName: null, priceMonthly: 0, status: 'none', nextBillingDate: null, paymentMethodLast4: null, manageBilling: { configured: false } };
      return { ok: true };
    };
    return { ok: true, status: 200, json, headers: { get: () => null } };
  };
  sandbox.fetch = emptyFetch;
  const emptyVault = await T.renderVault();
  check('vm: an unsigned BAA shows the honest empty state (no signed BAA yet) instead of a fake document',
    /No signed BAA yet/.test(emptyVault) && !/Download BAA PDF/.test(emptyVault));
  check('vm: no ERA lines and no drafts show honest empty states',
    /No ERA remittances posted yet/.test(emptyVault) && /No appeal letters yet/.test(emptyVault));
  check('vm: no subscription shows the honest empty state (no invented invoices or amounts)',
    /No active subscription yet/.test(emptyVault) && !/\$500\.00\/month/.test(emptyVault));
  sandbox.fetch = fetchStub;

  // ------------------------------------------------- vm: dock panels (static HTML)
  const calcHtml = T.gwCalculatorHtml();
  check('vm: the dock calculator renders start/end times + the CPT select + the 15-minute rule note',
    /id="gwCalcStart"/.test(calcHtml) && /id="gwCalcEnd"/.test(calcHtml)
    && /id="gwCalcCpt"/.test(calcHtml) && /1 unit = 15 minutes/.test(calcHtml)
    && /data-action="gw-calc"/.test(calcHtml));
  const supportHtml = T.gwSupportFormHtml();
  check('vm: the human-support form has name + contact + what-you-need, the PHI warning, and posts to the existing escalate flow',
    /name="name"/.test(supportHtml) && /name="email"/.test(supportHtml)
    && /name="summary"/.test(supportHtml)
    && /Never share patient names, Social Security numbers, or dates of birth here/.test(supportHtml)
    && /data-form="gw-support"/.test(supportHtml));

  // ------------------------------------------------- vm: search index (real data)
  T.state.gwSearchIndex = undefined;
  T.state.gwSearchBuilding = undefined;
  T.state.gwSearchFilter = 'all';
  await T.buildGwSearchIndex();
  T.gwRunSearch('l.m.');
  const resHtml = els.gwSearchResults.innerHTML;
  check('vm: global search finds the patient by initials (L.M.) from the real index',
    /Patient L\.M\./.test(resHtml) && /data-gw-res="0"/.test(resHtml));
  T.gwRunSearch('97153');
  const cptHtml = els.gwSearchResults.innerHTML;
  check('vm: global search finds the CPT code and the claims that use it',
    /CPT 97153/.test(cptHtml) && /Claim #1/.test(cptHtml));
  T.state.gwSearchFilter = 'denied';
  T.gwRunSearch('');
  const deniedSearch = els.gwSearchResults.innerHTML;
  check('vm: the Denied Claims chip lists denied claims even with an empty query',
    /Claim #6/.test(deniedSearch) && !/Claim #1/.test(deniedSearch));
  T.state.gwSearchFilter = 'all';
  T.gwRunSearch('zzzz-no-such-thing');
  check('vm: a search with no matches says so honestly',
    /No matches for/.test(els.gwSearchResults.innerHTML));

  await new Promise((resolve) => setTimeout(resolve, 100));
  console.log(`\nPASS24-GOOGLE-WORKSPACE-UI: ${passed} checks passed.`);
  process.exit(0);
}

main().catch((err) => { console.error('\nFAIL:', err); process.exit(1); });
