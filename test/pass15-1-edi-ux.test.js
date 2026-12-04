'use strict';

/**
 * Pass 15.1 — EDI 837P download UX fix (Rza's preview pass test found it).
 *
 * THE BUG: in Claims, the download looked missing. Two root causes:
 *   (1) The only feedback when Download failed was a toast() that
 *       vanishes after 4.2 seconds — Rza clicked, saw nothing, and
 *       thought there was no download option and no "numbers" popup.
 *   (2) The 837P checkbox only rendered on status=ready claims, so a
 *       clinic whose claims are all drafts saw an EMPTY 837P column —
 *       no visible download option at all.
 *
 * THE FIX (this pass, additive only — the 837P builder + server
 * validation in src/edi837p.js are untouched):
 *   - A persistent inline error box (#ediError) inside the EDI panel:
 *     it stays until the problem is fixed, and the bad field gets a
 *     red border (input.field-err). No more 4-second toast for errors.
 *   - A ready-claims hint line in the panel ("Ready claims: N" or
 *     "No ready claims yet — run Scrub on a draft claim first").
 *   - Non-ready claims now show a DISABLED checkbox (class
 *     claim837-off) with a "Scrub this claim first" tooltip, so the
 *     download option is visible on every row.
 *   - Client-side identifier check (validateEdiProvider, same rules
 *     and messages as the server) runs before the fetch, so a wrong
 *     NPI / Tax ID / Taxonomy / Diagnosis gets an instant answer
 *     naming the exact field. The server still re-validates.
 *
 * WHAT THIS TEST PROVES:
 *   - Static: validateEdiProvider + setEdiError exist in app.js;
 *     the download-837p handler calls the client check before the
 *     fetch and reports failures through setEdiError (not toast);
 *     the CSS has .edi-error + input.field-err.
 *   - VM harness (real executing frontend, no server): renderClaims
 *     with a ready + a draft claim shows the error box, the
 *     "Ready claims: 1" hint, an enabled checkbox on the ready
 *     claim and a disabled one on the draft; with zero ready claims
 *     it shows the "No ready claims yet — run Scrub" hint.
 *   - Node: validateEdiProvider returns the right field + message
 *     for every bad identifier and ok:true for a valid set.
 *   - VM: setEdiError shows the box + red border on the bad field,
 *     and clears both on an empty message.
 *
 * Run with: node test/pass15-1-edi-ux.test.js
 */

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
const edi837pJs = fs.readFileSync(path.join(root, 'src', 'edi837p.js'), 'utf8');

let claimsPayload = [
  { id: 21, patient_initials: 'A.B.', date_of_service: '2026-11-02', cpt_code: '97153', units: 4, billed_amount: 200, paid_amount: 0, status: 'ready', scrub_status: 'passed', scrub_errors: [], risk_score: null, risk_factors: [] },
  { id: 22, patient_initials: 'L.M.', date_of_service: '2026-11-03', cpt_code: '97153', units: 8, billed_amount: 480, paid_amount: 0, status: 'draft', scrub_status: 'not-run', scrub_errors: [], risk_score: null, risk_factors: [] },
];

