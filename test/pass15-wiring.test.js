'use strict';

/**
 * Pass 15 wiring test — the coordinator's integration of the three
 * Pass 15 features into the app (the three feature workstreams were
 * told not to touch these files, so this file is the only place the
 * wiring itself is proven).
 *
 * WHAT THIS TEST PROVES:
 *   - Static: the Timesheet tab exists in TABS + ICONS + TAB_RENDER
 *     (lazy arrow, like the other fragment screens); index.html loads
 *     /screens/aging.js and /screens/timesheet.js after /app.js;
 *     src/app.js mounts the timesheet router at /api/clinics/:clinicId;
 *     the delegated click handler has ts-calculate / ts-create /
 *     ts-create-claim / download-837p branches (the ts-calculate and
 *     ts-create branches return early so the tail's renderTab() does
 *     not wipe the form); the change handler re-filters authorizations
 *     when the timesheet patient changes; the dashboard calls
 *     agingChartHtml with the dashboard's `aging` section; the Claims
 *     screen has the 837P panel (NPI / Tax ID / Taxonomy / Diagnosis
 *     fields + Download button) and a checkbox on ready claims only;
 *     no "free trial" wording anywhere in the new Pass 15 code.
 *   - VM harness (real executing frontend, no server): renderDashboard
 *     with a stubbed dashboard payload renders the Aging A/R chart
 *     with the exact bucket values; renderClaims with a ready + a
 *     draft claim shows an enabled checkbox on the ready claim and a
 *     disabled one on the draft (Pass 15.1), plus the 837P panel;
 *     + role + session type + date + times + location + authorization
 *     + modifier override) with Calculate / Create buttons.
 *   - Playwright (real Chromium, skipped when unavailable): the aging
 *     chart + timesheet screen render with the real style.css in
 *     Light and Dark, with computed bar colours in the Google palette.
 *     Screenshots land in pass15-shots/.
 *
 * This test MUST FAIL on pre-wiring code (no timesheet tab, no aging
 * call in the dashboard, no 837P panel in Claims) and PASS on the
 * wired code.
 *
 * Run with: node test/pass15-wiring.test.js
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
const SHOT_DIR = path.join(root, 'pass15-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const agingJs = fs.readFileSync(path.join(root, 'public', 'screens', 'aging.js'), 'utf8');
const timesheetJs = fs.readFileSync(path.join(root, 'public', 'screens', 'timesheet.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const srcAppJs = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
const edi837pJs = fs.readFileSync(path.join(root, 'src', 'edi837p.js'), 'utf8');
const timesheetServerJs = fs.readFileSync(path.join(root, 'src', 'timesheet.js'), 'utf8');
const timesheetRouteJs = fs.readFileSync(path.join(root, 'src', 'routes', 'timesheet.js'), 'utf8');

/* Fake dashboard payload: the shape GET /:clinicId/dashboard returns,
 * with an aging section of known buckets (total $900). */
const FAKE_DASHBOARD = {
  ok: true,
  dashboard: {
    recoveredThisMonth: 240, paidClaimsThisMonth: 1, openAr: 900, openArClaims: 5,
    draftBalance: 720, draftClaims: 2, openDenials: 1, authsExpiring30d: 1,
    totalClaims: 7, activePatients: 3, completedSessions: 2, totalAuths: 2,
    hasSampleData: true,
  },
  alerts: { authExpiries: [], appealDeadlines: [] },
  credentialsExpiring: { summary: { lapsed: 0, within_30: 0, within_60: 0, within_90: 0, total: 0 }, bands: { lapsed: [], within_30: [], within_60: [], within_90: [] } },
  revenue: { months: [{ month: '2026-07', label: 'Jul', total: 240 }], total: 240 },
  aging: {
    buckets: {
      '0-30': { count: 2, balance: 150 },
      '31-60': { count: 1, balance: 150 },
      '61-90': { count: 1, balance: 300 },
      '90+': { count: 1, balance: 300 },
    },
    total: 900,
  },
  activity: [{ id: 1, text: 'Claim #21 submitted', at: new Date().toISOString() }],
  generatedAt: new Date().toISOString(),
};

const FAKE_CLAIMS = {
  ok: true,
  claims: [
    { id: 21, patient_initials: 'A.B.', date_of_service: '2026-11-02', cpt_code: '97153', units: 4, billed_amount: 200, paid_amount: 0, status: 'ready', scrub_status: 'passed', scrub_errors: [], risk_score: null, risk_factors: [] },
    { id: 22, patient_initials: 'L.M.', date_of_service: '2026-11-03', cpt_code: '97153', units: 8, billed_amount: 480, paid_amount: 0, status: 'draft', scrub_status: 'not-run', scrub_errors: [], risk_score: null, risk_factors: [] },
  ],
};

