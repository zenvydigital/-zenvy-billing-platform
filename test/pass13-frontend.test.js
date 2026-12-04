'use strict';

/**
 * Pass 13 verification test — frontend: sidebar icons, themes, Design 4
 * dashboard layout, Appearance settings (modelled on the other Pass 13
 * checks; pure source checks, no server, no network).
 *
 * Covers:
 *   - every TABS key in public/app.js has an inline SVG icon in ICONS
 *     (no tab renders without an icon) and every ICONS key is a real tab.
 *   - renderTabs emits the icon + a group label for Workspace/Tools/
 *     Platform; applyTheme exists (theme still applies on load).
 *   - style.css carries the theme system: --side-bg + the Google Day
 *     (:root) and Night ([data-theme="dark"]) blocks only — the old
 *     purple / teal / zenvy / custom blocks are gone — and the Design 4
 *     layout classes (.dash-head, .cover-banner, .statrow, .chart-card,
 *     .dash-grid-2, .checklist-2col, .activity-list, .preset-grid).
 *   - Pass 13.1: the quick theme picker is GONE from the top bar and
 *     the dashboard header (no themePickerInner, no renderThemePicker,
 *     no theme-pick action) — the picker lives ONLY in Settings →
 *     Appearance & theme.
 *   - the dashboard renders the clinic header bar + cover banner, the
 *     revenue chart (real-data endpoint + honest "No payments yet"
 *     empty state) and Recent Activity from the audit log.
 *   - screens/branding.js carries the Appearance & theme section
 *     (Day / Night picker, cover upload at 1MB, logo cap raised to
 *     500KB) — and NO manual custom-colours form any more (Pass 14
 *     removed the Custom preset).
 *   - the mobile 390px rules exist (single-column stats, shorter
 *     banner, stacked header) and the nav strip keeps its icons.
 *   - regression: no top-level require('web-push') anywhere in src/
 *     (web-push v4 is ESM-only — requiring it crashes Vercel Node 26
 *     at startup; the lazy dynamic import in src/routes/push.js is
 *     the only allowed reference).
 *
 * Run with: node test/pass13-frontend.test.js
 */

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const root = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
const brandingJs = fs.readFileSync(path.join(root, 'public', 'screens', 'branding.js'), 'utf8');

function srcTree(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...srcTree(p));
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

