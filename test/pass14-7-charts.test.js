'use strict';

/**
 * Pass 14.7 verification test — Google-style charts (Analytics-style polish).
 *
 * PROBLEM: the app's charts were plain CSS bars — NOT Google-Analytics-
 * style — even though colours, font, layout, buttons and emails were
 * already Google-style. Two concrete gaps:
 *   (a) the dashboard revenue chart had no gridlines, no Y-axis, a
 *       native (slow, unstyled) title tooltip, and value labels only
 *       for non-zero months;
 *   (b) the Analytics screen bars used var(--navy) / var(--navy-50),
 *       which were removed with the Pass 14 themes — the fills and
 *       tracks resolved to nothing, so the bars rendered invisible.
 *
 * FIX (this pass):
 *   - public/app.js revenueChartHtml(): Google Analytics layout — a
 *     Y-axis with value ticks (max, 3/4, 1/2, 1/4, $0) centred on the
 *     gridlines, light gridlines + a darker baseline, a value label
 *     over EVERY bar (including $0), and a dark hover tooltip
 *     ("Month: $value") on each bar. Bar heights scale to the 96px
 *     bar zone (chart 134px: 14px value label + 5px gap + 96px bars +
 *     5px gap + 14px month label). Data logic untouched: same months,
 *     same totals, same honest empty states.
 *   - public/screens/analytics.js analyticsBar(): severity-coloured
 *     fills from the Google Analytics palette (green <10%, amber
 *     10–25%, red 25%+ denial rate, neutral blue for plain counts),
 *     a theme-neutral track, a semibold value label, and a hover
 *     tooltip (title="Label: value"). The --navy variables are gone.
 *   - public/style.css: --chart-blue/green/amber/red variables —
 *     the canonical Google palette in Day (#1a73e8 / #188038 /
 *     #f9ab00 / #d93025), the light tints in Night — plus the chart
 *     gridline / axis / tooltip styles.
 *
 * WHAT THIS TEST PROVES:
 *   - Static: the Google palette variables exist in both themes; the
 *     chart CSS has gridlines, rounded bars, the tooltip and the axis;
 *     no --navy remains in any served frontend file; the chart
 *     functions build the axis, tooltips and value labels.
 *   - VM harness (real executing frontend, no server): revenueChartHtml
 *     renders the exact input totals as value labels and as exactly
 *     scaled bar heights (max month 96px), the axis ticks are the
 *     max's quarters, every bar carries a "Month: $value" tooltip,
 *     zero months render flat with a $0 label, and the empty states
 *     are unchanged; analyticsBar maps rates to the right severity
 *     fill and keeps the width proportional to the fraction.
 *   - Playwright (real Chromium, skipped when unavailable): the chart
 *     renders with the real style.css in Light and Dark — computed
 *     bar colours resolve to the Google palette in each theme,
 *     gridlines are present, the tooltip is hidden until hover.
 *     Screenshots land in pass14-7-shots/.
 *
 * This test MUST FAIL on the pre-fix code (no .chart-axis / .bar-tip
 * in the revenue chart; analyticsBar still references --navy) and PASS
 * on the fixed code.
 *
 * Run with: node test/pass14-7-charts.test.js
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
const SHOT_DIR = path.join(root, 'pass14-7-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const analyticsJs = fs.readFileSync(path.join(root, 'public', 'screens', 'analytics.js'), 'utf8');
const agentJs = fs.readFileSync(path.join(root, 'public', 'agent.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
// Served frontend code only (public/*.orig are stale backups that are
// never loaded and must not count).
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
const appCode = stripComments(appJs);
const analyticsCode = stripComments(analyticsJs);

/* Fake revenue: six months, one zero month, max $240 — the same shape
 * GET /analytics/revenue returns (months + total). */
const FAKE_REVENUE = {
  revenue: {
    total: 630,
    months: [
      { label: 'Jul', total: 240 },
      { label: 'Aug', total: 180 },
      { label: 'Sep', total: 120 },
      { label: 'Oct', total: 60 },
      { label: 'Nov', total: 0 },
      { label: 'Dec', total: 30 },
    ],
  },
};

