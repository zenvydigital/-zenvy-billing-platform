'use strict';

/**
 * Pass 15 verification test — Aging A/R bucket chart (feature 2 of 3).
 *
 * Backend: GET /:clinicId/dashboard gains a 5th section `aging`
 * (same query + bucket logic as GET /:clinicId/ar — same OPEN_AR_SQL,
 * same age buckets from date_of_service, same balance math), shaped
 * { buckets: { '0-30'|'31-60'|'61-90'|'90+': { count, balance } },
 *   total } and included in the dashboard response. Nothing else in
 * the dashboard changes; the /ar endpoint is untouched.
 *
 * Frontend: NEW public/screens/aging.js exports the global
 * agingChartHtml(aging), rendering the clinic's real open-AR buckets
 * in the Pass 14.7 chart language (.chart-wrap / .chart-axis / .chart
 * / .bar-col / .bar-val / .bar / .bar-tip / .bar-lab): a value label
 * over every bar, heights scaled to the 96px zone (max = 96px, zero
 * = 4px flat), Y-axis ticks at the max's quarters, a dark hover
 * tooltip "Bucket: $value" per bar, and an age-severity colour ramp
 * (0–30 blue, 31–60 green, 61–90 amber, 90+ red) from the Google
 * palette. Honest empty states, never a crash.
 *
 * This test MUST FAIL on pre-fix code (no aging section / no
 * agingChartHtml) and PASS on the fixed code.
 *
 * Run with: node test/pass15-aging.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass15-only';
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const express = require('express');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const root = path.join(__dirname, '..');
const agingJs = fs.readFileSync(path.join(root, 'public', 'screens', 'aging.js'), 'utf8');
const clinicsJs = fs.readFileSync(path.join(root, 'src', 'routes', 'clinics.js'), 'utf8');

async function main() {
  /* --- static: the new chart file + the dashboard wiring ------------- */
  check('public/screens/aging.js defines the global agingChartHtml(aging)',
    /function agingChartHtml\(aging\)/.test(agingJs));
  check('aging chart uses the Google age-severity ramp (blue/green/amber/red)',
    agingJs.includes('var(--chart-blue)') && agingJs.includes('var(--chart-green)')
    && agingJs.includes('var(--chart-amber)') && agingJs.includes('var(--chart-red)'));
  check('aging chart has no --navy and no trial wording',
    !agingJs.includes('--navy') && !/trial/i.test(agingJs));
  check('aging chart renders the Pass 14.7 chart language + honest empty state',
    agingJs.includes('chart-wrap') && agingJs.includes('chart-axis') && agingJs.includes('bar-tip')
    && agingJs.includes('No open AR — nothing outstanding.'));
  check('dashboard route computes an aging section and returns it as `aging`',
    clinicsJs.includes('const [alerts, credentialsExpiring, revenue, activity, aging] = await Promise.all([')
    && clinicsJs.includes('revenue, activity, aging, generatedAt'));
  check('aging section reuses the /ar bucket logic (same OPEN_AR_SQL, same buckets)',
    clinicsJs.includes('Pass 15 — AR aging buckets')
    && /aging[\s\S]*?c\.\$\{OPEN_AR_SQL\}/.test(clinicsJs));

  /* --- backend: pg-mem + migrate + test Express app ------------------- */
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
  const dbMod = require('../src/db');
  dbMod.setPool(memPool);
  const { migrate } = require('../src/migrate');
  await migrate();
  console.log('[test] migrations applied to in-memory DB');

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/public', require('../src/routes/public'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use((err, req, res, next) => {
    if (err && err.status) {
      return res.status(err.status).json({ ok: false, error: err.message });
    }
    console.error('[error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server — please try again.' });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function req(method, path, body, useCookie) {
    const h = { 'Content-Type': 'application/json' };
    if (useCookie) h.Cookie = useCookie;
    const r = await fetch(base + path, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }

  // --- setup: owner + clinic A (claims) + clinic C (empty) ------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;

  r = await req('POST', '/api/clinics', { name: 'Clinic A', state: 'TX' }, ownerCookie);
  check('platform owner creates clinic A', r.status === 201);
  const clinicA = r.json.clinic.id;

  r = await req('POST', '/api/clinics', { name: 'Clinic C', state: 'FL' }, ownerCookie);
  check('platform owner creates clinic C (empty clinic)', r.status === 201);
  const clinicC = r.json.clinic.id;

  // --- seed claims with known dates of service -------------------------
  // DOS is relative to today (UTC midnight, as the /ar logic ages it):
  // 10d -> 0-30, 45d -> 31-60, 75d -> 61-90, 120d -> 90+; a future DOS
  // counts as 0 days old, so it lands in 0-30 too.
  const q = (text, params) => memPool.query(text, params);
  const dosDaysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const mkPatient = async (clinicId, initials) => (await q(
    'INSERT INTO patients (clinic_id, initials, payer, member_id) VALUES ($1, $2, $3, $4) RETURNING *',
    [clinicId, initials, 'BCBS', `M-${initials}`]
  )).rows[0];
  const mkClaim = async (clinicId, patientId, status, billed, paid, dos) => (await q(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units,
                         billed_amount, paid_amount, status)
     VALUES ($1, $2, $3, '97153', 1, $4, $5, $6) RETURNING *`,
    [clinicId, patientId, dos, billed, paid, status]
  )).rows[0];

  const pA = await mkPatient(clinicA, 'L.M.');
  await mkClaim(clinicA, pA.id, 'submitted', 100, 0, dosDaysAgo(10)); // 0-30: $100
  await mkClaim(clinicA, pA.id, 'partial', 200, 50, dosDaysAgo(45)); // 31-60: $150 (partial payment)
  await mkClaim(clinicA, pA.id, 'denied', 300, 0, dosDaysAgo(75)); // 61-90: $300
  await mkClaim(clinicA, pA.id, 'submitted', 400, 100, dosDaysAgo(120)); // 90+: $300
  await mkClaim(clinicA, pA.id, 'submitted', 50, 0, dosDaysAgo(-5)); // future DOS -> 0-30: $50
  await mkClaim(clinicA, pA.id, 'paid', 500, 500, dosDaysAgo(10)); // paid: NOT open AR
  await mkClaim(clinicA, pA.id, 'draft', 999, 0, dosDaysAgo(120)); // draft: NOT open AR

  const expectedBuckets = {
    '0-30': { count: 2, balance: 150 },
    '31-60': { count: 1, balance: 150 },
    '61-90': { count: 1, balance: 300 },
    '90+': { count: 1, balance: 300 },
  };

  // --- dashboard aging section ------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/dashboard`, undefined, ownerCookie);
  check('dashboard answers ok', r.status === 200 && r.json.ok === true);
  check('dashboard aging buckets are exact (10/45/75/120d + future DOS, partial payment)',
    r.json.aging && JSON.stringify(r.json.aging.buckets) === JSON.stringify(expectedBuckets)
    && r.json.aging.total === 900);
  check('paid and draft claims contribute nothing to aging (total is 900, not 2399)',
    r.json.aging.total === 900 && r.json.aging.buckets['90+'].count === 1);
  check('dashboard openAr agrees with the aging total (same Open AR definition)',
    r.json.dashboard && r.json.dashboard.openAr === 900 && r.json.dashboard.openArClaims === 5);
  check('rest of dashboard unchanged: dashboard/revenue/activity/alerts/credentials present',
    r.json.dashboard && typeof r.json.dashboard.recoveredThisMonth === 'number'
    && Array.isArray(r.json.revenue.months) && r.json.revenue.months.length === 6
    && Array.isArray(r.json.activity) && r.json.alerts && typeof r.json.alerts === 'object'
    && r.json.credentialsExpiring && typeof r.json.credentialsExpiring.summary === 'object'
    && typeof r.json.generatedAt === 'string');
  check('dashboard: unauthenticated rejected (401)',
    (await req('GET', `/api/clinics/${clinicA}/dashboard`)).status === 401);

  // --- /ar endpoint untouched and agreeing -------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/ar`, undefined, ownerCookie);
  check('GET /ar still works and its buckets match the dashboard aging section',
    r.status === 200 && r.json.ok === true
    && JSON.stringify(r.json.ar.buckets) === JSON.stringify(expectedBuckets));

  // --- empty clinic -------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicC}/dashboard`, undefined, ownerCookie);
  check('empty clinic: all-zero buckets and total 0',
    r.status === 200 && r.json.aging
    && JSON.stringify(r.json.aging.buckets) === JSON.stringify({
      '0-30': { count: 0, balance: 0 },
      '31-60': { count: 0, balance: 0 },
      '61-90': { count: 0, balance: 0 },
      '90+': { count: 0, balance: 0 },
    }) && r.json.aging.total === 0);
  check('empty clinic: rest of dashboard still present',
    r.json.dashboard && Array.isArray(r.json.revenue.months) && r.json.revenue.total === 0
    && Array.isArray(r.json.activity));

  /* --- vm harness: real executing frontend, no server ------------------ */
  // app.js globals, copied exactly (esc/money from public/app.js,
  // moneyShort as defined there) — aging.js may use only these three.
  const esc = (v) => String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const money = (n) => '$' + (Number(n) || 0).toFixed(2);
  const moneyShort = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('en-US');
  const sandbox = { console, esc, money, moneyShort };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${agingJs}\n;globalThis.__test = { agingChartHtml };`, sandbox, { filename: 'pass15-aging-vm.js' });
  const T = sandbox.__test;
  check('vm: aging.js loads without throwing', typeof T.agingChartHtml === 'function');

  const FAKE_AGING = {
    buckets: {
      '0-30': { count: 2, balance: 1000 },
      '31-60': { count: 1, balance: 500 },
      '61-90': { count: 1, balance: 250 },
      '90+': { count: 1, balance: 0 },
    },
    total: 1750,
  };
  const html = T.agingChartHtml(FAKE_AGING);
  const barVals = [...html.matchAll(/<span class="bar-val">([^<]*)<\/span>/g)].map((m) => m[1]);
  check('vm aging chart: value labels are exactly the four bucket totals (nothing invented)',
    JSON.stringify(barVals) === JSON.stringify(['$1,000', '$500', '$250', '$0']));
  const heights = [...html.matchAll(/style="height:(\d+)px/g)].map((m) => Number(m[1]));
  check('vm aging chart: bar heights scale exactly to the 96px zone (max 96, half 48, quarter 24)',
    JSON.stringify(heights) === JSON.stringify([96, 48, 24, 4]));
  const axisVals = [...html.matchAll(/<div class="chart-axis"[^>]*>([\s\S]*?)<\/div><div class="chart">/g)][0][1];
  const axisTicks = [...axisVals.matchAll(/<span[^>]*>([^<]*)<\/span>/g)].map((m) => m[1]);
  check("vm aging chart: Y-axis ticks are the max's quarters ($1,000 / $750 / $500 / $250 / $0)",
    JSON.stringify(axisTicks) === JSON.stringify(['$1,000', '$750', '$500', '$250', '$0']));
  const tips = [...html.matchAll(/<span class="bar-tip">([^<]*)<\/span>/g)].map((m) => m[1]);
  check('vm aging chart: every bar carries a "Bucket: $value" hover tooltip',
    JSON.stringify(tips) === JSON.stringify(['0–30: $1000.00', '31–60: $500.00', '61–90: $250.00', '90+: $0.00']));
  check('vm aging chart: bucket labels are 0–30 / 31–60 / 61–90 / 90+',
    html.includes('<span class="bar-lab">0–30</span>') && html.includes('<span class="bar-lab">31–60</span>')
    && html.includes('<span class="bar-lab">61–90</span>') && html.includes('<span class="bar-lab">90+</span>'));
  check('vm aging chart: bars use the age-severity ramp colours in bucket order',
    ['var(--chart-blue)', 'var(--chart-green)', 'var(--chart-amber)', 'var(--chart-red)']
      .every((c) => html.includes(c))
    && html.indexOf('var(--chart-blue)') < html.indexOf('var(--chart-green)')
    && html.indexOf('var(--chart-green)') < html.indexOf('var(--chart-amber)')
    && html.indexOf('var(--chart-amber)') < html.indexOf('var(--chart-red)'));
  check('vm aging chart: zero bucket renders flat (bar zero, 4px) with a $0 label',
    html.includes('<span class="bar-val">$0</span>')
    && /<div class="bar zero" style="height:4px/.test(html));
  check('vm aging chart: axis is hidden from screen readers (values are in the bar labels)',
    html.includes('<div class="chart-axis" aria-hidden="true">'));
  check('vm aging chart: no native title tooltip on the bars',
    !html.includes('title='));
  for (const [label, input] of [
    ['null', null],
    ['undefined', undefined],
    ['{} (no total, no buckets)', {}],
    ['total 0 with all-zero buckets', { buckets: { '0-30': { count: 0, balance: 0 }, '31-60': { count: 0, balance: 0 }, '61-90': { count: 0, balance: 0 }, '90+': { count: 0, balance: 0 } }, total: 0 }],
    ['positive buckets but no total', { buckets: FAKE_AGING.buckets }],
  ]) {
    check(`vm aging chart: empty state for ${label}`,
      T.agingChartHtml(input) === '<div class="chart-empty">No open AR — nothing outstanding.</div>');
  }

  server.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