async function main() {
  // --- icons: every tab has one --------------------------------------
  const tabsBlock = appJs.match(/const TABS = \[([\s\S]*?)\];/);
  check('TABS list is present in app.js', !!tabsBlock);
  const tabKeys = [...tabsBlock[1].matchAll(/\['([a-z0-9-]+)',/g)].map((m) => m[1]);
  check('TABS list has the expected 33 entries (32 + Pass 15 Timesheet Converter)', tabKeys.length === 33);
  const iconsBlock = appJs.match(/const ICONS = \{([\s\S]*?)\n\};/);
  check('ICONS map is present in app.js', !!iconsBlock);
  const iconKeys = [...iconsBlock[1].matchAll(/^\s{2}([a-z0-9-]+|'[a-z0-9-]+'):/gm)].map((m) => m[1].replace(/'/g, ''));
  const missing = tabKeys.filter((k) => !iconKeys.includes(k));
  check(`every tab has an icon (missing: ${missing.join(', ') || 'none'})`, missing.length === 0);
  const extra = iconKeys.filter((k) => !tabKeys.includes(k));
  check(`no icon for a tab that does not exist (extra: ${extra.join(', ') || 'none'})`, extra.length === 0);
  check('every icon is an SVG path (no emoji in the icon map)',
    !/[^\x00-\x7F]/.test(iconsBlock[1].replace(/\/\*[\s\S]*?\*\//g, '')) || !/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(iconsBlock[1]));
  check('iconFor wraps icons in an svg element', appJs.includes('function iconFor(key)'));
  check('renderTabs emits the icon + group labels',
    appJs.includes('iconFor(k)') && appJs.includes('TAB_GROUPS') && appJs.includes("dashboard: 'Workspace'") && appJs.includes("import: 'Tools'") && appJs.includes("subscribe: 'Platform'"));

  // --- theme system in CSS -------------------------------------------
  // Pass 14: exactly two modes — Google Day (:root) and Google Night
  // ([data-theme="dark"]). No other [data-theme] block may exist.
  check('CSS defines the --side-bg theme variable', css.includes('--side-bg:'));
  for (const dead of ['purple', 'teal', 'zenvy', 'custom']) {
    check(`CSS has no [data-theme="${dead}"] block (preset removed)`, !css.includes(`[data-theme="${dead}"]`));
  }
  check('CSS has the dark (Night) preset block', css.includes('[data-theme="dark"]'));
  check('CSS :root is Google Day (white bg, Google ink + blue)',
    /:root\s*\{[^}]*--bg:\s*#ffffff/.test(css) && css.includes('--ink: #202124') && css.includes('--primary: #1a73e8'));
  check('CSS dark block is Google Night (dark bg, light ink + light blue)',
    /\[data-theme="dark"\]\s*\{[^}]*--bg:\s*#202124/.test(css) && css.includes('--ink: #e8eaed') && css.includes('--primary: #8ab4f8'));
  check('dark theme keeps light text on charcoal (ink override)', css.includes('[data-theme="dark"]') && css.includes('--ink: #e8eaed'));
  check('sidebar uses the theme background', css.includes('background: var(--side-bg)'));
  check('cards use the theme surface', css.includes('background: var(--surface)'));

  // --- Design 4 layout classes ---------------------------------------
  for (const cls of ['.dash-head', '.cover-banner', '.statrow', '.chart-card', '.dash-grid-2', '.checklist-2col', '.activity-list', '.preset-grid']) {
    check(`CSS defines ${cls}`, css.includes(cls));
  }
  check('chart bars use the theme primary (Pass 14: Google blue, not --gold-dark)', css.includes('.chart .bar') && css.includes('background: var(--primary)') && !css.includes('--gold-dark'));

  // --- dashboard: header, cover, revenue, activity -------------------
  check('dashboard fetches revenue + recent activity', appJs.includes('/analytics/revenue') && appJs.includes('/recent-activity'));
  check('dashboard has the clinic header bar', appJs.includes('dash-head') && appJs.includes('clinic-name'));
  check('dashboard has the cover banner (photo or fallback)', appJs.includes('cover-banner') && appJs.includes('hasCover'));
  check('dashboard header has no theme picker (Pass 13.1: picker lives only in Settings)', !appJs.includes('themePickerInner()') && !appJs.includes('theme-picker'));
  check('revenue chart has the honest empty state', appJs.includes('No payments yet'));
  check('revenue chart never invents bars (zero months render flat)', appJs.includes("class=\"bar ${m.total === 0 ? 'zero' : ''}\""));
  check('recent activity renders plain audit sentences', appJs.includes('recentActivityHtml') && appJs.includes('activity-list'));
  check('theme application exists (two modes via data-theme, stale inline vars cleared)', appJs.includes('function applyTheme') && appJs.includes("root.dataset.theme") && appJs.includes('clearCustomThemeVars') && appJs.includes("dataset.theme = preset"));
  check('top bar has no theme picker (Pass 13.1)', !appJs.includes('themePicker') && !appJs.includes('ThemePicker'));
  check('no theme-pick action remains (Pass 13.1: theme changes only in Settings)', !appJs.includes("action === 'theme-pick'"));

  // --- Appearance section (Settings) ---------------------------------
  check('branding screen has the Appearance & theme section', brandingJs.includes('appearanceHtml') && brandingJs.includes('Appearance &amp; theme'));
  check('branding screen offers the Day / Night picker', brandingJs.includes('brand-theme-preset') && brandingJs.includes('preset-grid') && brandingJs.includes('Day (light) or Night (dark)'));
  check('branding screen has NO manual custom form (Custom preset removed)',
    !brandingJs.includes('theme-custom') && !brandingJs.includes('themeSidebar') && !brandingJs.includes('themeMode') && !brandingJs.includes('data-form="theme-custom"'));
  check('branding screen picks the logo variant by mode (navy Day / white Night)',
    brandingJs.includes("preset === 'dark' ? '/logo-light.png' : '/logo.png'"));
  check('branding screen has the cover upload (1MB)', brandingJs.includes('brand-cover-file') && brandingJs.includes('BRAND_MAX_COVER_BYTES') && brandingJs.includes('1024 * 1024'));
  check('logo cap is 500KB (Pass 13)', brandingJs.includes('500 * 1024') && brandingJs.includes('max 500KB'));
  check('cover remove action exists', brandingJs.includes('brand-remove-cover'));

  // --- mobile 390px ---------------------------------------------------
  check('390px rules exist', css.includes('@media (max-width: 390px)'));
  check('390px stats go single-column', css.includes('@media (max-width: 390px)') && css.includes('.statrow { grid-template-columns: 1fr; }'));
  check('mobile nav strip keeps icons visible', css.includes('@media (max-width: 900px)') && css.includes('.tab svg { flex-basis: 16px;'));

  // --- regression: no top-level require('web-push') -------------------
  const offenders = [];
  for (const f of srcTree(path.join(root, 'src'))) {
    const text = fs.readFileSync(f, 'utf8');
    // Strip comments first: the push.js header documents the old
    // require() call in words — only live code counts.
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
    if (/require\(['"]web-push['"]\)/.test(code)) offenders.push(path.relative(root, f));
  }
  check(`no top-level require('web-push') in src/ (offenders: ${offenders.join(', ') || 'none'})`, offenders.length === 0);
  const pushJs = fs.readFileSync(path.join(root, 'src', 'routes', 'push.js'), 'utf8');
  check('push route still loads web-push lazily via dynamic import', pushJs.includes("import('web-push')") && pushJs.includes('loadWebPush'));

  console.log(`\n[pass13] frontend: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