const FAKE_PATIENTS = { ok: true, patients: [{ id: 1, initials: 'A.B.', payer: 'BCBS', member_id: 'MBR123', status: 'active', is_demo: true }] };
const FAKE_AUTHS = { ok: true, authorizations: [{ id: 1, patient_id: 1, patient_initials: 'A.B.', auth_number: 'AUTH-DEMO-1', payer: 'BCBS', cpt_codes: '97153', total_units: 40, units_used: 8, status: 'active', start_date: '2026-01-01', end_date: '2026-12-31' }] };

async function main() {
  /* --- static: timesheet tab wiring ---------------------------------- */
  check('TABS lists the Timesheet Converter tab after Sessions',
    appJs.includes("['sessions', 'Sessions'], ['timesheet', 'Timesheet Converter'], ['claims', 'Claims']"));
  check('ICONS has a timesheet icon (clipboard + clock)',
    appJs.includes("timesheet: '<rect x=\"5\" y=\"4\" width=\"14\" height=\"17\" rx=\"2\""));
  check('TAB_RENDER maps timesheet lazily to renderTimesheet (fragment pattern)',
    appJs.includes("timesheet: (...a) => renderTimesheet(...a)"));
  check('index.html loads the aging + timesheet screens after app.js',
    indexHtml.indexOf('<script src="/app.js">') !== -1
    && indexHtml.indexOf('<script src="/screens/aging.js">') > indexHtml.indexOf('<script src="/app.js">')
    && indexHtml.indexOf('<script src="/screens/timesheet.js">') > indexHtml.indexOf('<script src="/app.js">'));
  check('src/app.js mounts the timesheet router at /api/clinics/:clinicId',
    srcAppJs.includes("app.use('/api/clinics/:clinicId', require('./routes/timesheet'))"));

  /* --- static: delegated handler branches ---------------------------- */
  check('click handler has the ts-calculate branch (returns early, paints in place)',
    appJs.includes("action === 'ts-calculate'") && appJs.includes('timesheetShowResult(r)'));
  check('click handler has the ts-create branch (409 shows checks in place)',
    appJs.includes("action === 'ts-create'") && appJs.includes('timesheetShowCreated(r)')
    && appJs.includes('timesheetShowResult(err.body)'));
  check('click handler has the ts-create-claim branch (existing session endpoint)',
    appJs.includes("action === 'ts-create-claim'") && appJs.includes("/sessions/${id}/create-claim"));
  check('click handler has the download-837p branch (fetch + blob + anchor download)',
    appJs.includes("action === 'download-837p'") && appJs.includes('/claims/837p?')
    && appJs.includes('URL.createObjectURL(blob)') && appJs.includes("a.download = name"));
  check('download-837p never submits anywhere (honest download-only wording)',
    appJs.includes('Zenvy did not submit it anywhere'));
  check('change handler re-filters authorizations when the timesheet patient changes',
    appJs.includes('[data-form="timesheet"] select[name="patient_id"]')
    && appJs.includes('timesheetRefreshAuths()'));

  /* --- static: dashboard aging call + claims 837P panel -------------- */
  check('dashboard reads the aging section and calls agingChartHtml with it',
    appJs.includes('const aging = dash.aging || null;')
    && appJs.includes('agingChartHtml(aging)') && appJs.includes('Aging A/R — open claims by age'));
  check('dashboard guards the aging chart when the fragment is missing',
    appJs.includes("typeof agingChartHtml === 'function'"));
  check('Claims screen has the 837P panel (NPI / Tax ID / Taxonomy / Diagnosis + Download button)',
    appJs.includes('Download EDI 837P') && appJs.includes('id="ediNpi"') && appJs.includes('id="ediTaxId"')
    && appJs.includes('id="ediTaxonomy"') && appJs.includes('id="ediDiagnosis"')
    && appJs.includes('data-action="download-837p"'));
  check('Claims screen says the file is not submitted anywhere and identifiers are not stored',
    appJs.includes('The file is not submitted anywhere by Zenvy')
    && appJs.includes('are not stored'));
  check('Claims table: ready claim gets an enabled checkbox (class claim837), draft gets a disabled one (Pass 15.1)',
    appJs.includes("c.status === 'ready' ? `<input type=\"checkbox\" class=\"claim837\"")
    && appJs.includes('class="claim837-off"')
    && appJs.includes('disabled title="Scrub this claim first')
    && appJs.includes('colspan="12"'));

  /* --- static: no trial wording in the new Pass 15 code -------------- */
  for (const [name, src] of [['src/edi837p.js', edi837pJs], ['src/timesheet.js', timesheetServerJs],
    ['src/routes/timesheet.js', timesheetRouteJs], ['public/screens/aging.js', agingJs],
    ['public/screens/timesheet.js', timesheetJs]]) {
    check(`no "free trial" wording in ${name}`, !/free trial/i.test(src));
  }

  /* --- vm harness: real executing frontend, no server ----------------- */
  class FakeEl {
    constructor(tag) {
      this.tagName = (tag || 'div').toUpperCase();
      this.children = [];
      this._attrs = {};
      this.dataset = {};
      this._innerHTML = '';
      this.textContent = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.style = {
        _props: {},
        setProperty(k, v) { this._props[k] = v; },
        removeProperty(k) { delete this._props[k]; },
        getPropertyValue(k) { return this._props[k] || ''; },
      };
      this.classList = {
        _s: new Set(),
        add: (...c) => { c.forEach((x) => this.classList._s.add(x)); },
        remove: (...c) => { c.forEach((x) => this.classList._s.delete(x)); },
        contains: (c) => this.classList._s.has(c),
        toggle: (c, f) => {
          const on = f === undefined ? !this.classList._s.has(c) : !!f;
          if (on) this.classList._s.add(c); else this.classList._s.delete(c);
          return on;
        },
      };
    }
    set innerHTML(v) { this._innerHTML = String(v); }
    get innerHTML() { return this._innerHTML; }
    appendChild(c) { this.children.push(c); c.parent = this; return c; }
    addEventListener() {}
    removeEventListener() {}
    setAttribute(k, v) { this._attrs[k] = String(v); }
    getAttribute(k) { return this._attrs[k] ?? null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    closest() { return null; }
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 }; }
    focus() {}
    click() {}
    scrollIntoView() {}
  }
  const els = {};
  const elFor = (id) => { if (!els[id]) { const e = new FakeEl('div'); e.id = id; els[id] = e; } return els[id]; };
  const documentStub = {
    getElementById: (id) => elFor(id),
    querySelector: (sel) => (/^#[A-Za-z][\w-]*$/.test(sel) ? elFor(sel.slice(1)) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (tag) => new FakeEl(tag),
    documentElement: {
      dataset: {},
      style: {
        _props: {},
        setProperty(k, v) { this._props[k] = v; },
        removeProperty(k) { delete this._props[k]; },
        getPropertyValue(k) { return this._props[k] || ''; },
      },
    },
    body: new FakeEl('body'),
  };
  const fetchStub = async (url) => {
    const u = String(url);
    const json = async () => {
      if (u.includes('/dashboard')) return FAKE_DASHBOARD;
      if (u.includes('/claims') && !u.includes('/claims/')) return FAKE_CLAIMS;
      if (u.includes('/claims')) return FAKE_CLAIMS;
      if (u.includes('/patients')) return FAKE_PATIENTS;
      if (u.includes('/authorizations')) return FAKE_AUTHS;
      return {};
    };
    if (u.includes('/dashboard') || u.includes('/claims') || u.includes('/patients') || u.includes('/authorizations')) {
      return { ok: true, status: 200, json, headers: { get: () => null } };
    }
    return { ok: false, status: 401, json: async () => ({}), headers: { get: () => null } };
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
  const combined = [appJs, agingJs, timesheetJs].join('\n;\n')
    + '\n;globalThis.__test = { renderDashboard, renderClaims, renderTimesheet, agingChartHtml, state, money, moneyShort, esc };';
  vm.runInContext(combined, sandbox, { filename: 'pass15-wiring-vm-bundle.js' });
  check('vm: frontend sources (app + aging + timesheet) load without throwing', true);
  await sleep(50); // let boot()'s (stubbed) session check settle
  const T = sandbox.__test;
  // Sign in as a clinic owner with one clinic, so the renders run.
  T.state.user = { id: 1, role: 'owner', clinic_id: 1, name: 'Test Owner' };
  T.state.clinics = [{ id: 1, name: 'Test Clinic', city: 'Fort Lauderdale', state: 'FL', baa_signed: true, alerts_enabled: true, is_demo: true }];
  T.state.clinicId = 1;
  T.state.branding = null;

  const dashHtml = await T.renderDashboard();
  check('vm dashboard: Aging A/R card renders with the exact bucket values',
    dashHtml.includes('Aging A/R — open claims by age')
    && dashHtml.includes('$300') && dashHtml.includes('90+')
    && dashHtml.includes('0–30: $150.00') && dashHtml.includes('90+: $300.00'));
  check('vm dashboard: aging bars use the age-severity ramp (blue/green/amber/red)',
    dashHtml.includes('var(--chart-blue)') && dashHtml.includes('var(--chart-green)')
    && dashHtml.includes('var(--chart-amber)') && dashHtml.includes('var(--chart-red)'));
  check('vm dashboard: revenue chart still renders alongside the aging chart',
    dashHtml.includes('Revenue (last 6 months)') && dashHtml.includes('$240'));

  const claimsHtml = await T.renderClaims();
  check('vm claims: 837P panel renders (fields + Download button + honest note)',
    claimsHtml.includes('Download EDI 837P') && claimsHtml.includes('id="ediNpi"')
    && claimsHtml.includes('data-action="download-837p"')
    && claimsHtml.includes('not submitted anywhere by Zenvy'));
  check('vm claims: READY claim gets an enabled 837P checkbox, draft gets a disabled one (Pass 15.1)',
    (claimsHtml.match(/class="claim837"/g) || []).length === 1
    && claimsHtml.includes('value="21"')
    && claimsHtml.includes('class="claim837-off" value="22" disabled')
    && claimsHtml.includes('Scrub this claim first'));

  const tsHtml = await T.renderTimesheet();
  check('vm timesheet: form renders (patient + role + session type + date + times + location + authorization + modifier override)',
    tsHtml.includes('Timesheet Converter') && tsHtml.includes('name="patient_id"')
    && tsHtml.includes('name="role"') && tsHtml.includes('name="session_type"')
    && tsHtml.includes('name="start_time"') && tsHtml.includes('name="end_time"')
    && tsHtml.includes('name="location"') && tsHtml.includes('name="authorization_id"')
    && tsHtml.includes('name="modifier_override"'));
  check('vm timesheet: Calculate / Create buttons render with the wired actions',
    tsHtml.includes('data-action="ts-calculate"') && tsHtml.includes('data-action="ts-create"'));
  check('vm timesheet: session types show their CPT codes',
    tsHtml.includes('CPT 97151') && tsHtml.includes('CPT 97153')
    && tsHtml.includes('CPT 97155') && tsHtml.includes('CPT 97156'));

  /* --- Playwright: real Chromium, real style.css, Light + Dark -------- */
  let playwright = null;
  for (const p of [
    path.join(process.env.HOME, 'workspace', 'zenvy-platform-test-shots', 'node_modules', 'playwright'),
    'playwright',
  ]) {
    try { playwright = require(p); break; } catch { /* try next */ }
  }
  if (!playwright) {
    console.log('  [skip] Playwright not available — browser checks skipped (vm + static checks above still ran)');
  } else {
    const { chromium } = playwright;
    const browser = await chromium.launch({ headless: true });
    try {
      const agingHtml = T.agingChartHtml(FAKE_DASHBOARD.aging);
      for (const theme of ['light', 'dark']) {
        const pageHtml = `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8"><style>${css}</style></head>`
          + `<body style="background:var(--bg);padding:24px;font-family:Roboto,Arial,sans-serif">`
          + `<div class="card" style="max-width:640px"><h2>Aging A/R — open claims by age</h2><p>Open AR (submitted, partial and denied claims) split by how old the claim is.</p>${agingHtml}</div>`
          + `<div class="card" style="max-width:640px;margin-top:16px"><h2>Timesheet Converter</h2>${tsHtml}</div>`
          + `</body></html>`;
        const page = await browser.newPage({ viewport: { width: 720, height: 1000 } });
        await page.setContent(pageHtml);
        await page.waitForTimeout(150);
        const shot = path.join(SHOT_DIR, `pass15-${theme}.png`);
        await page.screenshot({ path: shot });
        const fills = await page.evaluate(() => {
          const bars = [...document.querySelectorAll('.chart .bar')];
          return bars.map((b) => getComputedStyle(b).backgroundColor);
        });
        check(`playwright ${theme}: aging bars resolve to the Google palette (4 bars, blue/green/amber/red)`,
          fills.length === 4 && new Set(fills).size === 4
          && (theme === 'light'
            ? fills[0] === 'rgb(26, 115, 232)' && fills[3] === 'rgb(217, 48, 37)'
            : fills[0] === 'rgb(138, 180, 248)' && fills[3] === 'rgb(242, 139, 130)'));
        const tsVisible = await page.evaluate(() => {
          const el = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Calculate');
          return !!el;
        });
        check(`playwright ${theme}: timesheet Calculate button renders`, tsVisible);
        await page.close();
        console.log(`  [shot] ${shot}`);
      }
    } finally {
      await browser.close();
    }
  }

  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error(`\n[test] FAIL — ${err.message}`);
  console.error(err.stack);
  process.exit(1);
});