async function main() {
  /* --- static -------------------------------------------------------- */
  check('validateEdiProvider exists in app.js (client-side identifier check)',
    appJs.includes('function validateEdiProvider(p)'));
  check('validateEdiProvider mirrors the server rules + messages (NPI/Tax/Taxonomy/Diagnosis)',
    appJs.includes("NPI must be exactly 10 digits")
    && appJs.includes("Tax ID must be exactly 9 digits")
    && appJs.includes("Taxonomy must be 10 letters or digits")
    && appJs.includes("Diagnosis must be a valid ICD-10 code")
    && edi837pJs.includes("NPI must be exactly 10 digits")
    && edi837pJs.includes("Tax ID must be exactly 9 digits"));
  check('empty fields get their own message (Pass 15.2: "is empty — type your ..." instead of "must be exactly")',
    appJs.includes('Billing NPI is empty')
    && appJs.includes('Tax ID is empty')
    && appJs.includes('Taxonomy is empty')
    && appJs.includes('Diagnosis is empty')
    && edi837pJs.includes('Billing NPI is empty')
    && edi837pJs.includes('Tax ID is empty'));
  check('placeholders are marked as examples + the panel says nothing is filled in yet (Pass 15.2)',
    appJs.includes('placeholder="e.g. 1234567890"')
    && appJs.includes('placeholder="e.g. 123456789"')
    && appJs.includes('Nothing is filled in yet')
    && appJs.includes('The grey text is only an example'));
  check('setEdiError exists in app.js (persistent panel error, not a toast)',
    appJs.includes('function setEdiError(msg, fieldId)')
    && appJs.includes("document.getElementById('ediError')"));
  check('download-837p handler validates identifiers in the browser before the fetch',
    appJs.includes("action === 'download-837p'")
    && appJs.includes('validateEdiProvider({ npi:')
    && appJs.indexOf('validateEdiProvider({ npi:') < appJs.indexOf('/claims/837p?'));
  check('download-837p handler reports no-claims + server errors through setEdiError (not toast)',
    appJs.includes("setEdiError('Tick at least one ready claim to download.")
    && appJs.includes('setEdiError(msg, field)')
    && !appJs.includes("toast('Tick at least one ready claim to download."));
  check('CSS has the persistent error box + red field border (Light + Dark via vars)',
    css.includes('.edi-error') && css.includes('var(--red-bg)')
    && css.includes('input.field-err') && css.includes('var(--red)'));

  /* --- vm harness ---------------------------------------------------- */
  const fakeEls = {};
  function fakeEl(id) {
    if (!fakeEls[id]) {
      fakeEls[id] = {
        id, value: '', textContent: '', style: { display: 'none' },
        classList: { _s: new Set(), toggle(c, on) { if (on) this._s.add(c); else this._s.delete(c); }, contains(c) { return this._s.has(c); }, add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); } },
        addEventListener() {}, removeEventListener() {},
        querySelectorAll: () => [], querySelector: () => null,
        closest: () => null, focus() {}, click() {}, scrollIntoView() {},
        setAttribute() {}, appendChild() {}, remove() {},
      };
    }
    return fakeEls[id];
  }
  const sandbox = {
    console, setTimeout, clearTimeout,
    document: {
      getElementById: (id) => fakeEl(id),
      querySelectorAll: () => [],
      querySelector: (sel) => (/^#[A-Za-z][\w-]*$/.test(sel) ? fakeEl(sel.slice(1)) : null),
      addEventListener: () => {},
      createElement: () => fakeEl('created-' + Math.random()),
      body: { appendChild() {} },
    },
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {},
    fetch: async (url) => {
      const u = String(url);
      const json = async () => {
        if (u.includes('/claims') && !u.includes('/claims/')) return { ok: true, claims: claimsPayload };
        if (u.includes('/claims')) return { ok: true, claims: claimsPayload };
        if (u.includes('/patients')) return { ok: true, patients: [{ id: 1, initials: 'A.B.', payer: 'BCBS', member_id: 'MBR123', status: 'active', is_demo: true }] };
        if (u.includes('/authorizations')) return { ok: true, authorizations: [{ id: 1, patient_id: 1, patient_initials: 'A.B.', auth_number: 'AUTH-DEMO-1', payer: 'BCBS', cpt_codes: '97153', total_units: 40, units_used: 8, status: 'active', start_date: '2026-01-01', end_date: '2026-12-31' }] };
        return {};
      };
      if (u.includes('/claims') || u.includes('/patients') || u.includes('/authorizations')) {
        return { ok: true, status: 200, json, headers: { get: () => null } };
      }
      return { ok: false, status: 401, json: async () => ({}), headers: { get: () => null } };
    },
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
  const combined = appJs
    + '\n;globalThis.__test = { renderClaims, validateEdiProvider, setEdiError, state, esc };';
  vm.runInContext(combined, sandbox, { filename: 'pass15-1-edi-ux-vm-bundle.js' });
  check('vm: frontend app.js loads without throwing', true);
  await sleep(50);
  const T = sandbox.__test;
  T.state.user = { id: 1, role: 'owner', clinic_id: 1, name: 'Test Owner' };
  T.state.clinics = [{ id: 1, name: 'Test Clinic', city: 'Fort Lauderdale', state: 'FL', baa_signed: true, alerts_enabled: true, is_demo: true }];
  T.state.clinicId = 1;
  T.state.branding = null;

  // One ready + one draft claim.
  const html = await T.renderClaims();
  check('vm claims: EDI panel has the persistent error box (id=ediError, role=alert)',
    html.includes('id="ediError"') && html.includes('role="alert"'));
  check('vm claims: panel says nothing is filled in yet + placeholders are "e.g." examples (Pass 15.2)',
    html.includes('Nothing is filled in yet')
    && html.includes('The grey text is only an example')
    && html.includes('placeholder="e.g. 1234567890"')
    && html.includes('placeholder="e.g. 123456789"'));
  check('vm claims: panel shows the ready-claims hint ("Ready claims: 1")',
    html.includes('Ready claims: 1'));
  check('vm claims: ready claim #21 gets an enabled checkbox (class claim837)',
    html.includes('class="claim837" value="21"'));
  check('vm claims: draft claim #22 gets a DISABLED checkbox (class claim837-off) with a Scrub hint',
    html.includes('class="claim837-off" value="22" disabled')
    && html.includes('Scrub this claim first'));

  // Zero ready claims → the "run Scrub first" hint.
  claimsPayload = claimsPayload.map((c) => ({ ...c, status: 'draft', scrub_status: 'not-run' }));
  const htmlNone = await T.renderClaims();
  check('vm claims: with zero ready claims the panel says "No ready claims yet — run Scrub"',
    htmlNone.includes('No ready claims yet')
    && htmlNone.includes('run Scrub on a draft claim'));
  claimsPayload = [
    { id: 21, patient_initials: 'A.B.', date_of_service: '2026-11-02', cpt_code: '97153', units: 4, billed_amount: 200, paid_amount: 0, status: 'ready', scrub_status: 'passed', scrub_errors: [], risk_score: null, risk_factors: [] },
    { id: 22, patient_initials: 'L.M.', date_of_service: '2026-11-03', cpt_code: '97153', units: 8, billed_amount: 480, paid_amount: 0, status: 'draft', scrub_status: 'not-run', scrub_errors: [], risk_score: null, risk_factors: [] },
  ];

  /* --- validateEdiProvider (pure, node) ------------------------------ */
  const V = T.validateEdiProvider;
  const bad = (p) => V(p);
  check('validator: empty identifiers → "Billing NPI is empty" on field ediNpi (Pass 15.2)',
    (() => { const r = bad({}); return !r.ok && r.field === 'ediNpi' && r.message.includes('is empty') && r.message.includes('type your 10-digit NPI'); })());
  check('validator: empty Tax ID → "Tax ID is empty" on field ediTaxId (Pass 15.2)',
    (() => { const r = bad({ npi: '1234567890' }); return !r.ok && r.field === 'ediTaxId' && r.message.includes('is empty'); })());
  check('validator: empty taxonomy → "Taxonomy is empty" on field ediTaxonomy (Pass 15.2)',
    (() => { const r = bad({ npi: '1234567890', taxId: '123456789' }); return !r.ok && r.field === 'ediTaxonomy' && r.message.includes('is empty'); })());
  check('validator: empty diagnosis → "Diagnosis is empty" on field ediDiagnosis (Pass 15.2)',
    (() => { const r = bad({ npi: '1234567890', taxId: '123456789', taxonomy: '103K00000X' }); return !r.ok && r.field === 'ediDiagnosis' && r.message.includes('is empty'); })());
  check('validator: NPI 5 digits → NPI error (not Tax ID)',
    (() => { const r = bad({ npi: '12345', taxId: '123456789', taxonomy: '103K00000X', diagnosis: 'F84.0' }); return !r.ok && r.field === 'ediNpi'; })());
  check('validator: NPI ok, Tax ID 5 digits → Tax ID error on field ediTaxId',
    (() => { const r = bad({ npi: '1234567890', taxId: '12345', taxonomy: '103K00000X', diagnosis: 'F84.0' }); return !r.ok && r.field === 'ediTaxId' && r.message.includes('9 digits'); })());
  check('validator: taxonomy 5 chars → Taxonomy error on field ediTaxonomy',
    (() => { const r = bad({ npi: '1234567890', taxId: '123456789', taxonomy: '103K0', diagnosis: 'F84.0' }); return !r.ok && r.field === 'ediTaxonomy'; })());
  check('validator: diagnosis "XYZ" → Diagnosis error on field ediDiagnosis',
    (() => { const r = bad({ npi: '1234567890', taxId: '123456789', taxonomy: '103K00000X', diagnosis: 'XYZ' }); return !r.ok && r.field === 'ediDiagnosis' && r.message.includes('ICD-10'); })());
  check('validator: valid set → ok:true, taxonomy + diagnosis upper-cased',
    (() => { const r = V({ npi: '1234567890', taxId: '123456789', taxonomy: '103k00000x', diagnosis: 'f84.0' }); return r.ok && r.taxonomy === '103K00000X' && r.diagnosis === 'F84.0'; })());

  /* --- setEdiError (vm, fake DOM) ------------------------------------- */
  T.setEdiError('NPI must be exactly 10 digits — check the NPI you entered and try again.', 'ediNpi');
  check('setEdiError: box shows the message and the bad field gets the red border',
    fakeEl('ediError').style.display === 'block'
    && fakeEl('ediError').textContent.includes('10 digits')
    && fakeEl('ediNpi').classList.contains('field-err')
    && !fakeEl('ediTaxId').classList.contains('field-err'));
  T.setEdiError('');
  check('setEdiError: empty message hides the box and clears every red border',
    fakeEl('ediError').style.display === 'none'
    && !fakeEl('ediNpi').classList.contains('field-err'));

  console.log(`\nPass 15.1 EDI UX: ${passed} checks passed.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
