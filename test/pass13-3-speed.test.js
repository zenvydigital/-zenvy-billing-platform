'use strict';

/**
 * Pass 13.3 verification test — speed.
 *
 * The live re-test (3 Dec) found every tab taking ~8-10s of skeleton
 * loading on the preview: too many serverless invocations per tab
 * (boot fires ~6, dashboard 5 parallel) x per-container pg pool
 * clients saturating the Supabase session pooler (cap 15).
 *
 * Covers (real Express app over HTTP against pg-mem + a vm render
 * harness with a counting fetch stub):
 *   - poolConfig is exactly max 1 / idleTimeoutMillis 5000 (one
 *     client per serverless container; 2 x N containers queued
 *     connections up to 5s behind the 15-slot pooler).
 *   - GET /:clinicId/dashboard returns ALL FIVE sections in ONE
 *     request (dashboard + alerts + credentialsExpiring + revenue +
 *     activity), with values that agree with the old separate
 *     endpoints.
 *   - the old separate endpoints still return 200 (nothing deleted):
 *     /alerts, /credentials/expiring, /analytics/revenue,
 *     /recent-activity.
 *   - renderDashboard makes exactly 1 API call (vm harness, stub
 *     get/fetch counted), and still renders when the optional
 *     sections are missing (graceful degradation, never a crash).
 *   - the 4+-call tabs are fixed: Denials 4 -> 2 calls, Appeals
 *     5 -> 2 calls (loadCache only fetches the lists a tab reads).
 *     (Pass 13.4: Appeals 2 -> 1 — one combined /appeals call; the
 *     pinned count in the vm section below was updated with it.)
 *   - showApp defers pwaRefreshStatus() + pwaStartWatchPolling()
 *     until after first paint (setTimeout ~1500ms), instead of
 *     firing them during boot.
 *
 * Run with: node test/pass13-3-speed.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-3-speed';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const bcrypt = require('bcryptjs');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const root = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');

async function main() {
  /* --- pool config (live export) ----------------------------------- */
  const { poolConfig } = require('../src/db');
  check('pool max is exactly 1 (one client per serverless container)', poolConfig.max === 1);
  check('pool idle timeout is 5000ms (warm containers release fast)', poolConfig.idleTimeoutMillis === 5000);
  check('pool connection timeout is short', poolConfig.connectionTimeoutMillis <= 5000);

  /* --- showApp defers PWA until after first paint (source) --------- */
  const showAppBody = appJs.slice(appJs.indexOf('async function showApp()'), appJs.indexOf('/** Load this clinic'));
  check('showApp defers pwaRefreshStatus + pwaStartWatchPolling in a 1500ms setTimeout',
    /setTimeout\(\(\) => \{\s*\n\s*if \(typeof pwaRefreshStatus === 'function'\)/.test(showAppBody)
    && showAppBody.includes('pwaStartWatchPolling()')
    && showAppBody.includes('}, 1500)'));
  check('showApp no longer calls the PWA functions before the deferral (both sit inside the setTimeout)',
    showAppBody.indexOf('setTimeout') !== -1
    && showAppBody.indexOf('setTimeout') < showAppBody.indexOf('pwaRefreshStatus')
    && showAppBody.indexOf('setTimeout') < showAppBody.indexOf('pwaStartWatchPolling'));

  /* --- loadCache only fetches what a tab reads (source) ------------ */
  check('loadCache takes a subset argument and fetches only missing lists',
    /async function loadCache\(only\)/.test(appJs) && appJs.includes('const missing = want.filter'));
  check('denials loads only claims from the cache', /renderDenials[\s\S]{0,200}loadCache\(\['claims'\]\)/.test(appJs));
  check('appeals no longer loads the cache at all', !/renderAppeals[\s\S]{0,300}loadCache/.test(appJs));
  check('renderDashboard makes a single get() call', (appJs.slice(appJs.indexOf('async function renderDashboard()'), appJs.indexOf('/** Short dollar figure')).match(/get\(`/g) || []).length === 1);

  /* --- server + seeded clinic --------------------------------------- */
  const db = newDb();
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
  require('../src/db').setPool(memPool);
  await require('../src/migrate').migrate();
  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = global.fetch;
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;
  try {
    let r = await realFetch(base + '/api/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' }),
    });
    check('bootstrap owner created', r.status === 201);
    r = await realFetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@zenvydigitals.online', password: 'password123' }),
    });
    check('bootstrap owner login works', r.status === 200);
    const ownerCookie = r.headers.get('set-cookie').split(';')[0];
    r = await realFetch(base + '/api/clinics', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ name: 'Speed Clinic', city: 'Columbus', state: 'OH' }),
    });
    check('clinic created', r.status === 201);
    const clinicId = (await r.json()).clinic.id;
    await memPool.query("UPDATE clinics SET subscription_status = 'active', baa_signed = TRUE WHERE id = $1", [clinicId]);
    const hash = await bcrypt.hash('password123', 10);
    await memPool.query(
      "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic Owner', 'clinic-owner@example.com', $2, 'owner', TRUE)",
      [clinicId, hash]
    );
    r = await realFetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'clinic-owner@example.com', password: 'password123' }),
    });
    check('clinic owner login works', r.status === 200);
    const clinicCookie = r.headers.get('set-cookie').split(';')[0];

    // --- deterministic seed (dates relative to today) ----------------
    const iso = (d) => d.toISOString().slice(0, 10);
    const inDays = (n) => new Date(Date.now() + n * 86400000);
    const dos = iso(inDays(-10));
    const patient = (await q(
      "INSERT INTO patients (clinic_id, initials, payer, member_id, status) VALUES ($1, 'L.M.', 'Aetna', 'M1', 'active') RETURNING *",
      [clinicId]
    ))[0];
    const auth = (await q(
      "INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, total_units, units_used, start_date, end_date, status) VALUES ($1, $2, 'AUTH-1', 'Aetna', 40, 5, $3, $4, 'active') RETURNING *",
      [clinicId, patient.id, iso(inDays(-30)), iso(inDays(10))]
    ))[0];
    const paidClaim = (await q(
      "INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status) VALUES ($1, $2, $3, $4, '97153', 4, 240, 240, 'paid') RETURNING *",
      [clinicId, patient.id, auth.id, dos]
    ))[0];
    const openClaim = (await q(
      "INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status) VALUES ($1, $2, $3, $4, '97153', 4, 500, 0, 'submitted') RETURNING *",
      [clinicId, patient.id, auth.id, dos]
    ))[0];
    await q(
      "INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline) VALUES ($1, $2, $3, 'CO-97', 'Bundled', 'open', $4)",
      [clinicId, openClaim.id, patient.id, iso(inDays(5))]
    );
    await q(
      "INSERT INTO providers (clinic_id, name, role, expiry_date) VALUES ($1, 'Jane Doe', 'BCBA', $2), ($1, 'John Old', 'RBT', $3)",
      [clinicId, iso(inDays(10)), iso(inDays(-5))]
    );
    await q(
      "INSERT INTO audit_log (actor_name, actor_role, clinic_id, entity, entity_id, action, detail) VALUES ('Clinic Owner', 'owner', $1, 'claim', $2, 'create', '{}')",
      [clinicId, paidClaim.id]
    );

    const get = async (p) => {
      const res = await realFetch(base + p, { headers: { Cookie: clinicCookie } });
      const body = await res.json().catch(() => ({}));
      return { status: res.status, body };
    };

    /* --- combined dashboard: all five sections, ONE request --------- */
    const t0 = Date.now();
    const dashRes = await get(`/api/clinics/${clinicId}/dashboard`);
    const combinedMs = Date.now() - t0;
    check('combined dashboard returns 200', dashRes.status === 200);
    const d = dashRes.body;
    check('combined response carries the dashboard section', !!d.dashboard && d.dashboard.recoveredThisMonth === 240);
    check('dashboard open AR matches the seeded submitted claim', d.dashboard.openAr === 500);
    check('dashboard counts the open denial + expiring auth', d.dashboard.openDenials === 1 && d.dashboard.authsExpiring30d === 1);
    check('combined response carries alerts (1 expiry, 1 deadline)',
      Array.isArray(d.alerts.authExpiries) && d.alerts.authExpiries.length === 1
      && Array.isArray(d.alerts.appealDeadlines) && d.alerts.appealDeadlines.length === 1);
    check('alerts name the seeded auth + denial',
      d.alerts.authExpiries[0].auth_number === 'AUTH-1' && d.alerts.appealDeadlines[0].claim_id === openClaim.id);
    check('combined response carries credentialsExpiring summary (1 within 30d, 1 lapsed)',
      d.credentialsExpiring.summary.within_30 === 1 && d.credentialsExpiring.summary.lapsed === 1
      && d.credentialsExpiring.summary.total === 2);
    check('credentialsExpiring bands name the providers',
      d.credentialsExpiring.bands.within_30[0].name === 'Jane Doe'
      && d.credentialsExpiring.bands.lapsed[0].name === 'John Old');
    check('combined response carries revenue (6 months, total 240 this month)',
      Array.isArray(d.revenue.months) && d.revenue.months.length === 6 && d.revenue.total === 240
      && d.revenue.months[5].total === 240);
    check('combined response carries recent activity (the seeded claim create)',
      Array.isArray(d.activity) && d.activity.length >= 1
      && d.activity.some((a) => a.text === 'Claim #' + paidClaim.id + ' created'));

    /* --- old separate endpoints still return 200 + agree ----------- */
    const old = {};
    for (const [key, p] of [
      ['alerts', `/api/clinics/${clinicId}/alerts`],
      ['creds', `/api/clinics/${clinicId}/credentials/expiring`],
      ['revenue', `/api/clinics/${clinicId}/analytics/revenue`],
      ['activity', `/api/clinics/${clinicId}/recent-activity`],
    ]) {
      const res = await get(p);
      old[key] = res;
      check(`old endpoint still 200: GET ${p}`, res.status === 200);
    }
    check('old /alerts agrees with the combined alerts',
      old.alerts.body.alerts.authExpiries.length === d.alerts.authExpiries.length
      && old.alerts.body.alerts.appealDeadlines.length === d.alerts.appealDeadlines.length);
    check('old /credentials/expiring agrees with the combined summary',
      old.creds.body.summary.within_30 === d.credentialsExpiring.summary.within_30
      && old.creds.body.summary.lapsed === d.credentialsExpiring.summary.lapsed);
    check('old /analytics/revenue agrees with the combined revenue',
      old.revenue.body.revenue.total === d.revenue.total
      && old.revenue.body.revenue.months.length === d.revenue.months.length);
    check('old /recent-activity agrees with the combined activity',
      old.activity.body.activity.length === d.activity.length
      && old.activity.body.activity[0].text === d.activity[0].text);

    /* --- LOCAL timings (harness server only — NOT live proof) ------- */
    const t1 = Date.now();
    await Promise.all([
      get(`/api/clinics/${clinicId}/dashboard`),
      get(`/api/clinics/${clinicId}/alerts`),
      get(`/api/clinics/${clinicId}/credentials/expiring`),
      get(`/api/clinics/${clinicId}/analytics/revenue`),
      get(`/api/clinics/${clinicId}/recent-activity`),
    ]);
    const fiveMs = Date.now() - t1;
    console.log(`  [timing LOCAL] combined dashboard: ${combinedMs}ms for 1 request; old 5-call shape: ${fiveMs}ms for 5 requests (harness server, pg-mem — not live proof)`);

    /* --- vm: renderDashboard makes exactly 1 API call --------------- */
    await vmRenderTests({ base, clinicCookie, clinicId, paidClaim, openClaim });
    console.log(`\nPASS13-3-SPEED: ${passed} checks passed`);
  } finally {
    server.close();
  }
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });

/* ------------------------------------------------------------------ */
/* vm render harness — counts the fetch calls each tab render makes.   */
/* Only public/app.js is loaded (renderDashboard / renderDenials /     */
/* renderAppeals all live there); the fetch stub talks to the real     */
/* server, so the renders execute against real data shapes.            */
/* ------------------------------------------------------------------ */

function makeEl() {
  const children = [];
  const classes = new Set();
  return {
    children, innerHTML: '', textContent: '', value: '', style: {}, dataset: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, f) => {
        if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); }
        else if (f) classes.add(c); else classes.delete(c);
      },
      contains: (c) => classes.has(c),
    },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { children.push(c); return c; },
    querySelector: () => null, querySelectorAll: () => [],
    setAttribute() {}, getAttribute: () => null, closest: () => null, matches: () => false,
    focus() {}, click() {}, scrollIntoView() {}, after() {}, before() {}, remove() {},
    scrollTop: 0, scrollHeight: 0, clientWidth: 0, scrollWidth: 0,
    disabled: false, checked: false, files: [],
  };
}

async function vmRenderTests({ base, clinicCookie, clinicId }) {
  const els = {};
  const elFor = (id) => { if (!els[id]) els[id] = makeEl(); return els[id]; };
  const documentStub = {
    getElementById: (id) => elFor(id),
    querySelector: (sel) => {
      // app.js wires top-level listeners at load time ($('#whoBox'),
      // etc.), so every id/class selector gets a dedicated stub
      // element; anything else returns null like a real querySelector.
      if (typeof sel === 'string' && (sel.startsWith('#') || sel.startsWith('.'))) return elFor(sel);
      return null;
    },
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => makeEl(),
    documentElement: { dataset: {}, style: { setProperty() {} } },
    body: makeEl(),
  };
  let calls = [];
  let stripSections = false;
  const realFetch = global.fetch;
  const fetchStub = async (url, opts = {}) => {
    const u = String(url);
    calls.push(u);
    const res = await realFetch(base + u, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
      body: opts.body,
    });
    let data = await res.json().catch(() => ({}));
    // Degraded-server simulation: the combined endpoint answers, but
    // the optional sections are missing from the payload.
    if (stripSections && u.includes('/dashboard')) {
      delete data.alerts; delete data.credentialsExpiring; delete data.revenue; delete data.activity;
    }
    return { ok: res.ok, status: res.status, json: async () => data };
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fetchStub,
    document: documentStub,
    location: { search: '', pathname: '/', href: base + '/' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    navigator: {},
    localStorage: { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    FileReader: class { readAsDataURL() {} readAsText() {} },
    Image: class { constructor() { this.onload = null; } set src(v) { if (this.onload) this.onload(); } },
    confirm: () => true, alert: () => {},
    performance: { now: () => Date.now() },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    appJs + '\n;globalThis.__test = { state, TAB_RENDER, loadCache };',
    sandbox, { filename: 'pass13-3-vm-bundle.js' }
  );
  check('vm: app.js loads without throwing', true);
  // app.js calls boot() at load: /me -> showApp -> /clinics +
  // /branding -> renderTab -> dashboard. Let that settle before
  // counting calls, or boot traffic pollutes the counts.
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  {
    let stableFor = 0;
    let lastLen = -1;
    for (let i = 0; i < 50 && stableFor < 200; i += 1) {
      await sleep(100);
      if (calls.length === lastLen) stableFor += 100; else { stableFor = 0; lastLen = calls.length; }
    }
  }
  calls = [];
  const T = sandbox.__test;
  const clinicObj = { id: clinicId, name: 'Speed Clinic', city: 'Columbus', state: 'OH', baa_signed: true, subscription_status: 'active', is_demo: false };
  T.state.user = { id: 999, name: 'Clinic Owner', email: 'clinic-owner@example.com', role: 'owner', clinic_id: clinicId };
  T.state.clinicId = clinicId;
  T.state.clinics = [clinicObj];
  T.state.branding = null;

  // --- dashboard: exactly 1 API call ---------------------------------
  T.state.tab = 'dashboard'; T.state.cache = {};
  calls = [];
  let html = await T.TAB_RENDER.dashboard();
  check('vm: renderDashboard makes exactly 1 API call (was 5)', calls.length === 1);
  check('vm: that 1 call is the combined dashboard endpoint', calls.length === 1 && calls[0].endsWith(`/api/clinics/${clinicId}/dashboard`));
  check('vm: dashboard renders real figures from the combined response',
    typeof html === 'string' && html.includes('Recovered this month') && html.includes('$240.00')
    && html.includes('AUTH-1') && html.includes('Jane Doe'));
  check('vm: dashboard renders the revenue chart + activity from the combined response',
    html.includes('Revenue (last 6 months)') && html.includes('Claim #'));

  // --- dashboard: graceful degradation when sections are missing -----
  stripSections = true;
  T.state.tab = 'dashboard'; T.state.cache = {};
  calls = [];
  html = await T.TAB_RENDER.dashboard();
  check('vm: dashboard still renders with all optional sections missing (no crash)',
    typeof html === 'string' && html.length > 50 && html.includes('Recovered this month'));
  check('vm: missing revenue/activity render their honest fallbacks, not a crash',
    html.includes('Revenue chart is unavailable right now.') && html.includes('Activity is unavailable right now.'));
  check('vm: missing alerts render an empty Needs-attention card, not a crash',
    html.includes('Needs attention') && html.includes('Nothing expiring soon.'));
  stripSections = false;

  // --- denials: 4 calls -> 2 (claims cache + denials) -----------------
  T.state.tab = 'denials'; T.state.cache = {};
  calls = [];
  html = await T.TAB_RENDER.denials();
  check('vm: renderDenials makes 2 API calls (was 4: 3 cache + denials)', calls.length === 2);
  check('vm: denials render still lists the seeded denial', html.includes('CO-97'));

  // --- appeals: 5 calls -> 1 (combined /appeals endpoint, Pass 13.4) --
  T.state.tab = 'appeals'; T.state.cache = {};
  calls = [];
  html = await T.TAB_RENDER.appeals();
  check('vm: renderAppeals makes 1 API call (was 5 in 13.2, 2 in 13.3: drafts + denials in one combined call)', calls.length === 1);
  check('vm: that 1 call is the combined appeals endpoint', calls.length === 1 && calls[0].endsWith(`/api/clinics/${clinicId}/appeals`));
  check('vm: appeals render still lists the seeded denial', html.includes('CO-97'));
}
