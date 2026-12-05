'use strict';
/* Zenvy Billing Platform — client app. Talks to the JSON API (cookie session). */

const $ = (s) => document.querySelector(s);
const state = { user: null, clinics: [], clinicId: null, tab: 'dashboard', cache: {}, magicSignup: null };

const TABS = [
  ['dashboard', 'Dashboard'], ['agent', 'Zenvy Agent'], ['patients', 'Patients'], ['referrals', 'Referrals'],
  ['verifications', 'Eligibility'], ['batch-eligibility', 'Batch Eligibility'],
  ['authorizations', 'Authorizations'], ['credentialing', 'Credentialing'],
  ['sessions', 'Sessions'], ['timesheet', 'Timesheet Converter'], ['claims', 'Claims'], ['fee-schedules', 'Fee Schedules'],
  ['underpayments', 'Underpayments'], ['payer-rules', 'Payer Rules'], ['timely-filing', 'Timely Filing'],
  ['denials', 'Denials'],
  ['appeals', 'Appeals'], ['era', 'ERA / Payments'],
  ['vault', 'Compliance Vault'], ['era-auto', 'ERA Auto-Post'], ['ar', 'AR & Reports'], ['ar-audit', 'AR Audit'], ['analytics', 'Analytics'],
  ['copay', 'Copays'], ['locations', 'Locations'],
  ['import', 'Import / Export'], ['audit', 'Audit Log'], ['settings', 'Settings'],
  ['subscribe', 'Subscribe'], ['automation', 'Automation'], ['costs', 'Costs & Model'],
  ['test-passes', 'Test Passes'], ['ai-support', 'AI Support'],
  ['integrations', 'Integrations'], ['connections', 'My Connections'], ['portal', 'Clinic Portal'],
];

/* Pass 13 — inline SVG line icons, one per nav tab (no emoji, no
   external icon font — the app must work offline). Each icon is a
   24x24 line drawing stroked with currentColor. */
const ICONS = {
  dashboard: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/>',
  agent: '<rect x="6" y="9" width="12" height="10" rx="2"/><path d="M12 9V5"/><circle cx="12" cy="4" r="1"/><circle cx="9.5" cy="13.5" r="1"/><circle cx="14.5" cy="13.5" r="1"/><path d="M9 17h6"/>',
  patients: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5"/><circle cx="17" cy="9" r="2.5"/><path d="M16 15.2c2.6.3 4.7 1.8 5.5 4.3"/>',
  referrals: '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.2 10.8l7.6-3.6M8.2 13.2l7.6 3.6"/>',
  verifications: '<path d="M12 3l7 3v5c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6z"/><path d="M9 12l2 2 4-4"/>',
  'batch-eligibility': '<path d="M9 3H4v18h5"/><path d="M14 3h6v18h-6"/><path d="M7 12l1.5 1.5L11 11"/><path d="M16.5 12l1.5 1.5L20.5 11"/>',
  authorizations: '<path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4"/><path d="M9 13l2 2 4-4"/>',
  credentialing: '<circle cx="12" cy="9" r="5"/><path d="M9 13.5L7.5 21l4.5-2.5L16.5 21 15 13.5"/><path d="M12 7l.8 1.6 1.7.2-1.3 1.2.3 1.7-1.5-.8-1.5.8.3-1.7-1.3-1.2 1.7-.2z"/>',
  sessions: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
  timesheet: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V2.5h6V4"/><path d="M12 8v4l2.5 1.5"/>',
  claims: '<path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4"/><path d="M9 12h6M9 16h6"/>',
  'fee-schedules': '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  underpayments: '<path d="M3 7l6 6 4-4 8 8"/><path d="M15 17h6v-6"/>',
  'payer-rules': '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  'timely-filing': '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/><path d="M12 14v3l2 1.5"/>',
  denials: '<path d="M12 3l10 18H2z"/><path d="M12 10v5"/><circle cx="12" cy="18" r="0.5"/>',
  appeals: '<path d="M12 4v16M6 20h12"/><path d="M5 7h14"/><path d="M7 7l-2.5 6a3 3 0 005 0L7 7zM17 7l-2.5 6a3 3 0 005 0L17 7z"/>',
  era: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="3"/><path d="M6 12h.01M18 12h.01"/>',
  vault: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 13l2 2 4-4"/>',
  'era-auto': '<path d="M20 12a8 8 0 11-2.3-5.6"/><path d="M20 3v5h-5"/>',
  ar: '<path d="M4 20V10M10 20V4M16 20v-8M22 20H2"/>',
  'ar-audit': '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.5-4.5"/><path d="M8.5 11l1.8 1.8L14 9"/>',
  analytics: '<path d="M4 4v16h16"/><path d="M8 16v-5M12 16V8M16 16v-3"/>',
  copay: '<rect x="3" y="6" width="18" height="14" rx="2"/><path d="M3 10h18"/><path d="M7 15h4"/>',
  locations: '<path d="M12 21s-7-5.5-7-11a7 7 0 0114 0c0 5.5-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
  import: '<path d="M12 3v12"/><path d="M6 11l6 6 6-6"/><path d="M4 21h16"/>',
  audit: '<path d="M8 3h8l4 4v14H8z"/><path d="M16 3v4h4"/><path d="M11 12h5M11 16h5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/>',
  subscribe: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/><path d="M6 15h4"/>',
  automation: '<path d="M13 2L4 14h6l-1 8 9-12h-6z"/>',
  costs: '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6"/><path d="M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
  'test-passes': '<path d="M9 3h6"/><path d="M12 3v3"/><circle cx="12" cy="14" r="7"/><path d="M12 10v4l3 2"/>',
  'ai-support': '<path d="M21 11.5a8.5 8.5 0 01-8.5 8.5c-1.5 0-3-.4-4.2-1.1L3 20l1.1-5.3A8.5 8.5 0 1121 11.5z"/><path d="M8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01"/>',
  integrations: '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/>',
  connections: '<path d="M10 14a5 5 0 007.1 0l2.4-2.4a5 5 0 00-7.1-7.1L11 5.9"/><path d="M14 10a5 5 0 00-7.1 0l-2.4 2.4a5 5 0 007.1 7.1L13 14.1"/>',
  portal: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14 0 18M12 3c-3 3.5-3 14 0 18"/>',
};
function iconFor(key) {
  const inner = ICONS[key];
  if (!inner) return '';
  return `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${inner}</svg>`;
}
const TAB_GROUPS = { dashboard: 'Workspace', import: 'Tools', subscribe: 'Platform', 'test-passes': 'Platform', 'ai-support': 'Platform' };

/* ABA CPT codes (B1 fix, Pass 13.2): the Sessions, Claims, Fee
   Schedules and Payer Rules screens all build CPT dropdowns from
   this list — it was referenced but never defined, so those four tabs
   crashed with "CPTS is not defined" and showed "Could not load this
   page". Same 8 codes as ABA_CPTS in src/util.js (97151–97158). */
const CPTS = ['97151', '97152', '97153', '97154', '97155', '97156', '97157', '97158'];

function esc(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function money(n) { return '$' + (Number(n) || 0).toFixed(2); }
function toast(msg, isErr) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = isErr ? 'err' : '';
  t.style.display = 'block';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.style.display = 'none'; }, 4200);
}

// EDI 837P identifier check (Pass 15.1): the same rules the server
// enforces, run in the browser first so a wrong number gets an instant,
// visible answer naming the exact field — instead of a round-trip and a
// 4-second toast the user can miss. Returns { ok, field, message } plus
// the cleaned values when ok. The server re-validates; this is UX only.
function validateEdiProvider(p) {
  const npi = String((p && p.npi) || '').trim();
  if (!npi) return { ok: false, field: 'ediNpi', message: 'Billing NPI is empty — type your 10-digit NPI in the Billing NPI field, then try again.' };
  if (!/^\d{10}$/.test(npi)) return { ok: false, field: 'ediNpi', message: 'NPI must be exactly 10 digits — check the NPI you entered and try again.' };
  const taxId = String((p && p.taxId) || '').trim();
  if (!taxId) return { ok: false, field: 'ediTaxId', message: 'Tax ID is empty — type your 9-digit Tax ID (EIN) in the Tax ID field, then try again.' };
  if (!/^\d{9}$/.test(taxId)) return { ok: false, field: 'ediTaxId', message: 'Tax ID must be exactly 9 digits — check the Tax ID (EIN) you entered and try again.' };
  const taxonomy = String((p && p.taxonomy) || '').trim().toUpperCase();
  if (!taxonomy) return { ok: false, field: 'ediTaxonomy', message: 'Taxonomy is empty — type your 10-letter/digit taxonomy code in the Taxonomy field, then try again.' };
  if (!/^[0-9A-Z]{10}$/.test(taxonomy)) return { ok: false, field: 'ediTaxonomy', message: 'Taxonomy must be 10 letters or digits (for example 103K00000X) — check the taxonomy code you entered and try again.' };
  const diagnosis = String((p && p.diagnosis) || '').trim().toUpperCase();
  if (!diagnosis) return { ok: false, field: 'ediDiagnosis', message: 'Diagnosis is empty — type the ICD-10 diagnosis code in the Diagnosis field, then try again.' };
  if (!/^[A-TV-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$/.test(diagnosis)) return { ok: false, field: 'ediDiagnosis', message: 'Diagnosis must be a valid ICD-10 code (for example F84.0) — check the diagnosis code you entered and try again.' };
  return { ok: true, field: null, message: '', npi, taxId, taxonomy, diagnosis };
}

// Show a persistent error inside the EDI panel (Pass 15.1). A toast
// vanishes after 4 seconds — this one stays until the problem is fixed,
// and the bad field gets a red border so the user sees exactly where.
function setEdiError(msg, fieldId) {
  const box = document.getElementById('ediError');
  if (box) { box.textContent = msg || ''; box.style.display = msg ? 'block' : 'none'; }
  for (const id of ['ediNpi', 'ediTaxId', 'ediTaxonomy', 'ediDiagnosis']) {
    const el = document.getElementById(id);
    if (el && el.classList) el.classList.toggle('field-err', id === fieldId);
  }
}

// Same idea for the Stedi panel (Pass 17): persistent errors that stay
// until fixed. The Stedi payer ID field gets the red border.
function setStediError(msg, fieldId) {
  const box = document.getElementById('stediError');
  if (box) { box.textContent = msg || ''; box.style.display = msg ? 'block' : 'none'; }
  for (const id of ['stediPayerId', 'stediPayerName']) {
    const el = document.getElementById(id);
    if (el && el.classList) el.classList.toggle('field-err', id === fieldId);
  }
}

async function api(method, path, body, timeoutMs) {
  // Top-1 rule: never hang silently. Every API call carries a timeout
  // (default 30s) so a stuck server — e.g. a clearinghouse call that
  // outruns the serverless limit — surfaces as a clear error the user
  // can act on, instead of a button that does nothing forever.
  // AbortController is guarded: the vm test harness has no such global,
  // and the call must still work there (the Promise.race timeout below
  // is the real guarantee; the controller is only the clean abort).
  const hasAbort = typeof AbortController !== 'undefined';
  const controller = hasAbort ? new AbortController() : null;
  const timer = setTimeout(() => { if (controller) controller.abort(); }, timeoutMs || 30000);
  const timeoutPromise = new Promise((_, reject) => {
    const t = setTimeout(() => {
      if (controller) controller.abort();
      reject(new Error('The server did not answer in time — the request may still have gone through. Check the record before trying again.'));
    }, timeoutMs || 30000);
    if (typeof t.unref === 'function') t.unref();
  });
  let r;
  try {
    r = await Promise.race([
      fetch(path, {
        method,
        // Pass 13.4: never let the browser HTTP cache answer an API call
        // from a stored copy — a cached denial / AR figure is worse than
        // an honest slow load. (The server also sends Cache-Control:
        // no-store on every /api/* response; this is the client leg.)
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        ...(controller ? { signal: controller.signal } : {}),
      }),
      timeoutPromise,
    ]);
  } catch (e) {
    clearTimeout(timer);
    if (e && e.name === 'AbortError') {
      throw new Error('The server did not answer in time — the request may still have gone through. Check the record before trying again.');
    }
    throw e;
  }
  clearTimeout(timer);
  const j = await r.json().catch(() => ({ ok: false, error: 'Bad response from the server.' }));
  if (!r.ok) {
    // Carry the parsed body on the error: callers that need more than the
    // message (e.g. login's needsVerification flag) read err.body.
    const err = new Error(j.error || `Request failed (${r.status}).`);
    err.body = j;
    err.status = r.status;
    throw err;
  }
  return j;
}
const get = (p, timeoutMs) => api('GET', p, undefined, timeoutMs);
const post = (p, b, timeoutMs) => api('POST', p, b || {}, timeoutMs);
const patch = (p, b, timeoutMs) => api('PATCH', p, b || {}, timeoutMs);
const del = (p, timeoutMs) => api('DELETE', p, undefined, timeoutMs);

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  const pushF = () => { row.push(field); field = ''; };
  const pushR = () => { pushF(); rows.push(row); row = []; };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i += 1; } else inQ = false; }
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') pushF();
    else if (c === '\n') pushR();
    else if (c !== '\r') field += c;
  }
  if (field !== '' || row.length) pushR();
  const clean = rows.filter((r) => r.some((x) => String(x).trim() !== ''));
  if (!clean.length) return [];
  const headers = clean[0].map((h) => String(h).trim());
  return clean.slice(1).map((r) => {
    const o = {};
    headers.forEach((h, i) => { o[h] = r[i] !== undefined ? String(r[i]).trim() : ''; });
    return o;
  });
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('Could not read that file.'));
    fr.readAsText(file);
  });
}

function pillFor(status) {
  const map = {
    eligible: 'ok', paid: 'ok', passed: 'ok', active: 'ok', matched: 'ok', posted: 'ok',
    valid: 'ok', connected: 'ok',
    pending: 'warn', ready: 'warn', submitted: 'warn', partial: 'warn', appealing: 'warn',
    expiring: 'warn', not_connected: 'warn',
    denied: 'bad', failed: 'bad', ineligible: 'bad', unmatched: 'bad', open: 'bad',
    expired: 'bad', exhausted: 'bad', lapsed: 'bad', error: 'bad',
    draft: '', scheduled: '', new: '',
  };
  return `<span class="pill ${map[status] || ''}">${esc(status)}</span>`;
}

function isOwner() { return state.user && state.user.role === 'owner'; }
function isZenvyOwner() { return state.user && state.user.role === 'owner' && state.user.clinic_id === null; }
/** Owns a clinic: platform owner, clinic-scoped owner, or clinic owner. */
function isClinicOwner() { return state.user && (state.user.role === 'owner' || state.user.role === 'clinic'); }
function canWrite() { return state.user && state.user.role !== 'viewer'; }

// ------------------------------------------------------------------ auth

async function boot() {
  try {
    // A signed-in user landing on #subscribe goes straight to the app.
    try {
      const me = await get('/api/auth/me');
      // The /me contract returns { me: {...} }; older builds used
      // { user: {...} } — accept either so a backend rollout never
      // signs a valid session out.
      state.user = me.user || me.me || null;
      if (location.hash === '#subscribe' || location.hash === '#trial' || location.hash === '#magic-signup') history.replaceState(null, '', location.pathname);
      return showApp();
    } catch { /* not signed in — fall through to the public views */ }
    if (location.hash === '#subscribe') return showSubscribe();
    if (location.hash === '#magic-signup') return showMagicSignup();
    if (location.hash === '#trial') return showSubscribe('The free trial has ended — subscribe for $500/month to start.');
    const s = await get('/api/auth/status');
    if (!s.usersExist) return showSetup();
    return showLogin();
  } catch (e) {
    hideBootSplash();
    $('#authView').innerHTML = `<div class="card"><h2>Server not reachable</h2><p>${esc(e.message)}</p></div>`;
  }
}

window.addEventListener('hashchange', () => {
  if (state.user) return; // signed in — the app owns the screen
  if (location.hash === '#subscribe') showSubscribe();
  else if (location.hash === '#magic-signup') showMagicSignup();
  else if (location.hash === '#trial') showSubscribe('The free trial has ended — subscribe for $500/month to start.');
  else showLogin();
});

/** Hide the branded boot splash (B6) — called by every show* screen
 *  as soon as it starts rendering, so the splash covers only the
 *  session check, never the app itself. */
function hideBootSplash() {
  const s = document.getElementById('bootSplash');
  if (s) s.classList.add('hidden');
}

function showSetup() {
  hideBootSplash();
  $('#authView').innerHTML = `
    <div class="card auth-form">
      <span class="pill">First run</span>
      <h2>Create the Zenvy owner account</h2>
      <p>No accounts exist yet. Create the first owner account — this signs you in as the Zenvy platform owner.</p>
      <form class="grid" data-form="setup">
        <label>Your name<input name="name" required></label>
        <label>Email<input name="email" type="email" required></label>
        <label>Password (8+ characters)<input name="password" type="password" minlength="8" required></label>
        <span></span><span></span><span></span>
        <button class="btn" type="submit">Create owner account</button>
      </form>
    </div>`;
}

function showLogin(prefillEmail, notice) {
  hideBootSplash();
  // The floating agent button is for signed-in users only.
  document.getElementById('agentFab').classList.add('hidden');
  document.getElementById('agentFloat').classList.add('hidden');
  // Logged-out screens use Day (light): reset any clinic theme.
  document.documentElement.dataset.theme = 'light';
  clearCustomThemeVars();
  $('#authView').innerHTML = `
    <div class="auth-split">
      <div class="card showcase">
        <span class="pill ok">ABA clinics only</span>
        <h2>Billing that pays for itself.</h2>
        <p>Zenvy Billing Platform tracks authorizations before they expire, scrubs every claim before it goes out, and chases denials oldest-first — so the money your clinic already earned actually arrives.</p>
        <ul class="showcase-list">
          <li><strong>$500/month</strong> per clinic — month-to-month, cancel any time</li>
          <li><strong>Pay first to start</strong> — subscribe and your clinic is live the moment payment is confirmed</li>
          <li>Authorizations with 30 / 14 / 7-day expiry alerts</li>
          <li>Automatic claim scrubbing — a failed scrub blocks the submit</li>
          <li>Denials &amp; appeals with deadlines, AR follow-up oldest-first</li>
        </ul>
        <p class="muted">Built by a billing company, not a software company. Your data is yours — export it any time.</p>
        <div class="btnrow"><a class="btn" href="#subscribe">Subscribe — $500/month</a></div>
      </div>
      <div class="card auth-form">
        ${notice ? `<p class="err-text">${esc(notice)}</p>` : ''}
        <h2>Sign in</h2>
        <p>Clinic owners sign in with the account they created at signup. Staff use the email and password their clinic owner gave them.</p>
        <form class="grid" data-form="login">
          <label>Email<input name="email" type="email" required${prefillEmail ? ` value="${esc(prefillEmail)}"` : ''}></label>
          <label>Password<input name="password" type="password" required></label>
          <span></span>
          <button class="btn" type="submit">Sign in</button>
        </form>
        <p class="muted"><a href="#" data-action="goto-forgot">Forgot password?</a></p>
        <p class="muted">No account yet? <a href="#subscribe">Subscribe — $500/month</a>, pay first to start, cancel any time.</p>
      </div>
    </div>`;
}

/** Public paid signup — no login required. Linked from the website's Subscribe button. */
function showSubscribe(notice) {
  hideBootSplash();
  $('#authView').innerHTML = `
    <div class="auth-split">
      <div class="card showcase">
        <span class="pill ok">Subscribe — $500/month</span>
        <h2>Your clinic, live from the first payment.</h2>
        <p>Your own clinic workspace, from the first minute: add patients (initials only), track authorizations, create claims, watch the scrubber catch mistakes before a payer does.</p>
        <ul class="showcase-list">
          <li><strong>$500/month</strong> per clinic — month-to-month, cancel any time</li>
          <li>Load sample data with one click to see it working, then remove it</li>
          <li>Real patient data stays blocked until your BAA is signed</li>
          <li>Free onboarding and data-import help from the Zenvy team</li>
        </ul>
        <p class="muted">One account per email. Questions? billing@zenvydigitals.online</p>
      </div>
      <div class="card auth-form">
        ${notice ? `<p class="err-text">${esc(notice)}</p>` : ''}
        <h2>Subscribe — $500/month</h2>
        <p>Your clinic is ready the moment you verify your email — we send a 6-digit code to your work email, you enter it, then you subscribe on the Subscribe page and pay through Paddle. No waiting, no sales call.</p>
        <form class="grid" data-form="subscribe">
          <label>Clinic name<input name="clinicName" required placeholder="e.g. Bright Steps ABA"></label>
          <label>Your name<input name="name" required></label>
          <label>Work email<input name="email" type="email" required></label>
          <label>Password (8+ characters)<input name="password" type="password" minlength="8" required></label>
          <button class="btn" type="submit">Create my account</button>
        </form>
        <p class="muted">Already have an account? <a href="#" data-action="goto-login">Sign in</a></p>
        <p class="muted">Want a 1–3 day test pass first? <a href="#magic-signup">Start with your NPI — 15 seconds</a>, no card required.</p>
        <p class="muted">By subscribing you agree to our <a href="/terms.html" target="_blank" rel="noopener">Terms of Service</a> and <a href="/privacy.html" target="_blank" rel="noopener">Privacy Policy</a>. See our <a href="/refund.html" target="_blank" rel="noopener">Refund Policy</a>.</p>
      </div>
    </div>`;
}

/** Email verification — shown after paid signup, or after a login that
 *  reports the account is unverified. The 6-digit code expires in 30
 *  minutes; "resend code" issues a fresh one (max 5 per hour). */
function showVerifyCode(email, opts) {
  hideBootSplash();
  const o = opts || {};
  $('#authView').innerHTML = `
    <div class="auth-split">
      <div class="card showcase">
        <span class="pill ok">Check your email</span>
        <h2>Enter the 6-digit code.</h2>
        <p>We sent a code to <strong>${esc(email)}</strong>. It expires in 30 minutes. Enter it below to activate your account.</p>
        <p class="muted">No code yet? Check spam, then use "Send a new code" below. If email will not arrive at all, write to billing@zenvydigitals.online and the Zenvy team will help.</p>
      </div>
      <div class="card auth-form">
        <h2>Verify your email</h2>
        ${o.emailError ? `<p class="err-text">${esc(o.emailError)}</p>` : ''}
        ${o.codeEmailSent === false && !o.emailError ? `<p class="err-text">We could not send the code — email billing@zenvydigitals.online</p>` : ''}
        <form class="grid" data-form="verify-code">
          <input type="hidden" name="email" value="${esc(email)}">
          <label>6-digit code<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required placeholder="123456"></label>
          <button class="btn" type="submit">Verify my account</button>
        </form>
        <p class="muted">Did not get a code? <a href="#" data-action="resend-code" data-email="${esc(email)}">Send a new code</a></p>
        <p class="muted">Wrong email? <a href="#subscribe">Start over</a> · Already verified? <a href="#" data-action="goto-login">Sign in</a></p>
      </div>
    </div>`;
}

/** Pass 22 — Magic NPI signup, Step 1: Instant Clinic Lookup.
 *  ONLY 4 fields (NPI, Work Email, Phone, Preferred Evaluation Pass
 *  1 Day / 3 Days, 3 Days default). On submit the NPI is verified
 *  live against the NPPES NPI Registry and the official clinic
 *  details auto-fill below the form. An invalid NPI blocks signup
 *  immediately — no account, no session. The hidden "website" field
 *  is the Pass 21 honeypot (a bot that fills every field trips it). */
function showMagicSignup(notice) {
  hideBootSplash();
  const m = state.magicSignup;
  $('#authView').innerHTML = `
    <div class="auth-split">
      <div class="card showcase">
        <span class="pill ok">1-to-3 Day Test Pass</span>
        <h2>Start with your NPI — 15 seconds.</h2>
        <p>Enter your clinic's 10-digit US NPI and we look your clinic up in the official NPPES registry — name, address and specialty, filled in for you. No sales call, no waiting.</p>
        <ul class="showcase-list">
          <li><strong>1 day (24h) or 3 days (72h)</strong> — your choice, nothing more</li>
          <li>Your demo clinic loads ready to use: 5 sample patients, 3 sample claims</li>
          <li>Live Stedi stays locked until your NPI is verified, you pay, and you sign the BAA</li>
          <li>Your data is kept when the pass ends — upgrade to $500/month to keep it</li>
        </ul>
        <p class="muted">Questions? billing@zenvydigitals.online</p>
      </div>
      <div class="card auth-form">
        ${notice ? `<p class="err-text">${esc(notice)}</p>` : ''}
        <h2>Find your clinic</h2>
        <p>We verify your NPI against the official NPPES NPI Registry — only real US clinics get access.</p>
        <form class="grid" data-form="magic-lookup">
          <label>10-digit US NPI<input name="npi" inputmode="numeric" autocomplete="off" maxlength="10" pattern="[0-9]{10}" required placeholder="e.g. 1234567890"></label>
          <label>Work email<input name="workEmail" type="email" required placeholder="you@yourclinic.com"></label>
          <label>Phone<input name="phone" type="tel" required placeholder="(214) 555-0100"></label>
          <label>Preferred Evaluation Pass
            <span class="btnrow">
              <label class="check"><input type="radio" name="preferredDurationHours" value="24"> 1 Day (24h)</label>
              <label class="check"><input type="radio" name="preferredDurationHours" value="72" checked> 3 Days (72h)</label>
            </span>
          </label>
          <span class="hp-field" aria-hidden="true"><label>Website<input name="website" type="text" tabindex="-1" autocomplete="off"></label></span>
          <button class="btn" type="submit">Find my clinic</button>
        </form>
        ${m && m.clinic ? `<div id="magicClinicPanel">${magicClinicPanelHtml(m)}</div>` : ''}
        <p class="muted">Already have an account? <a href="#" data-action="goto-login">Sign in</a> · Prefer to pay first? <a href="#subscribe">Subscribe — $500/month</a></p>
        <p class="muted">By starting a test pass you agree to our <a href="/terms.html" target="_blank" rel="noopener">Terms of Service</a> and <a href="/privacy.html" target="_blank" rel="noopener">Privacy Policy</a>.</p>
      </div>
    </div>`;
}

/** The auto-filled clinic panel (Step 1 result + Step 2 header). */
function magicClinicPanelHtml(m) {
  const c = m.clinic || {};
  return `
  <div class="card" style="margin-top:12px">
    <h3>Your clinic — found in the NPPES registry</h3>
    <p><strong>${esc(c.name || '—')}</strong>${c.taxonomy ? ` · ${esc(c.taxonomy)}` : ''}</p>
    <p class="muted">${esc([c.address, c.city, c.state].filter(Boolean).join(', ') || 'Address not listed in the registry.')}</p>
    ${m.needsSuperAdminVerification ? '<p><span class="pill warn">Pending Super Admin Verification</span> — a free personal email needs a manual check before live billing. Your test pass still starts now.</p>' : '<p><span class="pill ok">NPI verified</span></p>'}
  </div>`;
}

/** Pass 22 — Magic NPI signup, Step 2: the 6-digit OTP.
 *  The code was emailed when Step 1 completed; it expires in 10
 *  minutes. "Send a new code" issues a fresh one (max 5 per hour). */
function showMagicOtp() {
  hideBootSplash();
  const m = state.magicSignup || {};
  $('#authView').innerHTML = `
    <div class="auth-split">
      <div class="card showcase">
        <span class="pill ok">Check your email</span>
        <h2>Enter the 6-digit code.</h2>
        <p>We sent a code to <strong>${esc(m.email || '')}</strong>. It expires in 10 minutes. Enter it below to activate your test pass.</p>
        <p class="muted">No code yet? Check spam, then use "Send a new code" below. If email will not arrive at all, write to billing@zenvydigitals.online and the Zenvy team will help.</p>
        ${magicClinicPanelHtml(m)}
      </div>
      <div class="card auth-form">
        <h2>Verify your email</h2>
        <form class="grid" data-form="magic-otp">
          <input type="hidden" name="sessionId" value="${esc(String(m.sessionId || ''))}">
          <label>6-digit code<input name="otp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required placeholder="123456"></label>
          <span class="hp-field" aria-hidden="true"><label>Website<input name="website" type="text" tabindex="-1" autocomplete="off"></label></span>
          <button class="btn" type="submit">Activate my test pass</button>
        </form>
        <p class="muted">Did not get a code? <a href="#" data-action="magic-resend-otp">Send a new code</a></p>
        <p class="muted">Wrong email? <a href="#magic-signup">Start over</a></p>
      </div>
    </div>`;
}

/** Pass 22 — Magic NPI signup, done: the pass is live, the demo
 *  clinic is loaded. The next step is the account (the paid signup
 *  reuses this clinic by email — no second clinic, no second pass). */
function showMagicDone(r) {
  hideBootSplash();
  const d = r.demo || {};
  const expires = r.passExpiresAt ? new Date(r.passExpiresAt) : null;
  const expText = expires ? `${String(expires.getUTCMonth() + 1).padStart(2, '0')}/${String(expires.getUTCDate()).padStart(2, '0')}/${expires.getUTCFullYear()}` : '—';
  $('#authView').innerHTML = `
    <div class="auth-split">
      <div class="card showcase">
        <span class="pill ok">Test pass active</span>
        <h2>Your ${r.durationHours === 24 ? '1-day' : '3-day'} test pass is live.</h2>
        <p><strong>${esc((r.clinic && r.clinic.name) || '')}</strong> — active until <strong>${expText}</strong>. Your demo clinic is loaded and ready to explore.</p>
        <ul class="showcase-list">
          <li><strong>${d.patients || 0} sample patients</strong>, authorizations for CPT 97153 + 97155</li>
          <li><strong>${d.claims || 0} sample claims</strong> — two clean, one draft to scrub and submit yourself</li>
          <li>Demo data is clearly marked and removes in one click</li>
          <li>Live Stedi stays locked until you go live (BAA + plan + wallet top-up)</li>
        </ul>
      </div>
      <div class="card auth-form">
        <h2>Create your account to sign in</h2>
        <p>Your clinic and test pass are ready. Create your account with the same work email (<strong>${esc(state.magicSignup && state.magicSignup.email ? state.magicSignup.email : '')}</strong>) — we reuse this clinic, so nothing is created twice.</p>
        <div class="btnrow"><a class="btn" href="#subscribe">Create my account</a></div>
        <p class="muted">Your pass keeps counting down while you sign up — it ends ${expText}.</p>
      </div>
    </div>`;
}

/** Forgot password — step 1: the email. The server answers the same way
 *  whether the email has an account or not (no account enumeration). */
function showForgot() {
  hideBootSplash();
  $('#authView').innerHTML = `
    <div class="auth-split">
      <div class="card showcase">
        <span class="pill ok">Reset your password</span>
        <h2>Locked out? It happens.</h2>
        <p>Enter your work email and we will send a 6-digit reset code. It expires in 30 minutes.</p>
      </div>
      <div class="card auth-form">
        <h2>Forgot password</h2>
        <form class="grid" data-form="forgot-password">
          <label>Work email<input name="email" type="email" required></label>
          <button class="btn" type="submit">Send reset code</button>
        </form>
        <p class="muted">Remembered it? <a href="#" data-action="goto-login">Sign in</a></p>
      </div>
    </div>`;
}

/** Forgot password — step 2: code + new password. */
function showReset(email) {
  hideBootSplash();
  $('#authView').innerHTML = `
    <div class="auth-split">
      <div class="card showcase">
        <span class="pill ok">Reset your password</span>
        <h2>Enter the code, choose a new password.</h2>
        <p>We sent a 6-digit code to <strong>${esc(email)}</strong>. It expires in 30 minutes. Your new password must be at least 8 characters.</p>
        <p class="muted">Resetting signs you out everywhere else — every other device must sign in again with the new password.</p>
      </div>
      <div class="card auth-form">
        <h2>Set a new password</h2>
        <form class="grid" data-form="reset-password">
          <input type="hidden" name="email" value="${esc(email)}">
          <label>6-digit code<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required placeholder="123456"></label>
          <label>New password (8+ characters)<input name="newPassword" type="password" minlength="8" required></label>
          <button class="btn" type="submit">Set new password</button>
        </form>
        <p class="muted">Did not get a code? <a href="#" data-action="goto-forgot">Send it again</a></p>
      </div>
    </div>`;
}

/** Top-bar signed-in user (Pass 14.4): the avatar ONLY — no name,
 *  email or role text in the header. The photo is the owner's
 *  uploaded profile photo when one is saved (state.user.avatarDataUrl),
 *  else the initial letter — never a broken image. The signed-in
 *  account (name + email) still shows in the account menu header.
 *  The clinic logo is untouched by this: the photo belongs to the
 *  person, the logo belongs to the clinic. */
function renderWhoBox() {
  const box = $('#whoBox');
  if (!box || !state.user) return;
  const initial = (state.user.name || '?').trim().charAt(0).toUpperCase();
  const avatar = state.user.avatarDataUrl
    ? `<img class="who-avatar photo" src="${esc(state.user.avatarDataUrl)}" alt="">`
    : `<span class="who-avatar" aria-hidden="true">${esc(initial)}</span>`;
  box.innerHTML = avatar;
  box.setAttribute('aria-label', `Account: ${state.user.name}`);
}

/** Sidebar-bottom user chip (Design 4): the same person as the top
 *  bar — avatar + name — opening the same account menu. It is the
 *  second, always-visible way to reach "My profile". */
function renderUserChip() {
  const chip = document.getElementById('sideUserChip');
  if (!chip || !state.user) return;
  const initial = (state.user.name || '?').trim().charAt(0).toUpperCase();
  const avatar = state.user.avatarDataUrl
    ? `<img class="who-avatar photo" src="${esc(state.user.avatarDataUrl)}" alt="">`
    : `<span class="who-avatar" aria-hidden="true">${esc(initial)}</span>`;
  chip.innerHTML = `${avatar}<span class="chip-text"><span class="chip-name">${esc(state.user.name)}</span><span class="chip-sub">${esc(state.user.role)}</span></span><span class="chip-caret" aria-hidden="true">▾</span>`;
}

/** Account menu header (Pass 14.4): the top bar shows only the
 *  avatar now, so the opened menu carries the account identity —
 *  the same avatar + name + email — as its first row. Rendered fresh
 *  every time the menu opens, so it never goes stale. */
function renderUserMenuHead() {
  const head = document.getElementById('userMenuHead');
  if (!head || !state.user) return;
  const initial = (state.user.name || '?').trim().charAt(0).toUpperCase();
  const avatar = state.user.avatarDataUrl
    ? `<img class="who-avatar photo" src="${esc(state.user.avatarDataUrl)}" alt="">`
    : `<span class="who-avatar" aria-hidden="true">${esc(initial)}</span>`;
  head.innerHTML = `${avatar}<span class="menu-head-text"><span class="menu-head-name">${esc(state.user.name)}</span><span class="menu-head-email">${esc(state.user.email)}</span></span>`;
}

/** Account menu (top-bar whoBox + sidebar chip share it): "Edit
 *  profile", "Settings", "Sign out". One menu element, positioned
 *  next to whichever trigger opened it. Closes on outside-click,
 *  Escape, or when an item is picked. */
function toggleUserMenu(trigger) {
  const menu = document.getElementById('userMenu');
  if (!menu || !trigger) return;
  const wasOpen = !menu.classList.contains('hidden');
  closeUserMenu();
  if (wasOpen) return;
  const r = trigger.getBoundingClientRect();
  menu.style.top = '';
  menu.style.bottom = '';
  menu.style.left = '';
  menu.style.right = '';
  if (trigger.id === 'sideUserChip') {
    // Sidebar chip: open upwards, aligned with the chip's left edge.
    menu.style.bottom = `${Math.max(8, window.innerHeight - r.top + 8)}px`;
    menu.style.left = `${Math.max(8, r.left)}px`;
  } else {
    // Top bar: open downwards, right-aligned with the whoBox.
    menu.style.top = `${r.bottom + 8}px`;
    menu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
  }
  renderUserMenuHead();
  menu.classList.remove('hidden');
  for (const id of ['whoBox', 'sideUserChip']) {
    const el = document.getElementById(id);
    if (el) el.setAttribute('aria-expanded', 'true');
  }
}

function closeUserMenu() {
  const menu = document.getElementById('userMenu');
  if (menu) menu.classList.add('hidden');
  for (const id of ['whoBox', 'sideUserChip']) {
    const el = document.getElementById(id);
    if (el) el.setAttribute('aria-expanded', 'false');
  }
}

// Outside-click / Escape closes the account menu (registered once;
// the whoBox/chip clicks themselves are ignored here because they
// are the triggers, not outside clicks).
document.addEventListener('click', (e) => {
  const menu = document.getElementById('userMenu');
  if (!menu || menu.classList.contains('hidden')) return;
  if (e.target.closest('#userMenu, #whoBox, #sideUserChip')) return;
  closeUserMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeUserMenu();
});

/** Sign out (from the account menu): ends this session, clears local
 *  state and returns to the sign-in screen. */
async function doLogout() {
  try { await post('/api/auth/logout', {}); } catch { /* already out — still clear local state */ }
  state.user = null;
  state.clinics = [];
  state.clinicId = null;
  closeUserMenu();
  history.replaceState(null, '', location.pathname);
  $('#appView').classList.add('hidden');
  $('#whoBox').classList.add('hidden');
  const chip = document.getElementById('sideUserChip');
  if (chip) chip.classList.add('hidden');
  $('#clinicPicker').classList.add('hidden');
  showLogin();
}

async function showApp() {
  hideBootSplash();
  $('#authView').innerHTML = '';
  $('#appView').classList.remove('hidden');
  $('#whoBox').classList.remove('hidden');
  renderWhoBox();
  renderUserChip();
  document.getElementById('sideUserChip').classList.remove('hidden');
  const { clinics } = await get('/api/clinics');
  state.clinics = clinics;
  // The clinic switcher is only useful when the user can see more
  // than one clinic — a single-clinic user does not need it.
  $('#clinicPicker').classList.toggle('hidden', clinics.length <= 1);
  const sel = $('#clinicSelect');
  sel.innerHTML = clinics.map((c) => `<option value="${c.id}">${esc(c.name)}${c.is_demo ? ' (SAMPLE DATA)' : ''}</option>`).join('');
  // Pass 13.4 — remember which clinic this browser was using. Before
  // this, a platform owner (clinic_id NULL) always landed on
  // clinics[0] — the alphabetically first clinic — on every fresh
  // load, so the first dashboard could show a DIFFERENT clinic's
  // figures until the owner re-picked theirs in the switcher. That
  // is one of the two live explanations for the 3 Dec stale first
  // load ($14,200 / 24 claims / 8 drafts, never seen again). A
  // clinic-scoped user is unaffected (their clinic_id always wins);
  // a stored id that is no longer in the list is ignored.
  let storedClinicId = null;
  try { storedClinicId = Number(localStorage.getItem('zenvy-clinic-id')); } catch { /* private mode — fall through to the default */ }
  const storedClinic = Number.isInteger(storedClinicId) && storedClinicId > 0
    ? clinics.find((c) => c.id === storedClinicId) : null;
  state.clinicId = state.user.clinic_id || (storedClinic && storedClinic.id) || (clinics[0] && clinics[0].id);
  if (state.clinicId) sel.value = String(state.clinicId);
  // A clinic that has not subscribed yet (status 'none', or a legacy
  // trial that has ended) lands on the Subscribe tab — the billing
  // screens are gated server-side until the $500/month subscription
  // is active. The platform owner keeps the dashboard.
  // Pass 18 — a clinic on a LIVE Test Pass lands on the Dashboard
  // (the countdown banner shows at the top). A clinic whose Test Pass
  // EXPIRED also lands on the Dashboard: reads still work, so it sees
  // its own data plus the upgrade banner. Only a clinic with no pass
  // and no payment lands on Subscribe.
  if (!isZenvyOwner() && state.clinicId) {
    const sel2 = clinics.find((c) => c.id === state.clinicId);
    if (sel2) {
      const today = new Date().toISOString().slice(0, 10);
      const trialLive = sel2.subscription_status === 'trial' && sel2.trial_ends_at && String(sel2.trial_ends_at).slice(0, 10) >= today;
      const passLive = sel2.access_status === 'test_pass' && sel2.test_pass_expires_at
        && new Date(sel2.test_pass_expires_at).getTime() > Date.now();
      const passExpired = sel2.test_pass_expires_at
        && ['expired', 'locked', 'test_pass'].includes(sel2.access_status);
      if (sel2.subscription_status !== 'active' && !trialLive && !passLive && !passExpired) state.tab = 'subscribe';
    }
  }
  sel.onchange = () => { state.clinicId = Number(sel.value); state.cache = {}; try { localStorage.setItem('zenvy-clinic-id', String(state.clinicId)); } catch { /* private mode — the next load just defaults again */ } applyBranding(); renderTab(); };
  await applyBranding();
  renderTabs();
  renderTab();
  // Pass 24 — wire the Workspace shell once (hamburger, search, bell,
  // launcher, dock, "+ New Claim") and paint the header pills from
  // the real wallet / Stedi / alerts reads.
  gwInitShell();
  refreshGwHeader();
  // Pass 18 — Test Pass countdown ticker: once per minute, so the
  // banner's remaining time stays live without a page reload. Started
  // once per sign-in (showApp runs once); renderTab() also refreshes
  // the banner on every tab switch, so the countdown is right even
  // before the first tick.
  // The timer is unref'd when the host supports it (Node/vm test
  // harnesses share the real setInterval — an unref'd timer must not
  // hold a test process open after its checks pass; in the browser
  // setInterval returns a number with no unref, so this is a no-op
  // there and the ticker still runs).
  if (!testPassTimerStarted) {
    testPassTimerStarted = true;
    refreshTestPassBanner();
    const testPassTimer = setInterval(refreshTestPassBanner, 60000);
    if (typeof testPassTimer.unref === 'function') testPassTimer.unref();
  }
  // PWA (Pass 12 #54): refresh install/push status now that the clinic
  // is known, and start the in-app watch polling once. Pass 13.3: both
  // are deferred ~1.5s so they never compete with the first tab's
  // render — boot used to fire /vapid-key + /subscriptions + /watch
  // alongside the dashboard's own calls. They still run, just after
  // first paint. pwa.js is a separate fragment — guard so the app
  // still works without it.
  setTimeout(() => {
    if (typeof pwaRefreshStatus === 'function') {
      pwaRefreshStatus().then(() => { if (typeof renderPwaCard === 'function') renderPwaCard(); }).catch(() => {});
    }
    if (typeof pwaStartWatchPolling === 'function') pwaStartWatchPolling();
  }, 1500);
  // Floating agent (Pass 13.2, follow-up 5): the button lives on
  // every screen once the user is signed in; the panel shares one
  // conversation with the Agent tab. agent.js is a separate
  // fragment — guard so the app still works without it.
  document.getElementById('agentFab').classList.remove('hidden');
  if (typeof initAgentFloat === 'function') initAgentFloat();
}

/* Theme-save gate (Pass 13.3, issue 2; hardened Pass 13.4): a theme
 * preset click PATCHes /branding, and that PATCH takes seconds on
 * live. While it is in flight the server still reports the OLD theme,
 * so any render that reads branding mid-save (applyBranding, or a tab
 * render that fetches /branding such as Settings) would paint the old
 * theme back over the optimistic new one — the theme visibly reverted.
 * The preset handler (screens/branding.js) registers its PATCH here;
 * applyBranding() and renderTab() both await it first, so no render
 * can read stale branding mid-save.
 *
 * Pass 13.4: awaiting the save is NOT enough. An applyBranding()
 * whose GET was SENT before the save landed (e.g. a slow branding
 * read still in flight when the user clicks a preset) returns the
 * pre-save theme — and, with no guard, it would repaint Light over
 * the Dark the save just confirmed (proven by
 * test/pass13-4-theme.test.js, scenario "stale applyBranding").
 * Every applyBranding() therefore takes a generation number and a
 * superseded one discards its result instead of painting it. The
 * preset handler also applies the PATCH response's branding directly
 * (no re-GET) and holds the pending theme in state.branding from
 * click time, so renders mid-save see the picked theme. Registering
 * a theme save invalidates every branding read that started before
 * it (trackThemeSave bumps brandingSeq): such a read's GET was sent
 * while the server still held the old theme, so its response must
 * never paint over the confirmed new one — even when the save's own
 * paint came straight from the PATCH response and no newer
 * applyBranding() exists to supersede it. */
let themeSavePromise = null;
let brandingSeq = 0;
function trackThemeSave(promise) {
  themeSavePromise = promise;
  // A theme save is starting: every branding read already in flight
  // was sent while the server still held the OLD theme. Invalidate
  // them now — their responses must never paint over the new theme.
  brandingSeq += 1;
  const clear = () => { if (themeSavePromise === promise) themeSavePromise = null; };
  promise.then(clear, clear);
  return promise;
}
async function awaitThemeSave() {
  if (themeSavePromise) {
    try { await themeSavePromise; } catch { /* the save's owner reports the failure */ }
  }
}

/** Load this clinic's branding (name, logo, tagline, accent colour,
 *  theme) and apply the accent + theme. Cosmetic only — a failed
 *  fetch never blocks the app. */
async function applyBranding() {
  // Generation guard (Pass 13.4): capture the generation at ENTRY,
  // before awaiting the save. A read that started before a theme save
  // must never paint after it — not even if its continuation runs
  // after the save was registered (the seq is assigned here, so a
  // trackThemeSave() bump in between already supersedes it).
  const seq = ++brandingSeq;
  // Wait out an in-flight theme save first: reading branding now
  // would return the pre-save theme and revert the optimistic paint.
  await awaitThemeSave();
  if (seq !== brandingSeq) return; // superseded while waiting — never touch state or paint
  state.branding = null;
  if (!state.clinicId) return;
  try {
    const { branding } = await get(`/api/clinics/${state.clinicId}/branding`);
    if (seq !== brandingSeq) return; // superseded — a newer branding read started; never paint stale data
    state.branding = branding;
    // Pass 14.1: Google blue is the fixed accent — the Accent colour
    // picker was removed from Settings, so a stored accent (if any)
    // is no longer applied.
    document.documentElement.style.setProperty('--clinic-accent', '#1a73e8');
    applyTheme(branding);
    renderSideBrand(branding);
  } catch { /* branding is cosmetic — keep the default accent */ }
}

/** Apply a resolved theme (from GET /branding) to the page. Pass 14:
 *  exactly two modes — 'light' (Google Day) and 'dark' (Google Night).
 *  Any unknown / missing / legacy preset id falls back to 'light'. Themes are pure CSS
 *  ([data-theme] on <html>); no inline custom colours any more, so
 *  clearCustomThemeVars() only ever removes stale inline values. */
const THEME_VARS = ['--side-bg', '--side-text', '--side-muted', '--side-hover-bg', '--side-active-bg', '--side-active-text', '--side-active-bar', '--side-border', '--primary', '--bg', '--surface', '--topbar-bg', '--ink', '--ink-soft', '--muted', '--line', '--line-soft', '--hover'];
function clearCustomThemeVars() {
  for (const v of THEME_VARS) document.documentElement.style.removeProperty(v);
}
function applyTheme(branding) {
  const root = document.documentElement;
  const t = (branding && branding.theme) || null;
  // Only 'light' and 'dark' exist — anything else is 'light'. The
  // resolved `theme` sub-object wins when present; a branding object
  // without it falls back to its top-level themePreset — the same
  // source of truth the mid-save state holds (Pass 13.4: only the
  // top-level themePreset is read mid-save). Without the fallback a
  // failed save's synchronous rollback painted 'light' for a
  // branding object that carried no resolved theme yet.
  const preset = t && (t.preset === 'dark' || t.preset === 'light') ? t.preset
    : (branding && (branding.themePreset === 'dark' || branding.themePreset === 'light') ? branding.themePreset : 'light');
  root.dataset.theme = preset;
  clearCustomThemeVars();
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', preset === 'dark' ? '#202124' : '#ffffff');
}

/** Sidebar brand block: the clinic's own round logo + name when it has
 *  one, else the Zenvy mark. Pass 14 logo rule: the navy logo in Day,
 *  the white logo-light variant in Night (the navy Z is unreadable on
 *  the dark sidebar). The "Powered by Zenvy Digitals" footer line
 *  stays in the page footer either way. */
function renderSideBrand(branding) {
  const sb = document.querySelector('.side-brand');
  if (!sb) return;
  if (branding && branding.hasLogo) {
    sb.innerHTML = `<img class="logo-mark round" src="${esc(branding.logoDataUrl)}" alt="Clinic logo"><span><span class="brand">${esc(branding.name)}</span><span class="brand-sub">ABA Billing Platform</span></span>`;
  } else {
    const dark = document.documentElement.dataset.theme === 'dark';
    const logoSrc = dark ? '/logo-light.png' : '/logo.png';
    sb.innerHTML = `<img class="logo-mark" src="${logoSrc}" alt="Zenvy Digitals logo"><span><span class="brand">ZENVY <span>DIGITALS</span></span><span class="brand-sub">ABA Billing Platform</span></span>`;
  }
}

function visibleTabs() {
  return TABS.filter(([k]) => {
    if (k === 'costs') return isZenvyOwner();
    if (k === 'subscribe') return isClinicOwner();
    if (k === 'portal') return state.user.clinic_id !== null;
    // Automation is platform-level: the API (src/routes/automation.js,
    // requireZenvyOwner) refuses clinic users with 403, so the tab must
    // not be offered to them at all. (The clinic-facing automation
    // status view in renderAutomation is unreachable while this gate
    // stands — the tab is the only way in.)
    if (k === 'automation') return isZenvyOwner();
    // Test Passes is Super Admin only (Pass 18): the admin approves
    // requests, grants passes and activates paid access. Clinic users
    // never see it (their own pass state shows in the top banner).
    if (k === 'test-passes') return isZenvyOwner();
    // AI Support is Super Admin only (Pass 23): the AI Knowledge &
    // Chat Logs panel — the assistant's brain, the kill switch, past
    // conversations and escalation tickets. Clinic users never see it.
    if (k === 'ai-support') return isZenvyOwner();
    return true;
  });
}

function renderTabs() {
  $('#tabs').innerHTML = visibleTabs().map(([k, label]) =>
    `${TAB_GROUPS[k] ? `<div class="tab-group">${TAB_GROUPS[k]}</div>` : ''}<button class="tab ${state.tab === k ? 'active' : ''}" data-tab="${k}">${iconFor(k)}<span>${label}</span></button>`).join('');
}

/** Render generation (B8a): tab clicks are fire-and-forget, so a
 *  slow first render (boot's dashboard) could finish AFTER a tab
 *  click's render and overwrite the content while the sidebar
 *  already showed the new tab — "first click only highlighted,
 *  never navigated". Every renderTab() takes a generation number;
 *  after each await, a stale render discards its result instead of
 *  writing over the newer tab's content. */
let renderSeq = 0;
async function renderTab() {
  // Wait out an in-flight theme save first (see the theme-save gate
  // above): a tab render that fetches /branding mid-save would read
  // the pre-save theme and paint it back over the optimistic new one.
  await awaitThemeSave();
  const seq = ++renderSeq;
  renderTabs();
  // Pass 18 — the Test Pass banner lives in the shell (above the tab
  // content), so it is refreshed on every tab render, not just on the
  // dashboard. It reads the current clinic; with no clinic selected
  // (or a paid clinic) it clears itself.
  refreshTestPassBanner();
  // Pass 24 — the Workspace header (status pill, wallet chip, bell
  // count) refreshes the same way, from its 60s cache — never a fetch
  // storm, never a fake value.
  refreshGwHeader();
  const el = $('#tabContent');
  if (!state.clinicId) {
    // Automation, Costs & Model, Test Passes and AI Support are
    // platform-level (Zenvy owner) and need no clinic selected.
    // Settings still works so the first clinic can be created or the
    // demo data loaded.
    if (['automation', 'costs', 'test-passes', 'ai-support'].includes(state.tab) && isZenvyOwner()) {
      el.innerHTML = skeletonHtml();
      try {
        const fn = TAB_RENDER[state.tab];
        const html = await fn();
        if (seq !== renderSeq) return; // stale — a newer tab click started
        el.innerHTML = html;
      } catch (e) {
        if (seq !== renderSeq) return;
        el.innerHTML = `<div class="card"><h2>Could not load this page</h2><p>${esc(e.message)}</p></div>`;
      }
      return;
    }
    if (state.tab === 'settings' && isZenvyOwner()) {
      el.innerHTML = renderNoClinicSettings();
      return;
    }
    el.innerHTML = '<div class="card"><h2>No clinic selected</h2><p>Create a clinic or load the demo data from Settings.</p></div>';
    return;
  }
  el.innerHTML = skeletonHtml();
  try {
    const fn = TAB_RENDER[state.tab] || renderDashboard;
    const html = await fn();
    if (seq !== renderSeq) return; // a newer tab click started — stale, do not write
    el.innerHTML = html;
    // Pass 24 — "+ New Claim" opened the Claims tab: focus the
    // existing claim-creation form so the biller can type at once.
    if (state.gwFocusNewClaim && state.tab === 'claims') {
      state.gwFocusNewClaim = false;
      try {
        const f = el.querySelector('form[data-form="add-claim"] select[name="patient_id"]');
        if (f) { f.focus(); f.scrollIntoView({ block: 'center' }); }
      } catch { /* vm harness has no real focus — the tab still opened */ }
    }
    // Design 4 order (Pass 13.2): on the dashboard the header bar sits
    // at the very top and the honest Simulation banner directly below
    // it. The banner is a single shared element in the shell (above
    // #tabContent); move it under .dash-head on the dashboard and back
    // above the tab content on every other tab — never duplicated, and
    // its wording is untouched.
    const sim = document.getElementById('simBanner');
    if (sim) {
      const head = el.querySelector('.dash-head');
      if (head) head.after(sim);
      else el.before(sim);
    }
    // Fill any PWA card slot on this tab (dashboard / settings).
    if (typeof renderPwaCard === 'function') renderPwaCard();
  } catch (e) {
    // 402 = subscription gate: this clinic has not subscribed (or its
    // legacy trial ended). Send them to the Subscribe tab instead of a
    // dead error card — the server already refused the data.
    if (e.status === 402 && state.tab !== 'subscribe') {
      state.tab = 'subscribe';
      return renderTab();
    }
    if (seq !== renderSeq) return; // stale — do not overwrite the newer tab
    el.innerHTML = `<div class="card"><h2>Could not load this page</h2><p>${esc(e.message)}</p></div>`;
  }
}

/** Loading skeleton (Pass 7 design polish) — shown while a tab fetches,
 *  so the first paint never sits on a blank white card or bare "Loading…". */
function skeletonHtml() {
  if (state.tab === 'dashboard' || state.tab === 'ar' || state.tab === 'portal') {
    return `<div class="card skeleton" aria-busy="true">
      <span class="skel skel-title"></span>
      <div class="skel-statgrid"><span class="skel skel-stat"></span><span class="skel skel-stat"></span><span class="skel skel-stat"></span><span class="skel skel-stat"></span></div>
      <span class="skel skel-line"></span>
    </div>`;
  }
  return `<div class="card skeleton" aria-busy="true">
    <span class="skel skel-title"></span>
    <span class="skel skel-line"></span>
    <span class="skel skel-line short"></span>
    <span class="skel skel-row"></span>
    <span class="skel skel-row"></span>
    <span class="skel skel-row"></span>
  </div>`;
}

function clinic() { return state.clinics.find((c) => c.id === state.clinicId); }
function cid() { return state.clinicId; }

/* Pass 18 — Test Pass countdown banner. Pure: takes a clinic row (as
 * returned by GET /api/clinics) and a now timestamp, returns null when
 * there is nothing to show, else { html, urgent }. Mirrors the server
 * state machine in src/test-pass.js — a paying clinic is never shown,
 * and a clinic that never had a pass (no expiry) gets no banner at all.
 *   live pass → "Test Access Active: 47 Hours 12 Minutes Remaining"
 *   under 6 hours left → urgent (red banner + red pill)
 *   expired (had a pass, it ran out) → upgrade prompt + Subscribe button
 * The words "Free Trial" never appear — it is always a Test Pass. */
function testPassBannerHtml(c, nowMs) {
  if (!c) return null;
  const now = nowMs || Date.now();
  // Pass 22 — a paid clinic whose live Stedi is unlocked sees the
  // "Live" banner (the Go-Live checklist flipped it): real claim
  // submissions are open. A paid clinic that is NOT unlocked yet gets
  // no banner (as before) — the Subscribe tab carries the checklist.
  if (c.subscription_status === 'active' || c.access_status === 'paid') {
    if (c.live_stedi_unlocked) {
      return {
        html: `<span class="pill ok">Live</span><span><strong>Live — real claim submissions unlocked.</strong> Submit claims to Stedi for real.</span>`,
        urgent: false,
      };
    }
    return null;
  }
  const expires = c.test_pass_expires_at ? new Date(c.test_pass_expires_at).getTime() : NaN;
  if (c.access_status === 'test_pass' && Number.isFinite(expires) && expires > now) {
    const totalMinutes = Math.max(0, Math.floor((expires - now) / 60000));
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    const remaining = h <= 0
      ? `${m} Minute${m === 1 ? '' : 's'} Remaining`
      : m === 0
        ? `${h} Hour${h === 1 ? '' : 's'} Remaining`
        : `${h} Hour${h === 1 ? '' : 's'} ${m} Minute${m === 1 ? '' : 's'} Remaining`;
    const urgent = (expires - now) < 6 * 3600000;
    return {
      // Pass 22 — the 1-click "Go Live" upgrade opens the 3-part
      // checklist modal (BAA + plan/card + wallet top-up).
      html: `<span class="pill ${urgent ? 'bad' : 'ok'}">Test Pass</span><span>Test Access Active: <strong>${remaining}</strong> — upgrade to the $500/month plan before it runs out to keep using your data.</span> <button class="btn small" type="button" data-action="go-live">Go Live &amp; Submit Real Claims</button>`,
      urgent,
    };
  }
  // Expired: the clinic HAD a pass (an expiry exists) and it ran out.
  // A clinic with no expiry never had a pass — no banner, it lands on
  // the Subscribe tab instead.
  if (Number.isFinite(expires) && ['expired', 'locked', 'test_pass'].includes(c.access_status)) {
    return {
      html: `<span class="pill bad">Test Pass Expired</span><span>Your 1-to-3-day test pass has expired — your data is still here. <button class="btn ghost small" type="button" data-action="goto-tab" data-tab="subscribe">Upgrade to $500/month</button> to continue using it.</span>`,
      urgent: true,
    };
  }
  return null;
}

/** Fill (or clear) the shell Test Pass banner from the current clinic.
 *  Called on every tab render and once a minute by the ticker in
 *  showApp(), so the countdown stays live without a page reload. */
let testPassTimerStarted = false;
function refreshTestPassBanner() {
  const el = document.getElementById('testPassBanner');
  if (!el) return;
  const out = testPassBannerHtml(clinic());
  if (!out) { el.innerHTML = ''; el.classList.remove('show', 'urgent'); return; }
  el.innerHTML = out.html;
  el.classList.add('show');
  el.classList.toggle('urgent', !!out.urgent);
}

/* ==================================================================
   PASS 24 — GOOGLE WORKSPACE SHELL (header / search / dock / vault)
   Pure helpers first (tested in test/pass24-google-workspace-ui.js),
   then the header refresh, search, bell, dock panels and the vault.
   Every number comes from a real API read; where a record does not
   exist the UI says so honestly — nothing is invented, and no new
   backend endpoint is called (GET /wallet, /stedi/status, /alerts,
   /reference/cpt, /baa, /era, /appeals, /subscription all exist).
   The AI dock tool reuses the existing Zenvy Agent float panel
   (Pass 23 read-only) — it builds no second agent.
   ================================================================== */

/** Pure: 15-minute units for a start/end time — the same conservative
 *  rule as src/timesheet.js unitsForMinutes (1 unit = 15 minutes,
 *  floor, minimum 1 unit when minutes > 0, leftover measured against
 *  the floored blocks, never rounded up). Returns { error } on bad input. */
function gwCalcUnits(start, end) {
  const toMin = (v) => {
    if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim())) return null;
    const [h, m] = v.trim().split(':').map(Number);
    return h * 60 + m;
  };
  const s = toMin(start);
  const e = toMin(end);
  if (s === null || e === null) return { error: 'Enter both times as HH:MM (24-hour).' };
  if (e <= s) return { error: 'End time must be after start time.' };
  const minutes = e - s;
  const floored = Math.floor(minutes / 15);
  return { minutes, units: Math.max(1, floored), leftoverMinutes: minutes - floored * 15 };
}

/** Pure: which Gmail-style claims category a claim belongs to.
 *  Paid (ERA) covers both paid and partial (money posted via ERA). */
const GW_CLAIM_CATEGORIES = [
  ['all', 'All Claims'],
  ['draft', 'Drafts & Scrubbing'],
  ['ready', 'Ready for Stedi'],
  ['submitted', 'Submitted'],
  ['paid', 'Paid (ERA)'],
  ['denied', 'Denied (Action Needed)'],
];
function gwClaimCategory(c) {
  if (!c) return 'all';
  if (c.status === 'paid' || c.status === 'partial') return 'paid';
  if (c.status === 'draft') return 'draft';
  if (c.status === 'ready') return 'ready';
  if (c.status === 'submitted') return 'submitted';
  if (c.status === 'denied') return 'denied';
  return 'all';
}
/** Pure: live counters for the six category tabs, from the real list. */
function gwClaimCounts(claims) {
  const counts = { all: 0, draft: 0, ready: 0, submitted: 0, paid: 0, denied: 0 };
  for (const c of (claims || [])) {
    counts.all += 1;
    const k = gwClaimCategory(c);
    if (counts[k] !== undefined) counts[k] += 1;
  }
  return counts;
}

/** Pure: the header status pill for a clinic row (+ live Stedi status
 *  when the clinic has no pass state to show). Returns null when
 *  there is nothing honest to show. */
function gwStatusPillForClinic(c, stedi, nowMs) {
  const now = nowMs || Date.now();
  if (c) {
    if ((c.subscription_status === 'active' || c.access_status === 'paid') && c.live_stedi_unlocked) {
      return { text: 'Live — Stedi unlocked', cls: 'ok' };
    }
    const expires = c.test_pass_expires_at ? new Date(c.test_pass_expires_at).getTime() : NaN;
    if (c.access_status === 'test_pass' && Number.isFinite(expires) && expires > now) {
      const totalMinutes = Math.max(0, Math.floor((expires - now) / 60000));
      const h = Math.floor(totalMinutes / 60);
      const m = totalMinutes % 60;
      const remaining = h > 0 ? `${h}h ${m}m left` : `${m}m left`;
      return { text: `Test Pass: ${remaining}`, cls: (expires - now) < 6 * 3600000 ? 'bad' : 'ok' };
    }
    if (Number.isFinite(expires) && ['expired', 'locked', 'test_pass'].includes(c.access_status)) {
      return { text: 'Test Pass Expired', cls: 'bad' };
    }
  }
  if (stedi && typeof stedi.connected === 'boolean') {
    return stedi.connected
      ? { text: `Stedi: Connected (${stedi.sandbox ? 'Sandbox' : 'Live'})`, cls: 'ok' }
      : { text: 'Stedi: Not connected', cls: '' };
  }
  return null;
}

/** Header data (wallet + Stedi + alerts), cached 60s so a tab switch
 *  never re-fetches it. Every value is painted from the last good
 *  read; a failed read leaves the previous value, never a fake one. */
function gwHeaderState() {
  state.gwHeader = state.gwHeader || { fetchedAt: 0, wallet: null, stedi: null, alerts: null };
  return state.gwHeader;
}
function gwPaintHeader() {
  const h = gwHeaderState();
  const pill = document.getElementById('gwStatusPill');
  if (pill) {
    const p = gwStatusPillForClinic(clinic(), h.stedi);
    if (!p) { pill.hidden = true; pill.textContent = ''; pill.className = 'pill'; }
    else { pill.hidden = false; pill.textContent = p.text; pill.className = `pill ${p.cls}`; }
  }
  const chip = document.getElementById('gwWalletChip');
  if (chip) {
    const w = h.wallet;
    chip.textContent = (w && typeof w.balanceCents === 'number')
      ? `Wallet: $${(w.balanceCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : 'Wallet: —';
  }
  const badge = document.getElementById('gwBellCount');
  if (badge) {
    const items = gwBellItems();
    if (!items || items.length === 0) { badge.classList.add('hidden'); badge.textContent = '0'; }
    else { badge.classList.remove('hidden'); badge.textContent = String(items.length); }
  }
}
async function refreshGwHeader(force) {
  gwPaintHeader();
  const h = gwHeaderState();
  if (!force && Date.now() - (h.fetchedAt || 0) < 60000) return;
  try {
    const [w, s, a] = await Promise.all([
      get(`/api/clinics/${cid()}/wallet`).catch(() => null),
      get(`/api/clinics/${cid()}/stedi/status`).catch(() => null),
      get(`/api/clinics/${cid()}/alerts`).catch(() => null),
    ]);
    h.wallet = w && w.wallet ? w.wallet : null;
    h.stedi = s && typeof s.connected === 'boolean' ? s : null;
    h.alerts = a && a.alerts ? a.alerts : null;
    h.fetchedAt = Date.now();
  } catch { /* header keeps its last good values */ }
  gwPaintHeader();
}

/** Bell feed — the SAME items as the dashboard "Needs attention"
 *  feed (auth expiries + 80%/90% usage + appeal deadlines). No
 *  invented notifications: an empty feed says so honestly. */
function gwBellItems() {
  const a = gwHeaderState().alerts;
  if (!a) return null;
  const items = [];
  for (const x of (a.authExpiries || [])) {
    items.push({ level: 'warn', text: `Authorization ${x.auth_number} (${x.patient_initials}) ends in ${x.days_left} days — ${x.units_remaining} units left.`, sub: 'Authorizations', tab: 'authorizations' });
  }
  for (const u of (a.authUsage || [])) {
    items.push({ level: u.level === 'urgent' ? 'bad' : 'warn', text: u.message, sub: 'Authorization usage', tab: 'authorizations' });
  }
  for (const d of (a.appealDeadlines || [])) {
    items.push({ level: 'warn', text: `Denial on claim #${d.claim_id} — appeal deadline in ${d.days_left} days.`, sub: 'Denials', tab: 'denials' });
  }
  return items;
}
async function gwToggleBell() {
  const panel = document.getElementById('gwBellPanel');
  if (!panel) return;
  const open = panel.classList.contains('hidden');
  gwClosePops();
  if (!open) return;
  await refreshGwHeader(true);
  const items = gwBellItems();
  panel.innerHTML = items === null
    ? '<div class="gw-pop-empty">Alerts are unavailable right now — try the Dashboard instead.</div>'
    : items.length === 0
      ? '<div class="gw-pop-head">Needs attention</div><div class="gw-pop-empty">Nothing needs attention right now. Authorizations ending within 30 days, appeal deadlines within 14 days, and 80%/90% authorization usage appear here.</div>'
      : `<div class="gw-pop-head">Needs attention (${items.length})</div>` + items.map((it) => `<button type="button" class="gw-alert ${it.level}" data-action="goto-tab" data-tab="${it.tab}"><span class="gw-alert-dot" aria-hidden="true"></span><span>${esc(it.text)}<small>${esc(it.sub)} — open ${esc(it.tab)}</small></span></button>`).join('');
  panel.classList.remove('hidden');
}
function gwToggleLauncher() {
  const panel = document.getElementById('gwLauncherPanel');
  if (!panel) return;
  const open = panel.classList.contains('hidden');
  gwClosePops();
  if (open) panel.classList.remove('hidden');
}
function gwClosePops() {
  for (const id of ['gwBellPanel', 'gwLauncherPanel']) {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
  }
}

/* ---------- Global search (client-side index over already-real data) ---------- */
/** Lazily built on first focus: patients + claims + the CPT reference.
 *  The index is per clinic (rebuilt when the clinic changes — a tab
 *  switch clears it, like the rest of the cache). */
async function buildGwSearchIndex() {
  if (state.gwSearchIndex) return state.gwSearchIndex;
  if (state.gwSearchBuilding) return state.gwSearchBuilding;
  state.gwSearchBuilding = (async () => {
    const [p, c, ref] = await Promise.all([
      get(`/api/clinics/${cid()}/patients`).catch(() => null),
      get(`/api/clinics/${cid()}/claims`).catch(() => null),
      get('/api/reference/cpt').catch(() => null),
    ]);
    state.gwSearchIndex = {
      patients: (p && Array.isArray(p.patients)) ? p.patients : [],
      claims: (c && Array.isArray(c.claims)) ? c.claims : [],
      codes: (ref && Array.isArray(ref.codes)) ? ref.codes : [],
      failed: !p && !c && !ref,
    };
    state.gwSearchBuilding = null;
    return state.gwSearchIndex;
  })();
  return state.gwSearchBuilding;
}
function gwRunSearch(q) {
  const box = document.getElementById('gwSearchResults');
  if (!box) return;
  const input = document.getElementById('gwSearch');
  const query = String(q === undefined ? (input && typeof input.value === 'string' ? input.value : '') : q).trim().toLowerCase();
  const filter = state.gwSearchFilter || 'all';
  const idx = state.gwSearchIndex;
  if (!idx) {
    if (query || filter !== 'all') {
      box.innerHTML = '<div class="gw-res-empty">Loading search…</div>';
      box.classList.remove('hidden');
      buildGwSearchIndex().then(() => gwRunSearch(query)).catch(() => {});
    } else { box.classList.add('hidden'); box.innerHTML = ''; }
    return;
  }
  if (idx.failed) {
    box.innerHTML = '<div class="gw-res-empty">Search is unavailable right now — check your connection and try again.</div>';
    box.classList.remove('hidden');
    return;
  }
  const out = [];
  const push = (r) => { if (out.length < 8) out.push(r); };
  if (filter === 'all' || filter === 'patients') {
    for (const p of idx.patients) {
      const hay = `${p.initials || ''} ${p.payer || ''} ${p.id}`.toLowerCase();
      if (!query || hay.includes(query)) push({ kind: 'patient', title: `Patient ${p.initials || `#${p.id}`}`, sub: [p.payer ? `Payer: ${p.payer}` : '', `Patient #${p.id}`].filter(Boolean).join(' · '), id: p.id });
      if (out.length >= 8) break;
    }
  }
  if ((filter === 'all' || filter === 'denied') && out.length < 8) {
    for (const cl of idx.claims) {
      if (filter === 'denied' && cl.status !== 'denied') continue;
      const hay = `#${cl.id} ${cl.cpt_code || ''} ${cl.patient_initials || ''} ${cl.status || ''}`.toLowerCase();
      if (!query || hay.includes(query)) push({ kind: 'claim', title: `Claim #${cl.id} — ${cl.cpt_code || ''}`, sub: `${cl.patient_initials || ''} · ${cl.date_of_service || ''} · ${cl.status || ''}`, id: cl.id, status: cl.status });
      if (out.length >= 8) break;
    }
  }
  if ((filter === 'all' || filter === 'cpt') && out.length < 8) {
    for (const code of idx.codes) {
      const hay = `${code.code || ''} ${code.description || ''} ${code.category || ''}`.toLowerCase();
      if (!query || hay.includes(query)) push({ kind: 'cpt', title: `CPT ${code.code} — ${code.description || ''}`, sub: `${code.billable_by ? `Bills: ${code.billable_by}` : ''}${code.requires_supervision ? ' · BCBA supervision' : ''}`, id: code.code });
      if (out.length >= 8) break;
    }
  }
  state.gwSearchResults = out;
  if (!out.length) {
    box.innerHTML = `<div class="gw-res-empty">No matches for “${esc(query || filter)}” — try a patient’s initials, a claim number, or a CPT code.</div>`;
  } else {
    box.innerHTML = out.map((r, i) => `<button type="button" role="option" data-gw-res="${i}"><span>${esc(r.title)}</span><span class="gw-res-sub">${esc(r.sub)}</span></button>`).join('');
  }
  box.classList.remove('hidden');
}
function gwSearchPick(i) {
  const r = (state.gwSearchResults || [])[i];
  const box = document.getElementById('gwSearchResults');
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
  if (!r) return;
  if (r.kind === 'patient') {
    state.tab = 'patients'; state.cache = {}; renderTab();
  } else if (r.kind === 'claim') {
    state.claimsCategory = gwClaimCategory({ status: r.status });
    state.tab = 'claims'; state.cache = {}; renderTab();
  } else if (r.kind === 'cpt') {
    gwOpenPanel('cpt', r.id);
  }
}

/* ---------- Right-side quick-tool dock + slide-over panels ---------- */
function gwOpenPanel(tool, arg) {
  // The AI tool reuses the existing agent float panel — it must never
  // build a second agent or a second chat path (Pass 23 guardrail).
  if (tool === 'ai') { gwOpenAgentPanel(); return; }
  const over = document.getElementById('gwSlideOver');
  const title = document.getElementById('gwSlideTitle');
  const body = document.getElementById('gwSlideBody');
  if (!over || !title || !body) return;
  const dockBtns = document.querySelectorAll ? document.querySelectorAll('#gwDock button') : [];
  dockBtns.forEach((b) => b.classList.toggle('active', b.dataset && b.dataset.gwTool === tool));
  if (tool === 'calculator') {
    title.textContent = '15-Minute Unit Calculator';
    body.innerHTML = gwCalculatorHtml();
  } else if (tool === 'cpt') {
    title.textContent = 'ABA CPT & Modifier Cheat Sheet';
    body.innerHTML = '<p>Loading the CPT reference…</p>';
    gwLoadCptSheet(arg);
  } else if (tool === 'support') {
    title.textContent = 'Human Support — Request a Callback';
    body.innerHTML = gwSupportFormHtml();
  } else {
    return;
  }
  over.classList.remove('hidden');
}
function gwClosePanel() {
  const over = document.getElementById('gwSlideOver');
  if (over) over.classList.add('hidden');
  const dockBtns = document.querySelectorAll ? document.querySelectorAll('#gwDock button') : [];
  dockBtns.forEach((b) => b.classList.remove('active'));
}
function gwOpenAgentPanel() {
  const panel = document.getElementById('agentFloat');
  const fab = document.getElementById('agentFab');
  if (!panel || !fab) return;
  gwClosePanel();
  // The float panel only opens on a real click (Pass 23: never
  // auto-opens). If it is already open, leave it exactly as it is.
  if (panel.classList.contains('hidden')) fab.click();
}
function gwCalculatorHtml() {
  return `<p>Start and end time in — billable 15-minute units out. The same conservative rule as the Timesheet Converter: 1 unit = 15 minutes, and a partial block is never rounded up.</p>
  <label>Start time<input id="gwCalcStart" type="time" value="09:00"></label>
  <label>End time<input id="gwCalcEnd" type="time" value="10:00"></label>
  <label>CPT code<select id="gwCalcCpt">${CPTS.map((c) => `<option ${c === '97153' ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
  <div class="btnrow"><button class="btn" type="button" data-action="gw-calc">Calculate units</button></div>
  <div id="gwCalcResult"></div>
  <p class="muted">This calculator only does the maths. To turn a real session into a claim, use the Timesheet Converter tab.</p>
  <div class="btnrow"><button class="btn ghost small" type="button" data-action="goto-tab" data-tab="timesheet">Open Timesheet Converter</button></div>`;
}
async function gwLoadCptSheet(highlight) {
  const body = document.getElementById('gwSlideBody');
  try {
    const r = await get('/api/reference/cpt');
    const codes = Array.isArray(r.codes) ? r.codes : [];
    const mods = Array.isArray(r.modifiers) ? r.modifiers : [];
    if (!body) return;
    if (!codes.length) {
      body.innerHTML = '<p>The CPT reference is unavailable right now — try the Sessions tab instead.</p>';
      return;
    }
    body.innerHTML = `<p>Live from the clinic's CPT reference — the same rules the scrubber enforces.${highlight ? ` Showing <strong>${esc(highlight)}</strong>.` : ''}</p>
    <table><thead><tr><th>Code</th><th>What it is</th><th>Who can bill</th><th>Supervision</th></tr></thead><tbody>
    ${codes.map((c) => `<tr ${highlight === c.code ? 'style="background:var(--primary-50)"' : ''}><td><strong>${esc(c.code)}</strong></td><td>${esc(c.description || '')}</td><td>${esc(c.billable_by || '')}</td><td>${c.requires_supervision ? `BCBA supervision${c.supervision_note ? ` — ${esc(c.supervision_note)}` : ''}` : '—'}</td></tr>`).join('')}</tbody></table>
    ${mods.length ? `<h3 style="margin-top:16px">Modifiers</h3><table><thead><tr><th>Modifier</th><th>Meaning</th></tr></thead><tbody>${mods.map((m) => `<tr><td><strong>${esc(m.code)}</strong></td><td>${esc(m.description || '')}</td></tr>`).join('')}</tbody></table>` : ''}
    <p class="muted">97155 and 97158 are BCBA-only; 97153/97154 need BCBA supervision (5% standard). RBT → HN, BCBA → HO, Medicaid → U7.</p>`;
  } catch (err) {
    if (body) body.innerHTML = `<p>Could not load the CPT reference — ${esc(err.message)}</p>`;
  }
}
function gwSupportFormHtml() {
  return `<p>Talk to a human — this opens a priority support ticket with the Zenvy team. A real person replies; the AI assistant never handles tickets.</p>
  <p class="muted" style="background:var(--amber-bg);border:1px solid var(--amber-line);border-radius:8px;padding:8px 10px">Never share patient names, Social Security numbers, or dates of birth here.</p>
  <form data-form="gw-support">
    <label>Your name<input name="name" required autocomplete="name"></label>
    <label>Contact email<input name="email" type="email" required autocomplete="email"></label>
    <label>What do you need?<textarea name="summary" rows="4" required placeholder="e.g. I need a callback about a denied claim — no patient details, please."></textarea></label>
    <div class="btnrow"><button class="btn" type="submit">Send ticket</button></div>
  </form>
  <div id="gwSupportResult"></div>`;
}

/** Gmail-style "+ New Claim": opens the EXISTING claim-creation form
 *  on the Claims tab — no new flow, no new endpoint. */
function gwOpenNewClaim() {
  state.gwFocusNewClaim = true;
  state.tab = 'claims';
  state.cache = {};
  renderTab();
}

/* ---------- Compliance & ERA Vault (Drive-style folders) ---------- */
/** One folder card: real items with 1-click actions, or an honest
 *  empty state. `items` is null when its read failed. */
function gwVaultFolderHtml(folder, items, emptyHtml) {
  const count = items === null ? '?' : String(items.length);
  return `<div class="vault-folder">
    <div class="vault-folder-head">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
      <h3>${esc(folder.name)}</h3><span class="count">${count}</span>
    </div>
    <p>${esc(folder.blurb)}</p>
    ${items === null
      ? `<div class="vault-empty">Could not load this folder right now — try again in a moment.</div>`
      : items.length === 0
        ? `<div class="vault-empty">${emptyHtml}</div>`
        : items.map((it) => `<div class="vault-item"><div class="vi-main">${it.main}<span class="vi-sub">${it.sub}</span></div>${it.action || ''}</div>`).join('')}
  </div>`;
}
async function renderVault() {
  const [baa, eraR, appealsR, subR] = await Promise.all([
    get(`/api/clinics/${cid()}/baa`).catch(() => null),
    get(`/api/clinics/${cid()}/era`).catch(() => null),
    get(`/api/clinics/${cid()}/appeals`).catch(() => null),
    get(`/api/clinics/${cid()}/subscription`).catch(() => null),
  ]);
  const baaItems = baa === null ? null
    : (baa.signed && baa.signature
      ? [{
        main: `<strong>HIPAA BAA &amp; Terms — signed</strong>`,
        sub: `Signed by ${esc(baa.signature.signedByName || '—')}${baa.signature.signedByTitle ? ` (${esc(baa.signature.signedByTitle)})` : ''} · ${baa.signature.signedAt ? String(baa.signature.signedAt).slice(0, 10) : ''} · Terms ${esc(baa.termsVersion || 'v1')}`,
        action: baa.pdfUrl ? `<a class="btn small" href="${esc(baa.pdfUrl)}" target="_blank" rel="noopener">Download BAA PDF</a>` : '',
      }]
      : []);
  const era = eraR && Array.isArray(eraR.era) ? eraR.era : null;
  const eraItems = era === null ? null : era.slice(0, 10).map((e) => ({
    main: `<strong>${esc(e.payer_claim_number || 'ERA line')}</strong> · ${esc(e.patient_initials || '')} · ${esc(e.date_of_service || '')}`,
    sub: `${e.status ? `${esc(e.status)} · ` : ''}Paid ${money(e.paid_amount || 0)}`,
    action: `<button class="btn ghost small" type="button" data-action="goto-tab" data-tab="era">View in ERA</button>`,
  }));
  const drafts = appealsR && Array.isArray(appealsR.drafts) ? appealsR.drafts : null;
  const draftItems = drafts === null ? null : drafts.slice(0, 10).map((d) => ({
    main: `<strong>Appeal draft #${d.id}</strong> · Claim #${d.claim_id} · ${esc(d.template || '')}`,
    sub: `${esc(d.status || 'draft')} · ${d.created_at ? String(d.created_at).slice(0, 10) : ''}`,
    action: `<a class="btn ghost small" href="/api/clinics/${cid()}/appeal-drafts/${d.id}/download">Download</a>`,
  }));
  const sub = subR || null;
  // A payload with none of the real subscription fields (e.g. a bare
  // {ok:true} from a test stub, or status 'none' for a clinic that
  // never subscribed) is not a subscription — show the honest empty
  // state, never a "$0.00" line.
  const subHasData = !!(sub && (sub.planName || sub.priceMonthly || (sub.status && sub.status !== 'none')));
  const subItems = sub === null ? null : !subHasData ? [] : [{
    main: `<strong>${esc(sub.planName || 'Subscription')}</strong> — ${money(sub.priceMonthly || 0)}/month`,
    sub: `${sub.status ? `Status: ${esc(sub.status)} · ` : ''}${sub.nextBillingDate ? `Next billing date: ${esc(sub.nextBillingDate)}` : 'No next billing date yet'}${sub.paymentMethodLast4 ? ` · Card ending ${esc(sub.paymentMethodLast4)}` : ' · No card on file'}`,
    action: (sub.manageBilling && sub.manageBilling.configured) ? `<button class="btn small" type="button" data-action="manage-billing">Manage billing</button>` : '',
  }];
  const eraMore = era && era.length > 10 ? `<p class="muted">Showing 10 of ${era.length} ERA lines — see the ERA tab for the rest.</p>` : '';
  const draftMore = drafts && drafts.length > 10 ? `<p class="muted">Showing 10 of ${drafts.length} appeal drafts — see the Appeals tab for the rest.</p>` : '';
  return `
  <div class="card">
    <h2>Compliance &amp; ERA Vault</h2>
    <p>Your clinic's signed agreements, ERA remittances, appeal letters and billing — in one place, like Drive folders. Every item here is a real record; where nothing exists yet, the folder says so instead of showing a made-up document.</p>
    <div class="vault-grid">
      ${gwVaultFolderHtml(
        { name: 'Signed HIPAA BAA', blurb: 'The signed Business Associate Agreement for this clinic. Real patient data stays blocked until it is signed.' },
        baaItems,
        `No signed BAA yet — sign it from the Subscribe tab. <button class="btn ghost small" type="button" data-action="goto-tab" data-tab="subscribe">Go to Subscribe</button>`)}
      ${gwVaultFolderHtml(
        { name: 'Stedi ERA Remittances', blurb: 'Posted ERA payment lines. ERA lines are records, not files — open them in the ERA tab; there is no PDF to download.' },
        eraItems,
        `No ERA remittances posted yet — import an ERA file from the ERA tab. <button class="btn ghost small" type="button" data-action="goto-tab" data-tab="era">Go to ERA</button>`)}
      ${gwVaultFolderHtml(
        { name: 'Denial Appeal Letters', blurb: 'Appeal letters generated from denials. Each draft downloads as the real letter text.' },
        draftItems,
        `No appeal letters yet — a denied claim gets a 1-click appeal PDF from the Claims tab. <button class="btn ghost small" type="button" data-action="goto-tab" data-tab="claims">Go to Claims</button>`)}
      ${gwVaultFolderHtml(
        { name: 'Monthly Invoices', blurb: 'Your subscription and billing. Invoices themselves live in the billing portal — open Manage billing to see them. No invoice is shown here until one is reported.' },
        subItems,
        `No active subscription yet — invoices will appear here once billing starts. <button class="btn ghost small" type="button" data-action="goto-tab" data-tab="subscribe">Go to Subscribe</button>`)}
    </div>
    ${eraMore}${draftMore}
  </div>`;
}

/** Wire the shell once per sign-in (showApp runs once): hamburger,
 *  wallet chip, bell, launcher, "+ New Claim", dock, slide-over
 *  close, search input + chips + results, outside-click + Escape. */
let gwShellWired = false;
function gwInitShell() {
  if (gwShellWired) return;
  gwShellWired = true;
  const ham = document.getElementById('gwHamburger');
  if (ham) ham.addEventListener('click', () => document.getElementById('appView').classList.toggle('gw-rail-hidden'));
  const wallet = document.getElementById('gwWalletChip');
  if (wallet) wallet.addEventListener('click', () => { state.tab = 'subscribe'; state.cache = {}; renderTab(); });
  const bell = document.getElementById('gwBell');
  if (bell) bell.addEventListener('click', () => { gwToggleBell(); });
  const launcher = document.getElementById('gwLauncher');
  if (launcher) launcher.addEventListener('click', () => { gwToggleLauncher(); });
  const newClaim = document.getElementById('gwNewClaim');
  if (newClaim) newClaim.addEventListener('click', gwOpenNewClaim);
  const dock = document.getElementById('gwDock');
  if (dock) dock.addEventListener('click', (e) => {
    const b = e.target.closest ? e.target.closest('[data-gw-tool]') : null;
    if (b) gwOpenPanel(b.dataset.gwTool);
  });
  const close = document.getElementById('gwSlideClose');
  if (close) close.addEventListener('click', gwClosePanel);
  const search = document.getElementById('gwSearch');
  if (search) {
    search.addEventListener('focus', () => { buildGwSearchIndex().then(() => gwRunSearch(search.value)).catch(() => {}); gwRunSearch(search.value); });
    search.addEventListener('input', () => gwRunSearch(search.value));
    search.addEventListener('keydown', (e) => { if (e.key === 'Escape') { search.value = ''; gwRunSearch(''); search.blur(); } });
  }
  const chips = document.querySelectorAll ? document.querySelectorAll('.gw-search-chips [data-gw-filter]') : [];
  chips.forEach((chip) => {
    chip.addEventListener('click', () => {
      chips.forEach((c) => c.classList.toggle('active', c === chip));
      const f = chip.dataset.gwFilter;
      state.gwSearchFilter = f;
      const s = document.getElementById('gwSearch');
      if (f === 'cpt' && s) s.value = '97153';
      if (s) gwRunSearch(s.value);
    });
  });
  const results = document.getElementById('gwSearchResults');
  if (results) results.addEventListener('click', (e) => {
    const b = e.target.closest ? e.target.closest('[data-gw-res]') : null;
    if (b) gwSearchPick(Number(b.dataset.gwRes));
  });
  // Outside click closes the header pops + search results (but never
  // the pop that was just clicked — its own toggle owns that click).
  document.addEventListener('click', (e) => {
    if (!e.target.closest) return;
    if (e.target.closest('.gw-pop-wrap') || e.target.closest('.gw-search-wrap') || e.target.closest('#gwSlideOver') || e.target.closest('#gwDock')) return;
    gwClosePops();
    const box = document.getElementById('gwSearchResults');
    if (box) box.classList.add('hidden');
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { gwClosePanel(); gwClosePops(); } });
}

/* Pass 22 — Go-Live checklist modal (opened from the Test Pass
 * banner). A plain fixed overlay + centred card; the overlay click
 * closes it only when the dimmed area itself is clicked (the card
 * stops it), and the ✕ button closes it. The checklist state comes
 * from POST /go-live-check; each item is an EXISTING flow, only
 * surfaced here — the BAA signs inline (the existing /baa-sign
 * endpoint), the plan/card lives on the Subscribe tab, the wallet
 * top-up calls the existing /wallet/topup endpoint. */
function openModal(html) {
  const root = document.getElementById('modalRoot');
  if (!root) return;
  root.innerHTML = `<div class="modal-overlay" id="modalOverlay"><div class="modal-card">${html}</div></div>`;
  const overlay = document.getElementById('modalOverlay');
  if (overlay) overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });
}
function closeModal() {
  const root = document.getElementById('modalRoot');
  if (root) root.innerHTML = '';
}
/** Pure: the checklist modal body for a go-live-check response. */
function goLiveChecklistHtml(v) {
  const c = (v && v.checklist) || {};
  const baa = c.baa || {};
  const plan = c.plan || {};
  const wallet = c.wallet || {};
  if (v && v.liveStediUnlocked) {
    return `
    <button class="btn ghost small modal-close" type="button" data-action="modal-close" aria-label="Close">✕</button>
    <h2>Go Live &amp; Submit Real Claims</h2>
    <p><span class="pill ok">Live</span> <strong>Live — real claim submissions unlocked.</strong></p>
    <p>Your NPI is verified, your subscription is paid, your wallet is topped up, and your BAA is signed. Submit claims to Stedi for real — the sandbox stays available for practice.</p>
    <div class="btnrow"><button class="btn" type="button" data-action="modal-close">Done</button></div>`;
  }
  return `
  <button class="btn ghost small modal-close" type="button" data-action="modal-close" aria-label="Close">✕</button>
  <h2>Go Live &amp; Submit Real Claims</h2>
  <p>Three steps, then live Stedi billing unlocks — real claims to real payers. Your test pass keeps running until then.</p>
  <div class="card">
    <h3>1. Digital HIPAA BAA &amp; Terms Acceptance ${baa.done ? '<span class="pill ok">Done</span>' : '<span class="pill warn">Pending</span>'}</h3>
    <p class="muted">${esc(baa.detail || '')}</p>
    ${baa.done ? '' : `
    <p class="muted">The clinic is solely legally responsible for the accuracy of its medical claims; consumed claim credits are non-refundable.</p>
    <div class="btnrow">
      <label>Your name <input id="goLiveBaaName" type="text" autocomplete="name" placeholder="Full name"></label>
      <label>Title <input id="goLiveBaaTitle" type="text" placeholder="Owner / Administrator"></label>
    </div>
    <div class="btnrow">
      <label>Your email <input id="goLiveBaaEmail" type="email" autocomplete="email" placeholder="you@yourclinic.com"></label>
      <label>Type your name as your signature <input id="goLiveBaaSignature" type="text" placeholder="Type your full name"></label>
    </div>
    <div class="btnrow"><button class="btn" type="button" data-action="go-live-baa-sign">Sign HIPAA BAA &amp; Terms</button></div>`}
  </div>
  <div class="card">
    <h3>2. Monthly Plan + Clinic Credit Card Attachment ${plan.done ? '<span class="pill ok">Done</span>' : '<span class="pill warn">Pending</span>'}</h3>
    <p class="muted">${esc(plan.detail || '')}</p>
    ${plan.done ? '' : `<div class="btnrow"><button class="btn" type="button" data-action="go-live-plan">Choose plan &amp; attach card</button></div>`}
  </div>
  <div class="card">
    <h3>3. Prepaid Claim Wallet Initial Top-Up ${wallet.done ? '<span class="pill ok">Done</span>' : '<span class="pill warn">Pending</span>'}</h3>
    <p class="muted">${esc(wallet.detail || '')}</p>
    ${wallet.done ? '' : `
    <p class="muted">ACH Bank Transfer has no extra fee (recommended). A card adds a 6.2% convenience fee.</p>
    <div class="btnrow">
      <button class="btn" type="button" data-action="go-live-topup" data-amount="5000">Top Up $50</button>
      <button class="btn" type="button" data-action="go-live-topup" data-amount="10000">Top Up $100</button>
    </div>`}
  </div>
  <p class="muted">Live Stedi unlocks the moment all three are done — this checklist re-checks automatically after each step.</p>`;
}
/** Re-fetch the checklist and re-open the modal with fresh state. */
async function refreshGoLiveModal() {
  const r = await post(`/api/clinics/${cid()}/go-live-check`, {});
  openModal(goLiveChecklistHtml(r));
  refreshTestPassBanner();
}

/* Pass 13.3: load only the cache lists a tab actually needs.
 * loadCache() with no args keeps the old behaviour (all three lists,
 * 3 parallel calls). Tabs that only need one list pass it —
 * e.g. loadCache(['claims']) for Denials — so a tab never fires 3
 * parallel calls for lists it never reads. Only MISSING lists are
 * fetched; already-cached lists are never re-fetched, and the cache
 * is merged, never replaced, so a later tab can still fill the rest. */
const CACHE_ENDPOINTS = { patients: 'patients', auths: 'authorizations', claims: 'claims' };
async function loadCache(only) {
  const want = only || ['patients', 'auths', 'claims'];
  const missing = want.filter((k) => !state.cache[k]);
  if (missing.length === 0) return state.cache;
  const fetched = await Promise.all(missing.map(async (k) => {
    const r = await get(`/api/clinics/${cid()}/${CACHE_ENDPOINTS[k]}`);
    return [k, r[CACHE_ENDPOINTS[k]]];
  }));
  for (const [k, v] of fetched) state.cache[k] = v;
  return state.cache;
}

function patientOptions(selected) {
  const list = (state.cache.patients || []);
  return list.map((p) => `<option value="${p.id}" ${p.id === selected ? 'selected' : ''}>${esc(p.initials)}${p.payer ? ' · ' + esc(p.payer) : ''}</option>`).join('');
}
function claimOptions(selected) {
  const list = (state.cache.claims || []);
  return list.map((c) => `<option value="${c.id}" ${c.id === selected ? 'selected' : ''}>#${c.id} · ${esc(c.cpt_code)} · ${esc(c.date_of_service)} · ${money(c.billed_amount)} · ${esc(c.status)}</option>`).join('');
}

// --------------------------------------------------------------- dashboard

async function renderDashboard() {
  // Pass 13.3: ONE call. The dashboard used to fire 5 parallel calls
  // (dashboard + alerts + credentials/expiring + analytics/revenue +
  // recent-activity) — 5 serverless invocations, each holding a pooler
  // client. GET /dashboard now returns all five sections in one
  // response. Each section is read defensively: a missing section
  // renders without it (empty alerts, "unavailable" chart/activity,
  // no credential warnings) — never a crash.
  const dash = await get(`/api/clinics/${cid()}/dashboard`);
  const d = dash.dashboard;
  const alerts = dash.alerts || { authExpiries: [], appealDeadlines: [], authUsage: [] };
  const creds = dash.credentialsExpiring || null;
  const revenue = dash.revenue ? { revenue: dash.revenue } : null;
  const aging = dash.aging || null;
  const activity = dash.activity ? { activity: dash.activity } : null;
  const c = clinic();
  const b = state.branding;
  const steps = [
    { label: 'Sign the BAA — real patient data stays blocked until then', done: !!c.baa_signed, sub: c.baa_signed ? 'Signed' : 'Not signed yet' },
    { label: 'Add your first patient (initials only)', done: d.activePatients > 0, sub: `${d.activePatients} patient${d.activePatients === 1 ? '' : 's'}` },
    { label: 'Add an authorization with its units', done: d.totalAuths > 0, sub: `${d.totalAuths} authorization${d.totalAuths === 1 ? '' : 's'}` },
    { label: 'Create your first claim — the scrubber checks it before submit', done: d.totalClaims > 0, sub: `${d.totalClaims} claim${d.totalClaims === 1 ? '' : 's'}` },
    { label: 'See money recovered on this dashboard', done: d.recoveredThisMonth > 0, sub: d.recoveredThisMonth > 0 ? money(d.recoveredThisMonth) : 'No payments yet' },
  ];
  const doneCount = steps.filter((s) => s.done).length;
  const initial = (c.name || '?').trim().charAt(0).toUpperCase();
  // Location comes only from the clinic's saved city/state (Settings) —
  // never invented, never a placeholder. City-only or state-only shows
  // just that part; neither saved shows no location line at all.
  const location = [c.city, c.state].filter(Boolean).join(', ');
  // Cover overlay title: "Clinic name • City, State", name alone when
  // no location is saved. The BAA pill is the clinic's REAL BAA status
  // — never "Licensed" or "Active", which the app does not know.
  const coverTitle = location ? `${c.name} • ${location}` : c.name;
  const baaPill = c.baa_signed ? 'BAA signed' : 'BAA not signed';
  // Fallback band logo (Pass 14.1): with no cover photo the band
  // shows the Zenvy mark — the white variant in Night (the navy Z
  // is unreadable on the dark band), the navy logo in Day — centred
  // above the title strip, never under it.
  const coverLogoSrc = document.documentElement.dataset.theme === 'dark' ? '/logo-light.png' : '/logo.png';
  const chartHtml = revenueChartHtml(revenue);
  const activityHtml = recentActivityHtml(activity);
  return `
  <div class="dash-head">
    ${b && b.hasLogo
      ? `<img class="clinic-logo" src="${esc(b.logoDataUrl)}" alt="${esc(b.name)} logo">`
      : `<span class="clinic-logo fallback" aria-hidden="true">${esc(initial)}</span>`}
    <div class="dash-head-text">
      <div class="clinic-name">${esc(c.name)} ${c.is_demo ? '<span class="pill">SAMPLE DATA</span>' : ''}</div>
      ${location ? `<div class="clinic-location">${esc(location)}</div>` : ''}
      ${b && b.tagline ? `<div class="clinic-tag">${esc(b.tagline)}</div>` : ''}
      <div class="clinic-meta">BAA: ${c.baa_signed ? 'signed' : '<strong>not signed</strong>'} · Alerts: ${c.alerts_enabled ? 'on' : 'off'} · Authorizations expiring in 30 days: <strong>${d.authsExpiring30d}</strong> · Total claims: <strong>${d.totalClaims}</strong></div>
    </div>
  </div>
  ${b && b.hasCover
    ? `<div class="cover-banner"><img src="${esc(b.coverDataUrl)}" alt="Clinic cover photo"><div class="cover-overlay"><span class="cover-title">${esc(coverTitle)}</span><span class="pill cover-baa">${baaPill}</span></div></div>`
    : `<div class="cover-banner fallback"><img class="cover-logo" src="${coverLogoSrc}" alt="Zenvy Digitals logo"><div class="cover-overlay"><span class="cover-title">${esc(coverTitle)}</span><span class="pill cover-baa">${baaPill}</span></div>${isClinicOwner() ? `<button class="btn small ghost cover-add-btn" type="button" data-action="goto-appearance">Add a cover photo</button>` : ''}</div>`}
  <div class="statrow">
    <div class="stat hero"><span class="ic" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3 7l6 6 4-4 8 8"/><path d="M15 17h6v-6"/></svg></span><div class="l">Recovered this month</div><div class="n">${money(d.recoveredThisMonth)}</div><div class="s">${d.paidClaimsThisMonth} claim${d.paidClaimsThisMonth === 1 ? '' : 's'} paid</div></div>
    <div class="stat"><span class="ic" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg></span><div class="l">Open AR</div><div class="n">${money(d.openAr)}</div><div class="s">${d.openArClaims} claim${d.openArClaims === 1 ? '' : 's'} open</div></div>
    <div class="stat"><span class="ic" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4"/><path d="M9 12h6M9 16h6"/></svg></span><div class="l">Draft claims</div><div class="n">${money(d.draftBalance || 0)}</div><div class="s">${d.draftClaims || 0} draft${(d.draftClaims || 0) === 1 ? '' : 's'} ready</div></div>
    <div class="stat"><span class="ic" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 3l10 18H2z"/><path d="M12 10v5"/><circle cx="12" cy="18" r="0.5"/></svg></span><div class="l">Open denials</div><div class="n">${d.openDenials}</div><div class="s ${d.openDenials > 0 ? 'warn' : 'ok'}">${d.openDenials > 0 ? 'Needs review' : 'All clear'}</div></div>
    <div class="chart-card">
      <h3>Revenue (last 6 months)</h3>
      <div class="sub">Recovered amounts from paid claims — your clinic's own figures.</div>
      ${chartHtml}
    </div>
  </div>
  <div class="card">
    <h2>Aging A/R — open claims by age</h2>
    <p>Open AR (submitted, partial and denied claims) split by how old the claim is — your clinic's own figures. The oldest money is the closest to being written off.</p>
    ${typeof agingChartHtml === 'function' ? agingChartHtml(aging) : '<div class="chart-empty">Aging chart is unavailable right now.</div>'}
  </div>
  <div class="dash-grid-2">
    <div class="card">
      <div class="check-head"><h2>Quick-Start checklist</h2><span class="pill">${doneCount}/5 completed</span></div>
      <p>Five steps from an empty clinic to money recovered. ${d.hasSampleData ? 'Sample data is loaded — it is marked SAMPLE everywhere and never mixes with real patients.' : 'Not sure where to start? Load sample data below and click around first.'}</p>
      <ul class="checklist checklist-2col">
        ${steps.map((s) => `<li class="${s.done ? 'done' : 'todo'}"><span class="ck-title">${esc(s.label)}</span><span class="ck-sub">${esc(s.sub)}</span></li>`).join('')}
      </ul>
      ${isClinicOwner() ? `<div class="btnrow">
        ${d.hasSampleData
          ? `<button class="btn danger" data-action="demo-remove-own">Remove sample data</button>`
          : `<button class="btn ghost" data-action="demo-load-own">Load sample data</button>`}
        ${!c.baa_signed ? `<button class="btn ghost" data-action="goto-settings">Record the BAA in Settings</button>` : ''}
      </div>` : ''}
    </div>
    <div class="card">
      <h2>Recent activity</h2>
      ${activityHtml}
    </div>
  </div>
  <div class="card">
    <h2>Phone app &amp; alerts</h2>
    <div data-pwa-card></div>
  </div>
  <div class="card">
    <h2>Needs attention</h2>
    ${alerts.authExpiries.length === 0 && alerts.appealDeadlines.length === 0 && (alerts.authUsage || []).length === 0 && !(creds && (creds.summary.lapsed > 0 || creds.summary.within_30 > 0))
      ? '<p>Nothing expiring soon. Authorizations ending within 30 days and appeal deadlines within 14 days appear here.</p>'
      : `
      ${alerts.authExpiries.map((a) => `<div class="alert-item warn"><span class="alert-main">Authorization <strong>${esc(a.auth_number)}</strong> (${esc(a.patient_initials)})</span><span class="alert-tail">ends in <strong>${a.days_left} days</strong> — ${a.units_remaining} units left.</span></div>`).join('')}
      ${(alerts.authUsage || []).map((u) => `<div class="alert-item ${u.level === 'urgent' ? 'bad' : 'warn'}"><span class="alert-main">${esc(u.message)}</span></div>`).join('')}
      ${alerts.appealDeadlines.map((x) => `<div class="alert-item warn"><span class="alert-main">Denial on claim #${x.claim_id} —</span><span class="alert-tail">appeal deadline in <strong>${x.days_left} days</strong> (${esc(x.appeal_deadline)}).</span></div>`).join('')}
      ${creds && creds.summary.lapsed > 0 ? `<div class="alert-item bad"><strong>${creds.summary.lapsed} credential${creds.summary.lapsed === 1 ? '' : 's'} LAPSED</strong> — ${creds.bands.lapsed.map((x) => esc(x.name)).join(', ')}. Do not bill under a lapsed credential until it is renewed. See Credentialing.</div>` : ''}
      ${creds && creds.summary.within_30 > 0 ? `<div class="alert-item warn">${creds.summary.within_30} credential${creds.summary.within_30 === 1 ? '' : 's'} expiring within 30 days — ${creds.bands.within_30.map((x) => `${esc(x.name)} (${esc(x.expiry_date)})`).join(', ')}. See Credentialing.</div>` : ''}`}
  </div>`;
}

/** Short dollar figure for chart labels ($240, never $240.00). */
function moneyShort(n) {
  return '$' + Math.round(Number(n) || 0).toLocaleString('en-US');
}

/** Revenue chart (Pass 13, Google-styled in Pass 14.7): plain CSS bars
 *  from the clinic's own recovered amounts (GET /analytics/revenue).
 *  Google Analytics style — light gridlines, a Y-axis with value ticks,
 *  a value label over every bar (including $0 for empty months), and a
 *  dark hover tooltip ("Month: $value") on each bar. All-zero months
 *  render flat; an empty history says so honestly — never invented
 *  bars. Bar heights scale to the 96px bar zone (the chart is 134px:
 *  14px value label + 5px gap + 96px bars + 5px gap + 14px month
 *  label); the axis ticks and gridlines are laid out to that same
 *  geometry in style.css (.chart-wrap / .chart-axis / .chart). */
function revenueChartHtml(revenue) {
  if (!revenue || !revenue.revenue || !Array.isArray(revenue.revenue.months)) {
    return '<div class="chart-empty">Revenue chart is unavailable right now.</div>';
  }
  const months = revenue.revenue.months;
  if (!months.length || (revenue.revenue.total || 0) <= 0) {
    return '<div class="chart-empty">No payments yet — recovered amounts will appear here once claims are paid.</div>';
  }
  const max = Math.max(...months.map((m) => m.total), 0);
  // Y-axis ticks: max, 3/4, 1/2, 1/4, $0 — centred on the gridlines
  // (19/43/67/91/115px down the 134px chart; see style.css).
  const ticks = [max, max * 0.75, max * 0.5, max * 0.25, 0];
  const tops = [19, 43, 67, 91, 115];
  return `<div class="chart-wrap"><div class="chart-axis" aria-hidden="true">${ticks.map((t, i) => `<span style="top:${tops[i]}px">${moneyShort(t)}</span>`).join('')}</div><div class="chart">${months.map((m) => {
    const h = max > 0 ? Math.max(4, Math.round((m.total / max) * 96)) : 4;
    return `<div class="bar-col"><span class="bar-val">${moneyShort(m.total)}</span><div class="bar ${m.total === 0 ? 'zero' : ''}" style="height:${h}px"><span class="bar-tip">${esc(m.label)}: ${money(m.total)}</span></div><span class="bar-lab">${esc(m.label)}</span></div>`;
  }).join('')}</div></div>`;
}

/** Recent activity (Pass 13): plain sentences from the clinic's own
 *  audit_log (GET /recent-activity). Newest first, latest five. */
function recentActivityHtml(activity) {
  if (!activity || !Array.isArray(activity.activity)) {
    return '<p class="muted">Activity is unavailable right now.</p>';
  }
  if (activity.activity.length === 0) return '<p class="muted">No activity yet.</p>';
  return `<ul class="activity-list">${activity.activity.map((a) =>
    `<li><span class="dot"></span><span>${esc(a.text)}</span><span class="when">${esc(timeAgo(a.at))}</span></li>`).join('')}</ul>`;
}

/** Relative time for activity rows ("2h ago", "3d ago", else a date). */
function timeAgo(iso) {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/**
 * Friendly US date for billing screens ("November 30, 2026").
 * Parses YYYY-MM-DD by hand so no timezone shift moves the day —
 * new Date('2026-11-30') is UTC midnight and toLocaleDateString in a
 * US timezone would show November 29. Pass 16.
 */
function friendlyDate(iso) {
  if (!iso) return '';
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(iso);
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${months[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}

/**
 * Friendly plan name. The stored code ('platform-500') is internal and
 * must never be shown to a clinic (Pass 16). There is one plan.
 */
function planDisplayName(code) {
  return 'Zenvy Billing';
}

// --------------------------------------------------------------- patients

async function renderPatients() {
  const { patients } = await get(`/api/clinics/${cid()}/patients`);
  const editing = state.editPatientId ? patients.find((p) => p.id === state.editPatientId) : null;
  const dobVal = editing && editing.date_of_birth ? String(editing.date_of_birth).slice(0, 10) : '';
  return `
  <div class="card">
    <h2>Patients <span class="pill">demographics stay in this clinic — never shared</span></h2>
    <p>Real patients need the clinic's BAA signed first. ${clinic().baa_signed ? '' : '<strong>This clinic has not signed the BAA yet — patient entry is blocked.</strong>'}</p>
    <p class="muted">The payer requires each patient's full name, date of birth, gender and address to pay a claim — add them here and the 837P carries them to the payer. Lists still show initials only.</p>
    ${canWrite() ? `
    <form class="grid" data-form="add-patient">
      <label>Initials (e.g. A.B.)<input name="initials" required maxlength="10"></label>
      <label>Payer<input name="payer" placeholder="BCBS / Aetna / UHC"></label>
      <label>Member ID<input name="member_id"></label>
      <label>First name<input name="first_name" placeholder="Needed for claims"></label>
      <label>Last name<input name="last_name" placeholder="Needed for claims"></label>
      <label>Date of birth<input name="date_of_birth" type="date"></label>
      <label>Gender<select name="gender"><option value="">—</option><option value="M">Male</option><option value="F">Female</option><option value="U">Unknown</option></select></label>
      <label>Street address<input name="address_line1" placeholder="Needed for claims"></label>
      <label>City<input name="city"></label>
      <label>State<input name="state" maxlength="2"></label>
      <label>ZIP<input name="zip" inputmode="numeric"></label>
      <span></span>
      <button class="btn" type="submit">Add patient</button>
    </form>` : '<p>Viewer accounts are read-only.</p>'}
    ${editing && canWrite() ? `
    <form class="grid" data-form="edit-patient">
      <input type="hidden" name="patient_id" value="${editing.id}">
      <h3 style="grid-column: 1 / -1">Edit demographics — ${esc(editing.initials)} <span class="pill">the payer needs these to pay a claim</span></h3>
      <label>First name<input name="first_name" value="${esc(editing.first_name || '')}" placeholder="Needed for claims"></label>
      <label>Last name<input name="last_name" value="${esc(editing.last_name || '')}" placeholder="Needed for claims"></label>
      <label>Date of birth<input name="date_of_birth" type="date" value="${dobVal}"></label>
      <label>Gender<select name="gender"><option value="">—</option><option value="M" ${editing.gender === 'M' ? 'selected' : ''}>Male</option><option value="F" ${editing.gender === 'F' ? 'selected' : ''}>Female</option><option value="U" ${editing.gender === 'U' ? 'selected' : ''}>Unknown</option></select></label>
      <label>Street address<input name="address_line1" value="${esc(editing.address_line1 || '')}" placeholder="Needed for claims"></label>
      <label>City<input name="city" value="${esc(editing.city || '')}"></label>
      <label>State<input name="state" maxlength="2" value="${esc(editing.state || '')}"></label>
      <label>ZIP<input name="zip" inputmode="numeric" value="${esc(editing.zip || '')}"></label>
      <span></span>
      <button class="btn" type="submit">Save demographics</button>
      <button class="btn ghost" type="button" data-action="patient-edit-cancel">Cancel</button>
    </form>` : ''}
    <table><thead><tr><th>Initials</th><th>Payer</th><th>Member ID</th><th>Demographics</th><th>Status</th><th></th></tr></thead>
    <tbody>${patients.map((p) => `<tr>
      <td><strong>${esc(p.initials)}</strong>${p.is_demo ? ' <span class="pill">SAMPLE</span>' : ''}</td>
      <td>${esc(p.payer)}</td><td>${esc(p.member_id)}</td>
      <td>${(p.first_name && p.last_name && p.date_of_birth && p.gender && p.address_line1 && p.city && p.state && p.zip) ? '<span class="pill">Complete</span>' : '<span class="pill">Missing — claims will be refused</span>'}</td>
      <td>${pillFor(p.status)}</td>
      <td>${canWrite() ? `
        <button class="btn ghost small" data-action="edit-patient" data-id="${p.id}">Edit</button>
        <button class="btn ghost small" data-action="discharge-patient" data-id="${p.id}" ${p.status === 'discharged' ? 'disabled' : ''}>Discharge</button>
        <button class="btn danger small" data-action="delete-patient" data-id="${p.id}">Delete</button>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="6">No patients yet.</td></tr>'}</tbody></table>
  </div>`;
}

// -------------------------------------------------------------- referrals

async function renderReferrals() {
  const { referrals } = await get(`/api/clinics/${cid()}/referrals`);
  return `
  <div class="card">
    <h2>Referrals / Intake</h2>
    <p>New referrals come in here. Convert one into a patient in one tap when the clinic takes them on.</p>
    ${canWrite() ? `
    <form class="grid" data-form="add-referral">
      <label>Referral initials<input name="referral_initials" required maxlength="10"></label>
      <label>Source<input name="source" placeholder="Website / Doctor / Parent"></label>
      <label>Notes<input name="notes"></label>
      <span></span>
      <button class="btn" type="submit">Add referral</button>
    </form>` : ''}
    <table><thead><tr><th>Initials</th><th>Source</th><th>Status</th><th>Notes</th><th></th></tr></thead>
    <tbody>${referrals.map((r) => `<tr>
      <td><strong>${esc(r.referral_initials)}</strong>${r.is_demo ? ' <span class="pill">SAMPLE</span>' : ''}</td>
      <td>${esc(r.source)}</td><td>${pillFor(r.status)}</td><td>${esc(r.notes)}</td>
      <td>${canWrite() ? `
        ${r.status !== 'converted' ? `<button class="btn small" data-action="convert-referral" data-id="${r.id}">Convert to patient</button>` : ''}
        <button class="btn danger small" data-action="delete-referral" data-id="${r.id}">Delete</button>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="5">No referrals yet.</td></tr>'}</tbody></table>
    <div id="convertBox"></div>
  </div>`;
}

// ----------------------------------------------------------- verifications

async function renderVerifications() {
  await loadCache(['patients']); // only patientOptions() is used here
  const { verifications } = await get(`/api/clinics/${cid()}/verifications`);
  return `
  <div class="card">
    <h2>Eligibility verifications</h2>
    <p>Check coverage before the first session. EDI 270/271 references fill in when the clearinghouse goes live.</p>
    ${canWrite() ? `
    <form class="grid" data-form="add-verification">
      <label>Patient<select name="patient_id">${patientOptions()}</select></label>
      <label>Payer<input name="payer"></label>
      <label>Status<select name="status"><option>pending</option><option>eligible</option><option>ineligible</option></select></label>
      <label>Coverage start<input name="coverage_start" type="date"></label>
      <label>Coverage end<input name="coverage_end" type="date"></label>
      <label>Notes<input name="notes"></label>
      <button class="btn" type="submit">Add verification</button>
    </form>` : ''}
    <table><thead><tr><th>Patient</th><th>Payer</th><th>Status</th><th>Coverage</th><th>Notes</th><th></th></tr></thead>
    <tbody>${verifications.map((v) => `<tr>
      <td><strong>${esc(v.patient_initials)}</strong></td><td>${esc(v.payer)}</td><td>${pillFor(v.status)}</td>
      <td>${v.coverage_start || v.coverage_end ? `${esc(v.coverage_start || '—')} → ${esc(v.coverage_end || '—')}` : '<span class="muted">not returned</span>'}</td><td>${esc(v.notes)}</td>
      <td>${canWrite() ? `<button class="btn ghost small" data-action="stedi-eligibility" data-id="${v.id}">Check eligibility (Stedi)</button>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="6">No verifications yet.</td></tr>'}</tbody></table>
    ${canWrite() && state.stediEligibilityVerification ? `
    <div class="edi837">
      <h3>Check eligibility via Stedi</h3>
      <p>Stedi runs a real 270/271 check against the payer. The verification status changes only when Stedi’s answer clearly supports it — an unclear answer leaves it pending for you to read.</p>
      <form class="grid" data-form="stedi-eligibility">
        <input type="hidden" name="verification_id" value="${state.stediEligibilityVerification}">
        <label>Stedi payer ID<input name="payerId" placeholder="e.g. 62308 — search in the Stedi portal" required></label>
        <label>Billing NPI (10 digits)<input name="npi" inputmode="numeric" maxlength="10" placeholder="e.g. 1234567890" required></label>
        <label>Subscriber first name<input name="firstName"></label>
        <label>Subscriber last name<input name="lastName"></label>
        <label>Subscriber date of birth<input name="dateOfBirth" type="date"></label>
        <label>Member ID<input name="memberId"></label>
        <button class="btn" type="submit">Run Stedi eligibility check</button>
        <button class="btn ghost" type="button" data-action="stedi-eligibility-cancel">Cancel</button>
      </form>
      <p class="muted">At least one of member ID, date of birth, or last name is required. Names and dates of birth are typed per check — they are not stored.</p>
      <div id="stediEligibilityResult"></div>
    </div>` : ''}
  </div>`;
}

// ---------------------------------------------------------- authorizations

async function renderAuthorizations() {
  await loadCache(['patients']); // only patientOptions() is used here
  const { authorizations } = await get(`/api/clinics/${cid()}/authorizations`);
  return `
  <div class="card">
    <h2>Authorizations</h2>
    <p>Unit tracking + 30 / 14 / 7-day expiry alerts. A claim cannot use more units than the authorization has left.</p>
    ${canWrite() ? `
    <form class="grid" data-form="add-authorization">
      <label>Patient<select name="patient_id">${patientOptions()}</select></label>
      <label>Auth number<input name="auth_number" required></label>
      <label>Payer<input name="payer"></label>
      <label>CPT codes (comma separated)<input name="cpt_codes" placeholder="97153,97155"></label>
      <label>Total units<input name="total_units" type="number" min="0" value="0"></label>
      <label>Units used<input name="units_used" type="number" min="0" value="0"></label>
      <label>Copay per visit ($)<input name="copay_amount" type="number" min="0" step="0.01" placeholder="0.00"></label>
      <label>Start date<input name="start_date" type="date"></label>
      <label>End date<input name="end_date" type="date"></label>
      <button class="btn" type="submit">Add authorization</button>
    </form>` : ''}
    <table><thead><tr><th>Auth #</th><th>Patient</th><th>CPTs</th><th>Units left</th><th>Usage</th><th>Copay</th><th>Ends</th><th>Status</th><th></th></tr></thead>
    <tbody>${authorizations.map((a) => `<tr>
      <td><strong>${esc(a.auth_number)}</strong></td><td>${esc(a.patient_initials)}</td>
      <td>${esc(a.cpt_codes)}</td><td>${a.units_remaining} / ${a.total_units}</td>
      <td>${a.usage_pct !== null && a.usage_pct !== undefined ? `${a.usage_pct}%${a.usage_level === 'urgent' ? ' <span class="pill bad">urgent</span>' : a.usage_level === 'warning' ? ' <span class="pill warn">80%+</span>' : ''}` : '<span class="muted">—</span>'}</td>
      <td>${a.copay_amount !== null && a.copay_amount !== undefined ? money(a.copay_amount) : '<span class="muted">—</span>'}</td>
      <td>${esc(a.end_date || '')} ${a.days_left !== null && a.days_left <= 30 ? `<span class="pill warn">${a.days_left}d left</span>` : ''}</td>
      <td>${pillFor(a.status)}</td>
      <td>${canWrite() ? `
        <button class="btn ghost small" data-action="use-units" data-id="${a.id}" data-used="${a.units_used}">Log units used</button>
        <button class="btn danger small" data-action="delete-auth" data-id="${a.id}">Delete</button>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="9">No authorizations yet.</td></tr>'}</tbody></table>
  </div>`;
}

// ---------------------------------------------------------------- sessions

async function renderSessions() {
  await loadCache(['patients', 'auths']); // patientOptions() + auth dropdown
  const { sessions } = await get(`/api/clinics/${cid()}/sessions`);
  // Pass 20: CPT reference (read-only) — a failure here must never
  // break the sessions tab, so it defaults to an empty list.
  let cptRef = { codes: [], modifiers: [] };
  try { cptRef = await get('/api/reference/cpt'); } catch { cptRef = { codes: [], modifiers: [] }; }
  const noteSession = state.noteSessionId ? sessions.find((s) => s.id === state.noteSessionId) : null;
  return `
  <div class="card">
    <h2>Sessions</h2>
    <p>A completed session becomes a draft claim in one tap. <strong>No Signed Note = No Bill</strong> — a session needs a signed note before its claim can be submitted.</p>
    ${canWrite() ? `
    <form class="grid" data-form="add-session">
      <label>Patient<select name="patient_id">${patientOptions()}</select></label>
      <label>Authorization<select name="authorization_id"><option value="">— none —</option>${(state.cache.auths || []).map((a) => `<option value="${a.id}">${esc(a.auth_number)} (${esc(a.patient_initials)})</option>`).join('')}</select></label>
      <label>Session date<input name="session_date" type="date" required></label>
      <label>Start time<input name="start_time" type="time" placeholder="09:00"></label>
      <label>End time<input name="end_time" type="time" placeholder="10:00"></label>
      <label>Therapist<input name="therapist" placeholder="Name of the therapist"></label>
      <label>Role<select name="provider_role"><option value="">—</option><option>RBT</option><option>BCaBA</option><option>BCBA</option></select></label>
      <label>Supervising BCBA<input name="supervised_by" placeholder="BCBA name — needed for 97153/97154"></label>
      <label>CPT<select name="cpt_code">${CPTS.map((c) => `<option>${c}</option>`).join('')}</select></label>
      <label>Units<input name="units" type="number" min="0" value="4"></label>
      <label>Duration (min)<input name="duration_min" type="number" min="0" value="60"></label>
      <label>Status<select name="status"><option>scheduled</option><option selected>completed</option><option>cancelled</option></select></label>
      <label>Session note<input name="note_text" placeholder="Short note — sign it after saving"></label>
      <button class="btn" type="submit">Add session</button>
    </form>` : ''}
    ${noteSession && canWrite() ? `
    <form class="grid" data-form="session-note">
      <input type="hidden" name="session_id" value="${noteSession.id}">
      <h3 style="grid-column: 1 / -1">Session note — ${esc(noteSession.patient_initials)} · ${esc(noteSession.session_date)} · CPT ${esc(noteSession.cpt_code)}</h3>
      <label style="grid-column: 1 / -1">Note<textarea id="sessionNoteText" name="note_text" rows="3">${esc(noteSession.note_text || '')}</textarea></label>
      <button class="btn" type="submit">Save note</button>
      <button class="btn" type="button" data-action="sign-session-note" data-id="${noteSession.id}">Save &amp; sign note</button>
      <button class="btn ghost" type="button" data-action="session-note-cancel">Cancel</button>
      <p class="muted" style="grid-column: 1 / -1">Signing stamps your name and the time. Editing a signed note clears the signature — sign it again. A claim cannot be submitted until its sessions have signed notes.</p>
    </form>` : ''}
    <table><thead><tr><th>Date</th><th>Patient</th><th>CPT</th><th>Units</th><th>Time</th><th>Therapist</th><th>Note</th><th>Status</th><th></th></tr></thead>
    <tbody>${sessions.map((s) => `<tr>
      <td>${esc(s.session_date)}</td><td><strong>${esc(s.patient_initials)}</strong></td>
      <td>${esc(s.cpt_code)}</td><td>${s.units}</td>
      <td>${s.start_time && s.end_time ? `${esc(String(s.start_time).slice(0, 5))}–${esc(String(s.end_time).slice(0, 5))}` : '<span class="muted">—</span>'}</td>
      <td>${esc(s.therapist || '')}${s.provider_role ? ` <span class="pill">${esc(s.provider_role)}</span>` : ''}${s.supervised_by ? `<br><span class="muted">Supervised by ${esc(s.supervised_by)}</span>` : ''}</td>
      <td>${s.note_signed_at ? `<span class="pill ok">Signed</span><br><span class="muted">${esc(s.note_signed_by || '')}</span>` : s.note_text ? '<span class="pill warn">Unsigned note</span>' : '<span class="muted">No note</span>'}</td>
      <td>${pillFor(s.status)}</td>
      <td>${canWrite() ? `
        <button class="btn ghost small" data-action="session-note" data-id="${s.id}">Note</button>
        ${s.note_text && !s.note_signed_at ? `<button class="btn small" data-action="sign-session-note" data-id="${s.id}">Sign note</button>` : ''}
        ${s.status === 'completed' && !s.claim_id ? `<button class="btn small" data-action="session-to-claim" data-id="${s.id}">Create claim</button>` : ''}
        ${s.claim_id ? `<span class="muted">Claim #${s.claim_id}</span>` : ''}
        <button class="btn danger small" data-action="delete-session" data-id="${s.id}">Delete</button>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="9">No sessions yet.</td></tr>'}</tbody></table>
    ${cptRef.codes && cptRef.codes.length ? `
    <details><summary><strong>CPT reference — who may bill each code</strong></summary>
    <table><thead><tr><th>Code</th><th>What it is</th><th>May bill</th><th>Supervision</th></tr></thead>
    <tbody>${cptRef.codes.map((c) => `<tr>
      <td><strong>${esc(c.code)}</strong></td><td>${esc(c.description)}</td><td>${esc(c.billable_by)}</td>
      <td>${c.requires_supervision ? esc(c.supervision_note || 'BCBA supervision required') : '<span class="muted">—</span>'}</td>
    </tr>`).join('')}</tbody></table>
    <p class="muted">Modifiers: ${(cptRef.modifiers || []).map((m) => `<strong>${esc(m.code)}</strong> — ${esc(m.description)}`).join(' · ')}</p>
    </details>` : ''}
  </div>`;
}

// ------------------------------------------------------------------ claims

async function renderClaims() {
  await loadCache(['patients', 'auths']); // patientOptions() + auth dropdown
  // Pass 24 — Gmail-style category tabs with LIVE counters: fetch the
  // whole list once and filter client-side, so every tab's count is
  // real. The old single-status dropdown is replaced by the tabs.
  const { claims } = await get(`/api/clinics/${cid()}/claims`);
  const counts = gwClaimCounts(claims);
  const category = state.claimsCategory || 'all';
  const visibleClaims = category === 'all' ? claims : claims.filter((c) => gwClaimCategory(c) === category);
  // Pass 17 (Stedi): connection status for the live-clearinghouse panel.
  // A failure here must never break the claims tab — default to "not connected".
  let stediStatus = { connected: false, environment: null, sandbox: false };
  try { stediStatus = await get(`/api/clinics/${cid()}/stedi/status`); } catch { stediStatus = { connected: false, environment: null, sandbox: false }; }
  // Pass 15.1: the panel tells the user how many claims are ready, so a
  // clinic with only drafts understands why there is nothing to tick.
  const readyCount = claims.filter((c) => c.status === 'ready').length;
  return `
  <div class="card">
    <h2>Claims <span class="pill sim">Simulation mode — submit goes to the built-in simulator, not a real clearinghouse</span></h2>
    <p>Every claim is scrubbed automatically before it can be submitted. A failed scrub blocks submission until it is fixed.</p>
    <div class="gw-claim-tabs" role="tablist" aria-label="Claim categories">
      ${GW_CLAIM_CATEGORIES.map(([k, label]) => `<button type="button" role="tab" aria-selected="${category === k}" class="gw-claim-tab ${category === k ? 'active' : ''} ${k === 'denied' ? 'denied-tab' : ''}" data-action="claims-category" data-cat="${k}">${esc(label)}<span class="count">${counts[k]}</span></button>`).join('')}
    </div>
    ${canWrite() ? `
    <form class="grid" data-form="add-claim">
      <label>Patient<select name="patient_id">${patientOptions()}</select></label>
      <label>Authorization<select name="authorization_id"><option value="">— none —</option>${(state.cache.auths || []).map((a) => `<option value="${a.id}">${esc(a.auth_number)} (${esc(a.patient_initials)})</option>`).join('')}</select></label>
      <label>Date of service<input name="date_of_service" type="date" required></label>
      <label>CPT<select name="cpt_code">${CPTS.map((c) => `<option>${c}</option>`).join('')}</select></label>
      <label>Units<input name="units" type="number" min="0" value="4"></label>
      <label>Billed amount ($)<input name="billed_amount" type="number" min="0" step="0.01" value="0"></label>
      <label>Notes<input name="notes"></label>
      <button class="btn" type="submit">Add claim</button>
    </form>
    <div class="edi837">
      <h3>Download EDI 837P</h3>
      <p>Tick the scrubbed (ready) claims below, enter your clinic's billing identifiers once, and download a real 837P file to upload to Office Ally or Availity yourself. <strong>The file is not submitted anywhere by Zenvy</strong> — it only downloads to your computer. Your NPI and Tax ID are used only for this file and are not stored.</p>
      <p class="muted"><strong>Nothing is filled in yet</strong> — type your clinic's own numbers in the four fields. The grey text is only an example, not a filled-in value. Your numbers are not saved (for security) — type them each time you download.</p>
      <p class="muted">${readyCount > 0 ? `Ready claims: ${readyCount} — tick one or more below, enter your billing identifiers, then Download.` : 'No ready claims yet — run Scrub on a draft claim (the Scrub button in the table), then tick it here.'}</p>
      <div id="ediError" class="edi-error" role="alert" style="display:none"></div>
      <div class="grid">
        <label>Billing NPI (10 digits)<input id="ediNpi" inputmode="numeric" maxlength="10" placeholder="e.g. 1234567890"></label>
        <label>Tax ID / EIN (9 digits)<input id="ediTaxId" inputmode="numeric" maxlength="9" placeholder="e.g. 123456789"></label>
        <label>Taxonomy<input id="ediTaxonomy" maxlength="10" placeholder="e.g. 103K00000X"></label>
        <label>Diagnosis (ICD-10)<input id="ediDiagnosis" maxlength="7" placeholder="e.g. F84.0"></label>
      </div>
      <div class="btnrow"><button class="btn" type="button" data-action="download-837p">Download EDI 837P</button></div>
    </div>
    <div class="edi837">
      <h3>Submit via Stedi <span class="pill">live clearinghouse</span></h3>
      <p>Stedi actually submits the 837P to the payer — not a file download. Tick the scrubbed (ready) claims above, enter the payer’s Stedi ID, and submit. The same four billing identifiers above (NPI, Tax ID, Taxonomy, Diagnosis) are used for the file. Your numbers are not saved — type them each time.</p>
      <p class="muted">${stediStatus.connected
        ? (stediStatus.sandbox
          ? `<span class="pill warn">Sandbox — test only, no real claims</span> Connected to Stedi (Sandbox). Submissions return mock responses — no real claim is sent to a payer.`
          : `<span class="pill ok">Live</span> Connected to Stedi (Production). Submissions go to the payer for real.`)
        : `Stedi is not connected yet — add your Stedi API key in My Connections (Stedi), then test the connection.`}</p>
      <p class="muted">Payer enrolment: unknown / not checked — Stedi does not report it here. Check the Payer Network in the Stedi portal for each payer before submitting live claims. ERA enrolment takes 2–4 weeks and moves ERAs off your old clearinghouse.</p>
      <div id="stediError" class="edi-error" role="alert" style="display:none"></div>
      <div class="grid">
        <label>Stedi payer ID<input id="stediPayerId" placeholder="e.g. 62308 — search below or in the Stedi portal"></label>
        <label>Payer name (optional)<input id="stediPayerName" placeholder="e.g. Cigna"></label>
      </div>
      <div class="btnrow">
        <button class="btn" type="button" data-action="submit-stedi">Submit via Stedi</button>
        <button class="btn ghost" type="button" data-action="stedi-payer-search">Search payers</button>
      </div>
      <div id="stediPayerResults"></div>
      ${state.stediStatusClaim ? `
      <form class="grid" data-form="stedi-status-check">
        <input type="hidden" name="claim_id" value="${state.stediStatusClaim}">
        <label>Claim<span><strong>#${state.stediStatusClaim}</strong></span></label>
        <label>Stedi payer ID<input name="payerId" placeholder="e.g. 62308" required></label>
        <label>Billing NPI (10 digits)<input name="npi" inputmode="numeric" maxlength="10" placeholder="e.g. 1234567890" required></label>
        <label>Subscriber first name<input name="firstName" required></label>
        <label>Subscriber last name<input name="lastName" required></label>
        <label>Subscriber date of birth<input name="dateOfBirth" type="date" required></label>
        <label>Member ID (optional)<input name="memberId"></label>
        <button class="btn" type="submit">Run Stedi status check</button>
        <button class="btn ghost" type="button" data-action="stedi-status-cancel">Cancel</button>
      </form>
      <p class="muted">Real-time 276/277 needs a production Stedi key and a claim the payer has already accepted. In the sandbox, track the claim with its 277CA / ERA instead.</p>
      <div id="stediStatusResult"></div>` : ''}
    </div>` : ''}
    <table><thead><tr><th>837P</th><th>#</th><th>Patient</th><th>DOS</th><th>CPT</th><th>Units</th><th>Billed</th><th>Paid</th><th>Status</th><th>Scrub</th><th>Risk</th><th></th></tr></thead>
    <tbody>${visibleClaims.map((c) => `<tr>
      <td>${canWrite() ? (c.status === 'ready' ? `<input type="checkbox" class="claim837" value="${c.id}" aria-label="Include claim #${c.id} in the 837P file">` : `<input type="checkbox" class="claim837-off" value="${c.id}" disabled title="Scrub this claim first to make it ready for 837P download" aria-label="Claim #${c.id} is not ready for 837P download yet">`) : ''}</td>
      <td><strong>#${c.id}</strong>${c.payer_claim_number ? `<br><span class="muted">${esc(c.payer_claim_number)}</span>` : ''}${c.stedi_submission_id ? `<br><span class="pill">Stedi ${c.stedi_environment === 'production' ? 'Live' : 'Sandbox'} · ${esc(c.stedi_submission_id)}</span>${c.stedi_status ? ` <span class="muted">${esc(c.stedi_status)}</span>` : ''}` : ''}</td>
      <td>${esc(c.patient_initials)}</td><td>${esc(c.date_of_service)}</td><td>${esc(c.cpt_code)}</td>
      <td>${c.units}</td><td>${money(c.billed_amount)}</td><td>${money(c.paid_amount)}</td>
      <td>${pillFor(c.status)}</td>
      <td>${pillFor(c.scrub_status)}${(() => {
        const errs = (c.scrub_errors || []).filter((e) => e.severity === 'error');
        const warns = (c.scrub_errors || []).filter((e) => e.severity === 'warning');
        if (c.scrub_status === 'passed' && warns.length) {
          return `<div><span class="pill warn">passed with warnings</span><details><summary>${warns.length} warning${warns.length === 1 ? '' : 's'}</summary><ul class="errlist">${warns.map((e) => `<li>${esc(e.message)}</li>`).join('')}</ul></details></div>`;
        }
        if (errs.length || warns.length) {
          return `<details><summary>${(c.scrub_errors || []).length} issue${(c.scrub_errors || []).length === 1 ? '' : 's'}</summary><ul class="errlist">${(c.scrub_errors || []).map((e) => `<li><strong>${esc(e.severity)}:</strong> ${esc(e.message)}</li>`).join('')}</ul></details>`;
        }
        return '';
      })()}</td>
      <td>${c.risk_score !== null && c.risk_score !== undefined
        ? `<strong>${c.risk_score}</strong> ${pillFor(c.risk_score >= 50 ? 'failed' : c.risk_score >= 25 ? 'pending' : 'passed')}${c.risk_factors && c.risk_factors.length ? `<details><summary>${c.risk_factors.length} factor(s)</summary><ul class="errlist">${c.risk_factors.map((f) => `<li><strong>+${f.points}:</strong> ${esc(f.message)}</li>`).join('')}</ul></details>` : ''}`
        : '<span class="muted">not scored</span>'}</td>
      <td class="claim-actions">${canWrite() ? `
        <span class="claim-quick">
          <button class="btn ghost small" data-action="scrub-claim" data-id="${c.id}" title="Run the pre-submission scrub check">Scrub Check</button>
          ${c.status === 'ready'
            ? `<button class="btn small" data-action="submit-stedi" data-id="${c.id}" title="Submit this claim to Stedi">Submit via Stedi</button>`
            : `<button class="btn small" disabled title="Scrub this claim first — only ready claims can go to Stedi">Submit via Stedi</button>`}
          ${c.status === 'denied'
            ? `<button class="btn small" data-action="appeal-pdf" data-id="${c.id}" title="Download the appeal letter PDF">Download appeal PDF</button>`
            : `<button class="btn small" disabled title="Appeal letters are for denied claims only">Download appeal PDF</button>`}
          <button class="btn ghost small" disabled title="CMS-1500 PDF is not in this build yet — it arrives with the next platform update">Download CMS-1500</button>
        </span>
        <button class="btn ghost small" data-action="score-claim" data-id="${c.id}">Score risk</button>
        ${['draft', 'ready'].includes(c.status) ? `<button class="btn small" data-action="submit-claim" data-id="${c.id}">Submit</button>` : ''}
        <button class="btn ghost small" data-action="duplicate-claim" data-id="${c.id}">Duplicate</button>
        ${['submitted', 'partial', 'denied'].includes(c.status) ? `<button class="btn ghost small" data-action="record-payment" data-id="${c.id}">Record payment</button>` : ''}
        ${['submitted', 'partial', 'paid', 'denied'].includes(c.status) ? `<button class="btn ghost small" data-action="edi-status-check" data-id="${c.id}">276/277 check</button>` : ''}
        ${c.stedi_submission_id && ['submitted', 'partial', 'paid', 'denied'].includes(c.status) ? `<button class="btn ghost small" data-action="stedi-status-check" data-id="${c.id}">Stedi status</button>` : ''}
        <button class="btn danger small" data-action="delete-claim" data-id="${c.id}">Delete</button>` : ''}</td>
    </tr>`).join('') || `<tr class="empty-row"><td colspan="12">${claims.length ? 'No claims in this category.' : 'No claims yet.'}</td></tr>`}</tbody></table>
  </div>`;
}

// ----------------------------------------------------------------- denials

async function renderDenials() {
  await loadCache(['claims']); // only claimOptions() is used here
  const { denials } = await get(`/api/clinics/${cid()}/denials`);
  return `
  <div class="card">
    <h2>Denials &amp; appeals</h2>
    <p>Track every denial and its appeal deadline. Denials older than the deadline need a decision: appeal or write off.</p>
    ${canWrite() ? `
    <form class="grid" data-form="add-denial">
      <label>Claim<select name="claim_id">${claimOptions()}</select></label>
      <label>Denial code<input name="denial_code" placeholder="CO-97 / CO-197"></label>
      <label>Reason<input name="reason"></label>
      <label>Appeal deadline<input name="appeal_deadline" type="date"></label>
      <label>Notes<input name="notes"></label>
      <button class="btn" type="submit">Add denial</button>
    </form>` : ''}
    <table><thead><tr><th>Claim</th><th>Code</th><th>Reason</th><th>Deadline</th><th>Status</th><th></th></tr></thead>
    <tbody>${denials.map((d) => `<tr>
      <td>#${d.claim_id} · ${esc(d.patient_initials)} · ${esc(d.cpt_code)} · ${money(d.billed_amount)}</td>
      <td><strong>${esc(d.denial_code)}</strong></td><td>${esc(d.reason)}</td>
      <td>${esc(d.appeal_deadline || '')}</td><td>${pillFor(d.status)}</td>
      <td>${canWrite() ? `<select data-action="denial-status" data-id="${d.id}">
        ${['open', 'appealing', 'appealed', 'written-off'].map((s) => `<option ${d.status === s ? 'selected' : ''}>${s}</option>`).join('')}
      </select>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="6">No denials — good news.</td></tr>'}</tbody></table>
  </div>`;
}

// ---------------------------------------------------------------- appeals

async function renderAppeals() {
  // Pass 13.4 — ONE call: GET /appeals returns drafts + denials
  // together. Two parallel calls used to mean two serverless
  // invocations (auth + clinic load + cold start each) for two
  // single-query reads, and the tab showed skeletons for 10–25s
  // live. The old endpoints still work; this just stops paying for
  // two invocations to render one tab.
  const { drafts, denials } = await get(`/api/clinics/${cid()}/appeals`);
  const selected = state.selectedAppeal ? drafts.find((d) => d.id === state.selectedAppeal) : null;
  return `
  <div class="card">
    <h2>Appeal drafts</h2>
    <p>Generate a payer-specific appeal letter from a denial, edit it, then mark it filed. Filing moves the denial to “appealing”. Deleting a draft never deletes the denial.</p>
    ${canWrite() ? `
    <h3>Generate a draft</h3>
    <form class="grid" data-form="appeal-generate">
      <label>Denial<select name="denial_id">${denials.filter((d) => d.status !== 'written-off').map((d) => `<option value="${d.id}">Claim #${d.claim_id} · ${esc(d.denial_code || '')} · ${esc(d.patient_initials)} · deadline ${esc(d.appeal_deadline || '—')}</option>`).join('') || '<option value="">No denials to appeal</option>'}</select></label>
      <button class="btn" type="submit">Generate draft</button>
    </form>` : ''}
    ${selected ? `
    <h3>Edit draft #${selected.id} (${esc(selected.template)})</h3>
    <form data-form="edit-appeal">
      <input type="hidden" name="draft_id" value="${selected.id}">
      <label>Letter text<textarea name="draft_text" rows="14" style="width:100%">${esc(selected.draft_text)}</textarea></label>
      <div class="btnrow">
        <label>Status <select name="status"><option value="draft" ${selected.status === 'draft' ? 'selected' : ''}>draft</option><option value="ready" ${selected.status === 'ready' ? 'selected' : ''}>ready</option></select></label>
        <button class="btn" type="submit">Save draft</button>
        <button class="btn ghost" type="button" data-action="appeal-edit-cancel">Close editor</button>
      </div>
    </form>` : ''}
    <table><thead><tr><th>#</th><th>Claim</th><th>Denial</th><th>Template</th><th>Status</th><th></th></tr></thead>
    <tbody>${drafts.map((d) => `<tr>
      <td><strong>#${d.id}</strong></td>
      <td>#${d.claim_id} · ${esc(d.patient_initials)} · ${esc(d.cpt_code)} · ${esc(d.date_of_service)}</td>
      <td>${esc(d.denial_code || '')} · ${pillFor(d.denial_status)}</td>
      <td>${esc(d.template)}</td><td>${pillFor(d.status)}</td>
      <td>${canWrite() ? `
        <a class="btn ghost small" href="/api/clinics/${cid()}/appeal-drafts/${d.id}/download">Download</a>
        ${d.status !== 'filed' ? `<button class="btn ghost small" data-action="appeal-edit" data-id="${d.id}">Edit</button>
        <button class="btn small" data-action="appeal-file" data-id="${d.id}">Mark filed</button>
        <button class="btn danger small" data-action="appeal-delete" data-id="${d.id}">Delete</button>` : ''}` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="6">No appeal drafts yet — generate one from a denial above.</td></tr>'}</tbody></table>
  </div>`;
}

// --------------------------------------------------------------------- ERA

async function renderEra() {
  const { era } = await get(`/api/clinics/${cid()}/era`);
  return `
  <div class="card">
    <h2>ERA / payment posting <span class="pill">financial records — ERA lines are never deleted</span></h2>
    <p>Import an ERA file (CSV with payer_claim_number, patient_initials, date_of_service, cpt_code, paid_amount). Lines auto-match by payer claim number first, then by patient + date + CPT. Unmatched lines stay listed until matched by hand.</p>
    ${canWrite() ? `
    <form class="grid" data-form="era-import">
      <label>ERA file (CSV)<input type="file" name="file" accept=".csv,text/csv" required></label>
      <span></span><span></span>
      <button class="btn" type="submit">Import ERA</button>
    </form>
    <div id="eraPreview"></div>
    <div class="btnrow"><button class="btn" type="button" data-action="stedi-fetch-era">Fetch ERAs from Stedi</button></div>
    <p class="muted">Stedi polls for new 835 ERAs and imports them the same way as a file — matched lines land in the review queue below, unmatched lines stay listed until matched by hand. Lines are not auto-posted; post each payment from the table when you have checked it.</p>
    <div id="stediEraResult"></div>` : ''}
    <table><thead><tr><th>Payer claim #</th><th>Patient</th><th>DOS</th><th>CPT</th><th>Paid</th><th>Status</th><th></th></tr></thead>
    <tbody>${era.map((e) => `<tr>
      <td>${esc(e.payer_claim_number)}</td><td>${esc(e.patient_initials)}</td><td>${esc(e.date_of_service)}</td>
      <td>${esc(e.cpt_code)}</td><td>${money(e.paid_amount)}</td><td>${pillFor(e.status)}</td>
      <td>${canWrite() ? `
        ${e.status === 'unmatched' ? `<button class="btn small" data-action="match-era" data-id="${e.id}">Match to claim</button>` : ''}
        ${e.status === 'matched' ? `<button class="btn small" data-action="post-era" data-id="${e.id}">Post payment</button>` : ''}
      ` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="7">No ERA lines yet.</td></tr>'}</tbody></table>
  </div>`;
}

// ------------------------------------------------------------- AR & reports

async function renderAr() {
  const [ar, report] = await Promise.all([
    get(`/api/clinics/${cid()}/ar`),
    get(`/api/clinics/${cid()}/reports/weekly`),
  ]);
  const b = ar.ar.buckets;
  return `
  <div class="card">
    <h2>AR aging — oldest first</h2>
    <div class="statgrid">
      ${Object.entries(b).map(([k, v]) => `<div class="stat"><div class="n">${money(v.balance)}</div><div class="l">${k} days · ${v.count} claim(s)</div></div>`).join('')}
    </div>
    <table><thead><tr><th>Patient</th><th>DOS</th><th>CPT</th><th>Billed</th><th>Paid</th><th>Balance</th><th>Age</th><th>Status</th></tr></thead>
    <tbody>${ar.ar.items.map((c) => `<tr>
      <td><strong>${esc(c.patient_initials)}</strong></td><td>${esc(c.date_of_service)}</td><td>${esc(c.cpt_code)}</td>
      <td>${money(c.billed_amount)}</td><td>${money(c.paid_amount)}</td><td><strong>${money(c.balance)}</strong></td>
      <td>${c.age_days}d</td><td>${pillFor(c.status)}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="8">No open AR — everything is paid.</td></tr>'}</tbody></table>
  </div>
  <div class="card">
    <h2>Weekly report</h2>
    <div class="statgrid">
      <div class="stat"><div class="n">${report.report.week.claimsCreated}</div><div class="l">Claims created (7d)</div></div>
      <div class="stat"><div class="n">${report.report.week.claimsSubmitted}</div><div class="l">Claims submitted (7d)</div></div>
      <div class="stat"><div class="n">${money(report.report.week.recovered)}</div><div class="l">Recovered (7d)</div></div>
      <div class="stat"><div class="n">${report.report.week.denialsOpened}</div><div class="l">Denials opened (7d)</div></div>
      <div class="stat"><div class="n">${money(report.report.totals.totalRecovered)}</div><div class="l">Total recovered to date</div></div>
      <div class="stat"><div class="n">${money(report.report.totals.openAr)}</div><div class="l">Open AR total</div></div>
    </div>
  </div>`;
}

// ----------------------------------------------------------- import/export

async function renderImport() {
  return `
  <div class="card">
    <h2>Bulk import — CSV</h2>
    <p>Import patients, referrals, authorizations, claims or sessions. Download the template, fill it in Excel or Sheets, save as CSV, upload here. Full names and dates of birth are rejected — initials only.</p>
    <form class="grid" data-form="csv-import">
      <label>Type<select name="type"><option value="patients">Patients</option><option value="referrals">Referrals</option><option value="authorizations">Authorizations</option><option value="claims">Claims</option><option value="sessions">Sessions</option></select></label>
      <label>CSV file<input type="file" name="file" accept=".csv,text/csv" required></label>
      <span></span>
      <button class="btn" type="submit">Check rows (preview)</button>
    </form>
    <div id="csvPreview"></div>
    <h3>Templates</h3>
    <div class="btnrow">
      ${['patients', 'referrals', 'authorizations', 'claims', 'sessions'].map((t) =>
        `<a class="btn ghost" href="/api/clinics/${cid()}/templates/${t}">${t} template</a>`).join('')}
    </div>
    <h3>Export</h3>
    <p class="muted">This export includes patient rows (initials and member IDs). Handle it as confidential — do not email it or store it outside the clinic’s own systems. Every export is recorded in the Audit Log.</p>
    <div class="btnrow">
      ${['patients', 'referrals', 'authorizations', 'claims', 'sessions', 'ar'].map((t) =>
        `<a class="btn ghost" href="/api/clinics/${cid()}/export/${t}">Export ${t}</a>`).join('')}
    </div>
  </div>`;
}

// ------------------------------------------------------------------- audit

/** Audit Log DETAIL (B7c): plain words, never raw JSON. Known shapes
 *  get a sentence; anything else gets readable "key: value" pairs
 *  (underscores become spaces, arrays join with ", "). */
function auditDetailText(a) {
  const d = (a && a.detail && typeof a.detail === 'object') ? a.detail : {};
  const val = (v) => Array.isArray(v) ? v.join(', ') : (v && typeof v === 'object' ? JSON.stringify(v) : String(v));
  if (a.entity === 'demo') {
    if (a.action === 'remove') {
      if (d.clinics_removed !== undefined) return `${d.clinics_removed} demo clinic(s) removed`;
      return `Sample data removed — ${d.claims || 0} claim(s), ${d.patients || 0} patient(s)`;
    }
    if (a.action === 'load') return 'Sample data loaded';
  }
  if (a.entity === 'agent') {
    if (a.action === 'chat') return `Asked a question (${d.mode || 'grounded'}${d.lang ? `, ${d.lang}` : ''})`;
    if (a.action === 'watch') return `Checked for new denials, expiring authorizations and unpaid claims — ${d.items || 0} item(s), ${d.urgent || 0} urgent`;
    if (a.action === 'brief') return `Daily brief — ${d.open_denials || 0} open denial(s), ${d.open_ar !== undefined ? money(d.open_ar) : '—'} open AR`;
  }
  if (a.entity === 'agent_action') {
    return `Ran ${a.action}${d.draft_id ? ` — draft #${d.draft_id}` : ''}${d.oldest_first_claim ? ` — oldest claim #${d.oldest_first_claim}` : ''}${d.created !== undefined ? ` — ${d.created} created` : ''}${d.checked !== undefined ? ` — ${d.checked} checked` : ''}`;
  }
  if (a.entity === 'agent_task') return `Task ${a.action}${d.kind ? ` (${d.kind})` : ''}`;
  if (a.entity === 'appeal_draft' && a.action === 'create') return `Draft created${d.template ? ` — ${d.template}` : ''}`;
  // Pass 14.1: a theme change reads "Theme changed to Dark / Light"
  // in the Audit Log detail too, never the generic changed-fields list.
  if (a.entity === 'branding' && a.action === 'update' && (d.themePreset === 'dark' || d.themePreset === 'light')) {
    return `Theme changed to ${d.themePreset === 'dark' ? 'Dark' : 'Light'}`;
  }
  const keys = Object.keys(d);
  if (!keys.length) return '—';
  return keys.map((k) => `${k.replace(/_/g, ' ')}: ${val(d[k])}`).join(', ');
}

async function renderAudit() {
  // Pass 21 — the Super Admin sees ALL clinics' entries (GET
  // /api/admin/audit-log) with a filter bar (text, action, clinic,
  // date range). A clinic user keeps the old view: their own clinic
  // only, newest first, no filters.
  if (isZenvyOwner()) {
    const f = state.auditFilters || {};
    const params = new URLSearchParams();
    if (f.q) params.set('q', f.q);
    if (f.action) params.set('action', f.action);
    if (f.clinicId) params.set('clinicId', f.clinicId);
    if (f.from) params.set('from', f.from);
    if (f.to) params.set('to', f.to);
    params.set('limit', '200');
    const { audit: rows, total } = await get(`/api/admin/audit-log?${params.toString()}`);
    return `
  <div class="card">
    <h2>Audit log <span class="pill">append-only — entries are never edited or deleted</span></h2>
    <p class="muted">All clinics · ${total} entr${total === 1 ? 'y' : 'ies'} match${total === 1 ? 'es' : ''} · logins (with IP), patient record access, claim submissions, BAA signings, admin actions.</p>
    <div class="btnrow">
      <label>Search <input id="auditQ" type="text" placeholder="name, action, or entity" value="${esc(f.q || '')}"></label>
      <label>Action <input id="auditAction" type="text" placeholder="e.g. login, stedi-submit" value="${esc(f.action || '')}"></label>
      <label>Clinic ID <input id="auditClinic" type="number" min="1" placeholder="any" value="${esc(f.clinicId || '')}"></label>
      <label>From <input id="auditFrom" type="date" value="${esc(f.from || '')}"></label>
      <label>To <input id="auditTo" type="date" value="${esc(f.to || '')}"></label>
      <button class="btn" type="button" data-action="audit-search">Search</button>
      <button class="btn ghost" type="button" data-action="audit-clear">Clear</button>
    </div>
    <table><thead><tr><th>When</th><th>Who</th><th>Role</th><th>Clinic</th><th>IP</th><th>What</th><th>Detail</th></tr></thead>
    <tbody>${rows.map((a) => `<tr>
      <td>${esc((a.created_at || '').slice(0, 19).replace('T', ' '))}</td>
      <td>${esc(a.actor_name)}</td><td>${esc(a.actor_role)}</td>
      <td>${a.clinic_id ? '#' + a.clinic_id : '—'}</td><td>${esc(a.ip_address || '—')}</td>
      <td>${esc(a.action)} ${esc(a.entity)}${a.entity_id ? ' #' + a.entity_id : ''}</td>
      <td class="muted">${esc(auditDetailText(a))}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="7">No audit entries match.</td></tr>'}</tbody></table>
  </div>`;
  }
  const { audit: rows } = await get(`/api/clinics/${cid()}/audit?limit=200`);
  return `
  <div class="card">
    <h2>Audit log <span class="pill">append-only — entries are never edited or deleted</span></h2>
    <table><thead><tr><th>When</th><th>Who</th><th>Role</th><th>What</th><th>Detail</th></tr></thead>
    <tbody>${rows.map((a) => `<tr>
      <td>${esc((a.created_at || '').slice(0, 19).replace('T', ' '))}</td>
      <td>${esc(a.actor_name)}</td><td>${esc(a.actor_role)}</td>
      <td>${esc(a.action)} ${esc(a.entity)}${a.entity_id ? ' #' + a.entity_id : ''}</td>
      <td class="muted">${esc(auditDetailText(a))}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="5">No audit entries yet.</td></tr>'}</tbody></table>
  </div>`;
}

// ---------------------------------------------------------------- settings

const AVATAR_MAX_BYTES = 500 * 1024; // 500KB — must match the server cap

/** "Your profile" card (Pass 13.1): the signed-in owner's photo, name
 *  and email. The photo is the PERSON's picture — it appears in the
 *  top bar next to their name and is completely separate from the
 *  clinic logo (Settings → Clinic branding). Upload posts the data URL
 *  to POST /api/auth/me/avatar; Remove deletes it. */
function profileCardHtml() {
  const u = state.user || {};
  const initial = (u.name || '?').trim().charAt(0).toUpperCase();
  const photo = u.avatarDataUrl
    ? `<img class="profile-photo" src="${esc(u.avatarDataUrl)}" alt="Your profile photo">`
    : `<span class="profile-photo fallback" aria-hidden="true">${esc(initial)}</span>`;
  return `
  <div class="card" id="profile">
    <h2>Your profile</h2>
    <p>Your photo appears in the top bar next to your name. It is your own picture — changing it never changes the clinic logo.</p>
    <div class="profile-row">
      ${photo}
      <div><strong>${esc(u.name || '')}</strong><div class="muted">${esc(u.email || '')}</div></div>
    </div>
    <label>Upload a photo (PNG or JPEG, max 500KB)
      <input type="file" data-input="profile-photo-file" accept="image/png,image/jpeg">
    </label>
    ${u.hasAvatar ? `<div class="btnrow"><button class="btn danger small" data-action="profile-remove-photo">Remove photo</button></div>` : ''}
  </div>`;
}

async function renderSettings() {
  const c = clinic();
  // Parallel (B6): the three fetches are independent — awaiting them
  // one by one tripled the Settings skeleton time on slow networks.
  const [usersRes, digestsRes, brandingSection] = await Promise.all([
    isClinicOwner() ? get(`/api/clinics/${cid()}/users`) : Promise.resolve({ users: [] }),
    isClinicOwner() ? get(`/api/clinics/${cid()}/alert-digests?limit=10`) : Promise.resolve({ digests: [] }),
    renderBranding(),
  ]);
  const users = usersRes.users;
  const digests = digestsRes.digests;
  // Subscription summary line (Pass 16): friendly status + plan name +
  // friendly date, never the internal plan code or a raw ISO date.
  const subTrialExpired = c.subscription_status === 'trial' && !!c.trial_ends_at && String(c.trial_ends_at).slice(0, 10) < new Date().toISOString().slice(0, 10);
  const subStatusLabel = { none: 'Not subscribed', trial: subTrialExpired ? 'Trial ended' : 'Trial', active: 'Active', paused: 'Paused', cancelled: 'Cancelled' }[c.subscription_status] || c.subscription_status;
  const subTrialText = c.trial_ends_at ? ` · ${subTrialExpired ? 'Trial ended' : 'Trial ends'} ${friendlyDate(c.trial_ends_at)}` : '';
  return `
  <div class="card">
    <h2>Clinic settings</h2>
    ${isClinicOwner() ? `
    <form class="grid" data-form="clinic-flags">
      <label class="check"><input type="checkbox" name="baa_signed" ${c.baa_signed ? 'checked' : ''}> BAA signed (allows real patient data)</label>
      <label class="check"><input type="checkbox" name="alerts_enabled" ${c.alerts_enabled ? 'checked' : ''}> Email alerts enabled</label>
      <label>Alert email<input name="alert_email" type="email" value="${esc(c.alert_email || '')}"></label>
      <label>Contact name<input name="contact_name" value="${esc(c.contact_name || '')}"></label>
      <label>Contact email<input name="contact_email" type="email" value="${esc(c.contact_email || '')}"></label>
      <label>Street address<input name="address_line1" value="${esc(c.address_line1 || '')}" placeholder="e.g. 123 Main St"></label>
      <label>City<input name="city" value="${esc(c.city || '')}"></label>
      <label>State<input name="state" value="${esc(c.state || '')}"></label>
      <label>ZIP<input name="zip" value="${esc(c.zip || '')}" placeholder="e.g. 33301"></label>
      <label>Phone<input name="phone" type="tel" value="${esc(c.phone || '')}" placeholder="e.g. 9545550100"></label>
      <p class="muted">The street address, city, state and ZIP are your billing-provider address — the 837P claim file requires them (Loop 2010AA), so a claim cannot be submitted or downloaded until they are filled in.</p>
      <button class="btn" type="submit">Save settings</button>
    </form>` : '<p>Only the clinic owner can change these settings.</p>'}
  </div>
  ${isClinicOwner() ? `
  <div class="card">
    <h2>Subscription</h2>
    <p>Status: <strong>${esc(subStatusLabel)}</strong> · Plan: ${esc(planDisplayName(c.subscription_plan))}${subTrialText}</p>
    <div class="btnrow"><button class="btn ghost" data-action="goto-subscribe">Manage subscription</button></div>
  </div>` : ''}
  <div class="card">
    <h2>Phone app &amp; alerts</h2>
    <p class="muted">Install Zenvy on this phone and turn on push alerts for denials and authorizations expiring soon — next to the email-alert settings above.</p>
    <div data-pwa-card></div>
  </div>
  ${profileCardHtml()}
  ${brandingSection}
  <div class="card">
    <h2>Security</h2>
    <p>Sign out everywhere ends your sessions on every device — use it if you think someone else has your password. Changing your password signs you out everywhere else too.</p>
    <div class="btnrow"><button class="btn ghost" data-action="sign-out-everywhere">Sign out everywhere</button></div>
    <form class="grid" data-form="change-password">
      <label>Current password<input name="currentPassword" type="password" required></label>
      <label>New password (8+ characters)<input name="newPassword" type="password" minlength="8" required></label>
      <button class="btn" type="submit">Change password</button>
    </form>
  </div>
  ${isClinicOwner() ? `
  <div class="card">
    <h2>Email alert digests</h2>
    <p>One digest per day, when there is something to report. Delivery is recorded honestly — “sent” only after the email is accepted, “failed” with the reason otherwise. ${c.alerts_enabled ? '' : '<strong>Alerts are currently off for this clinic.</strong>'}</p>
    <div class="btnrow"><button class="btn ghost" data-action="send-digest">Send today's digest now</button></div>
    <table><thead><tr><th>Date</th><th>Items</th><th>Status</th><th>Detail</th></tr></thead>
    <tbody>${digests.map((d) => `<tr>
      <td>${esc(d.digest_date)}</td><td>${d.itemCount}</td><td>${pillFor(d.status === 'sent' ? 'passed' : d.status === 'failed' ? 'failed' : 'pending')}</td>
      <td class="muted">${esc(d.error || (d.sent_at ? 'sent ' + d.sent_at.slice(0, 19).replace('T', ' ') : 'queued'))}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="4">No digests yet.</td></tr>'}</tbody></table>
  </div>` : ''}
  ${isClinicOwner() ? `
  <div class="card">
    <h2>Clinic users</h2>
    <table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th></th></tr></thead>
    <tbody>${users.map((u) => `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${esc(u.role)}</td>
      <td>${u.id !== state.user.id ? `<button class="btn danger small" data-action="delete-user" data-id="${u.id}">Remove</button>` : '<span class="muted">you</span>'}</td></tr>`).join('')}</tbody></table>
    <form class="grid" data-form="add-user">
      <label>Name<input name="name" required></label>
      <label>Email<input name="email" type="email" required></label>
      <label>Password (8+)<input name="password" type="password" minlength="8" required></label>
      <label>Role<select name="role"><option>biller</option><option>viewer</option><option>clinic</option><option>owner</option></select></label>
      <button class="btn" type="submit">Add user</button>
    </form>
  </div>` : ''}
  ${isZenvyOwner() ? `
  <div class="card">
    <h2>Demo data</h2>
    <p>Load a clearly-labelled sample clinic to show the platform working — no real patients. Remove it any time.</p>
    <div class="btnrow">
      <button class="btn" data-action="demo-load">Load demo data</button>
      <button class="btn danger" data-action="demo-remove">Remove demo data</button>
    </div>
  </div>` : ''}
  ${isZenvyOwner() ? `
  <div class="card">
    <h2>New clinic</h2>
    <form class="grid" data-form="add-clinic">
      <label>Clinic name<input name="name" required></label>
      <label>City<input name="city"></label>
      <label>State<input name="state"></label>
      <label>Contact email<input name="contact_email" type="email"></label>
      <button class="btn" type="submit">Create clinic</button>
    </form>
  </div>` : ''}
  ${isZenvyOwner() && c ? `
  <div class="card">
    <h2>Delete clinic</h2>
    <p>Deletes the clinic currently selected in the picker above — <strong>${esc(c.name)}</strong>. Its users go with it. A clinic that still holds billing records (patients, claims, sessions, authorizations, denials, referrals, ERA lines) cannot be deleted — remove that data first.</p>
    <div class="btnrow"><button class="btn danger" data-action="delete-clinic">Delete “${esc(c.name)}”</button></div>
  </div>` : ''}`;
}

// ------------------------------------------------------- Paddle checkout

let paddleLoading = null; // in-flight Paddle.js <script> load promise
function loadPaddle() {
  if (window.Paddle) return Promise.resolve();
  if (paddleLoading) return paddleLoading;
  paddleLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.paddle.com/paddle/v2/paddle.js';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Could not load the Paddle checkout script — check your connection and try again.'));
    document.head.appendChild(s);
  });
  return paddleLoading;
}

/** Open Paddle checkout for the $500/month price (pri_01m8vc7jaa99zxdj0ah34cbq55).
 *  Fails gracefully when the client-side token is not set: no dead checkout,
 *  no silent failure — a clear message and the billing email instead.
 *  On payment the Paddle webhook activates the subscription; this polls the
 *  subscription endpoint until it flips to active (or 6 tries pass). */
async function openPaddleCheckout() {
  const cfg = await get('/api/config');
  const p = cfg.paddle;
  if (!p.configured || !p.clientToken) {
    toast('Checkout is not set up yet — the Paddle client-side token is missing. Email billing@zenvydigitals.online and we will activate your subscription.', true);
    return;
  }
  await loadPaddle();
  // Paddle.js v2 takes only `token` in Initialize (live is the default);
  // `environment` is NOT a valid option and throws
  // "[PADDLE] Unknown option parameter 'environment'". Sandbox is selected
  // via Paddle.Environment.set('sandbox') instead.
  if (p.environment === 'sandbox') window.Paddle.Environment.set('sandbox');
  window.Paddle.Initialize({
    token: p.clientToken,
    eventCallback(data) {
      if (!data || !data.name) return;
      if (data.name === 'checkout.completed') {
        toast('Payment received — your subscription activates in a moment.');
        let tries = 0;
        const poll = async () => {
          tries += 1;
          try {
            const r = await get(`/api/clinics/${cid()}/subscription`);
            if (r.subscription.status === 'active' || tries >= 6) { state.cache = {}; renderTab(); return; }
          } catch { /* keep polling */ }
          setTimeout(poll, 3000);
        };
        setTimeout(poll, 3000);
      } else if (data.name === 'checkout.error') {
        toast('Checkout failed — ' + ((data.data && data.data.message) ? data.data.message : 'please try again.'), true);
      }
    },
  });
  window.Paddle.Checkout.open({
    settings: { displayMode: 'overlay', theme: 'light', locale: 'en' },
    items: [{ priceId: p.priceId, quantity: 1 }],
    customer: { email: state.user.email },
    customData: { clinic_id: String(cid()) },
  });
}

// ------------------------------------------------------------- subscribe

// Pass 19 — Billing & Wallet section (rendered inside the Subscribe
// tab, below the subscription card — not a new top-level tab).
// `w` is the GET /wallet view. All amounts are $ USD with
// tabular-nums (the .stat .n / .big classes already set that).
function walletSectionHtml(w) {
  if (!w) return '';
  const used = Number(w.usedClaims) || 0;
  const included = Number(w.includedClaims) || 0;
  const pct = included > 0 ? Math.min(100, Math.round((used / included) * 100)) : 0;
  const plans = Array.isArray(w.plans) && w.plans.length ? w.plans : [{
    code: w.plan, name: w.planName, monthlyPriceCents: w.monthlyPriceCents,
    annualPriceCents: w.annualPriceCents, includedClaims: included, overageRateCents: w.overageRateCents,
  }];
  const txRows = (w.recentTransactions || []).map((t) => `<tr>
    <td>${esc(((t.createdAt || t.created_at || '') + '').slice(0, 10))}</td>
    <td>${esc(t.type)}</td>
    <td class="big">${t.amountCents < 0 ? '−' + money(-t.amountCents / 100) : '+' + money(t.amountCents / 100)}</td>
    <td class="big">${money(t.balanceAfterCents / 100)}</td>
    <td>${pillFor(t.status)}</td>
    <td class="muted">${esc(t.description || '')}</td>
  </tr>`).join('');
  return `
  <div class="card">
    <h2>Billing &amp; Wallet</h2>
    <p>Your plan covers ${included.toLocaleString('en-US')} electronic claims a month. Claims beyond that deduct the overage rate from your Prepaid Claim Wallet — never from Zenvy. Included claims are free; only overage claims touch the wallet. If the wallet hits $0, claim submissions pause (you can still view data and add patients) until you top up.</p>
    <div class="statrow">
      <div class="stat hero"><div class="l">Prepaid Claim Wallet</div><div class="n">${money(w.balanceCents / 100)}</div><div class="s ${w.lowBalance ? 'warn' : 'ok'}">${w.lowBalance ? 'Low — top up or turn on Auto-Reload' : 'Ready for overage claims'}</div></div>
      <div class="stat"><div class="l">${esc(w.planName)} plan</div><div class="n">${money(w.monthlyPriceCents / 100)}<span class="muted" style="font-size:14px">/mo</span></div><div class="s">${esc(w.billingPeriod)}${w.billingPeriod === 'annual' ? ' — 2 months free' : ''} · overage ${money(w.overageRateCents / 100)}/claim</div></div>
      <div class="stat"><div class="l">Claims this month</div><div class="n">${used.toLocaleString('en-US')} / ${included.toLocaleString('en-US')}</div><div class="s">${w.remainingClaims.toLocaleString('en-US')} included claims left</div></div>
    </div>
    <div class="task-progress"><i style="width:${pct}%"></i></div>
    ${w.pendingPlan ? `<p class="muted">Plan change pending: <strong>${esc(w.pendingPlan)}</strong> (${esc(w.pendingBillingPeriod || '')}) takes effect from ${esc(w.pendingPlanMonth || '')} — the current month keeps its allowance and the counter is not reset.</p>` : ''}
    <h3>Top up the wallet</h3>
    <p class="muted">Top-ups are $50 or $100 only, so the gateway fee is paid once per top-up — never on a single claim. ACH Bank Transfer has no extra fee (recommended); a Credit/Debit Card adds a 6.2% convenience fee ($3.10 on $50, $6.20 on $100).</p>
    <div class="btnrow">
      <label>Payment method
        <select id="walletPayMethod">
          <option value="ach" selected>ACH Bank Transfer — 0% fee</option>
          <option value="card">Credit/Debit Card — 6.2% fee</option>
        </select>
      </label>
      <button class="btn" data-action="wallet-topup" data-amount="5000">Top Up $50</button>
      <button class="btn" data-action="wallet-topup" data-amount="10000">Top Up $100</button>
    </div>
    <h3>Auto-Reload</h3>
    <p class="muted">When Auto-Reload is on, your saved card is charged automatically as soon as the balance drops below $10 — claim submissions never stop mid-day.</p>
    <div class="btnrow">
      <label>Reload amount
        <select id="walletReloadAmount">
          <option value="5000" ${w.autoReloadAmountCents === 5000 ? 'selected' : ''}>$50</option>
          <option value="10000" ${w.autoReloadAmountCents === 10000 ? 'selected' : ''}>$100</option>
        </select>
      </label>
      <button class="btn ${w.autoReloadEnabled ? 'ghost' : ''}" data-action="wallet-auto-reload" data-enabled="${w.autoReloadEnabled ? 'false' : 'true'}">${w.autoReloadEnabled ? 'Turn Auto-Reload off' : 'Turn Auto-Reload on'}</button>
      <span class="muted">${w.autoReloadEnabled ? `On — reloads ${money(w.autoReloadAmountCents / 100)} below $10.` : 'Off — submissions pause at $0 until you top up.'}</span>
    </div>
    <h3>Billing mode</h3>
    <p class="muted">Prepaid Wallet uses Zenvy's Stedi key and deducts overage from your wallet. BYOK uses your own Stedi API key — Stedi bills you directly and no wallet deduction happens for your claims.</p>
    <div class="btnrow">
      <button class="btn ${w.billingMode === 'wallet' ? '' : 'ghost'}" data-action="wallet-billing-mode" data-mode="wallet">Prepaid Wallet</button>
      <button class="btn ${w.billingMode === 'byok' ? '' : 'ghost'}" data-action="wallet-billing-mode" data-mode="byok">My own Stedi key (BYOK)</button>
      <span class="muted">${w.billingMode === 'byok' ? 'BYOK is on — your own Stedi key is used.' : 'Wallet is on — overage claims deduct from the balance above.'}</span>
    </div>
    <h3>Plan</h3>
    <p class="muted">Switching plans applies from the next month — the current month keeps its allowance and the counter is not reset. Annual billing is 2 months free (10× the monthly price).</p>
    <div class="btnrow">
      <label>Billing period
        <select id="walletBillingPeriod">
          <option value="monthly" ${w.billingPeriod === 'monthly' ? 'selected' : ''}>Monthly</option>
          <option value="annual" ${w.billingPeriod === 'annual' ? 'selected' : ''}>Annual — 2 months free</option>
        </select>
      </label>
    </div>
    <div class="statrow">
      ${plans.map((p) => `<div class="stat">
        <div class="l">${esc(p.name)}</div>
        <div class="n">${money(p.monthlyPriceCents / 100)}<span class="muted" style="font-size:14px">/mo</span></div>
        <div class="s">${Number(p.includedClaims).toLocaleString('en-US')} claims included · ${money(p.overageRateCents / 100)} overage · ${money(p.annualPriceCents / 100)}/yr</div>
        <div class="btnrow">${p.code === w.plan && !w.pendingPlan ? '<span class="pill ok">Current plan</span>' : `<button class="btn small" data-action="wallet-plan" data-plan="${esc(p.code)}">Switch to ${esc(p.name)}</button>`}</div>
      </div>`).join('')}
    </div>
    <h3>Recent wallet activity</h3>
    <table><thead><tr><th>Date</th><th>Type</th><th>Amount</th><th>Balance after</th><th>Status</th><th>Note</th></tr></thead>
    <tbody>${txRows || '<tr class="empty-row"><td colspan="6">No wallet activity yet.</td></tr>'}</tbody></table>
  </div>`;
}

// Pass 21 — HIPAA BAA & Terms signing (rendered inside the Subscribe
// tab, below the Billing & Wallet section). `b` is the GET /baa view.
// The BAA text is shown in full before signing; after signing it shows
// who signed and when, with the signed PDF to download.
function baaSectionHtml(b) {
  if (!b) return '';
  if (b.signed && b.signature) {
    const s = b.signature;
    return `
  <div class="card">
    <h2>HIPAA BAA &amp; Terms <span class="pill ok">Signed</span></h2>
    <p><strong>BAA signed on ${esc((s.signed_at || '').slice(0, 10))} by ${esc(s.signed_by_name)}${s.signed_by_title ? ` (${esc(s.signed_by_title)})` : ''}</strong> — terms version ${esc(b.termsVersion || 'v1')}.</p>
    <p class="muted">Signing the BAA is the third gate of the live-Stedi unlock (NPI verified + paid + wallet topped up + BAA signed). Your signed copy: ${b.pdfUrl ? `<a href="${esc(b.pdfUrl)}" target="_blank" rel="noopener">Download the signed BAA (PDF)</a>` : 'available on request.'}</p>
  </div>`;
  }
  return `
  <div class="card">
    <h2>Sign the HIPAA BAA &amp; Terms</h2>
    <p>Live Stedi billing unlocks only after your NPI is verified, your subscription is paid, your wallet is topped up, <strong>and this agreement is signed</strong>. Read it, then sign with your name.</p>
    <div style="max-height:220px;overflow:auto;border:1px solid var(--line,#e0e3e7);border-radius:8px;padding:12px;white-space:pre-wrap;font-size:13px">${esc(b.text || '')}</div>
    <div class="btnrow" style="margin-top:12px">
      <label>Your name <input id="baaName" type="text" autocomplete="name" placeholder="Full name"></label>
      <label>Title <input id="baaTitle" type="text" placeholder="Owner / Administrator"></label>
    </div>
    <div class="btnrow">
      <label>Your email <input id="baaEmail" type="email" autocomplete="email" placeholder="you@yourclinic.com"></label>
      <label>Type your name as your signature <input id="baaSignature" type="text" placeholder="Type your full name"></label>
    </div>
    <div class="btnrow"><button class="btn" type="button" data-action="baa-sign">Sign HIPAA BAA &amp; Terms</button></div>
    <p class="muted">Your signature, the date and time, and your IP address are recorded as the signed agreement. The clinic is solely legally responsible for the accuracy of its medical claims; consumed claim credits are non-refundable.</p>
  </div>`;
}

// Pass 21 — "Refer & Earn $50" (rendered inside the Subscribe tab,
// below the BAA section). `r` is the GET /referral view.
function referralCardHtml(r) {
  if (!r) return '';
  return `
  <div class="card">
    <h2>Refer &amp; Earn $50</h2>
    <p>Share your link with another US ABA clinic. When they subscribe and pay, <strong>$50 is credited to your Prepaid Claim Wallet</strong>.</p>
    <div class="btnrow">
      <input id="referralLink" type="text" readonly value="${esc(r.link)}" style="flex:1;min-width:220px">
      <button class="btn" type="button" data-action="copy-referral-link">Copy link</button>
    </div>
    <p class="muted">Earned so far: <strong>${money((r.earnedCents || 0) / 100)}</strong> (${r.creditedCount || 0} clinic(s) subscribed${(r.pendingCount || 0) > 0 ? ` · ${r.pendingCount} signed up, not paid yet` : ''}).</p>
  </div>`;
}

async function renderSubscribe() {
  const c = clinic();
  const [{ subscription: s }, cfg, walletRes, baaRes, refRes] = await Promise.all([
    get(`/api/clinics/${cid()}/subscription`),
    get('/api/config'),
    // Pass 19 — the wallet is fetched alongside the subscription so
    // the Billing & Wallet section renders below the subscribe card.
    // It is allowed to fail (migration 030 not run yet on this
    // deployment): the tab still renders, with a short note instead
    // of the wallet section.
    get(`/api/clinics/${cid()}/wallet`).catch(() => null),
    // Pass 21 — the BAA status + the referral link render below the
    // wallet section. Both are allowed to fail (migration 032 not
    // run yet): the tab still renders without them.
    get(`/api/clinics/${cid()}/baa`).catch(() => null),
    get(`/api/clinics/${cid()}/referral`).catch(() => null),
  ]);
  const wallet = walletRes && walletRes.wallet;
  const baa = baaRes && baaRes.ok ? baaRes : null;
  const referral = refRes && refRes.ok && refRes.referral ? refRes.referral : null;
  // Status pill: plain English, never a raw internal status. An expired
  // legacy trial reads as "Trial ended", not "trial" (Pass 16).
  const pill = { none: ['', 'Not subscribed'], trial: s.trialExpired ? ['bad', 'Trial ended'] : ['warn', 'Trial'], active: ['ok', 'Active'], paused: ['warn', 'Paused'], cancelled: ['bad', 'Cancelled'] }[s.status] || ['', s.status];
  const checkoutReady = cfg.paddle.configured && cfg.paddle.clientToken;
  const planName = s.planName || planDisplayName(s.plan);
  const trialDate = s.trialEndsAt ? friendlyDate(s.trialEndsAt) : '';
  const actions = [];
  if (s.status === 'none' || s.status === 'cancelled') {
    if (checkoutReady) actions.push(`<button class="btn" data-action="sub-activate">Subscribe — $500/month</button>`);
  }
  if (s.status === 'trial') {
    // LEGACY trial only — the clinic keeps access until trialEndsAt,
    // then must subscribe like everyone else. No new trial can start.
    if (checkoutReady) actions.push(`<button class="btn" data-action="sub-activate">Activate — $500/month</button>`);
    actions.push(`<button class="btn ghost" data-action="sub-cancel">Cancel trial</button>`);
  }
  if (s.status === 'active') {
    actions.push(`<button class="btn ghost" data-action="sub-pause">Pause subscription</button>`);
    actions.push(`<button class="btn danger" data-action="sub-cancel">Cancel subscription</button>`);
  }
  if (s.status === 'paused') {
    actions.push(`<button class="btn" data-action="sub-resume">Resume subscription</button>`);
    actions.push(`<button class="btn danger" data-action="sub-cancel">Cancel subscription</button>`);
  }
  // One clear status line per state — no internal codes, no jargon.
  let statusLine = '';
  if (s.status === 'none') statusLine = `Your clinic is not subscribed yet — pay $500/month to start using Zenvy. Your subscription starts the moment your payment is confirmed.`;
  else if (s.status === 'trial' && !s.trialExpired) statusLine = `Trial access until ${trialDate}. Subscribe before then to keep access with no interruption.`;
  else if (s.status === 'trial' && s.trialExpired) statusLine = `Your trial ended on ${trialDate}. Subscribe now to restore access.`;
  else if (s.status === 'active') statusLine = `Your subscription is active.`;
  else if (s.status === 'paused') statusLine = `Your subscription is paused. Resume it to restore access.`;
  else if (s.status === 'cancelled') statusLine = `Your subscription is cancelled. Subscribe again any time to restart.`;
  // Billing facts: only lines that are true for this state. A trial has
  // no billing date and no auto-renew — those lines belong to an active
  // paid subscription only (Pass 16).
  const facts = [];
  facts.push(`<li><strong>Price:</strong> $500/month, month-to-month — no contract.</li>`);
  if (s.status === 'trial' && !s.trialExpired) facts.push(`<li><strong>Trial ends:</strong> ${trialDate}.</li>`);
  if (s.status === 'trial' && s.trialExpired) facts.push(`<li><strong>Trial ended:</strong> ${trialDate}.</li>`);
  if (s.status === 'active') {
    facts.push(`<li><strong>Auto-renew:</strong> ${s.autoRenew ? 'ON — your subscription renews automatically each month until you cancel it.' : 'OFF.'}</li>`);
    if (s.nextBillingDate) facts.push(`<li><strong>Next billing date:</strong> ${friendlyDate(s.nextBillingDate)}.</li>`);
  }
  if (s.status === 'paused') facts.push(`<li><strong>Auto-renew:</strong> OFF while paused.</li>`);
  facts.push(`<li><strong>Payment method:</strong> ${s.paymentMethodLast4 ? `Card ending in ${esc(s.paymentMethodLast4)}` : 'No card on file — add one at checkout.'}</li>`);
  const checkoutLine = cfg.paddle.configured
    ? `Secure checkout — your card is charged $500/month. Cancel anytime. See our <a href="/refund.html" target="_blank" rel="noopener">Refund Policy</a>.`
    : '<strong>Online checkout is being set up</strong> — the Subscribe button will appear here once checkout is ready. To activate now, email <a href="mailto:billing@zenvydigitals.online">billing@zenvydigitals.online</a> and we will activate your subscription.';
  return `
  <div class="card subscribe-card">
    <div class="sub-status"><h2>Subscribe — Zenvy Billing Platform</h2><span class="pill ${pill[0]}">${pill[1]}</span></div>
    <div class="price-hero">
      <div><span class="price">$${s.priceMonthly}</span><span class="per">/month</span></div>
      <div class="price-note">${esc(c.name)} · ${esc(planName)}</div>
    </div>
    <p>${statusLine}</p>
    <p>${checkoutLine}</p>
    <h3>Billing</h3>
    <ul class="sub-facts">
      ${facts.join('')}
    </ul>
    ${s.cancelAtPeriodEnd ? `<p class="err-text">Cancellation is scheduled — access continues until ${s.nextBillingDate ? friendlyDate(s.nextBillingDate) : 'the end of the current period'}.</p>` : ''}
    <div class="btnrow">${actions.join('')}${s.manageBilling && s.manageBilling.configured ? `<button class="btn ghost" data-action="manage-billing">Manage billing</button>` : ''}</div>
  </div>
  <div class="card">
    <h2>What you get for $500/month</h2>
    <ul class="plan-list">
      <li>Authorizations tracked before they expire (30 / 14 / 7-day alerts)</li>
      <li>Claims scrubbed before submission — a failed scrub blocks the submit</li>
      <li>Denials followed up, oldest first, with appeal deadlines</li>
      <li>Email alert digests, CSV import/export, weekly reports</li>
      <li>Free onboarding and data-import help — we set your clinic up with you</li>
    </ul>
    <h3>Does it pay for itself?</h3>
    <p>One $240 paid claim covers almost half a month. Most clinics recover the $500 from a single overturned denial — if it does not recover more than it costs, you walk away. That is the deal.</p>
    <h3>Honest answers</h3>
    <ul>
      ${s.status === 'none' || s.status === 'cancelled' ? `<li><strong>Free trial:</strong> none — new clinics pay $500/month first to start.</li>` : ''}
      <li><strong>Contract:</strong> none — month-to-month, cancel any time.</li>
      <li><strong>Your data:</strong> export it any time (CSV). We never hold it hostage.</li>
      <li><strong>Real patient data:</strong> only after your BAA is signed — the platform blocks it before then.</li>
    </ul>
  </div>
  ${wallet ? walletSectionHtml(wallet) : `
  <div class="card">
    <h2>Billing &amp; Wallet</h2>
    <p class="muted">The Prepaid Claim Wallet (overage claims, top-ups, plan tiers) is being set up — it appears here once the wallet tables are ready.</p>
  </div>`}
  ${baaSectionHtml(baa)}
  ${referralCardHtml(referral)}`;
}

// ------------------------------------------------------------ automation

async function renderAutomation() {
  // Clinic users see THEIR clinic's automation status (what runs for
  // them); the platform-level rules and Run-now stay Zenvy-owner only.
  if (!isZenvyOwner()) {
    const c = clinic();
    const [alerts, digests] = await Promise.all([
      get(`/api/clinics/${cid()}/alerts`),
      get(`/api/clinics/${cid()}/alert-digests?limit=5`).catch(() => ({ digests: [] })),
    ]);
    const auths = alerts.alerts.authExpiries;
    const deadlines = alerts.alerts.appealDeadlines;
    return `
  <div class="card">
    <h2>Automation — ${esc(c.name)}</h2>
    <p>These checks run for your clinic every morning in the daily sweep. Rules and manual runs are managed by Zenvy — this page shows what is watching out for you.</p>
    <table><thead><tr><th>Automation</th><th>Status</th><th>What it does for you</th></tr></thead>
    <tbody>
      <tr><td><strong>Authorization expiry alerts</strong></td><td>${pillFor(c.alerts_enabled ? 'active' : 'draft')}</td><td>Warns 30 / 14 / 7 days before an authorization ends. ${auths.length ? `<strong>${auths.length} authorization${auths.length === 1 ? '' : 's'} expiring within 30 days.</strong>` : 'Nothing expiring within 30 days.'}</td></tr>
      <tr><td><strong>Appeal deadline alerts</strong></td><td>${pillFor(c.alerts_enabled ? 'active' : 'draft')}</td><td>Warns when a denial's appeal deadline is within 14 days. ${deadlines.length ? `<strong>${deadlines.length} deadline${deadlines.length === 1 ? '' : 's'} coming up.</strong>` : 'No deadlines within 14 days.'}</td></tr>
      <tr><td><strong>Daily email digest</strong></td><td>${pillFor(c.alerts_enabled ? 'active' : 'draft')}</td><td>One email a day (when there is something to report) to ${esc(c.alert_email || 'your alert email')}. ${c.alerts_enabled ? '' : '<strong>Alerts are off for this clinic — turn them on in Settings.</strong>'}</td></tr>
      <tr><td><strong>Claim scrubber</strong></td><td>${pillFor('active')}</td><td>Every claim is scrubbed automatically before it can be submitted — a failed scrub blocks the submit.</td></tr>
    </tbody></table>
  </div>
  <div class="card">
    <h2>Recent digests</h2>
    <table><thead><tr><th>Date</th><th>Items</th><th>Status</th></tr></thead>
    <tbody>${(digests.digests || []).map((d) => `<tr>
      <td>${esc(d.digest_date)}</td><td>${d.itemCount}</td><td>${pillFor(d.status === 'sent' ? 'passed' : d.status === 'failed' ? 'failed' : 'pending')}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="3">No digests yet.</td></tr>'}</tbody></table>
    ${isClinicOwner() ? `<div class="btnrow"><button class="btn ghost" data-action="send-digest">Send today's digest now</button></div>` : ''}
  </div>`;
  }
  const [{ rules }, { runs }] = await Promise.all([
    get('/api/automation/rules'),
    get('/api/automation/runs?limit=20'),
  ]);
  return `
  <div class="card">
    <h2>Automation <span class="pill">Zenvy owner only</span></h2>
    <p>Four rules run every morning in the daily sweep. Turn any rule off and the sweep skips it; run history is below.</p>
    <p class="muted">Daily sweep: automated checks ~07:45 PKT, alert digest ~08:30 PKT — triggered by an external scheduler calling <code>POST /api/internal/run-daily</code> (CRON_SECRET header). Render free has no cron jobs, so the endpoint is the schedule.</p>
    <div class="btnrow"><button class="btn" data-action="run-daily">Run daily sweep now</button></div>
    <table><thead><tr><th>Rule</th><th>On</th><th>Last run</th></tr></thead>
    <tbody>${rules.map((r) => `<tr>
      <td><strong>${esc(r.label)}</strong></td>
      <td><input type="checkbox" data-rule="${esc(r.key)}" ${r.enabled ? 'checked' : ''}></td>
      <td>${esc(r.lastRunAt ? r.lastRunAt.slice(0, 19).replace('T', ' ') : 'never')}</td>
    </tr>`).join('')}</tbody></table>
  </div>
  <div class="card">
    <h2>Run history</h2>
    <table><thead><tr><th>When</th><th>Rule</th><th>Result</th><th>Error</th></tr></thead>
    <tbody>${runs.map((x) => `<tr>
      <td>${esc((x.started_at || '').slice(0, 19).replace('T', ' '))}</td>
      <td>${esc(x.label || x.rule_key)}</td>
      <td class="muted">${esc(JSON.stringify(x.result || {}))}</td>
      <td>${esc(x.error || '')}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="4">No runs yet.</td></tr>'}</tbody></table>
  </div>`;
}

// ------------------------------------------------------------------ costs

async function renderCosts() {
  const { costs } = await get('/api/zenvy/costs');
  return `
  <div class="card">
    <h2>Costs &amp; Model <span class="pill">Zenvy owner only — clinics never see this page</span></h2>
    <p>What the platform costs to run, and what it earns. Price: <strong>$${costs.priceMonthly}/month per clinic</strong> — new clinics pay first, no free trial.</p>
    <table><thead><tr><th>Cost</th><th>Per month</th></tr></thead>
    <tbody>${costs.monthlyCosts.map((c) => `<tr><td>${esc(c.item)}</td><td>${esc(c.cost)}</td></tr>`).join('')}</tbody></table>
    <h3>Profit</h3>
    <table><thead><tr><th>Clinics</th><th>Revenue</th><th>Paddle fees</th><th>Hosting</th><th>Net</th><th></th></tr></thead>
    <tbody>${costs.profit.map((p) => `<tr>
      <td><strong>${p.clinics}</strong></td><td>$${p.revenue.toLocaleString()}</td><td>$${p.paddleFees}</td>
      <td>$${p.hosting}</td><td><strong>$${p.net.toLocaleString()}</strong></td><td>${esc(p.note)}</td>
    </tr>`).join('')}</tbody></table>
    <ul>${costs.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
  </div>`;
}

// ------------------------------------------------------------ test passes
// Pass 18 — Super Admin only. Pending requests are approved for 24h or
// 72h (or rejected); active passes show the hours remaining and can be
// extended or upgraded to paid; expired/locked clinics can be upgraded
// to paid. No "Free Trial" wording anywhere — it is always a Test Pass.

function testPassRemainingText(c) {
  // Hours remaining comes from the overview endpoint (server-computed);
  // the raw expiry is shown as the date (MM/DD/YYYY, US format).
  const h = c.testPassHoursRemaining;
  if (h === null || h === undefined) return '—';
  const totalMinutes = Math.max(0, Math.floor(Number(h) * 60));
  const hh = Math.floor(totalMinutes / 60);
  const mm = totalMinutes % 60;
  if (hh <= 0) return `${mm}m`;
  return mm === 0 ? `${hh}h` : `${hh}h ${mm}m`;
}

/** Pass 22 — "3 hours ago" for the Abandonment Recovery list. */
function timeAgoText(iso) {
  if (!iso) return '—';
  const mins = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const h = Math.floor(mins / 60);
  if (h < 24) {
    const mm = mins % 60;
    return mm === 0 ? `${h}h ago` : `${h}h ${mm}m ago`;
  }
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h ago`;
}

async function renderTestPasses() {
  const [reqs, over, magic] = await Promise.all([
    get('/api/admin/test-pass-requests'),
    get('/api/admin/clinics/overview'),
    // Pass 22 — the Signup & Risk Queue + Abandonment Recovery. It is
    // allowed to fail (migration 034 not run yet on this deployment):
    // the Test Passes tab still renders without the wizard sections.
    get('/api/admin/signup-sessions').catch(() => null),
  ]);
  const pending = (reqs.requests || []).filter((r) => r.status === 'pending');
  const decided = (reqs.requests || []).filter((r) => r.status !== 'pending');
  const counts = over.counts || {};
  const fmtDate = (v) => (v ? friendlyDate(v) : '—');
  return `
  <div class="card">
    <h2>Test Passes <span class="pill">Zenvy owner only — clinics never see this page</span></h2>
    <p>Only a <strong>1-day (24h)</strong> or <strong>3-day (72h)</strong> limited test pass — nothing more, under any circumstances. A pass locks itself the moment it expires; the clinic keeps read-only access to its data until it upgrades to the $500/month paid plan.</p>
    <p><strong>${counts.pendingRequests ?? pending.length}</strong> pending request(s) · <strong>${counts.activeTestPass ?? 0}</strong> active test pass(es) · <strong>${counts.expired ?? 0}</strong> expired / locked · <strong>${counts.paid ?? 0}</strong> paid clinic(s)</p>
  </div>

  <div class="card">
    <h3>Pending requests</h3>
    ${pending.length === 0 ? '<p class="muted">No pending requests.</p>' : `<table><thead><tr><th>Clinic</th><th>Doctor / admin</th><th>Email</th><th>Phone</th><th>NPI</th><th>NPI check</th><th>Asked for</th><th>Requested</th><th>Actions</th></tr></thead><tbody>${pending.map((r) => `<tr>
      <td><strong>${esc(r.clinic_name)}</strong></td><td>${esc(r.doctor_name)}</td><td>${esc(r.email)}${r.business_email && r.business_email !== r.email ? `<br><span class="muted">business: ${esc(r.business_email)}</span>` : ''}</td><td>${esc(r.phone)}</td>
      <td>${esc(r.npi || '—')}</td>
      <td>${r.npi_verification_status === 'verified' ? '<span class="pill ok">NPI verified</span>' : r.npi_verification_status === 'manual_review' ? '<span class="pill warn">Free email — manual review</span>' : r.npi_verification_status === 'failed' ? '<span class="pill bad">NPI failed</span>' : '<span class="pill">Pending</span>'}</td>
      <td>${r.preferred_duration_hours === 24 ? '1 day (24h)' : '3 days (72h)'}</td><td>${fmtDate(r.created_at)}</td>
      <td><div class="btnrow">
        <button class="btn small" type="button" data-action="tp-approve" data-id="${r.id}" data-duration="24">Approve 24h</button>
        <button class="btn small" type="button" data-action="tp-approve" data-id="${r.id}" data-duration="72">Approve 72h</button>
        <button class="btn ghost small" type="button" data-action="tp-reject" data-id="${r.id}">Reject</button>
        ${(r.npi_verification_status === 'manual_review' || r.npi_verification_status === 'failed') ? `<button class="btn ghost small" type="button" data-action="tp-verify-npi" data-id="${r.id}">Mark NPI verified</button>` : ''}
      </div></td></tr>`).join('')}</tbody></table>`}
    ${decided.length > 0 ? `<h3>Decided requests</h3><table><thead><tr><th>Clinic</th><th>Doctor / admin</th><th>Email</th><th>Status</th><th>Decided</th></tr></thead><tbody>${decided.map((r) => `<tr>
      <td><strong>${esc(r.clinic_name)}</strong></td><td>${esc(r.doctor_name)}</td><td>${esc(r.email)}</td>
      <td><span class="pill ${r.status === 'approved' ? 'ok' : 'bad'}">${esc(r.status)}</span></td><td>${fmtDate(r.decided_at)}</td></tr>`).join('')}</tbody></table>` : ''}
  </div>

  <div class="card">
    <h3>Active test passes</h3>
    ${over.active.length === 0 ? '<p class="muted">No active test passes.</p>' : `<table><thead><tr><th>Clinic</th><th>Contact email</th><th>Started</th><th>Expires</th><th>Remaining</th><th>Actions</th></tr></thead><tbody>${over.active.map((c) => `<tr>
      <td><strong>${esc(c.name)}</strong></td><td>${esc(c.contact_email)}</td><td>${fmtDate(c.test_pass_started_at)}</td>
      <td>${fmtDate(c.test_pass_expires_at)}</td><td><strong>${testPassRemainingText(c)}</strong></td>
      <td><div class="btnrow">
        <button class="btn small" type="button" data-action="tp-extend" data-id="${c.id}" data-duration="24">Extend 24h</button>
        <button class="btn small" type="button" data-action="tp-extend" data-id="${c.id}" data-duration="72">Extend 72h</button>
        <button class="btn small" type="button" data-action="tp-activate-paid" data-id="${c.id}">Activate paid</button>
      </div></td></tr>`).join('')}</tbody></table>`}
  </div>

  <div class="card">
    <h3>Expired / locked</h3>
    ${over.expired.length === 0 ? '<p class="muted">No expired or locked test passes.</p>' : `<table><thead><tr><th>Clinic</th><th>Contact email</th><th>Expired</th><th>Actions</th></tr></thead><tbody>${over.expired.map((c) => `<tr>
      <td><strong>${esc(c.name)}</strong></td><td>${esc(c.contact_email)}</td><td>${fmtDate(c.test_pass_expires_at)}</td>
      <td><div class="btnrow"><button class="btn small" type="button" data-action="tp-activate-paid" data-id="${c.id}">Activate paid</button></div></td></tr>`).join('')}</tbody></table>`}
    <h3>Paid clinics</h3>
    ${over.paid.length === 0 ? '<p class="muted">No paid clinics yet.</p>' : `<table><thead><tr><th>Clinic</th><th>Contact email</th><th>Live Stedi</th><th>Actions</th></tr></thead><tbody>${over.paid.map((c) => `<tr><td><strong>${esc(c.name)}</strong></td><td>${esc(c.contact_email)}</td><td>${c.live_stedi_unlocked ? '<span class="pill ok">Unlocked</span>' : '<span class="pill warn">Locked</span>'}</td><td><div class="btnrow">${c.live_stedi_unlocked ? '' : `<button class="btn small" type="button" data-action="tp-unlock-live" data-id="${c.id}">Unlock live Stedi</button>`}</div></td></tr>`).join('')}</tbody></table>`}
  </div>
  ${magicQueueHtml(magic)}`;
}

// Pass 23 — Super Admin "AI Knowledge & Chat Logs" panel (platform
// owner only). The assistant answers ONLY from active ai_knowledge
// rows, so this panel IS the assistant's brain: edit the allowed
// Q&A text anytime, turn the widget on/off with one switch, review
// past conversations + most-asked questions, and work the
// human-escalation tickets. The widget never auto-opens and never
// pops up; Super Admin is notified ONLY for escalations (tickets).
async function renderAiSupport() {
  const [kb, settings, mostAsked, tickets, logs] = await Promise.all([
    get('/api/admin/ai/knowledge'),
    get('/api/admin/ai/settings'),
    get('/api/admin/ai/most-asked'),
    get('/api/admin/ai/tickets?limit=20'),
    get('/api/admin/ai/chat-logs?limit=20'),
  ]);
  const entries = kb.knowledge || [];
  const asked = mostAsked.mostAsked || [];
  const ticketRows = tickets.tickets || [];
  const logRows = logs.logs || [];
  const enabled = settings.widgetEnabled !== false;
  const fmtDate = (v) => (v ? friendlyDate(v) : '—');
  const msgCount = (log) => {
    try {
      const m = typeof log.messages === 'string' ? JSON.parse(log.messages) : log.messages;
      return Array.isArray(m) ? m.length : 0;
    } catch { return 0; }
  };
  const firstSource = (log) => {
    try {
      const m = typeof log.messages === 'string' ? JSON.parse(log.messages) : log.messages;
      return Array.isArray(m) && m[0] && m[0].source ? m[0].source : 'clinic';
    } catch { return 'clinic'; }
  };
  return `
  <div class="card">
    <h2>AI Knowledge &amp; Chat Logs <span class="pill">Zenvy owner only — clinics never see this page</span></h2>
    <p>The support assistant answers <strong>only</strong> from the knowledge entries below (plus the clinic's own real data for denials, AR and authorizations). It can never submit a claim, change a wallet, extend a test pass or touch patient data. Outside the knowledge base it says exactly: “I don't have the exact answer to that—let me connect you with our live support specialist.”</p>
    <p>The widget never auto-opens and never pops up — a clinic opens it only when they want help. You are notified only for escalations (tickets), never for every chat.</p>
    <div class="btnrow" style="align-items:center">
      <strong>Support widget: ${enabled ? '<span class="pill ok">ON</span>' : '<span class="pill bad">OFF</span>'}</strong>
      <button class="btn small" type="button" data-action="ai-widget-toggle" data-enabled="${enabled ? 'true' : 'false'}">${enabled ? 'Turn widget OFF' : 'Turn widget ON'}</button>
    </div>
  </div>

  <div class="card">
    <h3>Knowledge base — what the assistant is allowed to say</h3>
    <p class="muted">Edit an entry and the assistant's answers change immediately — no code change, no redeploy. Turn an entry off to stop the assistant using it (it stays saved). Categories: howto, cpt, stedi, pricing, policy.</p>
    <input id="aiKbEditId" type="hidden" value="">
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px">
      <input id="aiKbTitle" type="text" placeholder="Title — e.g. How to submit a claim" autocomplete="off"
        style="flex:2;min-width:220px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;font-size:15px">
      <select id="aiKbCategory" style="flex:1;min-width:140px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;font-size:15px">
        <option value="howto">howto</option><option value="cpt">cpt</option><option value="stedi">stedi</option>
        <option value="pricing">pricing</option><option value="policy">policy</option>
      </select>
    </div>
    <textarea id="aiKbContent" placeholder="The answer text — only verified facts. Never invent a price, code, rate or policy." rows="4"
      style="width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;font-size:15px;box-sizing:border-box"></textarea>
    <div class="btnrow" style="margin-top:8px">
      <button class="btn small" type="button" data-action="ai-kb-save">Save knowledge entry</button>
      <button class="btn ghost small hidden" type="button" id="aiKbCancel" data-action="ai-kb-cancel">Cancel edit</button>
    </div>
    ${entries.length === 0 ? '<p class="muted">No knowledge entries yet.</p>' : `<table><thead><tr><th>Title</th><th>Category</th><th>Status</th><th>Updated</th><th>Actions</th></tr></thead><tbody>${entries.map((e) => `<tr>
      <td><strong>${esc(e.title)}</strong><br><span class="muted">${esc((e.content || '').slice(0, 120))}${(e.content || '').length > 120 ? '…' : ''}</span></td>
      <td><span class="pill">${esc(e.category)}</span></td>
      <td>${e.is_active ? '<span class="pill ok">Active</span>' : '<span class="pill warn">Off</span>'}</td>
      <td>${fmtDate(e.updated_at)}</td>
      <td><div class="btnrow">
        <button class="btn small" type="button" data-action="ai-kb-edit" data-id="${e.id}">Edit</button>
        <button class="btn ghost small" type="button" data-action="ai-kb-toggle" data-id="${e.id}" data-active="${e.is_active ? 'true' : 'false'}">${e.is_active ? 'Turn off' : 'Turn on'}</button>
        <button class="btn ghost small" type="button" data-action="ai-kb-delete" data-id="${e.id}">Delete</button>
      </div></td></tr>`).join('')}</tbody></table>`}
  </div>

  <div class="card">
    <h3>Most-asked questions</h3>
    ${asked.length === 0 ? '<p class="muted">No chats yet.</p>' : `<ol>${asked.map((a) => `<li><strong>${esc(a.question)}</strong> <span class="muted">— asked ${a.count} time${a.count === 1 ? '' : 's'}</span></li>`).join('')}</ol>`}
  </div>

  <div class="card">
    <h3>Support tickets — human escalations</h3>
    ${ticketRows.length === 0 ? '<p class="muted">No tickets yet. A ticket appears here when a clinic presses “Talk to Human Support”.</p>' : `<table><thead><tr><th>ID</th><th>Summary</th><th>Status</th><th>Priority</th><th>Created</th><th>Actions</th></tr></thead><tbody>${ticketRows.map((t) => `<tr>
      <td><strong>#${t.id}</strong></td>
      <td>${esc((t.summary || '').slice(0, 200))}${(t.summary || '').length > 200 ? '…' : ''}</td>
      <td><span class="pill ${t.status === 'resolved' ? 'ok' : t.status === 'in_progress' ? 'warn' : 'bad'}">${esc(t.status)}</span></td>
      <td><span class="pill ${t.priority === 'high' ? 'bad' : ''}">${esc(t.priority)}</span></td>
      <td>${fmtDate(t.created_at)}</td>
      <td><div class="btnrow">
        ${t.status === 'open' ? `<button class="btn small" type="button" data-action="ai-ticket-status" data-id="${t.id}" data-status="in_progress">Start working</button>` : ''}
        ${t.status !== 'resolved' ? `<button class="btn small" type="button" data-action="ai-ticket-status" data-id="${t.id}" data-status="resolved">Resolve</button>` : ''}
      </div></td></tr>`).join('')}</tbody></table>`}
  </div>

  <div class="card">
    <h3>Past AI conversations</h3>
    ${logRows.length === 0 ? '<p class="muted">No chats yet.</p>' : `<table><thead><tr><th>Started</th><th>Source</th><th>Clinic</th><th>Messages</th><th>Escalated</th><th>Actions</th></tr></thead><tbody>${logRows.map((l) => `<tr>
      <td>${fmtDate(l.started_at)}</td>
      <td><span class="pill">${esc(firstSource(l))}</span></td>
      <td>${l.clinic_id ? `#${l.clinic_id}` : 'Website visitor'}</td>
      <td>${msgCount(l)}</td>
      <td>${l.escalated ? '<span class="pill bad">Yes</span>' : '—'}</td>
      <td><button class="btn small" type="button" data-action="ai-log-view" data-id="${l.id}">View</button></td></tr>`).join('')}</tbody></table>`}
    <div id="aiLogDetail" style="margin-top:12px"></div>
  </div>`;
}

// Pass 22 — Signup & Risk Queue + Abandonment Recovery (rendered inside
// the Test Passes tab, below the pass tables). `m` is the GET
// /api/admin/signup-sessions view (null when migration 034 is not run
// yet — then the sections are skipped, not crashed).
function magicQueueHtml(m) {
  if (!m) return '';
  const sessions = m.sessions || [];
  const abandoned = m.abandoned || [];
  const counts = m.counts || {};
  const passText = (s) => (s.preferredDurationHours === 24 ? '1 day (24h)' : '3 days (72h)');
  const remainText = (s) => {
    if (s.timeRemainingHours === null || s.timeRemainingHours === undefined) return '—';
    const totalMinutes = Math.max(0, Math.floor(Number(s.timeRemainingHours) * 60));
    const hh = Math.floor(totalMinutes / 60);
    const mm = totalMinutes % 60;
    if (hh <= 0) return `${mm}m`;
    return mm === 0 ? `${hh}h` : `${hh}h ${mm}m`;
  };
  const stepText = (s) => ({ step1: 'Step 1 — lookup', otp_pending: 'Step 2 — OTP', verified: 'Verified', active: 'Active', abandoned: 'Abandoned', live: 'Live', frozen: 'Frozen' }[s.status] || s.status);
  return `
  <div class="card">
    <h3>Signup &amp; Risk Queue <span class="pill">Magic NPI wizard</span></h3>
    <p>Every clinic that started the 3-step signup: verified NPI, email type, pass chosen, time left. A free personal email is flagged for manual review — it never blocks the test pass itself. <strong>${counts.total ?? sessions.length}</strong> signup(s) · <strong>${counts.abandoned ?? abandoned.length}</strong> abandoned.</p>
    ${sessions.length === 0 ? '<p class="muted">No wizard signups yet.</p>' : `<table><thead><tr><th>Clinic</th><th>NPI</th><th>Email</th><th>Pass</th><th>Time remaining</th><th>Step</th><th>Actions</th></tr></thead><tbody>${sessions.map((s) => `<tr>
      <td><strong>${esc(s.clinic_name || '—')}</strong>${s.emailType === 'free' ? '<br><span class="pill warn">Free email — manual review</span>' : ''}</td>
      <td>${esc(s.npi || '—')}<br>${s.npiStatus === 'verified' ? '<span class="pill ok">NPI verified</span>' : '<span class="pill bad">NPI failed</span>'}</td>
      <td>${esc(s.work_email || '')}<br><span class="muted">${s.emailType === 'free' ? 'Free email' : 'Work email'}</span></td>
      <td>${passText(s)}</td>
      <td><strong>${remainText(s)}</strong></td>
      <td>${stepText(s)}</td>
      <td><div class="btnrow">
        ${s.testPassState === 'test_pass' ? `<button class="btn small" type="button" data-action="ms-extend" data-id="${s.id}" data-duration="24">Extend 24h</button><button class="btn small" type="button" data-action="ms-extend" data-id="${s.id}" data-duration="72">Extend 72h</button>` : ''}
        ${s.status !== 'frozen' ? `<button class="btn ghost small" type="button" data-action="ms-freeze" data-id="${s.id}">Freeze / Ban</button>` : '<span class="pill bad">Frozen</span>'}
        ${s.clinicId && !s.liveStediUnlocked ? `<button class="btn small" type="button" data-action="ms-approve-live" data-id="${s.id}">Approve for Live Stedi</button>` : ''}
      </div></td></tr>`).join('')}</tbody></table>`}
  </div>

  <div class="card">
    <h3>Abandonment Recovery</h3>
    <p>Clinics that entered their NPI in Step 1 and never finished Step 2 (no OTP for over an hour). Follow up by email or phone — the NPI is already verified, so one nudge can finish the signup.</p>
    ${abandoned.length === 0 ? '<p class="muted">No abandoned signups.</p>' : `<table><thead><tr><th>Clinic</th><th>NPI</th><th>Email</th><th>Phone</th><th>Last step</th><th>Since</th></tr></thead><tbody>${abandoned.map((s) => `<tr>
      <td><strong>${esc(s.clinic_name || '—')}</strong></td><td>${esc(s.npi || '—')}</td><td>${esc(s.work_email || '')}</td><td>${esc(s.phone || '—')}</td>
      <td>${stepText(s)}</td><td>${timeAgoText(s.last_step_at)}</td></tr>`).join('')}</tbody></table>`}
  </div>`;
}

// ----------------------------------------------------------- integrations

async function renderIntegrations() {
  await loadCache(['claims']); // only claimOptions() is used here
  const [{ integrations, simulation, note, split, bridge }, batches] = await Promise.all([
    get('/api/integrations'),
    get(`/api/clinics/${cid()}/edi/batches`),
  ]);
  return `
  <div class="card">
    <h2>Integrations <span class="pill sim">Simulation mode — no live vendor connection yet</span></h2>
    <p>${esc(note)}</p>
    <p><strong>What syncs where:</strong> sessions, attendance, authorizations and the client roster flow in from your EHR; claim status, payments, denials and AR flow back out. For clearinghouses the flows are the EDI transactions (837 claims out; 276/277 status and 835 ERA in).</p>
    <p>${esc(split)}</p>
    <p>${esc(bridge)} <a href="#" data-action="goto-tab" data-tab="import">Import / Export</a> handles ERA files, aging reports and CSVs.</p>
    <p>Connect your own systems yourself on the <a href="#" data-action="goto-tab" data-tab="connections">My Connections</a> page — no waiting on Zenvy, about 5 minutes per system.</p>
    <table><thead><tr><th>Vendor</th><th>What it does</th><th>EDI</th><th>Syncs in →</th><th>Syncs out ←</th><th>Mode</th><th>Authorization steps (clinic must complete)</th><th style="min-width:160px">Zenvy owner</th></tr></thead>
    <tbody>${integrations.map((v) => `<tr>
      <td><strong>${esc(v.label)}</strong><br><span class="muted">${esc(v.kind)}</span></td>
      <td>${esc(v.what)}</td><td>${esc(v.edi)}</td>
      <td><ul>${(v.syncIn || []).map((s) => `<li>${esc(s)}</li>`).join('')}</ul></td>
      <td><ul>${(v.syncOut || []).map((s) => `<li>${esc(s)}</li>`).join('')}</ul></td>
      <td>${pillFor(v.mode === 'live' ? 'passed' : v.mode === 'simulation' ? 'pending' : 'draft')}<br><span class="muted">${esc(v.mode)}</span></td>
      <td><ol>${v.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol></td>
      <td>${isZenvyOwner() ? `
        ${v.mode !== 'simulation' ? `<button class="btn ghost small" data-action="conn-mode" data-id="${v.vendor}" data-mode="simulation">Set simulation</button>` : ''}
        ${v.mode !== 'off' ? `<button class="btn ghost small" data-action="conn-mode" data-id="${v.vendor}" data-mode="off">Turn off</button>` : ''}
        <button class="btn small" data-action="conn-mode" data-id="${v.vendor}" data-mode="live">Request live</button>` : '<span class="muted">Zenvy owner only</span>'}</td>
    </tr>`).join('')}</tbody></table>
  </div>
  <div class="card">
    <h2>EDI — batches &amp; status checks</h2>
    <p>837 claim batches go out through the clearinghouse (simulation for now). 270/271 eligibility references live on each verification; 835 ERA import is on the ERA tab. Use the 276/277 check to ask the clearinghouse where a submitted claim stands.</p>
    ${canWrite() ? `
    <form class="grid" data-form="edi-status-check">
      <label>Claim<select name="claim_id">${(state.cache.claims || []).filter((c) => ['submitted', 'partial', 'paid', 'denied'].includes(c.status)).map((c) => `<option value="${c.id}">#${c.id} · ${esc(c.cpt_code)} · ${esc(c.date_of_service)} · ${esc(c.status)}</option>`).join('') || '<option value="">No submitted claims</option>'}</select></label>
      <button class="btn" type="submit">Run 276/277 check</button>
    </form>
    <div id="ediResult"></div>` : ''}
    <h3>837 batches</h3>
    <table><thead><tr><th>Batch</th><th>Claims</th><th>Billed</th><th>Paid</th></tr></thead>
    <tbody>${batches.batches.map((b) => `<tr>
      <td><strong>${esc(b.batchRef)}</strong> <span class="pill sim">SIM</span></td>
      <td>${b.claimCount}</td><td>${money(b.totalBilled)}</td><td>${money(b.totalPaid)}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="4">No batches yet — submit a claim first.</td></tr>'}</tbody></table>
  </div>`;
}

// ------------------------------------------------------------------ portal

async function renderPortal() {
  const { portal } = await get('/api/portal');
  const d = portal.dashboard;
  const b = portal.branding || {};
  return `
  <div class="card" style="border-left:4px solid #1a73e8">
    <h2>${b.hasLogo ? `<img src="${esc(b.logoDataUrl)}" alt="${esc(b.name)} logo" style="max-height:32px;max-width:140px;vertical-align:middle;margin-right:10px;object-fit:contain;">` : ''}${esc(portal.clinic.name)} — Clinic Portal</h2>
    ${b.tagline ? `<p class="muted" style="margin-top:-6px">${esc(b.tagline)}</p>` : ''}
    <p>Your clinic’s billing at a glance. This view shows only your clinic’s data — nothing from any other clinic.</p>
    <p>Subscription: <strong>${esc(portal.subscription.status)}</strong> · $${portal.subscription.priceMonthly}/month${portal.subscription.trialEndsAt ? ` · trial ends ${esc(friendlyDate(portal.subscription.trialEndsAt))}` : ''}</p>
    <div class="statgrid">
      <div class="stat"><div class="n">${money(d.recoveredThisMonth)}</div><div class="l">Recovered this month</div></div>
      <div class="stat"><div class="n">${money(d.openAr)}</div><div class="l">Open AR (${d.openArClaims} claims)</div></div>
      <div class="stat"><div class="n">${d.openDenials}</div><div class="l">Open denials</div></div>
      <div class="stat"><div class="n">${d.authsExpiring30d}</div><div class="l">Auths expiring in 30 days</div></div>
    </div>
  </div>
  <div class="card">
    <h2>Recent claims</h2>
    <table><thead><tr><th>#</th><th>Patient</th><th>DOS</th><th>CPT</th><th>Billed</th><th>Paid</th><th>Status</th><th>Risk</th></tr></thead>
    <tbody>${portal.claims.map((c) => `<tr>
      <td><strong>#${c.id}</strong></td><td>${esc(c.patient_initials)}</td><td>${esc(c.date_of_service)}</td>
      <td>${esc(c.cpt_code)}</td><td>${money(c.billed_amount)}</td><td>${money(c.paid_amount)}</td>
      <td>${pillFor(c.status)}</td><td>${c.risk_score !== null && c.risk_score !== undefined ? `<strong>${c.risk_score}</strong>` : '<span class="muted">—</span>'}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="8">No claims yet.</td></tr>'}</tbody></table>
  </div>
  <div class="card">
    <h2>Accounts receivable — oldest first</h2>
    <table><thead><tr><th>#</th><th>Patient</th><th>DOS</th><th>CPT</th><th>Balance</th><th>Age</th></tr></thead>
    <tbody>${portal.ar.map((c) => `<tr>
      <td><strong>#${c.id}</strong></td><td>${esc(c.patient_initials)}</td><td>${esc(c.date_of_service)}</td>
      <td>${esc(c.cpt_code)}</td><td>${money(c.balance)}</td><td>${c.age_days} days</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="6">Nothing outstanding.</td></tr>'}</tbody></table>
  </div>
  <div class="card">
    <h2>Alerts</h2>
    ${portal.alerts.authExpiries.length === 0 && portal.alerts.appealDeadlines.length === 0 && (portal.alerts.authUsage || []).length === 0
      ? '<p>Nothing expiring soon.</p>'
      : `${portal.alerts.authExpiries.map((x) => `<div class="alert-item warn">Authorization ${esc(x.auth_number)} (${esc(x.patient_initials)}) ends in <strong>${x.days_left} days</strong>.</div>`).join('')}
         ${(portal.alerts.authUsage || []).map((u) => `<div class="alert-item ${u.level === 'urgent' ? 'bad' : 'warn'}">${esc(u.message)}</div>`).join('')}
         ${portal.alerts.appealDeadlines.map((x) => `<div class="alert-item warn">Denial on claim #${x.claim_id} — appeal deadline in <strong>${x.days_left} days</strong> (${esc(x.appeal_deadline)}).</div>`).join('')}`}
  </div>
  <p class="muted" style="text-align:center">${esc(portal.poweredBy || 'Powered by Zenvy Digitals')}</p>`;
}

const TAB_RENDER = {
  dashboard: renderDashboard, patients: renderPatients, referrals: renderReferrals,
  verifications: renderVerifications,
  // Fragment renderers live in /screens/*.js, loaded AFTER app.js — so
  // their references must resolve at CALL time, not at this map's eval
  // time (a bare reference here throws ReferenceError and kills the app).
  'batch-eligibility': (...a) => renderBatchEligibility(...a),
  agent: (...a) => renderAgent(...a),
  credentialing: (...a) => renderCredentialing(...a),
  authorizations: renderAuthorizations,
  sessions: renderSessions, timesheet: (...a) => renderTimesheet(...a), claims: renderClaims,
  'fee-schedules': renderFeeSchedules, underpayments: renderUnderpayments,
  'payer-rules': renderPayerRules, 'timely-filing': renderTimelyFiling,
  denials: renderDenials,
  appeals: renderAppeals,
  era: renderEra, vault: renderVault, 'era-auto': (...a) => renderEraAuto(...a), ar: renderAr,
  'ar-audit': renderArAudit,
  analytics: (...a) => renderAnalytics(...a),
  copay: (...a) => renderCopay(...a), locations: (...a) => renderLocations(...a),
  import: renderImport,
  audit: renderAudit, settings: renderSettings,
  subscribe: renderSubscribe, automation: renderAutomation, costs: renderCosts,
  'test-passes': renderTestPasses, 'ai-support': renderAiSupport,
  integrations: renderIntegrations, connections: (...a) => renderClinicConnections(...a), portal: renderPortal,
};

/** Settings view when no clinic exists yet (first clinic / demo data). */
function renderNoClinicSettings() {
  return `
  <div class="card">
    <h2>No clinic yet</h2>
    <p>Create your first clinic, or load the demo data to look around first.</p>
    <form class="grid" data-form="add-clinic">
      <label>Clinic name<input name="name" required></label>
      <label>City<input name="city"></label>
      <label>State<input name="state"></label>
      <label>Contact email<input name="contact_email" type="email"></label>
      <button class="btn" type="submit">Create clinic</button>
    </form>
  </div>
  <div class="card">
    <h2>Demo data</h2>
    <p>Load a clearly-labelled sample clinic to show the platform working — no real patients. Remove it any time.</p>
    <div class="btnrow">
      <button class="btn" data-action="demo-load">Load demo data</button>
      <button class="btn danger" data-action="demo-remove">Remove demo data</button>
    </div>
  </div>`;
}

// ------------------------------------------------- Pass 12: fee schedules

function feeScheduleFormHtml(row, pre) {
  const isEdit = !!row;
  const payer = row ? row.payer : (pre ? pre.payer : '');
  const cpt = row ? row.cpt_code : (pre ? pre.cpt : '97153');
  const rate = row ? row.rate : '';
  const eff = row ? (row.effective_from || '') : '';
  const active = row ? !!row.is_active : true;
  return `
  <form class="grid" data-form="${isEdit ? 'edit-fee-schedule' : 'add-fee-schedule'}">
    ${isEdit ? `<input type="hidden" name="fee_id" value="${row.id}">` : ''}
    <label>Payer — exactly as on the patient<input name="payer" required value="${esc(payer)}" placeholder="Aetna"></label>
    <label>CPT<select name="cpt_code">${CPTS.map((c) => `<option ${c === cpt ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
    <label>Rate $/unit<input name="rate" type="number" min="0" step="0.01" required value="${esc(rate)}" placeholder="25.00"></label>
    <label>Effective from<input name="effective_from" type="date" value="${esc(eff)}"></label>
    <label class="check"><input type="checkbox" name="is_active" ${active ? 'checked' : ''}> Active</label>
    <button class="btn" type="submit">${isEdit ? 'Save rate' : 'Add rate'}</button>
    ${isEdit ? `<button class="btn ghost" type="button" data-action="fee-edit-cancel">Cancel</button>` : ''}
  </form>
  <p class="err-text" id="feeErr" style="display:none"></p>`;
}

async function renderFeeSchedules() {
  const { feeSchedules = [] } = await get(`/api/clinics/${cid()}/fee-schedules`);
  const pre = state.feePrefill || null;
  state.feePrefill = null;
  const editRow = state.editFeeId ? feeSchedules.find((f) => f.id === state.editFeeId) : null;
  const owner = isClinicOwner();
  return `
  <div class="card">
    <h2>Fee schedules</h2>
    <p>Your contracted rate per payer + CPT, in dollars per unit. The payer name must match the patient payer name exactly, or the rate will not match any claim.</p>
    ${owner ? feeScheduleFormHtml(editRow, pre) : '<p>Only the clinic owner can add or change rates — viewer and biller accounts are read-only here.</p>'}
    <div class="table-wrap"><table><thead><tr><th>Payer</th><th>CPT</th><th>Rate $/unit</th><th>Effective from</th><th>Active</th><th></th></tr></thead>
    <tbody>${feeSchedules.map((f) => `<tr>
      <td><strong>${esc(f.payer)}</strong></td><td>${esc(f.cpt_code)}</td><td>${money(f.rate)}</td>
      <td>${esc(f.effective_from || '—')}</td>
      <td>${f.is_active ? pillFor('active') : '<span class="pill">inactive</span>'}</td>
      <td>${owner ? `
        <button class="btn ghost small" data-action="edit-fee-schedule" data-id="${f.id}">Edit</button>
        <button class="btn danger small" data-action="delete-fee-schedule" data-id="${f.id}">Delete</button>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="6">No fee schedules yet — add the contracted rate for each payer + CPT.</td></tr>'}</tbody></table></div>
  </div>`;
}

// -------------------------------------------------- Pass 12: underpayments

async function renderUnderpayments() {
  const r = await get(`/api/clinics/${cid()}/underpayments`);
  const underpaid = (r.underpaid || []).slice().sort((a, b) => (b.shortfall || 0) - (a.shortfall || 0));
  const noRate = r.noRate || [];
  const totals = r.totals || { underpaidCount: 0, totalShortfall: 0 };
  const owner = isClinicOwner();
  return `
  <div class="card">
    <h2>Underpayments</h2>
    <p>A paid claim is underpaid when the payer paid less than your contracted rate (fee schedule) × units. Only paid or partial claims with a payment over $0 are checked.</p>
    <div class="statgrid">
      <div class="stat"><div class="n">${totals.underpaidCount}</div><div class="l">claims underpaid</div></div>
      <div class="stat hero"><div class="n">${money(totals.totalShortfall)}</div><div class="l">Total shortfall</div></div>
    </div>
  </div>
  <div class="card">
    <h2>Underpaid claims</h2>
    ${underpaid.length ? `<div class="table-wrap"><table><thead><tr><th>Claim #</th><th>Patient</th><th>Payer</th><th>CPT</th><th>Units</th><th>Billed</th><th>Paid</th><th>Expected</th><th>Shortfall</th></tr></thead>
    <tbody>${underpaid.map((u) => {
      const cls = u.shortfall >= u.expected_amount / 2 ? 'shortfall-red' : 'shortfall-amber';
      return `<tr>
      <td><strong>#${u.claim_id}</strong></td><td>${esc(u.patient_initials)}</td><td>${esc(u.payer || '—')}</td>
      <td>${esc(u.cpt_code)}</td><td>${u.units}</td><td>${money(u.billed_amount)}</td><td>${money(u.paid_amount)}</td>
      <td>${money(u.expected_amount)}</td><td><span class="${cls}">${money(u.shortfall)}</span></td>
    </tr>`;}).join('')}</tbody></table></div>` : '<p>No underpayments found — every paid claim met its contracted rate.</p>'}
  </div>
  <div class="card">
    <h2>No rate on file — these are NOT underpayments</h2>
    <p class="muted">These paid claims have no contracted rate for their payer + CPT, so no shortfall can be computed. Add a rate on the Fee Schedules tab and they will be checked next time.</p>
    ${noRate.length ? `<div class="table-wrap"><table><thead><tr><th>Claim #</th><th>Patient</th><th>Payer</th><th>CPT</th><th>Units</th><th>Paid</th><th></th></tr></thead>
    <tbody>${noRate.map((u) => `<tr>
      <td><strong>#${u.claim_id}</strong></td><td>${esc(u.patient_initials)}</td><td>${esc(u.payer || '—')}</td>
      <td>${esc(u.cpt_code)}</td><td>${u.units}</td><td>${money(u.paid_amount)}</td>
      <td>${owner ? `<button class="btn small" data-action="underpay-add-rate" data-payer="${esc(u.payer || '')}" data-cpt="${esc(u.cpt_code)}">Add rate</button>` : '<span class="muted">Owner only</span>'}</td>
    </tr>`).join('')}</tbody></table></div>` : '<p>Every paid claim has a rate on file.</p>'}
  </div>`;
}

// ------------------------------------------------------- Pass 12: AR audit

function arAuditReportHtml(rep) {
  const buckets = [['0-30', '0–30 days'], ['31-60', '31–60 days'], ['61-90', '61–90 days'], ['90+', '90+ days']];
  const bad = rep.badRows || { count: 0, sample: [] };
  return `
  <div class="card">
    <h2>AR audit result <span class="pill">${esc(rep.source === 'live' ? 'Live data' : 'Uploaded file')}</span></h2>
    <div class="big">${money(rep.totalAr)}</div>
    <p class="muted">Total open AR · ${rep.rowsAnalyzed} row(s) analysed${rep.rowsReceived !== undefined ? ` of ${rep.rowsReceived} received` : ''}</p>
    <div class="statgrid">
      ${buckets.map(([k, label]) => `<div class="stat"><div class="n">${money((rep.bucketTotals || {})[k] || 0)}</div><div class="l">${label} · ${(rep.bucketCounts || {})[k] || 0} claim(s)</div></div>`).join('')}
    </div>
    <h3>At-risk vs actionable</h3>
    <div class="statgrid">
      <div class="stat"><div class="n">${money(rep.atRisk)}</div><div class="l">At-risk $ — 90+ days old or denied (counted once when both apply)</div></div>
      <div class="stat"><div class="n">${money(rep.actionable)}</div><div class="l">Actionable $ — non-denied, 0–90 days</div></div>
    </div>
    <p class="muted">At-risk and actionable are computed from the file/live data only.</p>
    <h3>Top 5 payers</h3>
    <div class="table-wrap"><table><thead><tr><th>Payer</th><th>Claims</th><th>Amount</th></tr></thead>
    <tbody>${(rep.topPayers || []).map((p) => `<tr><td><strong>${esc(p.payer)}</strong></td><td>${p.count}</td><td>${money(p.amount)}</td></tr>`).join('') || '<tr class="empty-row"><td colspan="3">No payers in this report.</td></tr>'}</tbody></table></div>
    <h3>Oldest items — follow up in this order</h3>
    <div class="table-wrap"><table><thead><tr><th>Payer</th><th>Claim</th><th>Patient</th><th>Amount</th><th>Age</th><th>Date of service</th></tr></thead>
    <tbody>${(rep.oldestItems || []).map((it) => `<tr><td>${esc(it.payer)}</td><td>${esc(it.claim || '—')}</td><td>${esc(it.patient || '—')}</td><td><strong>${money(it.amount)}</strong></td><td>${it.ageDays} days</td><td>${esc(it.date || '—')}</td></tr>`).join('') || '<tr class="empty-row"><td colspan="6">No open items.</td></tr>'}</tbody></table></div>
    <h3>Denied claims (${rep.deniedCount} · ${money(rep.deniedTotal)})</h3>
    ${(rep.deniedItems || []).length ? `<div class="table-wrap"><table><thead><tr><th>Claim</th><th>Payer</th><th>Patient</th><th>Amount</th><th>Code</th><th>Reason</th></tr></thead>
    <tbody>${rep.deniedItems.map((it) => `<tr><td>${esc(it.claim || '—')}</td><td>${esc(it.payer)}</td><td>${esc(it.patient || '—')}</td><td><strong>${money(it.amount)}</strong></td><td>${esc(it.denialCode || '—')}</td><td>${esc(it.reason || '')}</td></tr>`).join('')}</tbody></table></div>` : '<p>No denied claims in this report.</p>'}
    <h3>Next actions</h3>
    <ol>${(rep.nextActions || []).map((a) => `<li>${esc(String(a).replace(/^\d+\.\s*/, ''))}</li>`).join('')}</ol>
    ${rep.unmatchedEraLines > 0 ? `<p><strong>${rep.unmatchedEraLines} unmatched ERA payment(s) totalling ${money(rep.unmatchedEraTotal)}</strong> — match them on the ERA tab so the AR above isn't overstated.</p>` : ''}
    ${bad.count > 0 ? `<h3>Rows that could not be used (${bad.count})</h3>
    <p class="muted">These rows were left out of every total. Showing the first ${bad.sample.length}.</p>
    <div class="table-wrap"><table><thead><tr><th>Row</th><th>Reason</th></tr></thead>
    <tbody>${bad.sample.map((b) => `<tr><td>${esc(b.row)}</td><td>${esc(b.reason)}</td></tr>`).join('')}</tbody></table></div>` : ''}
    ${rep.note ? `<p class="muted">${esc(rep.note)}</p>` : ''}
  </div>`;
}

async function renderArAudit() {
  const source = state.arAuditSource || 'upload';
  const rep = state.arAuditReport || null;
  const err = state.arAuditErr || null;
  return `
  <div class="card">
    <h2>AR Audit <span class="pill">self-serve Free AR Audit</span></h2>
    <p>Upload your aging report (CSV) or run the same audit on this clinic's live data. Nothing is stored — the file is analysed and discarded. Every figure is computed from the rows supplied only; no recovery percentage or forecast is estimated.</p>
    <div class="btnrow">
      <button class="btn ${source === 'upload' ? '' : 'ghost'}" data-action="ar-audit-source" data-source="upload">Upload aging report</button>
      <button class="btn ${source === 'live' ? '' : 'ghost'}" data-action="ar-audit-source" data-source="live">Use my live data</button>
    </div>
    <p class="muted" id="arAuditProgress" style="display:none" role="status">Running your AR audit — checking every row…</p>
    ${err ? `<p class="err-text">${esc(err)}</p>` : ''}
    ${source === 'upload' ? `
    <form class="grid" data-form="ar-audit-upload">
      <label>Aging report (CSV file)<input type="file" name="file" accept=".csv,text/csv"></label>
      <label>Or paste CSV text<textarea name="csvText" rows="4" placeholder="payer,claim,patient,amount,date_of_service,denied"></textarea></label>
      <button class="btn" type="submit">Run audit on this file</button>
    </form>
    <p class="err-text" id="arAuditErr" style="display:none"></p>
    <div class="btnrow"><a class="btn ghost" href="data:text/csv;charset=utf-8,payer%2Cclaim%2Cpatient%2Camount%2Cdate_of_service%2Cdenied%0A" download="ar-aging-template.csv">Download blank template (CSV)</a></div>
    <p class="muted">Template headers: payer, claim, patient, amount, date_of_service, denied. Amounts like $1,234.56 work; dates as YYYY-MM-DD or MM/DD/YYYY; denied as yes/no.</p>` : `
    <p>Builds the same report from this clinic's own claims, denials and ERA lines — no file needed.</p>
    <div class="btnrow"><button class="btn" data-action="ar-audit-live">Run audit on live data</button></div>`}
  </div>
  ${rep ? arAuditReportHtml(rep) : ''}`;
}

// ------------------------------------------- Pass 12: payer rules + limits

function payerRuleConfigText(rule) {
  const cfg = rule.config || {};
  switch (rule.rule_type) {
    case 'modifier-required': return `Modifier ${esc(cfg.modifier || '—')} required`;
    case 'units-max': return `At most ${esc(cfg.maxUnits !== undefined && cfg.maxUnits !== null ? cfg.maxUnits : '—')} unit(s) per claim`;
    case 'auth-required': return 'Authorization required on every claim';
    case 'cpt-allowed': return `Allowed CPTs: ${esc((cfg.cptCodes || []).join(', ') || '—')}`;
    case 'note': return esc(cfg.text || '');
    default: return esc(JSON.stringify(cfg));
  }
}

function payerRuleFormHtml(rule, ruleTypes) {
  const isEdit = !!rule;
  const type = rule ? rule.rule_type : (ruleTypes[0] || 'modifier-required');
  const cfg = rule ? (rule.config || {}) : {};
  const cpt = rule ? (rule.cpt_code || '') : '';
  const field = (forType, inner) => `<div data-config-for="${forType}" style="${forType === type ? '' : 'display:none'}">${inner}</div>`;
  return `
  <form class="grid" data-form="${isEdit ? 'edit-payer-rule' : 'add-payer-rule'}">
    ${isEdit ? `<input type="hidden" name="rule_id" value="${rule.id}">` : ''}
    <label>Payer<input name="payer" required value="${esc(rule ? rule.payer : '')}" placeholder="Aetna"></label>
    <label>CPT<select name="cpt_code"><option value="">All CPTs</option>${CPTS.map((c) => `<option value="${c}" ${c === cpt ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
    <label>Rule type<select name="rule_type">${ruleTypes.map((t) => `<option ${t === type ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
    ${field('modifier-required', `<label>Modifier<input name="modifier" value="${esc(cfg.modifier || '')}" placeholder="59"></label>`)}
    ${field('units-max', `<label>Max units<input name="maxUnits" type="number" min="1" step="1" value="${esc(cfg.maxUnits !== undefined && cfg.maxUnits !== null ? cfg.maxUnits : '')}"></label>`)}
    ${field('auth-required', `<p class="muted">No extra setting needed — the rule fires when a claim has no authorization linked.</p>`)}
    ${field('cpt-allowed', `<span>Allowed CPTs</span><span>${CPTS.map((c) => `<label class="check"><input type="checkbox" name="cptCodes" value="${c}" ${(cfg.cptCodes || []).includes(c) ? 'checked' : ''}> ${c}</label>`).join(' ')}</span>`)}
    ${field('note', `<label>Note<textarea name="noteText" rows="2">${esc(cfg.text || '')}</textarea></label>`)}
    <label class="check"><input type="checkbox" name="is_active" ${rule ? (rule.is_active ? 'checked' : '') : 'checked'}> Active</label>
    <button class="btn" type="submit">${isEdit ? 'Save rule' : 'Add rule'}</button>
    ${isEdit ? `<button class="btn ghost" type="button" data-action="rule-edit-cancel">Cancel</button>` : ''}
  </form>
  <p class="err-text" id="prErr" style="display:none"></p>`;
}

/** Show only the config field that belongs to the selected rule type. */
function togglePayerRuleConfig(form) {
  if (!form) return;
  const sel = form.querySelector('select[name="rule_type"]');
  if (!sel) return;
  form.querySelectorAll('[data-config-for]').forEach((el) => {
    el.style.display = el.dataset.configFor === sel.value ? '' : 'none';
  });
}

async function renderPayerRules() {
  const [rulesRes, limitsRes] = await Promise.all([
    get(`/api/clinics/${cid()}/payer-rules`),
    get(`/api/clinics/${cid()}/filing-limits`),
  ]);
  const rules = rulesRes.payerRules || rulesRes.rules || [];
  const ruleTypes = rulesRes.ruleTypes || ['modifier-required', 'units-max', 'auth-required', 'cpt-allowed', 'note'];
  const limits = limitsRes.filingLimits || [];
  const owner = isClinicOwner();
  const editRule = state.editRuleId ? rules.find((x) => x.id === state.editRuleId) : null;
  return `
  <div class="card">
    <h2>Payer rules</h2>
    <p><strong>Rules are your clinic's own settings — Zenvy ships no payer defaults. A rule only fires for the payer and CPT you set.</strong></p>
    <p class="muted">Active rules are checked by the claim scrubber. A "note" rule never fails a scrub — it only warns the biller.</p>
    ${owner ? payerRuleFormHtml(editRule, ruleTypes) : '<p>Only the clinic owner can add or change rules — viewer and biller accounts are read-only here.</p>'}
    <div class="table-wrap"><table><thead><tr><th>Payer</th><th>CPT</th><th>Type</th><th>Rule</th><th>Active</th><th></th></tr></thead>
    <tbody>${rules.map((x) => `<tr>
      <td><strong>${esc(x.payer)}</strong></td>
      <td>${x.cpt_code ? esc(x.cpt_code) : '<span class="muted">All CPTs</span>'}</td>
      <td>${esc(x.rule_type)}</td>
      <td>${payerRuleConfigText(x)}</td>
      <td>${owner ? `<input type="checkbox" data-action="toggle-payer-rule" data-id="${x.id}" ${x.is_active ? 'checked' : ''} aria-label="Rule active">` : (x.is_active ? 'Yes' : 'No')}</td>
      <td>${owner ? `
        <button class="btn ghost small" data-action="edit-payer-rule" data-id="${x.id}">Edit</button>
        <button class="btn danger small" data-action="delete-payer-rule" data-id="${x.id}">Delete</button>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="6">No payer rules yet — the scrubber runs its standard checks only.</td></tr>'}</tbody></table></div>
  </div>
  <div class="card">
    <h2>Filing limits</h2>
    <p class="muted">How many days each payer allows from the date of service to file a claim. A payer with no limit here uses the 365-day default.</p>
    ${owner ? `<form class="grid" data-form="add-filing-limit">
      <label>Payer<input name="payer" required placeholder="Aetna"></label>
      <label>Limit (days)<input name="limit_days" type="number" min="1" step="1" required placeholder="90"></label>
      <button class="btn" type="submit">Add limit</button>
    </form>
    <p class="err-text" id="flErr" style="display:none"></p>` : ''}
    <div class="table-wrap"><table><thead><tr><th>Payer</th><th>Limit (days)</th><th></th></tr></thead>
    <tbody>${limits.map((l) => `<tr>
      <td><strong>${esc(l.payer)}</strong></td><td>${l.limit_days} days</td>
      <td>${owner ? `
        <button class="btn ghost small" data-action="edit-filing-limit" data-id="${l.id}" data-days="${l.limit_days}">Edit</button>
        <button class="btn danger small" data-action="delete-filing-limit" data-id="${l.id}">Delete</button>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="3">No filing limits set — every payer uses the 365-day default.</td></tr>'}</tbody></table></div>
  </div>`;
}

// ------------------------------------------------- Pass 12: timely filing

const BAND_LABEL = { ok: 'OK', 'due-soon': 'Due soon', urgent: 'Urgent', expiring: 'Expiring', expired: 'Expired', filed: 'Filed' };
const BAND_PILL = { ok: 'ok', 'due-soon': 'warn', urgent: 'urgent', expiring: 'bad', expired: 'expired', filed: 'ok' };

function timelyClaimDetailHtml(it) {
  return `
  <div class="card">
    <h2>Claim #${it.claim_id} <span class="pill ${BAND_PILL[it.band] || ''}">${BAND_LABEL[it.band] || esc(it.band)}</span></h2>
    <div class="statgrid">
      <div class="stat"><div class="n">${esc(it.patient_initials)}</div><div class="l">Patient</div></div>
      <div class="stat"><div class="n">${esc(it.payer || '—')}</div><div class="l">Payer</div></div>
      <div class="stat"><div class="n">${esc(it.cpt_code)} · ${it.units} unit(s)</div><div class="l">CPT</div></div>
      <div class="stat"><div class="n">${money(it.billed_amount)}</div><div class="l">Billed</div></div>
      <div class="stat"><div class="n">${esc(it.date_of_service)}</div><div class="l">Date of service</div></div>
      <div class="stat"><div class="n">${esc(it.deadline)}</div><div class="l">Filing deadline (${it.limit_days} days${it.limit_source === 'default-365' ? ' — 365-day default' : ''})</div></div>
      <div class="stat"><div class="n">${it.days_left} day(s)</div><div class="l">Days left</div></div>
      <div class="stat"><div class="n">${it.filed_on_time === true ? 'Yes' : it.filed_on_time === false ? 'No — filed late' : 'Not filed yet'}</div><div class="l">Filed on time</div></div>
    </div>
    <p class="muted">Status: ${esc(it.status)}${it.submitted_at ? ` · submitted ${esc(String(it.submitted_at).slice(0, 10))}` : ''}.</p>
    <div class="btnrow">
      <button class="btn ghost" data-action="goto-tab" data-tab="claims">Open in Claims</button>
      <button class="btn ghost" data-action="timely-claim-close">Close detail</button>
    </div>
  </div>`;
}

async function renderTimelyFiling() {
  const r = await get(`/api/clinics/${cid()}/timely-filing`);
  const items = r.items || [];
  const counts = r.counts || {};
  const attention = r.attention || 0;
  const detail = state.timelyClaimId ? items.find((i) => i.claim_id === state.timelyClaimId) : null;
  return `
  <div class="card">
    <h2>Timely filing</h2>
    <p>Every payer gives a filing window from the date of service — miss it and the denial is unrecoverable. Claims are listed most urgent first; click a row to see the claim detail.</p>
    <div class="statgrid">
      <div class="stat hero"><div class="n">${attention}</div><div class="l">claims need attention</div></div>
      <div class="stat"><div class="n">${counts.ok || 0}</div><div class="l">OK</div></div>
      <div class="stat"><div class="n">${counts['due-soon'] || 0}</div><div class="l">Due soon</div></div>
      <div class="stat"><div class="n">${counts.urgent || 0}</div><div class="l">Urgent</div></div>
      <div class="stat"><div class="n">${counts.expiring || 0}</div><div class="l">Expiring</div></div>
      <div class="stat"><div class="n">${counts.expired || 0}</div><div class="l">Expired</div></div>
      <div class="stat"><div class="n">${counts.filed || 0}</div><div class="l">Filed</div></div>
    </div>
  </div>
  ${detail ? timelyClaimDetailHtml(detail) : ''}
  <div class="card">
    <h2>Claims by deadline</h2>
    ${items.length ? `<div class="table-wrap"><table><thead><tr><th>Claim #</th><th>Patient</th><th>Payer</th><th>Status</th><th>Date of service</th><th>Deadline</th><th>Days left</th><th>Filed on time</th><th>Band</th></tr></thead>
    <tbody>${items.map((it) => `<tr data-action="timely-claim" data-id="${it.claim_id}" style="cursor:pointer" title="Open claim detail">
      <td><strong>#${it.claim_id}</strong></td><td>${esc(it.patient_initials)}</td><td>${esc(it.payer || '—')}</td>
      <td>${pillFor(it.status)}</td><td>${esc(it.date_of_service)}</td>
      <td>${esc(it.deadline)}${it.limit_source === 'default-365' ? `<br><span class="muted">365-day default — <a href="#" data-action="goto-tab" data-tab="payer-rules">set this payer's real limit</a></span>` : `<br><span class="muted">${it.limit_days}-day limit</span>`}</td>
      <td>${it.days_left} day${it.days_left === 1 ? '' : 's'}</td>
      <td>${it.filed_on_time === true ? 'Yes' : it.filed_on_time === false ? 'No' : 'Not filed yet'}</td>
      <td><span class="pill ${BAND_PILL[it.band] || ''}">${BAND_LABEL[it.band] || esc(it.band)}</span></td>
    </tr>`).join('')}</tbody></table></div>` : '<p>No open claims to track — paid claims are done.</p>'}
  </div>`;
}

// ------------------------------------------------------- Pass 12: PWA card

/** Phone app + push alerts card (Pass 12 #54). Renders into every
 *  [data-pwa-card] slot on the current tab (dashboard + settings).
 *  pwa.js calls this on install-prompt / install events when present.
 *  Reads the global pwaStatus that pwa.js maintains; safe to call
 *  before pwa.js has refreshed it (shows the not-set-up states).
 *  Pass 13.2: while VAPID is not configured on the server, the card
 *  says NOTHING about push alerts — it must not announce a missing
 *  feature on every dashboard. The in-app watch alerts (which work
 *  today with no server push) and the install prompt still show. */
function pwaCardHtml() {
  if (typeof pwaStatus === 'undefined' || !pwaStatus) {
    return '<p class="muted">Phone app &amp; alerts are loading…</p>';
  }
  const s = pwaStatus;
  let install = '';
  if (s.installed) install = '<p><strong>Installed on this phone ✓</strong></p>';
  else if (s.installable) install = '<p>Install Zenvy on this phone for one-tap access.</p><div class="btnrow"><button class="btn" data-action="pwa-install">Install app</button></div>';
  let alerts = '';
  if (!s.supported) alerts = '<p>Push alerts aren\'t supported in this browser.</p>';
  else if (!s.vapidConfigured) alerts = ''; // VAPID not set up yet — no line at all (Pass 13.2)
  else if (!s.subscribed) alerts = '<p>Get denial and auth-expiry alerts on this phone, even when the app is closed.</p><div class="btnrow"><button class="btn" data-action="pwa-subscribe">Turn on phone alerts</button></div>';
  else alerts = '<p><strong>Alerts on for this phone</strong></p><div class="btnrow"><button class="btn ghost" data-action="pwa-unsubscribe">Turn off</button></div>';
  const inApp = s.supported ? '<p class="muted">While the app is open, new urgent denials and authorizations expiring within 7 days also alert here.</p>' : '';
  return install + alerts + inApp;
}

function renderPwaCard() {
  document.querySelectorAll('[data-pwa-card]').forEach((slot) => {
    slot.innerHTML = pwaCardHtml();
    // Hide the whole card only when nothing remains in it (Pass 13.2):
    // a dashboard card with an empty slot and no other content goes
    // away entirely; the Settings card keeps its explainer paragraph
    // above the slot, so it stays.
    const card = slot.closest('.card');
    if (card) {
      const hasOther = [...card.children].some((el) => el !== slot && el.tagName !== 'H2' && el.textContent.trim() !== '');
      card.classList.toggle('hidden', slot.innerHTML.trim() === '' && !hasOther);
    }
  });
}

// ------------------------------------------------------------ form handling

function formData(form) {
  const data = {};
  for (const el of new FormData(form).entries()) data[el[0]] = el[1];
  // Unchecked checkboxes must read as false.
  for (const cb of form.querySelectorAll('input[type="checkbox"]')) data[cb.name] = cb.checked;
  return data;
}

document.addEventListener('submit', async (e) => {
  const form = e.target;
  if (!form.dataset || !form.dataset.form) return;
  e.preventDefault();
  const kind = form.dataset.form;
  // Forms owned by screen fragments (branding, credentialing) wire
  // themselves on #tabContent — the global handler must not re-render
  // over them (it would close the inline editor they just opened).
  if (kind === 'branding' || kind === 'add-credential' || kind === 'edit-credential') return;
  try {
    const data = formData(form);
    if (kind === 'setup') {
      await post('/api/auth/register', data);
      const me = await get('/api/auth/me');
      state.user = me.user || me.me || null;
      toast('Owner account created — welcome.');
      return showApp();
    }
    if (kind === 'login') {
      try {
        const r = await post('/api/auth/login', data);
        state.user = r.user;
        toast('Signed in.');
        return showApp();
      } catch (err) {
        // Unverified account: the server says so in the 403 body — send
        // them to the code screen instead of a dead "incorrect" error.
        if (err.body && err.body.needsVerification && err.body.email) {
          toast('Please verify your email first — we sent you a 6-digit code.', true);
          return showVerifyCode(err.body.email, {});
        }
        throw err;
      }
    }
    if (kind === 'subscribe') {
      let r;
      try {
        r = await post('/api/public/start-signup', data);
      } catch (err) {
        // Verified account already exists: take them to sign-in with
        // the email filled in, instead of a 4-second toast they can
        // miss (Pass 16 — proper companies do not dead-end a
        // returning user on the signup form).
        if (err.body && err.body.error && /already exists/.test(err.body.error)) {
          history.replaceState(null, '', location.pathname);
          showLogin(data.email, 'You already have an account — sign in below.');
          return;
        }
        throw err;
      }
      if (r.needsVerification) {
        // The account exists but stays inactive until the emailed code
        // is entered — never sign them in before verification.
        history.replaceState(null, '', location.pathname);
        toast(r.resumed ? 'Welcome back — we sent a fresh 6-digit code to your email.' : 'Account created — check your email for the 6-digit code.');
        return showVerifyCode(r.email, { codeEmailSent: r.codeEmailSent, emailError: r.emailError });
      }
      state.user = r.user;
      history.replaceState(null, '', location.pathname);
      toast('Account created — complete your $500/month subscription to start.');
      return showApp();
    }
    if (kind === 'verify-code') {
      const r = await post('/api/public/verify-email', { email: data.email, code: data.code });
      state.user = r.user;
      history.replaceState(null, '', location.pathname);
      toast('Email verified — welcome to Zenvy. Complete your $500/month subscription on the Subscribe page to start.');
      return showApp();
    }
    if (kind === 'magic-lookup') {
      // Pass 22, Step 1 — Instant Clinic Lookup. The server verifies
      // the NPI live (NPPES) and emails the 6-digit code; a bad NPI
      // is a plain error and no session is created.
      const r = await post('/api/public/signup/lookup', {
        npi: data.npi,
        workEmail: data.workEmail,
        phone: data.phone,
        preferredDurationHours: Number(data.preferredDurationHours),
        website: data.website || '',
      });
      state.magicSignup = {
        sessionId: r.sessionId,
        email: data.workEmail,
        clinic: r.clinic,
        emailType: r.emailType,
        needsSuperAdminVerification: r.needsSuperAdminVerification,
      };
      toast(r.codeEmailSent ? 'Clinic found — check your email for the 6-digit code.' : (r.emailError || 'Clinic found — but we could not send the code. Use "Send a new code" on the next screen.'), !r.codeEmailSent);
      return showMagicOtp();
    }
    if (kind === 'magic-otp') {
      // Pass 22, Step 2 — the code activates the pass immediately and
      // seeds the demo clinic. A wrong/expired code is a plain error
      // and the pass is NOT activated.
      const r = await post('/api/public/signup/verify-otp', { sessionId: Number(data.sessionId), otp: data.otp, website: data.website || '' });
      toast(r.note || 'Test pass activated.');
      return showMagicDone(r);
    }
    if (kind === 'forgot-password') {
      const r = await post('/api/public/forgot-password', { email: data.email });
      toast(r.message || 'If an account exists for that email, a reset code is on its way.');
      return showReset(data.email);
    }
    if (kind === 'reset-password') {
      const r = await post('/api/public/reset-password', { email: data.email, code: data.code, newPassword: data.newPassword });
      toast(r.message || 'Password updated — sign in with your new password.');
      return showLogin();
    }
    if (kind === 'add-patient') {
      await post(`/api/clinics/${cid()}/patients`, data);
      toast('Patient added.');
    } else if (kind === 'edit-patient') {
      // Inline demographics form (state.editPatientId). Empty fields
      // become NULL (an empty string would break the DATE column).
      const { patient_id, ...fields } = data;
      const patchBody = {};
      for (const [k, v] of Object.entries(fields)) {
        patchBody[k] = (typeof v === 'string' && v.trim() === '') ? null : (k === 'gender' || k === 'state' ? String(v).toUpperCase() : v);
      }
      await patch(`/api/clinics/${cid()}/patients/${patient_id}`, patchBody);
      state.editPatientId = null;
      toast('Patient demographics saved.');
    } else if (kind === 'add-referral') {
      await post(`/api/clinics/${cid()}/referrals`, data);
      toast('Referral added.');
    } else if (kind === 'add-verification') {
      await post(`/api/clinics/${cid()}/verifications`, { ...data, patient_id: Number(data.patient_id) });
      toast('Verification added.');
    } else if (kind === 'add-authorization') {
      await post(`/api/clinics/${cid()}/authorizations`, { ...data, patient_id: Number(data.patient_id) });
      toast('Authorization added.');
    } else if (kind === 'add-session') {
      await post(`/api/clinics/${cid()}/sessions`, {
        ...data, patient_id: Number(data.patient_id),
        authorization_id: data.authorization_id ? Number(data.authorization_id) : undefined,
      });
      toast('Session added.');
    } else if (kind === 'session-note') {
      // Pass 20: save the session note. Editing a signed note clears
      // the signature — the form stays open so it can be signed again.
      await post(`/api/clinics/${cid()}/sessions/${data.session_id}/note`, { note_text: data.note_text });
      toast('Note saved — sign it to unblock billing for this session.');
    } else if (kind === 'gw-support') {
      // Pass 24 — dock Human Support form: a real priority ticket via
      // the existing escalate endpoint (sessionId is a fresh support
      // session — no chat log exists for it, so the summary is stored
      // verbatim). Never touches patients, claims or the wallet.
      const sessionId = `gw-support-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
      const r = await post(`/api/clinics/${cid()}/agent/escalate`, {
        sessionId,
        summary: `${data.name} (${data.email}) — ${data.summary}`,
        name: data.name,
        email: data.email,
      });
      const out = document.getElementById('gwSupportResult');
      if (out) out.innerHTML = `<p><span class="pill ok">Ticket #${r.ticketId} created</span></p><p>Thanks — a human from the Zenvy team will reply to ${esc(data.email)}. Your ticket is open with high priority.</p>`;
      toast('Support ticket created.');
    } else if (kind === 'add-claim') {
      await post(`/api/clinics/${cid()}/claims`, {
        ...data, patient_id: Number(data.patient_id),
        authorization_id: data.authorization_id ? Number(data.authorization_id) : undefined,
      });
      toast('Claim added — run the scrubber before submitting.');
    } else if (kind === 'add-denial') {
      await post(`/api/clinics/${cid()}/denials`, { ...data, claim_id: Number(data.claim_id) });
      toast('Denial recorded.');
    } else if (kind === 'clinic-flags') {
      const r = await patch(`/api/clinics/${cid()}`, data);
      state.clinics = state.clinics.map((c) => (c.id === r.clinic.id ? r.clinic : c));
      toast('Settings saved.');
    } else if (kind === 'add-user') {
      await post('/api/auth/register', { ...data, clinic_id: cid() });
      toast('User added.');
    } else if (kind === 'add-clinic') {
      const r = await post('/api/clinics', data);
      state.clinics.push(r.clinic);
      $('#clinicSelect').innerHTML = state.clinics.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
      toast('Clinic created.');
    } else if (kind === 'appeal-generate') {
      const r = await post(`/api/clinics/${cid()}/denials/${data.denial_id}/appeal-draft`, {});
      state.selectedAppeal = r.draft.id;
      toast(`Appeal draft generated (${r.templateLabel}). Edit it before filing.`);
    } else if (kind === 'edit-appeal') {
      await patch(`/api/clinics/${cid()}/appeal-drafts/${data.draft_id}`, { draft_text: data.draft_text, status: data.status });
      state.selectedAppeal = null;
      toast('Appeal draft saved.');
    } else if (kind === 'edi-status-check') {
      const r = await post(`/api/clinics/${cid()}/claims/${data.claim_id}/status-check`, {});
      const box = $('#ediResult');
      if (box) {
        box.innerHTML = `<p><strong>276/277 check:</strong> ${esc(r.answer.message)}<br><span class="muted">276 ref ${esc(r.edi276Ref)} · 277 ref ${esc(r.edi277Ref)} · Simulation mode</span></p>`;
      }
      toast(r.answer.message);
    } else if (kind === 'stedi-status-check') {
      // Pass 17 (Stedi): real-time 276/277. Production only — the
      // server refuses a sandbox call with a plain 409 instead of
      // pretending. Subscriber details are typed per check, never stored.
      const r = await post(`/api/clinics/${cid()}/stedi/claims/${data.claim_id}/stedi-status`, {
        payerId: data.payerId, npi: data.npi, firstName: data.firstName, lastName: data.lastName,
        dateOfBirth: data.dateOfBirth, memberId: data.memberId || undefined,
      });
      const box = $('#stediStatusResult');
      const first = (r.claims && r.claims[0] && r.claims[0].claimStatus) || {};
      if (box) {
        box.innerHTML = `<p><strong>Stedi status:</strong> ${esc(r.status || 'no status returned')}<br><span class="muted">Stedi check ${esc(r.stediCheckId || '')}${first.tradingPartnerClaimNumber ? ` · payer claim ${esc(first.tradingPartnerClaimNumber)}` : ''}${first.amountPaid ? ` · paid ${esc(String(first.amountPaid))}` : ''}</span></p>`;
      }
      state.stediStatusClaim = null;
      toast(r.status ? `Stedi status: ${r.status}` : 'Stedi returned no status for this claim.');
    } else if (kind === 'stedi-eligibility') {
      // Pass 17 (Stedi): real 270/271. The server updates the
      // verification only when Stedi's answer clearly supports it.
      // Validate FIRST: Stedi needs at least one subscriber identifier
      // (member ID, date of birth, or last name). Without one the call
      // goes nowhere and the form just sits there with no answer —
      // say so now, in place, instead of a silent non-result.
      if (!data.memberId && !data.dateOfBirth && !data.lastName) {
        const box = $('#stediEligibilityResult');
        if (box) box.innerHTML = '<p><strong>Stedi eligibility:</strong> enter at least one subscriber identifier — member ID, date of birth, or last name — then run the check again.</p>';
        toast('Enter a member ID, date of birth, or last name first — Stedi needs one to run the check.', true);
        return;
      }
      // Stedi holds an eligibility request up to 120s while it retries
      // the payer, so this call gets a longer client timeout (130s) —
      // the default 30s would cut it off before Stedi answers.
      const r = await post(`/api/clinics/${cid()}/stedi/eligibility`, {
        verification_id: Number(data.verification_id), payerId: data.payerId, npi: data.npi,
        firstName: data.firstName || undefined, lastName: data.lastName || undefined,
        dateOfBirth: data.dateOfBirth || undefined, memberId: data.memberId || undefined,
      }, 130000);
      const box = $('#stediEligibilityResult');
      if (box) {
        box.innerHTML = `<p><strong>Stedi eligibility:</strong> ${esc(r.verdict)}${r.note ? `<br><span class="muted">${esc(r.note)}</span>` : ''}</p>`;
      }
      state.stediEligibilityVerification = null;
      toast(`Stedi eligibility: ${r.verdict}.`);
    } else if (kind === 'era-import') {
      const file = form.querySelector('input[type="file"]').files[0];
      const rows = parseCsv(await readFileAsText(file));
      const r = await post(`/api/clinics/${cid()}/era/import`, { rows });
      $('#eraPreview').innerHTML = `<p><strong>Imported ${r.summary.total} ERA line(s):</strong> ${r.summary.matched} matched, ${r.summary.unmatched} unmatched.</p>`;
      toast(`ERA imported: ${r.summary.matched} matched, ${r.summary.unmatched} unmatched.`);
    } else if (kind === 'era-auto-import') {
      const file = form.querySelector('input[type="file"]').files[0];
      const rows = parseCsv(await readFileAsText(file));
      const r = await post(`/api/clinics/${cid()}/era/import`, { rows, auto_post: !!data.auto_post });
      const box = $('#eraAutoResult');
      if (box) box.innerHTML = `<p><strong>Imported ${r.summary.total} ERA line(s):</strong> ${r.summary.matched} matched (${Math.round(r.summary.matchRate * 100)}% match rate), ${r.summary.autoPosted} auto-posted, ${r.summary.unmatched} unmatched.</p>`;
      toast(`ERA imported: ${r.summary.matched} matched, ${r.summary.autoPosted} auto-posted.`);
    } else if (kind === 'batch-eligibility') {
      // NOTE: app.js formData() collapses same-name checkboxes, so read
      // the checked boxes directly instead of using `data`.
      const patientIds = [...form.querySelectorAll('input[name="patient_ids"]:checked')].map((cb) => Number(cb.value));
      const r = await post(`/api/clinics/${cid()}/verifications/batch`, { patient_ids: patientIds });
      toast(`Batch verification started: ${r.summary.created} created, ${r.summary.skipped} already pending.`);
    } else if (kind === 'record-verification-result') {
      if (data.coverage_start && data.coverage_end && data.coverage_end < data.coverage_start) {
        toast('Coverage end cannot be before coverage start.', true);
        return;
      }
      const body = { coverage_start: data.coverage_start || null, coverage_end: data.coverage_end || null, notes: data.notes || null };
      if (data.result === 'eligible') body.status = 'eligible';
      else if (data.result === 'not_eligible') body.status = 'ineligible';
      else if (data.result === 'needs_info') { body.status = 'pending'; body.notes = `Needs info — ${data.notes || 'waiting on the payer.'}`; }
      await patch(`/api/clinics/${cid()}/verifications/${data.verification_id}`, body);
      toast('Verification result recorded.');
    } else if (kind === 'add-location') {
      await post(`/api/clinics/${cid()}/locations`, { name: data.name, city: data.city, state: data.state, timezone: data.timezone });
      toast('Location added.');
    } else if (kind === 'edit-location') {
      const body = {};
      for (const f of ['name', 'city', 'state', 'timezone']) if (data[f]) body[f] = data[f];
      if (data.is_primary) body.is_primary = true;
      await patch(`/api/clinics/${cid()}/locations/${data.location_id}`, body);
      toast('Location updated.');
    } else if (kind === 'record-copay-payment') {
      const body = {
        patient_id: Number(data.patient_id), amount: Number(data.amount),
        method: data.method || 'phone', paid_at: data.paid_at || undefined, notes: data.notes || undefined,
      };
      if (data.claim_id) body.claim_id = Number(data.claim_id);
      await post(`/api/clinics/${cid()}/copay/payments`, body);
      toast('Copay payment recorded.');
    } else if (kind === 'assign-location') {
      const body = { location_id: data.location_id ? Number(data.location_id) : null };
      if (data.patient_id) { body.entity = 'patient'; body.id = Number(data.patient_id); }
      else if (data.claim_id) { body.entity = 'claim'; body.id = Number(data.claim_id); }
      else if (data.authorization_id) { body.entity = 'authorization'; body.id = Number(data.authorization_id); }
      else { toast('Choose a patient, claim or authorization to assign.', true); return; }
      await post(`/api/clinics/${cid()}/locations/assign`, body);
      toast('Location assigned.');
    } else if (kind === 'conn-credentials') {
      const vendor = form.dataset.vendor;
      const fields = {};
      for (const el of new FormData(form).entries()) fields[el[0]] = el[1];
      await post(`/api/clinics/${cid()}/connections/${vendor}/credentials`, { fields });
      toast('Credentials saved (encrypted). Test the connection next.');
    } else if (kind === 'conn-sync') {
      const vendor = form.dataset.vendor;
      const body = {};
      for (const f of ['sync_enabled', 'sync_sessions', 'sync_authorizations', 'sync_claims', 'sync_era']) {
        if (data[f] !== undefined) body[f] = !!data[f];
      }
      await patch(`/api/clinics/${cid()}/connections/${vendor}`, body);
      toast('Sync settings saved.');
    } else if (kind === 'change-password') {
      await post('/api/auth/change-password', { currentPassword: data.currentPassword, newPassword: data.newPassword });
      toast('Password changed — you are signed out everywhere else.');
    } else if (kind === 'add-fee-schedule' || kind === 'edit-fee-schedule') {
      const isEdit = kind === 'edit-fee-schedule';
      const body = {
        payer: data.payer, cpt_code: data.cpt_code, rate: Number(data.rate),
        effective_from: data.effective_from || null, is_active: !!data.is_active,
      };
      try {
        if (isEdit) {
          await patch(`/api/clinics/${cid()}/fee-schedules/${data.fee_id}`, body);
          state.editFeeId = null;
          toast('Fee schedule updated.');
        } else {
          await post(`/api/clinics/${cid()}/fee-schedules`, body);
          toast('Fee schedule added.');
        }
      } catch (err) {
        const box = $('#feeErr');
        if (box) { box.textContent = err.message; box.style.display = 'block'; }
        else toast(err.message, true);
        return;
      }
    } else if (kind === 'ar-audit-upload') {
      const file = form.querySelector('input[type="file"]').files[0];
      const ta = form.querySelector('textarea[name="csvText"]');
      const prog = document.getElementById('arAuditProgress');
      const submitBtn = form.querySelector('button[type="submit"]');
      try {
        let csvText = ta ? ta.value : '';
        if (file) csvText = await readFileAsText(file);
        if (!csvText.trim()) throw new Error('Upload a CSV file or paste your aging report first.');
        // Progress (B8c): the audit takes >8 s on live data with no
        // feedback. Show progress and disable the button while it runs.
        if (prog) prog.style.display = 'block';
        if (submitBtn) submitBtn.disabled = true;
        const r = await post(`/api/clinics/${cid()}/ar-audit`, { csvText });
        state.arAuditReport = r.report;
        state.arAuditSource = 'upload';
        state.arAuditErr = null;
        toast('AR audit ready.');
      } catch (err) {
        if (prog) prog.style.display = 'none';
        if (submitBtn) submitBtn.disabled = false;
        const box = $('#arAuditErr');
        if (box) { box.textContent = err.message; box.style.display = 'block'; }
        else toast(err.message, true);
        return;
      }
    } else if (kind === 'add-payer-rule' || kind === 'edit-payer-rule') {
      const isEdit = kind === 'edit-payer-rule';
      const cfg = {};
      if (data.rule_type === 'modifier-required') cfg.modifier = (data.modifier || '').trim();
      else if (data.rule_type === 'units-max') cfg.maxUnits = Number(data.maxUnits);
      else if (data.rule_type === 'cpt-allowed') cfg.cptCodes = [...form.querySelectorAll('input[name="cptCodes"]:checked')].map((cb) => cb.value);
      else if (data.rule_type === 'note') cfg.text = (data.noteText || '').trim();
      const body = { payer: data.payer, cpt_code: data.cpt_code || null, rule_type: data.rule_type, config: cfg, is_active: !!data.is_active };
      try {
        if (isEdit) {
          await patch(`/api/clinics/${cid()}/payer-rules/${data.rule_id}`, body);
          state.editRuleId = null;
          toast('Payer rule updated.');
        } else {
          await post(`/api/clinics/${cid()}/payer-rules`, body);
          toast('Payer rule added.');
        }
      } catch (err) {
        const box = $('#prErr');
        if (box) { box.textContent = err.message; box.style.display = 'block'; }
        else toast(err.message, true);
        return;
      }
    } else if (kind === 'add-filing-limit') {
      try {
        await post(`/api/clinics/${cid()}/filing-limits`, { payer: data.payer, limit_days: Number(data.limit_days) });
        toast('Filing limit added.');
      } catch (err) {
        const box = $('#flErr');
        if (box) { box.textContent = err.message; box.style.display = 'block'; }
        else toast(err.message, true);
        return;
      }
    } else if (kind === 'csv-import') {
      const file = form.querySelector('input[type="file"]').files[0];
      const rows = parseCsv(await readFileAsText(file));
      const type = data.type;
      const prev = await post(`/api/clinics/${cid()}/import/${type}/preview`, { rows });
      const box = $('#csvPreview');
      box.innerHTML = `
        <p><strong>Preview:</strong> ${prev.summary.ready} ready, ${prev.summary.needsFixing} need fixing, ${prev.summary.duplicates} duplicates.</p>
        <table><thead><tr><th>Row</th><th>Status</th><th>Issues</th></tr></thead>
        <tbody>${prev.preview.map((v, i) => `<tr><td>${i + 1}</td><td>${pillFor(v.status === 'ready' ? 'passed' : v.status === 'duplicate' ? 'pending' : 'failed')}</td><td>${esc(v.errors.join('; '))}</td></tr>`).join('')}</tbody></table>
        ${prev.summary.ready > 0 ? `<div class="btnrow"><button class="btn" id="csvDoImport">Import ${prev.summary.ready} ready row(s)</button></div>` : ''}`;
      const btn = $('#csvDoImport');
      if (btn) {
        btn.onclick = async () => {
          try {
            const r2 = await post(`/api/clinics/${cid()}/import/${type}`, { rows });
            toast(`Imported: ${r2.inserted} inserted, ${r2.skipped} skipped, ${r2.failed.length} failed.`);
            state.cache = {};
            renderTab();
          } catch (err2) { toast(err2.message, true); }
        };
      }
      return; // preview only; do not re-render yet
    }
    state.cache = {};
    renderTab();
  } catch (err) {
    toast(err.message, true);
  }
});

// ------------------------------------------------------------ click actions

/** Two-step destructive buttons (Pass 13.2, B2): a single stray click
 *  must never wipe data. window.confirm() alone is not enough — a
 *  headless browser auto-accepts it, so one accidental click on
 *  "Remove sample data" deleted the test clinic's sample rows
 *  mid-test (audit "remove demo", 02:01 PKT). First click only ARMS
 *  the button (label changes, 6-second window); only a second,
 *  deliberate click on the same button runs the action. The button is
 *  re-created on every render, so no armed state ever survives a
 *  re-render. */
const ARM_MS = 6000;
function armButton(btn, armLabel) {
  if (btn.dataset.armed === '1') {
    btn.dataset.armed = '';
    btn.textContent = btn.dataset.origLabel || 'Remove';
    clearTimeout(btn._armTimer);
    return true; // second click — proceed
  }
  btn.dataset.origLabel = btn.textContent;
  btn.dataset.armed = '1';
  btn.textContent = armLabel;
  clearTimeout(btn._armTimer);
  btn._armTimer = setTimeout(() => {
    btn.dataset.armed = '';
    btn.textContent = btn.dataset.origLabel || 'Remove';
  }, ARM_MS);
  return false; // first click — armed only
}

document.addEventListener('click', async (e) => {
  const tabBtn = e.target.closest('[data-tab]');
  if (tabBtn) {
    state.tab = tabBtn.dataset.tab;
    state.cache = {};
    renderTab();
    return;
  }
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  // Pass 14.3: an anchor (<a href="#">) handled here must never take
  // its default navigation. Without preventDefault the click sets the
  // hash to "#" and the hashchange listener re-renders the sign-in
  // screen — wiping the screen this handler just showed. That made
  // "Forgot password?" look dead on both preview and production (the
  // reset form flashed open, then the login form came straight back),
  // and it broke "Send a new code" the same way. Buttons have no
  // default navigation, so this only changes anchor clicks.
  if (btn.tagName === 'A') e.preventDefault();
  // Actions owned by screen fragments (credentialing, branding) wire
  // themselves on #tabContent — the global handler must not re-render
  // over them (it would close the inline editor they just opened).
  if (action.startsWith('cred-') || action.startsWith('brand-')) return;
  const id = btn.dataset.id;
  try {
    if (action === 'goto-tab') {
      gwClosePops();
      state.tab = btn.dataset.tab;
      state.cache = {};
      renderTab();
      return;
    } else if (action === 'claims-category') {
      // Pass 24 — Gmail-style claims category tab: filter the table
      // to that category (counts are live, computed from the list).
      state.claimsCategory = btn.dataset.cat || 'all';
      state.cache = {};
      renderTab();
      return;
    } else if (action === 'gw-calc') {
      // Pass 24 — dock unit calculator: same 15-minute rule as the
      // Timesheet Converter, computed in the browser, never submitted.
      const start = document.getElementById('gwCalcStart');
      const end = document.getElementById('gwCalcEnd');
      const cpt = document.getElementById('gwCalcCpt');
      const out = document.getElementById('gwCalcResult');
      if (!out) return;
      const r = gwCalcUnits(start ? start.value : '', end ? end.value : '');
      if (r.error) { out.innerHTML = `<p><strong>${esc(r.error)}</strong></p>`; return; }
      out.innerHTML = `<div class="gw-result"><div class="n">${r.units} unit${r.units === 1 ? '' : 's'}</div><div>${r.minutes} minutes · CPT ${esc(cpt ? cpt.value : '97153')} · ${r.leftoverMinutes ? `${r.leftoverMinutes} min unbilled (partial block, never rounded up)` : 'no leftover minutes'}</div></div>`;
      return;
    } else if (action === 'set-primary-location') {
      await patch(`/api/clinics/${cid()}/locations/${id}`, { is_primary: true });
      toast('Primary location updated.');
    } else if (action === 'delete-location') {
      if (!confirm('Deleting a location unlinks its patients, claims and authorizations back to the main location — nothing is deleted with it.')) return;
      await del(`/api/clinics/${cid()}/locations/${id}`);
      toast('Location deleted.');
    } else if (action === 'conn-test') {
      const r = await post(`/api/clinics/${cid()}/connections/${id}/test`, {});
      toast(r.reason || (r.testResult === 'passed' ? 'Connection test passed.' : 'Connection test failed.'), r.testResult !== 'passed');
    } else if (action === 'conn-delete') {
      if (!confirm('Remove the saved credentials for this system? The connection goes back to “not connected”.')) return;
      await del(`/api/clinics/${cid()}/connections/${id}`);
      toast('Credentials removed.');
    } else if (action === 'sign-out-everywhere') {
      if (!confirm('Sign out everywhere? Your sessions on every device end, including this one — you will need to sign in again.')) return;
      await post('/api/auth/sessions/revoke-all', {});
      state.user = null;
      state.clinics = [];
      state.clinicId = null;
      closeUserMenu();
      history.replaceState(null, '', location.pathname);
      $('#appView').classList.add('hidden');
      $('#whoBox').classList.add('hidden');
      const chip = document.getElementById('sideUserChip');
      if (chip) chip.classList.add('hidden');
      $('#clinicPicker').classList.add('hidden');
      showLogin();
      return;
    } else if (action === 'edit-patient') {
      // Opens the inline demographics form in the Patients card
      // (state.editPatientId) — never native prompt() dialogs: they
      // auto-cancel in automated browsers and cannot be typed into.
      state.editPatientId = Number(id);
    } else if (action === 'patient-edit-cancel') {
      state.editPatientId = null;
    } else if (action === 'delete-patient') {
      if (!confirm('Delete this patient? Their referrals are unlinked and closed.')) return;
      await del(`/api/clinics/${cid()}/patients/${id}`);
      toast('Patient deleted.');
    } else if (action === 'discharge-patient') {
      await patch(`/api/clinics/${cid()}/patients/${id}`, { status: 'discharged' });
      toast('Patient discharged.');
    } else if (action === 'delete-referral') {
      if (!confirm('Delete this referral?')) return;
      await del(`/api/clinics/${cid()}/referrals/${id}`);
      toast('Referral deleted.');
    } else if (action === 'convert-referral') {
      const payer = prompt('Payer for the new patient (optional):', '') || undefined;
      const memberId = prompt('Member ID for the new patient (optional):', '') || undefined;
      const r = await post(`/api/clinics/${cid()}/referrals/${id}/convert`, { payer, member_id: memberId });
      toast(`Referral converted — patient ${r.patient.initials} created.`);
    } else if (action === 'use-units') {
      const n = prompt('How many units were used?', '1');
      if (n === null) return;
      const used = Number(btn.dataset.used || 0) + Number(n);
      if (!Number.isFinite(used) || used < 0) { toast('Enter a valid number of units.', true); return; }
      await patch(`/api/clinics/${cid()}/authorizations/${id}`, { units_used: used });
      toast('Units updated.');
    } else if (action === 'delete-auth') {
      if (!confirm('Delete this authorization? Its sessions are unlinked and kept.')) return;
      const r = await del(`/api/clinics/${cid()}/authorizations/${id}`);
      toast(`Authorization deleted (${r.sessionsUnlinked || 0} session(s) unlinked).`);
    } else if (action === 'delete-session') {
      if (!confirm('Delete this session?')) return;
      await del(`/api/clinics/${cid()}/sessions/${id}`);
      toast('Session deleted.');
    } else if (action === 'session-to-claim') {
      const r = await post(`/api/clinics/${cid()}/sessions/${id}/create-claim`, {});
      toast(`Draft claim #${r.claim.id} created — add the billed amount, then scrub.`);
    } else if (action === 'session-note') {
      // Pass 20: open the inline note form for this session.
      state.noteSessionId = Number(id);
    } else if (action === 'session-note-cancel') {
      state.noteSessionId = null;
    } else if (action === 'sign-session-note') {
      // Pass 20: save the note text first (when the inline form is
      // open), then sign it. One tap unblocks the claim.
      const box = document.getElementById('sessionNoteText');
      const text = box ? box.value.trim() : '';
      if (text) await post(`/api/clinics/${cid()}/sessions/${id}/note`, { note_text: text });
      await post(`/api/clinics/${cid()}/sessions/${id}/sign-note`, {});
      state.noteSessionId = null;
      toast('Note signed — this session can now be billed.');
    } else if (action === 'appeal-pdf') {
      // Pass 20: one-click appeal PDF for a denied claim. The letter
      // is also saved as an appeal draft (Denials tab). Download
      // only — return early so renderTab() does not wipe anything.
      const r = await fetch(`/api/clinics/${cid()}/claims/${id}/appeal-pdf`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', cache: 'no-store' });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        toast(j.error || `Appeal PDF failed (${r.status}).`, true);
        return;
      }
      const blob = await r.blob();
      const cd = r.headers.get('content-disposition') || '';
      const m = cd.match(/filename="([^"]+)"/);
      const name = m ? m[1] : `zenvy-appeal-claim-${id}.pdf`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('Appeal PDF downloaded — review it before filing. A draft was saved in Denials.');
      return;
    } else if (action === 'ts-calculate') {
      // Timesheet Converter (Pass 15): preview only — paint the result
      // in place and return early, so the tail's renderTab() does not
      // wipe the form the user just filled in.
      if (typeof timesheetCollectForm !== 'function') { toast('Timesheet screen is not loaded — reload the page.', true); return; }
      const body = timesheetCollectForm();
      if (!body) { toast('Fill in the timesheet first.', true); return; }
      const r = await post(`/api/clinics/${cid()}/timesheet/convert`, { ...body, create: false });
      r.patient_id = body.patient_id; // keeps the patient selected if the tab re-renders
      timesheetShowResult(r);
      return;
    } else if (action === 'ts-create') {
      // Same early return: the created session is painted in place.
      if (typeof timesheetCollectForm !== 'function') { toast('Timesheet screen is not loaded — reload the page.', true); return; }
      const body = timesheetCollectForm();
      if (!body) { toast('Fill in the timesheet first.', true); return; }
      try {
        const r = await post(`/api/clinics/${cid()}/timesheet/convert`, { ...body, create: true });
        r.patient_id = body.patient_id;
        timesheetShowCreated(r);
        toast(`Session #${r.session.id} created — completed.`);
      } catch (err) {
        // 409: a blocking check appeared between Calculate and Create —
        // show the checks in place instead of wiping the form.
        if (err.body && Array.isArray(err.body.checks)) {
          err.body.patient_id = body.patient_id;
          timesheetShowResult(err.body);
        }
        toast(err.message, true);
      }
      return;
    } else if (action === 'ts-create-claim') {
      const r = await post(`/api/clinics/${cid()}/sessions/${id}/create-claim`, {});
      toast(`Draft claim #${r.claim.id} created — add the billed amount, then scrub.`);
      // Fall through: the tail re-renders the tab so the new claim shows.
    } else if (action === 'scrub-claim') {
      const r = await post(`/api/clinics/${cid()}/claims/${id}/scrub`, {});
      const warns = (r.scrub.errors || []).filter((x) => x.severity === 'warning');
      if (!r.scrub.passed) {
        toast(`Scrub failed: ${r.scrub.errors.filter((x) => x.severity === 'error').map((x) => x.message).join(' ')}`, true);
      } else if (warns.length) {
        toast(`Scrub passed with warnings — ${warns.map((x) => x.message).join(' ')}`);
      } else {
        toast('Scrub passed — claim is ready to submit.');
      }
    } else if (action === 'score-claim') {
      const r = await post(`/api/clinics/${cid()}/claims/${id}/risk`, {});
      toast(`Denial risk ${r.risk.score}/100 (${r.risk.band}) — ${r.risk.factors.length} factor(s).`, r.risk.band === 'high');
    } else if (action === 'edi-status-check') {
      const r = await post(`/api/clinics/${cid()}/claims/${id}/status-check`, {});
      toast(`${r.answer.message} (277 ref ${r.edi277Ref}, simulation)`);
    } else if (action === 'appeal-edit') {
      state.selectedAppeal = Number(id);
    } else if (action === 'appeal-edit-cancel') {
      state.selectedAppeal = null;
    } else if (action === 'appeal-file') {
      const r = await post(`/api/clinics/${cid()}/appeal-drafts/${id}/file`, {});
      toast(`Appeal filed — denial is now ${r.denialStatus}.`);
    } else if (action === 'appeal-delete') {
      if (!confirm('Delete this appeal draft? The denial itself is kept.')) return;
      await del(`/api/clinics/${cid()}/appeal-drafts/${id}`);
      toast('Appeal draft deleted.');
    } else if (action === 'conn-mode') {
      const r = await post(`/api/integrations/${id}/mode`, { mode: btn.dataset.mode });
      toast(`${r.vendor}: mode is now ${r.mode}.`);
    } else if (action === 'submit-claim') {
      const r = await post(`/api/clinics/${cid()}/claims/${id}/submit`, {});
      toast(`Submitted (simulation) — batch ${r.claim.clearinghouse_batch_ref}, payer claim ${r.claim.payer_claim_number}.`);
    } else if (action === 'download-837p') {
      // EDI 837P download (Pass 15): a real X12 file of the ticked
      // READY claims. Download only — the file is never submitted
      // anywhere by Zenvy; the clinic uploads it to Office Ally /
      // Availity themselves. The billing NPI / Tax ID are typed per
      // download and never stored. Return early so the tail's
      // renderTab() does not wipe the ticked boxes.
      // Pass 15.1: errors go in the panel's own box (they stay until
      // fixed) instead of a 4-second toast, and the identifiers are
      // checked in the browser first so a wrong number gets an
      // instant, visible answer naming the exact field.
      const ids = [...document.querySelectorAll('.claim837:checked')].map((x) => Number(x.value)).filter((n) => n > 0);
      if (ids.length === 0) { setEdiError('Tick at least one ready claim to download. Run Scrub on a draft claim first if none are ready.'); return; }
      const pick = (elId) => { const el = document.getElementById(elId); return el ? el.value.trim() : ''; };
      const prov = validateEdiProvider({ npi: pick('ediNpi'), taxId: pick('ediTaxId'), taxonomy: pick('ediTaxonomy'), diagnosis: pick('ediDiagnosis') });
      if (!prov.ok) { setEdiError(prov.message, prov.field); return; }
      const qs = new URLSearchParams({
        ids: ids.join(','),
        npi: prov.npi, taxId: prov.taxId,
        taxonomy: prov.taxonomy, diagnosis: prov.diagnosis,
      });
      const r = await fetch(`/api/clinics/${cid()}/claims/837p?${qs.toString()}`, { cache: 'no-store' });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        const msg = j.error || `Download failed (${r.status}).`;
        const field = msg.includes('NPI') ? 'ediNpi' : msg.includes('Tax ID') ? 'ediTaxId' : msg.includes('Taxonomy') ? 'ediTaxonomy' : msg.includes('Diagnosis') ? 'ediDiagnosis' : null;
        setEdiError(msg, field);
        return;
      }
      setEdiError('');
      const blob = await r.blob();
      const cd = r.headers.get('content-disposition') || '';
      const m = cd.match(/filename="([^"]+)"/);
      const name = m ? m[1] : `zenvy-837p-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.837`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast(`837P file downloaded (${ids.length} claim${ids.length === 1 ? '' : 's'}). Upload it to your clearinghouse yourself — Zenvy did not submit it anywhere.`);
      return;
    } else if (action === 'submit-stedi') {
      // Pass 17 (Stedi): submit ready claims to the REAL clearinghouse.
      // A per-row button passes data-id; the panel button submits the
      // ticked boxes. Same four billing identifiers as the download
      // (validated in the browser first, re-validated by the server),
      // plus the payer's Stedi ID. Errors stay in the panel's own box.
      const pick = (elId) => { const el = document.getElementById(elId); return el ? el.value.trim() : ''; };
      const ids = id ? [Number(id)] : [...document.querySelectorAll('.claim837:checked')].map((x) => Number(x.value)).filter((n) => n > 0);
      if (ids.length === 0) { setStediError('Tick at least one ready claim to submit via Stedi. Run Scrub on a draft claim first if none are ready.'); return; }
      const payerId = pick('stediPayerId');
      if (!payerId) { setStediError('Enter the payer’s Stedi ID — search payers below, or find it in the Stedi portal (Payer Network).', 'stediPayerId'); return; }
      const prov = validateEdiProvider({ npi: pick('ediNpi'), taxId: pick('ediTaxId'), taxonomy: pick('ediTaxonomy'), diagnosis: pick('ediDiagnosis') });
      if (!prov.ok) { setStediError(prov.message, prov.field); return; }
      setStediError('');
      const r = await post(`/api/clinics/${cid()}/stedi/submit`, { ids, payerId, payerName: pick('stediPayerName') || undefined, npi: prov.npi, taxId: prov.taxId, taxonomy: prov.taxonomy, diagnosis: prov.diagnosis });
      toast(r.sandbox
        ? `Stedi sandbox submission ${r.submissionId || ''} — mock response, no real claim was sent to a payer.`
        : `Submitted to Stedi — batch ${r.batchRef}. The payer’s own acceptance comes later, via the 277CA.`);
    } else if (action === 'stedi-status-check') {
      // Open the Stedi status form in the claims card (pre-filled with
      // this claim); the form handler below runs the 276/277 check.
      state.stediStatusClaim = Number(id);
    } else if (action === 'stedi-status-cancel') {
      state.stediStatusClaim = null;
    } else if (action === 'stedi-payer-search') {
      const pick = (elId) => { const el = document.getElementById(elId); return el ? el.value.trim() : ''; };
      const q = pick('stediPayerName') || pick('stediPayerId');
      const box = document.getElementById('stediPayerResults');
      const r = await get(`/api/clinics/${cid()}/stedi/payers/search?q=${encodeURIComponent(q)}`);
      if (box) {
        box.innerHTML = r.payers.length === 0
          ? '<p class="muted">No payers found for that search — try the payer’s name in the Stedi portal (Payer Network).</p>'
          : `<table><thead><tr><th>Payer</th><th>ID</th><th></th></tr></thead><tbody>${r.payers.slice(0, 10).map((p) => {
            // Stedi's Payer Network returns displayName + primaryPayerId
            // (the routable ID for claims) + stediId — NOT name/payerId/id.
            // The old field names rendered "Unknown" and an empty ID, so
            // "Use this payer" filled nothing. primaryPayerId is the ID
            // Stedi routes claims on; stediId is only a fallback.
            const payerName = (p.payer && (p.payer.displayName || p.payer.name)) || 'Unknown';
            const payerId = (p.payer && (p.payer.primaryPayerId || p.payer.payerId || p.payer.id || p.payer.stediId)) || '';
            return `<tr>
            <td><strong>${esc(payerName)}</strong>${p.payer && p.payer.aliases ? `<br><span class="muted">${esc(p.payer.aliases.join(', '))}</span>` : ''}</td>
            <td>${esc(payerId)}</td>
            <td><button class="btn ghost small" type="button" data-action="stedi-payer-use" data-id="${esc(payerId)}" data-name="${esc(payerName)}">Use this payer</button></td>
          </tr>`; }).join('')}</tbody></table>`;
      }
      return; // do not re-render — that would wipe the results + the typed payer name
    } else if (action === 'stedi-payer-use') {
      const payerIdEl = document.getElementById('stediPayerId');
      if (payerIdEl) payerIdEl.value = btn.dataset.id || '';
      const payerNameEl = document.getElementById('stediPayerName');
      if (payerNameEl) payerNameEl.value = btn.dataset.name || '';
      return; // do not re-render — the typed values live in the panel
    } else if (action === 'stedi-fetch-era') {
      const box = document.getElementById('stediEraResult');
      if (box) box.innerHTML = '<p class="muted">Asking Stedi for new 835 ERAs…</p>';
      try {
        const r = await post(`/api/clinics/${cid()}/stedi/era/fetch`, {});
        if (box) {
          box.innerHTML = `<p><strong>Stedi ERAs:</strong> ${r.summary.total} line(s) imported — ${r.summary.matched} matched, ${r.summary.unmatched} unmatched${r.skipped ? `, ${r.skipped} already imported (skipped)` : ''}. Unmatched lines are in the review queue below — match them by hand.</p>`;
        }
        toast(`Stedi ERAs: ${r.summary.matched} matched, ${r.summary.unmatched} unmatched.`);
      } catch (err) {
        // The "Asking…" line must not stay stuck after a refusal —
        // show the reason in place (the toast alone vanishes).
        if (box) box.innerHTML = `<p><strong>Stedi ERAs:</strong> ${esc(err.message || 'Stedi did not answer.')}</p>`;
        throw err;
      }
    } else if (action === 'stedi-eligibility') {
      // Open the Stedi eligibility form in the verifications card.
      state.stediEligibilityVerification = Number(id);
    } else if (action === 'stedi-eligibility-cancel') {
      state.stediEligibilityVerification = null;
    } else if (action === 'duplicate-claim') {
      const r = await post(`/api/clinics/${cid()}/claims/${id}/duplicate`, {});
      toast(`Claim duplicated as draft #${r.claim.id}.`);
    } else if (action === 'record-payment') {
      const amt = prompt('Payment amount ($):', '');
      if (amt === null) return;
      await post(`/api/clinics/${cid()}/claims/${id}/record-payment`, { amount: Number(amt) });
      toast('Payment recorded.');
    } else if (action === 'delete-claim') {
      if (!confirm('Delete this claim? Any linked session is unlinked and can be billed again.')) return;
      const r = await del(`/api/clinics/${cid()}/claims/${id}`);
      toast('Claim deleted. ' + (r.note || ''));
    } else if (action === 'edit-fee-schedule') {
      state.editFeeId = Number(id);
    } else if (action === 'fee-edit-cancel') {
      state.editFeeId = null;
    } else if (action === 'delete-fee-schedule') {
      if (!confirm('Delete this fee schedule rate? Underpayment checks for this payer + CPT will stop until a rate is added again.')) return;
      await del(`/api/clinics/${cid()}/fee-schedules/${id}`);
      toast('Fee schedule deleted.');
    } else if (action === 'underpay-add-rate') {
      state.feePrefill = { payer: btn.dataset.payer || '', cpt: btn.dataset.cpt || '97153' };
      state.tab = 'fee-schedules';
    } else if (action === 'ar-audit-source') {
      state.arAuditSource = btn.dataset.source || 'upload';
    } else if (action === 'ar-audit-live') {
      const prog = document.getElementById('arAuditProgress');
      if (prog) prog.style.display = 'block';
      btn.disabled = true;
      try {
        const r = await get(`/api/clinics/${cid()}/ar-audit/live`);
        state.arAuditReport = r.report;
        state.arAuditSource = 'live';
        state.arAuditErr = null;
        toast('Live AR audit ready.');
      } catch (err) {
        state.arAuditErr = err.message;
        toast(err.message, true);
      } finally {
        if (prog) prog.style.display = 'none';
        btn.disabled = false;
      }
    } else if (action === 'edit-payer-rule') {
      state.editRuleId = Number(id);
    } else if (action === 'rule-edit-cancel') {
      state.editRuleId = null;
    } else if (action === 'toggle-payer-rule') {
      await patch(`/api/clinics/${cid()}/payer-rules/${id}`, { is_active: btn.checked });
      toast(btn.checked ? 'Payer rule active.' : 'Payer rule paused.');
    } else if (action === 'delete-payer-rule') {
      if (!confirm('Delete this payer rule? The scrubber will stop applying it.')) return;
      await del(`/api/clinics/${cid()}/payer-rules/${id}`);
      toast('Payer rule deleted.');
    } else if (action === 'edit-filing-limit') {
      const days = prompt('Filing limit in days for this payer:', btn.dataset.days || '365');
      if (days === null) return;
      const n = Number(days);
      if (!Number.isInteger(n) || n < 1) { toast('Enter a whole number of days, 1 or more.', true); return; }
      await patch(`/api/clinics/${cid()}/filing-limits/${id}`, { limit_days: n });
      toast('Filing limit updated.');
    } else if (action === 'delete-filing-limit') {
      if (!confirm('Delete this filing limit? The payer falls back to the 365-day default.')) return;
      await del(`/api/clinics/${cid()}/filing-limits/${id}`);
      toast('Filing limit deleted.');
    } else if (action === 'timely-claim') {
      state.timelyClaimId = Number(id);
    } else if (action === 'timely-claim-close') {
      state.timelyClaimId = null;
    } else if (action === 'pwa-install') {
      if (typeof pwaInstall === 'function') { await pwaInstall(); if (typeof renderPwaCard === 'function') renderPwaCard(); }
    } else if (action === 'pwa-subscribe') {
      if (typeof pwaSubscribe === 'function') { await pwaSubscribe(); if (typeof renderPwaCard === 'function') renderPwaCard(); }
    } else if (action === 'pwa-unsubscribe') {
      if (typeof pwaUnsubscribe === 'function') { await pwaUnsubscribe(); if (typeof renderPwaCard === 'function') renderPwaCard(); }
    } else if (action === 'goto-subscribe') {
      state.tab = 'subscribe';
      renderTab();
    } else if (action === 'goto-settings') {
      closeUserMenu();
      state.tab = 'settings';
      renderTab();
    } else if (action === 'goto-profile') {
      // Account menu → "Edit profile": Settings, scrolled straight to
      // the "Your profile" card (id="profile").
      closeUserMenu();
      state.tab = 'settings';
      state.cache = {};
      await renderTab();
      const el = document.getElementById('profile');
      if (el) el.scrollIntoView({ block: 'start' });
    } else if (action === 'goto-appearance') {
      // Cover "Add a cover photo" button: Settings, scrolled to the
      // Appearance & theme card where the cover upload lives.
      closeUserMenu();
      state.tab = 'settings';
      state.cache = {};
      await renderTab();
      const el = document.getElementById('appearance');
      if (el) el.scrollIntoView({ block: 'start' });
    } else if (action === 'user-sign-out') {
      closeUserMenu();
      await doLogout();
    } else if (action === 'profile-remove-photo') {
      // Owner's own profile photo (Settings → Your profile). Separate
      // from the clinic logo — removing it never touches branding.
      // Two-step (Pass 14.2): the old native confirm() hung the click
      // in automated browsers, exactly like the branding removes —
      // the modal never completes, so the DELETE never runs. First
      // click arms the button, second click removes. No native dialog.
      if (!armButton(btn, 'Click again to remove photo')) return;
      try {
        await del('/api/auth/me/avatar');
        if (state.user) { state.user.hasAvatar = false; state.user.avatarDataUrl = null; }
        renderWhoBox();
        renderUserChip(); // sidebar chip shows the same photo — it must clear at once too, not on the next reload
        toast('Profile photo removed.');
        renderTab();
      } catch (err) {
        toast(err.message, true);
      }
    } else if (action === 'goto-login') {
      history.replaceState(null, '', location.pathname);
      showLogin();
    } else if (action === 'goto-forgot') {
      history.replaceState(null, '', location.pathname);
      showForgot();
    } else if (action === 'resend-code') {
      const email = btn.dataset.email;
      if (!email) return;
      const r = await post('/api/public/resend-code', { email });
      if (r.codeEmailSent === false) toast(r.emailError || 'We could not send the code — email billing@zenvydigitals.online', true);
      else toast(r.message || 'A new code is on its way — check your inbox (and spam).');
    } else if (action === 'manage-billing') {
      const r = await get(`/api/clinics/${cid()}/subscription/billing-portal`);
      if (r.url) window.open(r.url, '_blank', 'noopener');
      else toast(r.note || 'Paddle checkout is not set up yet — the customer portal link appears once a subscription exists.', true);
    } else if (action === 'demo-load-own') {
      await post(`/api/clinics/${cid()}/demo/load`, {});
      toast('Sample data loaded — look around, it is all marked SAMPLE.');
    } else if (action === 'demo-remove-own') {
      // Two-step (B2): arm on first click, remove only on the second.
      if (!armButton(btn, 'Click again to remove sample data')) return;
      if (!confirm('Remove all sample data from this clinic? Your real data stays.')) return;
      await post(`/api/clinics/${cid()}/demo/remove`, {});
      toast('Sample data removed.');
    } else if (action === 'sub-activate') {
      // Opens Paddle checkout ($500/month). Activation comes from the Paddle
      // webhook once payment succeeds — this never marks a clinic active
      // without a payment. The /activate API endpoint stays as the manual
      // (owner) fallback and for tests; the button no longer calls it.
      await openPaddleCheckout();
    } else if (action === 'sub-pause') {
      await post(`/api/clinics/${cid()}/subscription/pause`, {});
      toast('Subscription paused — resume any time.');
    } else if (action === 'sub-resume') {
      await post(`/api/clinics/${cid()}/subscription/resume`, {});
      toast('Subscription resumed.');
    } else if (action === 'sub-cancel') {
      if (!confirm('Cancel this subscription? The clinic can re-subscribe any time.')) return;
      const r = await post(`/api/clinics/${cid()}/subscription/cancel`, {});
      toast(r.note || 'Subscription cancelled.');
    } else if (action === 'wallet-topup') {
      // Pass 19 — Prepaid Claim Wallet top-up ($50 or $100 only).
      // ACH is the default (0% fee); a card pays a 6.2% convenience
      // fee. The server charges the saved payment method once via
      // Paddle (POST /transactions) and credits the wallet the
      // top-up amount only — the fee is Paddle's cut. A declined
      // card comes back as a 402 and the global error handler toasts
      // the friendly message; nothing is credited on failure.
      const payMethod = ($('#walletPayMethod') && $('#walletPayMethod').value) || 'ach';
      const r = await post(`/api/clinics/${cid()}/wallet/topup`, { amountCents: Number(btn.dataset.amount), paymentMethod: payMethod });
      toast(r.note || `Top-up of ${money(r.amountCents)} recorded (${r.paymentMethod === 'card' ? 'card, 6.2% fee' : 'ACH, no fee'}).`);
    } else if (action === 'wallet-auto-reload') {
      // Pass 19 — Auto-Reload toggle. The button carries the target
      // state (data-enabled="true"/"false"); the amount comes from
      // the reload-amount select ($50 or $100).
      const amount = Number(($('#walletReloadAmount') && $('#walletReloadAmount').value) || 5000);
      await post(`/api/clinics/${cid()}/wallet/auto-reload`, { enabled: btn.dataset.enabled === 'true', amountCents: amount });
      toast(btn.dataset.enabled === 'true' ? `Auto-Reload on — ${money(amount)} when the balance drops below $10.` : 'Auto-Reload off — claim submissions pause at $0 until you top up.');
    } else if (action === 'wallet-billing-mode') {
      // Pass 19 — Wallet vs BYOK. BYOK needs Stedi credentials saved
      // first (the server returns 400 otherwise).
      await post(`/api/clinics/${cid()}/wallet/billing-mode`, { mode: btn.dataset.mode });
      toast(btn.dataset.mode === 'byok' ? 'BYOK on — Stedi bills you directly, and no wallet deduction happens for your claims.' : 'Prepaid wallet on — overage claims deduct from your wallet balance.');
    } else if (action === 'wallet-plan') {
      // Pass 19 — plan change (Core/Growth/Enterprise). The new tier
      // applies from the NEXT month; the current month keeps its
      // allowance and the counter is not reset.
      const period = ($('#walletBillingPeriod') && $('#walletBillingPeriod').value) || 'monthly';
      const r = await post(`/api/clinics/${cid()}/wallet/plan`, { plan: btn.dataset.plan, billingPeriod: period });
      toast(r.note || `Plan change recorded — ${r.planName} from ${r.effectiveMonth}.`);
    } else if (action === 'run-daily') {
      const r = await post('/api/automation/run-daily', {});
      const ran = Object.values(r.sweep.rules).filter((x) => x.ran).length;
      toast(`Daily sweep finished — ${ran} rule(s) ran.`);
    } else if (action === 'tp-approve') {
      // Pass 18 — approve a Test Pass request for 24h or 72h. The
      // server creates (or links) the clinic and starts the pass.
      const r = await post(`/api/admin/test-pass-requests/${id}/approve`, { durationHours: Number(btn.dataset.duration) });
      toast(`Test pass approved for ${r.clinic.name} — ${btn.dataset.duration} hours.`);
    } else if (action === 'tp-reject') {
      await post(`/api/admin/test-pass-requests/${id}/reject`, {});
      toast('Request rejected.');
    } else if (action === 'tp-extend') {
      const r = await post(`/api/admin/clinics/${id}/test-pass`, { durationHours: Number(btn.dataset.duration) });
      toast(`Test pass extended for ${r.clinic.name} — ${btn.dataset.duration} hours from now.`);
    } else if (action === 'tp-activate-paid') {
      const r = await post(`/api/admin/clinics/${id}/activate-paid`, {});
      toast(`${r.clinic.name} is now on the paid $500/month plan.${r.referralCredited ? ' A $50 referral credit was paid to the referrer.' : ''}`);
    } else if (action === 'tp-verify-npi') {
      // Pass 21 — the Super Admin's manual NPI decision (the registry
      // lookup failed, or the clinic was verified by hand).
      const r = await post(`/api/admin/test-pass-requests/${id}/verify-npi`, { status: 'verified' });
      toast(`NPI marked verified for ${r.request.clinic_name}.`);
    } else if (action === 'tp-unlock-live') {
      // Pass 21 — re-check the three live-Stedi gates and unlock when
      // all three pass; otherwise the server names the missing gates.
      const r = await post(`/api/admin/clinics/${id}/unlock-live-stedi`, {});
      toast(r.note || `Live Stedi unlocked for ${r.clinic.name}.`);
    } else if (action === 'go-live') {
      // Pass 22 — the 1-click "Go Live" upgrade: open the 3-part
      // checklist modal (BAA + plan/card + wallet top-up).
      const r = await post(`/api/clinics/${cid()}/go-live-check`, {});
      openModal(goLiveChecklistHtml(r));
    } else if (action === 'modal-close') {
      closeModal();
    } else if (action === 'go-live-baa-sign') {
      // Pass 22 — the BAA e-signature inside the Go-Live modal (the
      // existing /baa-sign endpoint; the modal refreshes after).
      const name = ($('#goLiveBaaName') || {}).value || '';
      const title = ($('#goLiveBaaTitle') || {}).value || '';
      const email = ($('#goLiveBaaEmail') || {}).value || '';
      const signature = ($('#goLiveBaaSignature') || {}).value || '';
      const r = await post(`/api/clinics/${cid()}/baa-sign`, { signedByName: name, signedByTitle: title, signedByEmail: email, signature });
      toast(r.note || 'BAA & Terms signed.');
      await refreshGoLiveModal();
    } else if (action === 'go-live-topup') {
      // Pass 22 — the wallet top-up inside the Go-Live modal (the
      // existing /wallet/topup endpoint, ACH 0% fee by default).
      const r = await post(`/api/clinics/${cid()}/wallet/topup`, { amountCents: Number(btn.dataset.amount), paymentMethod: 'ach' });
      toast(r.note || `Wallet topped up — balance ${money((r.wallet && r.wallet.balanceCents ? r.wallet.balanceCents : 0) / 100)}.`);
      await refreshGoLiveModal();
    } else if (action === 'go-live-plan') {
      // Pass 22 — the plan + card step lives on the Subscribe tab
      // (the existing plan switcher + Paddle checkout); close the
      // modal and go there.
      closeModal();
      state.tab = 'subscribe';
      state.cache = {};
      renderTab();
      return;
    } else if (action === 'magic-resend-otp') {
      // Pass 22 — Step 2's "Send a new code" (public screen, no
      // sign-in needed; the session id lives in state.magicSignup).
      const sessionId = state.magicSignup && state.magicSignup.sessionId;
      if (!sessionId) { toast('Start again from Step 1 — your signup session is gone.', true); return; }
      const r = await post('/api/public/signup/resend-otp', { sessionId });
      toast(r.message || 'A new code is on its way.');
    } else if (action === 'ms-extend') {
      // Pass 22 — extend a wizard clinic's live Test Pass (max 3 days
      // total from the pass start; the server enforces the cap).
      const r = await post(`/api/admin/signup-sessions/${id}/extend`, { hours: Number(btn.dataset.duration) });
      toast(`Test pass extended — now expires ${r.clinic.test_pass_expires_at ? String(r.clinic.test_pass_expires_at).slice(0, 10) : '—'}.`);
    } else if (action === 'ms-freeze') {
      // Pass 22 — Freeze/Ban a wizard signup (the clinic locks:
      // reads stay open, writes are refused).
      const r = await post(`/api/admin/signup-sessions/${id}/freeze`, {});
      toast(r.note || 'Signup frozen.');
    } else if (action === 'ms-approve-live') {
      // Pass 22 — approve a wizard clinic for live Stedi billing
      // (the server re-checks the three gates; 409 names the gaps).
      const r = await post(`/api/admin/signup-sessions/${id}/approve-live`, {});
      toast(r.note || 'Live Stedi unlocked.');
    } else if (action === 'baa-sign') {
      // Pass 21 — the 1-click BAA e-signature (name + title + email
      // + typed signature). The server records the timestamp + IP.
      const name = ($('#baaName') || {}).value || '';
      const title = ($('#baaTitle') || {}).value || '';
      const email = ($('#baaEmail') || {}).value || '';
      const signature = ($('#baaSignature') || {}).value || '';
      const r = await post(`/api/clinics/${cid()}/baa-sign`, { signedByName: name, signedByTitle: title, signedByEmail: email, signature });
      toast(r.note || 'BAA & Terms signed.');
    } else if (action === 'copy-referral-link') {
      // Pass 21 — copy the clinic's referral link to the clipboard.
      const el = $('#referralLink');
      if (el) {
        el.select();
        try { await navigator.clipboard.writeText(el.value); toast('Referral link copied.'); }
        catch { document.execCommand('copy'); toast('Referral link copied.'); }
      }
    } else if (action === 'audit-search') {
      // Pass 21 — the Super Admin audit-log filter (text / action /
      // clinic / date range). Re-renders the Audit Log tab with the
      // filters applied (state.auditFilters survives the re-render).
      state.auditFilters = {
        q: ($('#auditQ') || {}).value || '',
        action: ($('#auditAction') || {}).value || '',
        clinicId: ($('#auditClinic') || {}).value || '',
        from: ($('#auditFrom') || {}).value || '',
        to: ($('#auditTo') || {}).value || '',
      };
      await renderTab();
    } else if (action === 'audit-clear') {
      state.auditFilters = null;
      await renderTab();
    } else if (action === 'send-digest') {
      const r = await post(`/api/clinics/${cid()}/alerts/send-digest`, {});
      toast(r.sent ? `Digest sent (${r.items} item(s)).` : r.note, !!(r.digest && r.digest.status === 'failed'));
    } else if (action === 'match-era') {
      await loadCache();
      const claimId = prompt('Match this ERA line to which claim ID?\n' + (state.cache.claims || []).map((c) => `#${c.id} ${c.cpt_code} ${c.date_of_service} ${money(c.billed_amount)} (${c.status})`).join('\n'));
      if (!claimId) return;
      await post(`/api/clinics/${cid()}/era/${id}/match`, { claim_id: Number(claimId) });
      toast('ERA line matched.');
    } else if (action === 'post-era') {
      const r = await post(`/api/clinics/${cid()}/era/${id}/post`, {});
      toast(`Payment posted — claim is now ${r.claimStatus}.`);
    } else if (action === 'delete-user') {
      if (!confirm('Remove this user from the clinic?')) return;
      await del(`/api/clinics/${cid()}/users/${id}`);
      toast('User removed.');
    } else if (action === 'delete-clinic') {
      const c = clinic();
      if (!c) { toast('No clinic selected.', true); return; }
      if (!confirm(`Delete clinic "${c.name}"? This permanently removes the clinic and its users. A clinic that still holds billing records cannot be deleted.`)) return;
      await del(`/api/clinics/${c.id}`);
      toast(`Clinic "${c.name}" deleted.`);
      const { clinics } = await get('/api/clinics');
      state.clinics = clinics;
      $('#clinicSelect').innerHTML = clinics.map((x) => `<option value="${x.id}">${esc(x.name)}${x.is_demo ? ' (SAMPLE DATA)' : ''}</option>`).join('');
      state.clinicId = clinics[0] ? clinics[0].id : null;
      if (state.clinicId) $('#clinicSelect').value = String(state.clinicId);
    } else if (action === 'demo-load') {
      const r = await post('/api/demo/load', {});
      toast('Demo data loaded — see the new "Demo Clinic — SAMPLE DATA" in the clinic picker.');
      state.clinics.push({ id: r.demo.clinicId, name: r.demo.name, is_demo: true });
      $('#clinicSelect').innerHTML = state.clinics.map((c) => `<option value="${c.id}">${esc(c.name)}${c.is_demo ? ' (SAMPLE DATA)' : ''}</option>`).join('');
    } else if (action === 'ai-widget-toggle') {
      // Pass 23 — the kill switch: one toggle turns the support
      // widget on/off everywhere (in-app + Website 1).
      const next = btn.dataset.enabled !== 'true';
      await post('/api/admin/ai/settings', { widgetEnabled: next });
      toast(next ? 'Support widget turned ON.' : 'Support widget turned OFF — the chat is hidden everywhere.');
    } else if (action === 'ai-kb-save') {
      // Pass 23 — create or update a knowledge entry from the form.
      const editId = ($('#aiKbEditId') || {}).value || '';
      const title = ($('#aiKbTitle') || {}).value || '';
      const category = ($('#aiKbCategory') || {}).value || 'howto';
      const content = ($('#aiKbContent') || {}).value || '';
      if (editId) {
        await patch(`/api/admin/ai/knowledge/${editId}`, { title, category, content });
        toast('Knowledge entry updated.');
      } else {
        await post('/api/admin/ai/knowledge', { title, category, content });
        toast('Knowledge entry added.');
      }
    } else if (action === 'ai-kb-cancel') {
      // Pass 23 — clear the knowledge form back to "add new".
      const set = (id, v) => { const el = $(id); if (el) el.value = v; };
      set('#aiKbEditId', ''); set('#aiKbTitle', ''); set('#aiKbContent', '');
      const cat = $('#aiKbCategory'); if (cat) cat.value = 'howto';
      const cancel = $('#aiKbCancel'); if (cancel) cancel.classList.add('hidden');
      return; // no re-render — the form state lives in this DOM
    } else if (action === 'ai-kb-edit') {
      // Pass 23 — fill the knowledge form from the saved entry so
      // the owner can edit it, then Save updates it in place.
      const kb = await get('/api/admin/ai/knowledge');
      const entry = (kb.knowledge || []).find((e) => String(e.id) === String(id));
      if (!entry) { toast('Knowledge entry not found.', true); return; }
      const set = (sel, v) => { const el = $(sel); if (el) el.value = v; };
      set('#aiKbEditId', String(entry.id)); set('#aiKbTitle', entry.title || '');
      set('#aiKbCategory', entry.category || 'howto'); set('#aiKbContent', entry.content || '');
      const cancel = $('#aiKbCancel'); if (cancel) cancel.classList.remove('hidden');
      const titleEl = $('#aiKbTitle'); if (titleEl) titleEl.focus();
      return; // no re-render — the filled form lives in this DOM
    } else if (action === 'ai-kb-toggle') {
      // Pass 23 — activate/deactivate a knowledge entry (kept saved).
      const next = btn.dataset.active !== 'true';
      await patch(`/api/admin/ai/knowledge/${id}`, { is_active: next });
      toast(next ? 'Knowledge entry turned on.' : 'Knowledge entry turned off.');
    } else if (action === 'ai-kb-delete') {
      // Pass 23 — delete a knowledge entry (two-step arm, like demo-remove).
      if (!armButton(btn, 'Click again to delete this entry')) return;
      if (!confirm('Delete this knowledge entry? The assistant will no longer be able to use it.')) return;
      await del(`/api/admin/ai/knowledge/${id}`);
      toast('Knowledge entry deleted.');
    } else if (action === 'ai-ticket-status') {
      // Pass 23 — move a support ticket to in_progress or resolved.
      await patch(`/api/admin/ai/tickets/${id}`, { status: btn.dataset.status });
      toast(`Ticket #${id} → ${btn.dataset.status}.`);
    } else if (action === 'ai-log-view') {
      // Pass 23 — show one past conversation under the logs table.
      const r = await get(`/api/admin/ai/chat-logs/${id}`);
      const detail = $('#aiLogDetail');
      if (detail) {
        let messages = r.log && r.log.messages;
        if (typeof messages === 'string') { try { messages = JSON.parse(messages); } catch { messages = []; } }
        if (!Array.isArray(messages)) messages = [];
        detail.innerHTML = messages.length === 0
          ? '<p class="muted">This conversation has no messages stored.</p>'
          : `<h3>Conversation #${r.log.id}</h3>` + messages.map((m) =>
            `<p style="white-space:pre-wrap"><strong>${m.role === 'user' ? 'Clinic' : 'Assistant'}</strong> <span class="muted">${esc(m.at || '')}</span><br>${esc(m.text || '')}</p>`).join('');
      }
      return; // no re-render — the detail lives in this DOM
    } else if (action === 'demo-remove') {
      // Two-step (B2): arm on first click, remove only on the second.
      if (!armButton(btn, 'Click again to remove ALL demo data')) return;
      if (!confirm('Remove ALL demo data?')) return;
      const r = await post('/api/demo/remove', {});
      toast(`Demo data removed (${r.removed} clinic(s)).`);
      const { clinics } = await get('/api/clinics');
      state.clinics = clinics;
      $('#clinicSelect').innerHTML = clinics.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
      state.clinicId = clinics[0] ? clinics[0].id : null;
      if (state.clinicId) $('#clinicSelect').value = String(state.clinicId);
    }
    state.cache = {};
    // Logged-out screens (sign-in, forgot password, verify, subscribe)
    // have no tab bar, and renderTab() reads state.user (null here) —
    // re-rendering would throw an unhandled rejection on every
    // logged-out action click. The branch above already showed the
    // right screen, so only re-render the tab when signed in.
    if (state.user) renderTab();
  } catch (err) {
    toast(err.message, true);
  }
});

document.addEventListener('change', async (e) => {
  if (e.target.dataset && e.target.dataset.input === 'profile-photo-file') {
    // Your-profile photo upload (Settings): PNG/JPEG, max 500KB.
    const input = e.target;
    const file = input.files && input.files[0];
    if (!file) return;
    if (file.type !== 'image/png' && file.type !== 'image/jpeg') {
      toast('Photo must be a PNG or JPEG image.', true);
      input.value = '';
      return;
    }
    if (file.size > AVATAR_MAX_BYTES) {
      toast('Photo must be 500KB or smaller — please use a smaller image.', true);
      input.value = '';
      return;
    }
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => reject(new Error('Could not read that file.'));
        fr.readAsDataURL(file);
      });
      const r = await post('/api/auth/me/avatar', { dataUrl });
      if (state.user) { state.user.hasAvatar = true; state.user.avatarDataUrl = r.avatarDataUrl || dataUrl; }
      renderWhoBox();
      await renderTab();
      toast('Profile photo updated.');
    } catch (err) {
      toast(err.message, true);
    }
    input.value = '';
    return;
  }
  if (e.target.matches && e.target.matches('select[name="rule_type"]')) {
    togglePayerRuleConfig(e.target.closest('form'));
    return;
  }
  if (e.target.matches && e.target.matches('[data-form="timesheet"] select[name="patient_id"]')) {
    // Timesheet Converter (Pass 15): only this patient's authorizations.
    if (typeof timesheetRefreshAuths === 'function') timesheetRefreshAuths();
    return;
  }
  if (e.target.dataset && e.target.dataset.rule) {
    try {
      await patch(`/api/automation/rules/${e.target.dataset.rule}`, { enabled: e.target.checked });
      toast(`Automation rule ${e.target.checked ? 'on' : 'off'}.`);
    } catch (err) {
      toast(err.message, true);
      renderTab();
    }
    return;
  }
  if (e.target.dataset && e.target.dataset.action === 'denial-status') {
    try {
      await patch(`/api/clinics/${cid()}/denials/${e.target.dataset.id}`, { status: e.target.value });
      toast('Denial status updated.');
    } catch (err) {
      toast(err.message, true);
      renderTab();
    }
  }
});

$('#whoBox').addEventListener('click', (e) => toggleUserMenu(e.currentTarget));
const sideChip = document.getElementById('sideUserChip');
if (sideChip) sideChip.addEventListener('click', (e) => toggleUserMenu(e.currentTarget));

boot();