async function main() {
  /* --- static: Google palette variables in both themes -------------- */
  check('CSS defines --chart-blue/green/amber/red (Google palette, Day)',
    css.includes('--chart-blue: #1a73e8') && css.includes('--chart-green: #188038')
    && css.includes('--chart-amber: #f9ab00') && css.includes('--chart-red: #d93025'));
  check('CSS defines the --chart-* light tints in Night',
    /\[data-theme="dark"\][\s\S]*?--chart-blue: #8ab4f8/.test(css)
    && /\[data-theme="dark"\][\s\S]*?--chart-green: #81c995/.test(css)
    && /\[data-theme="dark"\][\s\S]*?--chart-amber: #fdd663/.test(css)
    && /\[data-theme="dark"\][\s\S]*?--chart-red: #f28b82/.test(css));
  check('no --navy / --navy-50 remains in any served frontend file',
    !appCode.includes('--navy') && !analyticsCode.includes('--navy')
    && !css.includes('--navy') && !indexHtml.includes('--navy')
    && !stripComments(agentJs).includes('--navy'));

  /* --- static: revenue chart CSS -------------------------------------- */
  check('chart has light gridlines + a darker baseline (background gradients)',
    css.includes('.chart {') && css.includes('linear-gradient(to bottom, var(--line) 1px, transparent 1px)')
    && css.includes('linear-gradient(to bottom, var(--line-soft) 1px, transparent 1px)'));
  check('chart bars keep the theme primary fill (Pass 14: Google blue)',
    css.includes('.chart .bar') && css.includes('background: var(--primary)'));
  check('chart bars have rounded top corners',
    /\.chart \.bar\s*\{[^}]*border-radius:\s*5px 5px 0 0/.test(css));
  check('chart has a Y-axis element (.chart-axis) and a wrap (.chart-wrap)',
    css.includes('.chart-wrap') && css.includes('.chart-axis'));
  check('chart value labels are semibold and use the soft ink (readable in both themes)',
    /\.chart \.bar-val\s*\{[^}]*font-weight:\s*600/.test(css) && css.includes('.chart .bar-val') && css.includes('color: var(--ink-soft)'));
  check('chart hover tooltip is a dark chip, hidden until hover/focus',
    css.includes('.bar-tip') && css.includes('background: var(--ink); color: var(--bg)')
    && css.includes('opacity: 0') && css.includes('.bar-col:hover .bar-tip'));

  /* --- static: revenue chart function --------------------------------- */
  check('revenueChartHtml builds the Y-axis with tick values',
    appJs.includes('chart-axis') && appJs.includes('const ticks = [max, max * 0.75, max * 0.5, max * 0.25, 0]'));
  check('revenueChartHtml puts a hover tooltip on every bar ("Month: $value")',
    appJs.includes('class="bar-tip"') && appJs.includes('${esc(m.label)}: ${money(m.total)}'));
  check('revenueChartHtml labels every month (including $0 for empty months)',
    appJs.includes('<span class="bar-val">${moneyShort(m.total)}</span>'));
  check('revenue chart keeps the honest empty states',
    appJs.includes('No payments yet') && appJs.includes('Revenue chart is unavailable right now.'));
  check('revenue chart never invents bars (zero months render flat)',
    appJs.includes("class=\"bar ${m.total === 0 ? 'zero' : ''}\""));
  check('revenue chart has no native title tooltip (the styled tooltip replaces it)',
    !appCode.includes('title="${esc(m.label)}: ${money(m.total)}"'));

  /* --- static: analytics bars ----------------------------------------- */
  check('analyticsBar colours fills by severity from the Google palette',
    analyticsJs.includes('var(--chart-green)') && analyticsJs.includes('var(--chart-amber)')
    && analyticsJs.includes('var(--chart-red)') && analyticsJs.includes('var(--chart-blue)'));
  check('analyticsBar track is the theme-neutral line (not --navy-50)',
    analyticsJs.includes('background:var(--line-soft)') && !analyticsCode.includes('--navy-50'));
  check('analyticsBar has a hover tooltip (title="Label: value") and a semibold value',
    analyticsJs.includes('title="${esc(label)}: ${esc(valueText)}"') && analyticsJs.includes('font-weight:600'));
  check('analyticsTone uses the same thresholds as the rate pill (10% / 25%)',
    analyticsJs.includes('function analyticsTone') && analyticsJs.includes('r >= 0.25') && analyticsJs.includes('r >= 0.1'));
  check('analytics callers pass a tone (payers + CPT by rate, reasons neutral blue)',
    analyticsJs.includes('analyticsTone(p.denialRate)') && analyticsJs.includes('analyticsTone(c.denialRate)')
    && analyticsJs.includes("analyticsBar(x.denialCode || 'No code', `${x.count}`, maxReasonCount ? x.count / maxReasonCount : 0, 'info')"));

  /* --- vm harness: real executing frontend, no server ----------------- */
  class FakeEl {
    constructor(tag) {
      this.tagName = (tag || 'div').toUpperCase();
      this.children = [];
      this._attrs = {};
      this.dataset = {};
      this._innerHTML = '';
      this.textContent = '';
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
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }),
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
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const combined = [appJs, analyticsJs].join('\n;\n')
    + '\n;globalThis.__test = { revenueChartHtml, analyticsBar, analyticsTone, money, moneyShort, esc };';
  vm.runInContext(combined, sandbox, { filename: 'pass14-7-vm-bundle.js' });
  check('vm: frontend sources load without throwing', true);
  await sleep(50); // let boot()'s (stubbed, failing) session check settle
  const T = sandbox.__test;

  /* --- vm: revenue chart data is unchanged ---------------------------- */
  const chartHtml = T.revenueChartHtml(FAKE_REVENUE);
  const barVals = [...chartHtml.matchAll(/<span class="bar-val">([^<]*)<\/span>/g)].map((m) => m[1]);
  check('vm revenue chart: value labels are exactly the six input totals (nothing invented)',
    JSON.stringify(barVals) === JSON.stringify(['$240', '$180', '$120', '$60', '$0', '$30']));
  const heights = [...chartHtml.matchAll(/style="height:(\d+)px"/g)].map((m) => Number(m[1]));
  check('vm revenue chart: bar heights scale exactly to the 96px zone (max 96, half 48)',
    JSON.stringify(heights) === JSON.stringify([96, 72, 48, 24, 4, 12]));
  const axisVals = [...chartHtml.matchAll(/<div class="chart-axis"[^>]*>([\s\S]*?)<\/div><div class="chart">/g)][0][1];
  const axisTicks = [...axisVals.matchAll(/<span[^>]*>([^<]*)<\/span>/g)].map((m) => m[1]);
  check('vm revenue chart: Y-axis ticks are the max quarters ($240 / $180 / $120 / $60 / $0)',
    JSON.stringify(axisTicks) === JSON.stringify(['$240', '$180', '$120', '$60', '$0']));
  const tips = [...chartHtml.matchAll(/<span class="bar-tip">([^<]*)<\/span>/g)].map((m) => m[1]);
  check('vm revenue chart: every bar carries a "Month: $value" hover tooltip',
    JSON.stringify(tips) === JSON.stringify(['Jul: $240.00', 'Aug: $180.00', 'Sep: $120.00', 'Oct: $60.00', 'Nov: $0.00', 'Dec: $30.00']));
  check('vm revenue chart: zero month renders flat (bar zero, 4px) with a $0 label',
    chartHtml.includes('<span class="bar-val">$0</span>')
    && /<div class="bar zero" style="height:4px">/.test(chartHtml));
  check('vm revenue chart: axis is hidden from screen readers (values are in the bar labels)',
    chartHtml.includes('<div class="chart-axis" aria-hidden="true">'));
  check('vm revenue chart: no native title tooltip on the bars',
    !chartHtml.includes('title='));
  check('vm revenue chart: empty history keeps the honest "No payments yet" state',
    T.revenueChartHtml({ revenue: { months: [], total: 0 } }).includes('No payments yet')
    && T.revenueChartHtml({ revenue: { months: [{ label: 'Jan', total: 0 }], total: 0 } }).includes('No payments yet'));
  check('vm revenue chart: missing data keeps the "unavailable" state',
    T.revenueChartHtml(null).includes('unavailable') && T.revenueChartHtml({}).includes('unavailable'));
  check('vm revenue chart: month labels are escaped (no HTML injection)',
    T.revenueChartHtml({ revenue: { total: 10, months: [{ label: '<b>Jan</b>', total: 10 }] } }).includes('&lt;b&gt;Jan&lt;/b&gt;')
    && !T.revenueChartHtml({ revenue: { total: 10, months: [{ label: '<b>Jan</b>', total: 10 }] } }).includes('<b>Jan</b>'));

  /* --- vm: analytics bars --------------------------------------------- */
  check('vm analyticsTone: 5% ok, 10% warn, 24% warn, 25% bad, 90% bad',
    T.analyticsTone(0.05) === 'ok' && T.analyticsTone(0.1) === 'warn' && T.analyticsTone(0.24) === 'warn'
    && T.analyticsTone(0.25) === 'bad' && T.analyticsTone(0.9) === 'bad');
  const barOk = T.analyticsBar('Aetna', '2.0%', 0.08, 'ok');
  const barWarn = T.analyticsBar('BCBS', '12.5%', 0.5, 'warn');
  const barBad = T.analyticsBar('UHC', '30.0%', 1, 'bad');
  const barInfo = T.analyticsBar('CO-97', '14', 0.7);
  check('vm analytics bar: ok rate is green, warn is amber, bad is red',
    barOk.includes('background:var(--chart-green)') && barWarn.includes('background:var(--chart-amber)')
    && barBad.includes('background:var(--chart-red)'));
  check('vm analytics bar: plain counts default to neutral blue',
    barInfo.includes('background:var(--chart-blue)'));
  check('vm analytics bar: width stays proportional to the fraction',
    barWarn.includes('width:50.0%') && barBad.includes('width:100.0%') && barOk.includes('width:8.0%'));
  check('vm analytics bar: value label + hover tooltip ("Label: value") are present',
    barWarn.includes('>12.5%<') && barWarn.includes('title="BCBS: 12.5%"'));
  check('vm analytics bar: no --navy anywhere in the output',
    !barOk.includes('--navy') && !barWarn.includes('--navy') && !barBad.includes('--navy') && !barInfo.includes('--navy'));
  check('vm analytics bar: labels are escaped (no HTML injection)',
    T.analyticsBar('<img src=x>', '5%', 0.5, 'ok').includes('&lt;img src=x&gt;')
    && !T.analyticsBar('<img src=x>', '5%', 0.5, 'ok').includes('<img src=x>'));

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
      const analyticsRows = [
        T.analyticsBar('Aetna', '2.0%', 0.08, 'ok'),
        T.analyticsBar('BCBS', '12.5%', 0.5, 'warn'),
        T.analyticsBar('UHC', '30.0%', 1, 'bad'),
        T.analyticsBar('CO-97', '14', 0.7, 'info'),
      ].join('');
      for (const theme of ['light', 'dark']) {
        const pageHtml = `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8"><style>${css}</style></head>`
          + `<body style="background:var(--bg);padding:24px;font-family:Roboto,Arial,sans-serif">`
          + `<div class="chart-card" style="max-width:640px"><h3>Revenue (last 6 months)</h3><div class="sub">Recovered amounts from paid claims — your clinic's own figures.</div>${chartHtml}</div>`
          + `<div class="card" style="max-width:640px;margin-top:16px"><h3>Denial rate by payer</h3>${analyticsRows}</div>`
          + `</body></html>`;
        const page = await browser.newPage({ viewport: { width: 720, height: 700 } });
        await page.setContent(pageHtml);
        await sleep(200);
        const state = await page.evaluate(() => {
          const bar = document.querySelector('.chart .bar');
          const zeroBar = document.querySelector('.chart .bar.zero');
          const tip = document.querySelector('.chart .bar-tip');
          const grid = getComputedStyle(document.querySelector('.chart')).backgroundImage;
          const axis = [...document.querySelectorAll('.chart-axis span')].map((s) => s.textContent);
          const fills = [...document.querySelectorAll('.card [style*="background:var(--chart-"]')].map((el) => getComputedStyle(el).backgroundColor);
          return {
            barBg: bar ? getComputedStyle(bar).backgroundColor : null,
            zeroBg: zeroBar ? getComputedStyle(zeroBar).backgroundColor : null,
            tipOpacity: tip ? getComputedStyle(tip).opacity : null,
            gridHasLines: typeof grid === 'string' && grid.includes('linear-gradient'),
            axis,
            fills,
            firstVal: document.querySelector('.chart .bar-val') ? document.querySelector('.chart .bar-val').textContent : null,
          };
        });
        const expectBar = theme === 'light' ? 'rgb(26, 115, 232)' : 'rgb(138, 180, 248)';
        check(`browser (${theme}): revenue bar fill is the Google blue for the theme`,
          state.barBg === expectBar);
        check(`browser (${theme}): gridlines render behind the bars`,
          state.gridHasLines === true);
        check(`browser (${theme}): Y-axis shows all five ticks`,
          JSON.stringify(state.axis) === JSON.stringify(['$240', '$180', '$120', '$60', '$0']));
        check(`browser (${theme}): first value label is $240`,
          state.firstVal === '$240');
        check(`browser (${theme}): tooltip is hidden until hover`,
          state.tipOpacity === '0');
        if (theme === 'light') {
          check('browser (light): severity fills resolve to the Google palette (green/amber/red/blue)',
            state.fills.includes('rgb(24, 128, 56)') && state.fills.includes('rgb(249, 171, 0)')
            && state.fills.includes('rgb(217, 48, 37)') && state.fills.includes('rgb(26, 115, 232)'));
        } else {
          check('browser (dark): severity fills resolve to the light tints (green/amber/red/blue)',
            state.fills.includes('rgb(129, 201, 149)') && state.fills.includes('rgb(253, 214, 99)')
            && state.fills.includes('rgb(242, 139, 130)') && state.fills.includes('rgb(138, 180, 248)'));
        }
        // Hover the tallest bar: the dark tooltip appears.
        await page.hover('.chart .bar-col');
        await sleep(250);
        const tipAfter = await page.evaluate(() => {
          const tip = document.querySelector('.chart .bar-tip');
          return tip ? getComputedStyle(tip).opacity : null;
        });
        check(`browser (${theme}): hovering a bar shows its tooltip`,
          tipAfter === '1');
        await page.screenshot({ path: path.join(SHOT_DIR, `charts-${theme}.png`) });
        console.log(`  [shot] charts-${theme}.png`);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }

  console.log(`\nPASS14-7: ${passed} checks passed`);
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
